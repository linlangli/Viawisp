# frozen_string_literal: true

# Runs on the router over the trusted MCP connection. Only the selected
# source may be subscribed. Never emit UCI output, a filename or an address.
require 'yaml'

class OpenClashSync
  UPDATER = '/usr/share/openclash/openclash.sh'
  WATCHDOG = '/usr/share/openclash/openclash_watchdog.sh'
  SETTINGS = '/etc/config/openclash'
  ROOT = '/etc/viawisp-subscription'
  OPTIONS = %w[auto_update config_auto_update_mode config_update_interval].freeze
  ENABLED = %w[1 1 60].freeze
  SECTION = 'viawisp_sync'

  def initialize(source, address)
    @source = source
    @address = address
  end

  def read(*args)
    value = IO.popen(['uci', '-q', *args], &:read).chomp
    $?.success? ? value : nil
  end

  def get(key)
    read('get', "openclash.#{key}")
  end

  def checksum(path)
    value = IO.popen(['sha256sum', path], &:read)
    raise unless $?.success?
    value[/\A[a-f0-9]{64}/] || raise
  end

  def matches?(key)
    url = get("#{key}.address")
    return false unless url
    checksum_bytes(url) == @expected
  end

  def checksum_bytes(url)
    hash = IO.popen(['sha256sum'], 'r+') do |io|
      io.write(url)
      io.close_write
      io.read
    end
    $?.success? && hash[/\A[a-f0-9]{64}/]
  end

  # Verify with the router's normal network path, without touching the active
  # profile. No redirect, command-line URL, persistent file or response body
  # in output. Recheck the exact bytes after reading UCI.
  def download_digest
    url = get("#{@key}.address").to_s
    return unless %r{\Ahttps://[a-zA-Z0-9.-]+(?::\d+)?/subscriptions/[a-zA-Z0-9_-]{43}\.yaml\z}.match?(url) &&
                  checksum_bytes(url) == @expected
    limit = 4 * 1024 * 1024
    cmd = ['curl','-q','--noproxy','*','--proto','=https','-fs','--max-time','15',
           '--max-filesize',limit.to_s,'-w','%{http_code}','-K','-']
    reply = IO.popen(cmd,'r+',err:'/dev/null') do |io|
      io.puts(%Q{url = "#{url}"})
      io.close_write
      io.read(limit+4)
    end
    return unless $?.success? && reply && reply.bytesize.between?(4,limit+3) && reply.end_with?('200')
    @download = reply.byteslice(0,reply.bytesize-3)
    checksum_bytes(@download)
  end

  def compare_source
    return unless @download && File.size(@path).between?(1,4*1024*1024)
    local = YAML.safe_load(File.read(@path),aliases:true)
    fresh = YAML.safe_load(@download,aliases:true)
    return unless [local,fresh].all? { |o| o.is_a?(Hash) && o['proxies'].is_a?(Array) }
    keys = %w[proxies proxy-groups rules dns]
    flags = keys.map { |key| [key,local[key].eql?(fresh[key])] }.to_h
    flags['group_changes'] = group_changes(local,fresh)
    names = %w[nameserver proxy-server-nameserver nameserver-policy enhanced-mode enable listen fallback default-nameserver]
    a,b=[local,fresh].map { |o| o.fetch('dns',{}) }
    flags['modes'] = [a,b].map { |h| %w[redir-host fake-ip].include?(h['enhanced-mode']) ? h['enhanced-mode'] : h.key?('enhanced-mode') ? 'other' : 'absent' }
    flags['dns_keys'] = names.select { |key| a[key]!=b[key] || a.key?(key)!=b.key?(key) }
    flags['custom_dns'] = a.reject { |k,_| names.include?(k) } != b.reject { |k,_| names.include?(k) }
    flags['other'] = local.reject { |k,_| keys.include?(k) }.eql?(fresh.reject { |k,_| keys.include?(k) })
    flags
  rescue StandardError
    nil
  end

  # Only report fixed policy labels, never member names.
  def group_changes(local, fresh)
    a,b = [local,fresh].map { |o| o.fetch('proxy-groups',[]) }
    names = %w[自动切换 YouTube PS5 家庭测速]
    return ['structure'] unless [a,b].all? { |gs| gs.map { |g| g['name'] }.uniq.size==gs.size }
    return ['other'] unless a.reject { |g| names.include?(g['name']) }==b.reject { |g| names.include?(g['name']) }
    a,b = [a,b].map { |gs| gs.sort_by { |g| g['name'] } }
    return ['structure'] unless a.map { |g| g['name'] }==b.map { |g| g['name'] }
    a.zip(b).map do |x,y|
      next if x==y
      name=x['name']
      next 'other' unless %w[自动切换 YouTube PS5 家庭测速].include?(name)
      next 'other' unless [x,y].all? { |g| %w[fallback url-test].include?(g['type']) }
      next 'settings' unless x.merge('proxies'=>[])==y.merge('proxies'=>[]) && %w[fallback url-test].include?(x['type'])
      next 'members' unless x.fetch('proxies').sort==y.fetch('proxies').sort
      name.dup
    end.compact
  end

  def subscription
    selected = nil
    others = 0
    @same = 0
    @empty = 0
    65.times do |i|
      key = "@config_subscribe[#{i}]"
      break unless get(key)
      return ['ambiguous', others] if i == 64
      name = get("#{key}.name").to_s
      name = 'config' if name.empty?
      enabled = !%w[0 no false off].include?(get("#{key}.enabled"))
      if name != @name
        if enabled
          if get("#{key}.address").to_s.empty?
            @empty += 1
          else
            others += 1
            @same += 1 if matches?(key)
          end
        end
        next
      end
      return ['ambiguous', others] if selected
      selected = if !matches?(key)
                   'different'
                 elsif ![nil, '', '0'].include?(get("#{key}.sub_convert")) ||
                       %w[keyword ex_keyword de_ex_keyword].any? { |k| !get("#{key}.#{k}").to_s.empty? }
                   'transformed'
                 else
                   enabled ? 'matching' : 'disabled'
                 end
      @key = key
    end
    [selected || 'missing', others]
  end

  def compatible?
    return false unless File.executable?(UPDATER) && File.file?(WATCHDOG)
    watch = File.read(WATCHDOG)
    update = File.read(UPDATER)
    OPTIONS.all? { |key| watch.include?("openclash.config.#{key}") } &&
      watch.include?(UPDATER) && watch.include?('sleep 60') &&
      update.include?('config_subscribe') && update.include?('config_foreach sub_info_get') &&
      update.include?('CONFIG_FILE') && update.include?('$2')
  end

  def running?
    Dir.glob('/proc/[0-9]*/cmdline').any? do |file|
      File.binread(file).split("\0").first(3).include?(WATCHDOG)
    rescue SystemCallError
      false
    end
  end

  # A global switch also refreshes unrelated records. On multi-subscription
  # routers use the native updater's single-file argument from BusyBox cron.
  def scoped_supported?
    script = File.binread(UPDATER)
    return false unless script.include?('config_foreach sub_info_get "config_subscribe" "$1"') &&
      script.match?(/if \[ -n "\$2" \] && \[ "\$2" != "\$CONFIG_FILE" \]; then\s+return/)
    system('pidof', 'crond', out: '/dev/null', err: '/dev/null') && Process.uid.zero?
  end

  def crontab
    text = IO.popen(['crontab', '-l'], &:read).b
    return '' if !$?.success? && !File.exist?('/etc/crontabs/root') && File.directory?('/etc/crontabs')
    raise unless $?.success? && text.bytesize <= 131_072 && !text.include?("\0")
    raise unless File.file?('/etc/crontabs/root') && File.binread('/etc/crontabs/root') == text
    text
  end

  def update_crontab(next_text)
    raise unless crontab == @table
    IO.popen(['crontab', '-'], 'w') { |io| io.write(next_text) }
    raise unless $?.success? && crontab == next_text
  end

  def cron_line(minute, trace = false)
    raise unless (0..59).include?(minute) && minute.is_a?(Integer)
    job = "/bin/sh #{ROOT}/refresh >/dev/null 2>&1"
    if trace
      job = "export PATH=/usr/sbin:/usr/bin:/sbin:/bin; logger -t viawisp-sync begin; #{job}; logger -t viawisp-sync rc=$?"
    end
    "#{minute} * * * * #{job}\n"
  end

  def entry(meta)
    cron_line(meta['minute'], meta['trace'])
  end

  def runner(meta)
    section = meta['record'] == 'missing' ? SECTION : @key
    raise unless section && @expected.match?(/\A[0-9a-f]{64}\z/)
    body = <<~SH
      #!/bin/sh
      set -eu
      [ "$(uci -q get openclash.config.enable)" = 1 ]
      [ "$(uci -q get openclash.config.config_path)" = '#{@path}' ]
      [ "$(uci -q get openclash.config.auto_update || echo 0)" = 0 ]
      [ "$(uci -q get openclash.config.servers_update || echo 0)" = 0 ]
      [ -z "$(uci -q changes openclash)" ]
      [ "$(uci -q get 'openclash.#{section}.name' || echo config)" = '#{@name}' ]
      [ "$(uci -q get 'openclash.#{section}.enabled' || echo 1)" = 1 ]
      [ "$(uci -q get 'openclash.#{section}.sub_convert' || echo 0)" = 0 ]
      [ "$(printf '%s' "$(uci -q get 'openclash.#{section}.address')" | sha256sum | cut -d ' ' -f 1)" = '#{@expected}' ]
      [ "$(sha256sum #{UPDATER} | cut -d ' ' -f 1)" = '#{checksum(UPDATER)}' ]
      exec #{UPDATER} '#{@path}'
    SH
    return body unless meta['align']
    raise unless meta['align'].match?(/\A[a-f0-9]{64}\z/)
    run = meta['settle'] ? "#{UPDATER} '#{@path}' || exit 20\nsleep 20" : "#{UPDATER} '#{@path}'"
    body.sub("exec #{UPDATER} '#{@path}'",run) + <<~SH
      [ "$(sha256sum #{ROOT}/align.rb | cut -d ' ' -f 1)" = '#{meta['align']}' ]
      exec ruby #{ROOT}/align.rb '#{@expected}' '#{@path}'
    SH
  end

  def scoped_issue
    stage = 'scoped_unsupported'
    return 'scoped_unsupported' unless scoped_supported?
    stage = 'invalid_crontab'
    @table = crontab
    lines = @table.lines.select { |line| line.include?(ROOT) }
    return 'occupied' if !@meta && !lines.empty?
    return unless @meta
    stage = 'drift'
    return 'drift' unless @values == @meta['before'] && lines == [entry(@meta)] &&
      File.read("#{ROOT}/refresh") == runner(@meta)
    return 'drift' if @meta['align'] && checksum("#{ROOT}/align.rb")!=@meta['align']
    @guard = check_guards
    nil
  rescue StandardError
    stage
  end

  # Exercise only the read-only conditions generated here. Never execute
  # contents read back from crontab or the router filesystem.
  def check_guards
    tests = runner(@meta).lines.select { |line| line.start_with?('[ ') }
    raise if tests.empty?
    IO.popen(['/bin/sh', '-s'], 'r+') do |io|
      tests.each_with_index { |line, i| io.puts("#{line.chomp} || exit #{i + 1}") }
      io.close_write
      io.read
    end
    $?.exitstatus
  end

  def refresh_stage
    path = '/tmp/openclash.log'
    return 'unknown' unless @meta && File.file?(path) && File.mtime(path) >= File.mtime("#{ROOT}/state")
    tail = File.binread(path, 131_072, [0, File.size(path) - 131_072].max)
    start = tail.rindex("Start Updating Config File【#{@name}】".b)
    return 'not_seen' unless start
    part = tail.byteslice(start..-1)
    return 'updated' if part.include?("Config File【#{@name}】Update Successful".b)
    return 'unchanged' if part.include?("Config File【#{@name}】No Change".b)
    return 'validation_failed' if part.include?('Config File Tested Faild') || part.include?('Format Validation Failed')
    return 'download_failed' if part.include?('Subscribed Failed') || part.include?('Download Failed')
    'started'
  rescue StandardError
    'unknown'
  end

  def timer_health
    return unless @scoped && @meta
    pids = IO.popen(['pidof', 'crond'], &:read).scan(/\d+/)
    dir = pids.any? do |pid|
      cwd = "/proc/#{pid}/cwd"
      File.identical?(cwd, '/etc/crontabs') || File.binread("/proc/#{pid}/cmdline").include?('/etc/crontabs')
    rescue SystemCallError
      false
    end
    service = '/etc/init.d/cron'
    checks = %w[enabled running].map do |verb|
      File.executable?(service) && system(service, verb, out: '/dev/null', err: '/dev/null')
    end
    {'tab_dir' => dir, 'pending' => File.exist?('/etc/crontabs/cron.update'),
     'service_enabled' => checks.first, 'service_running' => checks.last,
     'standard_spool' => File.identical?('/var/spool/cron/crontabs', '/etc/crontabs'),
     'owner' => File.stat('/etc/crontabs/root').uid.zero?,
     'running' => pids.length, 'clock' => Time.now.to_i,
     'since' => File.mtime("#{ROOT}/state").to_i}
  rescue StandardError
    nil
  end

  def timer_result
    return unless @scoped && @meta && @meta['trace']
    logs = IO.popen(['logread', '-e', 'viawisp-sync'], &:read)
    return unless $?.success?
    item = logs.b.scan(/viawisp-sync(?:\[\d+\])?: (begin|rc=\d{1,3})$/).last
    item && item.first
  rescue SystemCallError
    nil
  end

  def managed
    return unless File.exist?(ROOT) || File.symlink?(ROOT)
    raise if File.symlink?(ROOT) || !File.directory?(ROOT) || (File.stat(ROOT).mode & 0o077) != 0
    meta = YAML.safe_load(File.read("#{ROOT}/state", 2048))
    raise unless meta['path'] == @path && meta['before'].is_a?(Array) && meta['before'].size == 3 &&
                 meta['before'].all? { |v| v.nil? || v.match?(/\A[0-9]{1,6}\z/) } &&
                 %w[matching disabled missing].include?(meta['record']) &&
                 meta['backup'].match?(/\A[a-f0-9]{24}\z/)
    meta
  end

  def inspect_state
    @path = get('config.config_path').to_s
    @name = @path[%r{\A/etc/openclash/config/([[:alnum:]_.-]{1,96})\.yaml\z}, 1]
    return {'reason' => 'path'} unless @name && !File.symlink?(@path) && !File.symlink?(SETTINGS)
    return {'reason' => 'changed'} unless checksum(@path) == @source && get('config.enable') == '1'
    return {'reason' => 'pending'} unless read('changes', 'openclash') == '' &&
      !File.exist?('/tmp/lock/openclash_subs.lock')
    @values = OPTIONS.map { |k| get("config.#{k}") }
    record, others = subscription
    @meta = managed
    @scoped = @meta ? !!@meta['minute'] : others.positive?
    supported = compatible?
    live = running?
    reason = if !supported then 'unsupported'
             elsif !live then 'watchdog'
             elsif others.positive? && !@scoped then 'other_subscriptions'
             elsif !%w[matching disabled missing].include?(record) then record
             elsif record == 'missing' && get(SECTION) then 'occupied'
             elsif ![nil, '0'].include?(get('config.servers_update')) then 'retain_rules'
             elsif !@values.all? { |v| v.nil? || v.match?(/\A[0-9]{1,6}\z/) } then 'unsupported'
             elsif @meta && ((!@scoped && @values != ENABLED) || record != 'matching' ||
                   (@meta['record'] == 'missing' && !matches?(SECTION))) then 'drift'
             elsif !@meta && ![nil, '0'].include?(@values.first) then 'already_managed'
             elsif @scoped then scoped_issue
             end
    scheduled = @scoped && !!@meta && !reason
    {'reason' => reason, 'record' => record, 'others' => others, 'same_address' => @same,
     'guard' => @guard, 'refresh_stage' => refresh_stage,
     'timer_result' => timer_result, 'timer' => timer_health,
     'blank' => @empty, 'watchdog' => live, 'retain_rules' => get('config.servers_update') == '1',
     'scoped' => @scoped, 'minute' => (@meta && @meta['minute']), 'global' => @values.first == '1',
     'enabled' => scheduled || @values.first == '1', 'minutes' => scheduled ? 60 : (@values[2].to_i if @values[1] == '1'),
     'backup' => @meta && @meta['backup'], 'stamp' => checksum(SETTINGS)}
  end

  def batch(lines)
    # Feed values over stdin. UCI is never given an address on the command line.
    IO.popen(['uci', '-q', 'batch'], 'r+') do |io|
      io.puts(lines)
      io.close_write
      io.read
    end
    raise unless $?.success?
    raise unless read('commit', 'openclash')
  end

  def options(values)
    OPTIONS.zip(values).map do |key, value|
      value ? "set openclash.config.#{key}='#{value}'" : "delete openclash.config.#{key}"
    end
  end

  def enable(record, backup)
    Dir.mkdir(ROOT, 0o700)
    before = {'path' => @path, 'record' => record, 'before' => @values, 'backup' => backup}
    # Let the timer itself perform the first refresh, allowing a real check
    # without a second restart or a full hour's wait.
    before['minute'] = (Time.now.to_i / 60 + 2) % 60 if @scoped
    before['trace'] = true if @scoped
    File.open("#{ROOT}/state", 'wx', 0o600) { |f| f.write(YAML.dump(before)) }
    File.open("#{ROOT}/previous.yaml", 'wx', 0o600) { |f| f.write(File.binread(@path)) }
    raise unless checksum("#{ROOT}/previous.yaml") == @source
    changes = @scoped ? [] : options(ENABLED)
    if record == 'missing'
      raise unless @address.match?(%r{\Ahttps://[a-zA-Z0-9.-]+(?::\d+)?/subscriptions/[a-zA-Z0-9_-]{43}\.yaml\z})
      changes += ["set openclash.#{SECTION}=config_subscribe",
                  "set openclash.#{SECTION}.name='#{@name}'",
                  "set openclash.#{SECTION}.address='#{@address}'",
                  "set openclash.#{SECTION}.enabled='1'", "set openclash.#{SECTION}.sub_convert='0'"]
    elsif record == 'disabled'
      changes << "set openclash.#{@key}.enabled='1'"
    end
    if @scoped
      File.open("#{ROOT}/refresh", 'wx', 0o600) { |f| f.write(runner(before)) }
    end
    batch(changes) unless changes.empty?
    if @scoped
      separator = @table.empty? || @table.end_with?("\n") ? '' : "\n"
      update_crontab(@table + separator + entry(before))
    end
    state = inspect_state
    return state.merge('reason' => 'unverified') unless !state['reason'] && state['backup'] == backup
    return state if @scoped
    # Native scoped refresh runs the same validation and restart path as LuCI.
    refreshed = system(UPDATER, @path, in: '/dev/null', out: '/dev/null', err: '/dev/null')
    state.merge('reason' => (refreshed ? nil : 'refresh_failed'))
  end

  def reschedule
    raise unless @scoped && @meta && @guard == 0
    updated = @meta.merge('minute' => (Time.now.to_i / 60 + 2) % 60, 'trace' => true)
    previous = entry(@meta)
    File.open("#{ROOT}/next", 'wx', 0o600) { |f| f.write(YAML.dump(updated)) }
    update_crontab(@table.lines.map { |line| line == previous ? entry(updated) : line }.join)
    File.rename("#{ROOT}/next", "#{ROOT}/state")
    inspect_state
  end

  def restore
    before = @meta.fetch('before')
    changes = @scoped ? [] : options(before)
    case @meta.fetch('record')
    when 'missing' then changes << "delete openclash.#{SECTION}"
    when 'disabled' then changes << "set openclash.#{@key}.enabled='0'"
    end
    if @scoped
      update_crontab(@table.lines.reject { |line| line == entry(@meta) }.join)
    end
    batch(changes) unless changes.empty?
    raise unless OPTIONS.map { |k| get("config.#{k}") } == before && subscription.first == @meta['record']
    File.unlink("#{ROOT}/previous.yaml", "#{ROOT}/state")
    File.unlink("#{ROOT}/align.rb") if @meta['align']
    File.unlink("#{ROOT}/refresh") if @scoped
    Dir.rmdir(ROOT)
    inspect_state
  end

  # Only an omitted OpenClash DNS mode may differ. Keep the generated
  # runtime and the signed source separate. Never reload the core here.
  def mode_gap?
    flags = compare_source
    flags && flags.values_at('proxies','proxy-groups','rules','other').all? &&
      flags['modes']==%w[absent redir-host] && flags['dns_keys']==['enhanced-mode'] && !flags['custom_dns']
  end

  # An out-of-date automatic ranking may only stage the timer helper.
  # Never use this condition to rewrite the source or reload OpenClash.
  def timer_only_gap?
    f=compare_source
    f && f.values_at('proxies','rules','other').all? && !f['proxy-groups'] &&
      f['modes']==%w[absent redir-host] && f['dns_keys']==['enhanced-mode'] && !f['custom_dns'] &&
      !f['group_changes'].empty? && (f['group_changes']-%w[settings 自动切换 家庭测速 YouTube PS5]).empty?
  end

  def replace_checked(file, previous, data)
    st = File.lstat(file)
    raise unless st.file? && st.nlink==1 && st.uid==Process.uid
    tmp = "#{file}.vw.#{$$}"
    made = false
    File.open(tmp,'wx',0o600) do |f|
      made = true
      f.write(data)
      f.chown(st.uid,st.gid)
      f.chmod(st.mode & 0o777)
    end
    raise unless File.lstat(file).ino==st.ino && checksum(file)==previous
    File.rename(tmp,file)
  ensure
    File.unlink(tmp) if made && File.exist?(tmp)
  end

  def run_installed(value)
    system('ruby',"#{ROOT}/align.rb",@expected,@path,@source,value,
           in: '/dev/null', out: '/dev/null', err: '/dev/null')
  end

  def align_source(state, pin, helper=nil, required=nil, timer_only=false)
    raise unless !state['reason'] && @scoped && @guard==0 && @meta && state['record']=='matching' && state['enabled']
    value = @download ? checksum_bytes(@download) : download_digest
    raise unless value && (!pin || value==pin) && (!required || value==required)
    return state if value==@source
    if timer_only
      raise unless pin && helper && @meta['align'] && timer_only_gap?
    else
      raise unless mode_gap?
    end
    raise unless inspect_state['reason'].nil? && @guard==0 && @scoped && @meta
    old = File.binread(@path)
    raise unless checksum_bytes(old)==@source
    installing = pin && @meta['align']!=checksum_bytes(helper)
    if installing
      raise unless helper && pin && helper.bytesize.between?(1000,131072)
      original = File.binread("#{ROOT}/state")
      script = File.binread("#{ROOT}/refresh")
      prior = File.binread("#{ROOT}/align.rb") if @meta['align']
      extra = @meta.merge('align'=>checksum_bytes(helper),'settle'=>true)
      updated = YAML.dump(extra)
      next_script = runner(extra)
    end
    if pin
      id = File.binread('/dev/urandom',12).unpack('H*').first
      dir = "#{ROOT}.align-#{id}"
      Dir.mkdir(dir,0o700)
      %w[state refresh].each { |key| File.binwrite("#{dir}/#{key}",File.binread("#{ROOT}/#{key}")) }
      File.binwrite("#{dir}/align.rb",prior) if prior
      File.binwrite("#{dir}/source.yaml",old)
      raise unless checksum("#{dir}/source.yaml")==@source
    end
    begin
      if installing
        if prior
          replace_checked("#{ROOT}/align.rb",@meta['align'],helper)
        else
          File.open("#{ROOT}/align.rb",'wx',0o600) { |f| f.write(helper) }
        end
        created = true
        replace_checked("#{ROOT}/state",checksum_bytes(original),updated)
        replace_checked("#{ROOT}/refresh",checksum_bytes(script),next_script)
      end
      raise if File.exist?('/tmp/lock/openclash_subs.lock') || get('config.config_path')!=@path
      if timer_only
        raise unless checksum(@path)==@source && checksum("#{ROOT}/align.rb")==checksum_bytes(helper)
        raise unless system('ruby','-c',"#{ROOT}/align.rb",out:'/dev/null',err:'/dev/null')
      elsif pin
        raise unless checksum("#{ROOT}/align.rb")==checksum_bytes(helper) && run_installed(value)
      else
        replace_checked(@path,@source,@download)
      end
      @source = value unless timer_only
      after = inspect_state
      raise unless !after['reason'] && @guard==0 && after['record']=='matching' && @meta['align']
      after.merge('alignment_backup'=>id)
    rescue StandardError
      replace_checked(@path,value,old) if !timer_only && checksum(@path)==value
      if created
        replace_checked("#{ROOT}/refresh",checksum_bytes(next_script),script) if File.binread("#{ROOT}/refresh")==next_script
        replace_checked("#{ROOT}/state",checksum_bytes(updated),original) if File.binread("#{ROOT}/state")==updated
        if prior
          replace_checked("#{ROOT}/align.rb",checksum_bytes(helper),prior)
        elsif File.binread("#{ROOT}/align.rb")==helper
          File.unlink("#{ROOT}/align.rb")
        end
      end
      {'reason'=>'unverified','alignment_backup'=>id}
    end
  end

  def perform(action, expected, stamp, backup, helper=nil)
    @expected = expected
    state = inspect_state
    return state if action == 'plan' || state['reason']
    if action == 'verify_download'
      return {'reason'=>'unverified'} unless state['record']=='matching'
      value = download_digest
      return {'reason'=>'changed'} unless matches?(@key)
      return {'reason'=>'download_failed'} unless value
      return state.merge('download_digest'=>value,'same_sections'=>compare_source,'utc_offset'=>Time.now.utc_offset)
    end
    return {'reason' => 'changed'} unless state['stamp'] == stamp && backup.match?(/\A[a-f0-9]{24}\z/)
    if %w[align align_timer].include?(action) && @meta && @meta['backup']==backup && @address.match?(/\A[a-f0-9]{64}\z/)
      return align_source(state,@address,helper,nil,action=='align_timer')
    end
    return enable(state['record'], backup) if action == 'sync' && !@meta
    return reschedule if action == 'reschedule' && @meta && @meta['backup'] == backup
    if action == 'refresh' && @scoped && @meta && @meta['backup'] == backup && @guard == 0
      ok = system('/bin/sh', "#{ROOT}/refresh", in: '/dev/null', out: '/dev/null', err: '/dev/null')
      return state.merge('reason' => (ok ? nil : 'refresh_failed'), 'refresh_stage' => refresh_stage)
    end
    return restore if action == 'unsync' && @meta && @meta['backup'] == backup
    {'reason' => 'changed'}
  end
end

if $PROGRAM_NAME == '-'
  begin
    action, source, expected, stamp, backup, address = 6.times.map { DATA.gets&.chomp }
    puts YAML.dump(OpenClashSync.new(source, address).perform(action, expected, stamp, backup, DATA.read))
  rescue StandardError
    puts YAML.dump('reason' => 'unverified')
  end
end

if $PROGRAM_NAME == "#{OpenClashSync::ROOT}/align.rb"
  begin
    expected, path, original, required = ARGV
    raise unless expected.match?(/\A[a-f0-9]{64}\z/) && path.match?(%r{\A/etc/openclash/config/[[:alnum:]_.-]{1,96}\.yaml\z})
    attempts = original ? 1 : 4
    attempts.times do |i|
      sleep 12 if i>0
      s = OpenClashSync.new(nil,nil)
      raise unless s.get('config.config_path')==path && !File.symlink?(path)
      digest = s.checksum(path)
      raise if original && original!=digest
      s = OpenClashSync.new(digest,nil)
      state = s.perform('plan',expected,nil,nil)
      if state['reason']
        next if %w[pending watchdog].include?(state['reason'])
        exit 22
      end
      # Only retry a failed read. A failed write or conflicting file stops the job.
      next unless s.download_digest
      result = s.align_source(state,nil,nil,required)
      exit(result['reason'] ? 24 : 0)
    end
    exit 23
  rescue StandardError
    exit 25
  end
end
