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
    checksum_bytes(reply.byteslice(0,reply.bytesize-3))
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
    <<~SH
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
    File.unlink("#{ROOT}/refresh") if @scoped
    Dir.rmdir(ROOT)
    inspect_state
  end

  def perform(action, expected, stamp, backup)
    @expected = expected
    state = inspect_state
    return state if action == 'plan' || state['reason']
    if action == 'verify_download'
      return {'reason'=>'unverified'} unless state['record']=='matching'
      value = download_digest
      return {'reason'=>'unverified'} unless value
      return state.merge('download_digest'=>value)
    end
    return {'reason' => 'changed'} unless state['stamp'] == stamp && backup.match?(/\A[a-f0-9]{24}\z/)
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
    action, source, expected, stamp, backup, address = DATA.read.lines.map(&:chomp)
    puts YAML.dump(OpenClashSync.new(source, address).perform(action, expected, stamp, backup))
  rescue StandardError
    puts YAML.dump('reason' => 'unverified')
  end
end
