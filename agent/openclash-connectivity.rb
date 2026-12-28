# frozen_string_literal: true
# Run only by the local Viawisp MCP adapter via stdin. Do not log config data.
module ViawispNetwork
  INSERT = "# Viawisp network v1\nruby /etc/viawisp-network/overlay.rb \"$1\" >/dev/null 2>&1 || :\n"
  def self.patch(hook)
    raise if hook.include?(INSERT) || hook.include?(ROOT)
    lines = hook.lines
    i = lines.rindex { |line| line.strip=='exit 0' }
    raise unless i && lines[i].start_with?('exit 0')
    lines.insert(i,INSERT).join
  end

  def self.sha(bytes)
    value = IO.popen(['sha256sum'],'r+') do |io|
      io.write(bytes)
      io.close_write
      io.read(128)
    end
    raise unless $?.success? && value.match?(/\A[a-f0-9]{64} /)
    value[0,64]
  end

  def self.save(file, bytes)
    File.open("#{ROOT}/#{file}",'wx',0o600) { |f| f.write(bytes) }
  end

  def self.controller_reload(config, path)
    port = config['external-controller'].to_s[/:(\d{1,5})\z/,1].to_i
    secret = config['secret'].to_s
    return false unless port.between?(1,65535) && !secret.match?(/[[:cntrl:]]/)
    cmd = ['curl','-q','--noproxy','*','--max-time','25','-s','-o','/dev/null','-w','%{http_code}',
           '-H','@-','-H','Content-Type: application/json','-X','PUT','-d','{"path":"'+path+'"}',
           "http://127.0.0.1:#{port}/configs?force=true"]
    code = IO.popen(cmd,'r+') do |io|
      io.puts("Authorization: Bearer #{secret}") unless secret.empty?
      io.close_write
      io.read(4)
    end
    $?.success? && %w[200 204].include?(code)
  end

  def self.live?(config, host, enabled)
    group = ViawispOverlay::GROUP
    current = OpenClash.controller(config,'proxies')['proxies']
    rules = OpenClash.controller(config,'rules')['rules']
    return false unless current && rules && current['Final']
    present = rules.any? { |r| r['proxy']==group }
    return !current.key?(group) && !present unless enabled
    rules.first.values_at('payload','proxy')==[host,group] &&
      current.dig(group,'all')==%w[DIRECT Final] && current.dig(group,'now')=='DIRECT'
  end

  def self.normal_https(host)
    code = IO.popen(['curl','-q','--noproxy','*','--proto','=https','--connect-timeout','5','--max-time','8',
                     '-s','-o','/dev/null','-w','%{http_code}',"https://#{host}/.well-known/viawisp"], &:read)
    $?.success? && code=='200'
  end

  def self.apply(action, host, owner, stamp, overlay, source_pin = '-')
    remove = action.end_with?('restore')
    write = action.start_with?('apply_')
    return {'error'=>'input'} unless %w[plan_enable plan_restore apply_enable apply_restore].include?(action) &&
      /\A[a-z0-9][a-z0-9.-]+\.[a-z]{2,63}\z/.match?(host)
    source = OpenClash.uci('config_path')
    name = source[%r{\A/etc/openclash/config/([[:alnum:]_.-]{1,96}\.yaml)\z},1]
    return {'error'=>'profile'} unless name && !File.symlink?(source) && File.read('/etc/viawisp-collector/owner',256).strip==owner
    return {'error'=>'changed'} unless source_pin=='-' || OpenClash.source_digest(source)==source_pin
    path = "#{CORE}/#{name}"
    pid = OpenClash.active_pid(path)
    return {'error'=>'busy'} unless pid && !File.exist?('/tmp/lock/openclash_subs.lock') &&
      IO.popen(['uci','-q','changes','openclash'], &:read).empty? && $?.success?
    return {'error'=>'profile'} unless [HOOK,path].all? { |p| File.lstat(p).file? && File.stat(p).nlink==1 }
    config = OpenClash.load_yaml(path)
    info = facts(config,pid)
    return {'error'=>'unsupported'} unless info.values_at('root','hook','temp','ends_exit','core_path','core_standard').all? &&
      info['exit_lines']==1 && File.size(HOOK)<65536 && OpenClash.controller(config,'configs')['mode']=='rule'
    support = info['overwrite']
    return {'error'=>'unsupported'} unless remove ||
      (support['argument']==1 && support['executable'] && support['layout']!='unknown')
    hook = File.binread(HOOK)
    raw = File.read(path)
    repair = false
    return {'error'=>'changed'} if File.symlink?(ROOT)
    if File.exist?(ROOT)
      return {'error'=>'changed'} unless File.directory?(ROOT) && File.stat(ROOT).uid.zero? && File.stat(ROOT).mode & 0o077 == 0
      previous = File.binread("#{ROOT}/state",4096)
      helper = File.binread("#{ROOT}/overlay.rb")
      state = YAML.safe_load(previous)
      saved = File.binread("#{ROOT}/before.sh")
      return {'error'=>'changed'} unless state.values_at('name','host','owner')==[name,host,owner] &&
        patch(saved)==hook && sha(helper)==state['helper']
      if remove || support['overlay']!='missing'
        candidate = ViawispOverlay.render(raw,state,true)
        return {'status'=>'current','backup'=>state['backup'],'direct'=>live?(config,host,true)} unless remove
        next_hook = saved
      else
        # A native refresh can replace the generated YAML while leaving the
        # owned hook intact. Reject partial overlays and custom DNS settings.
        return {'error'=>'changed'} unless live?(config,host,false)
        candidate = ViawispOverlay.render(raw,state)
        repair = true
        next_hook = hook
      end
    else
      return {'status'=>'absent'} if remove && !info['managed']
      return {'error'=>'changed'} if info['managed'] || remove
    end
    if !remove
      return {'error'=>'changed'} if source_pin!='-' && !repair
      system_proxy = repair && ViawispOverlay.google_system?(config['dns'])
      return {'error'=>'policy'} if (info['proxy_count']>0 && !system_proxy) || info['direct_count']>0 || !info['bypass']
      # Probe only previously installed resolvers when the Google profile uses system.
      probe = system_proxy ? config.merge('dns'=>config['dns'].merge('nameserver'=>state.fetch('resolvers'))) : config
      test = check(probe,host,pid)
      good = Array(test['rows']).select { |row| row['node'] && row['direct'] && !row['tcp'] }
      return {'error'=>'dns'} unless good.size>=2
      pool = probe.dig('dns','nameserver').map(&:to_s).select { |v| public_v4?(v) }.uniq
      verified = good.map { |row| pool.fetch(row['index']-1) }
      selected = repair ? state.fetch('resolvers') : verified.take(2)
      return {'error'=>'dns'} unless (selected - verified).empty?
      state = (state || {}).merge('name'=>name,'host'=>host,'owner'=>owner,'resolvers'=>selected,'hosts'=>test['hosts'],
               'helper'=>sha(overlay),'system_proxy'=>!!system_proxy,'had_policy'=>config['dns'].key?('nameserver-policy'),
               'had_proxy'=>config['dns'].key?('proxy-server-nameserver'))
      next_hook ||= patch(hook)
      candidate ||= ViawispOverlay.render(raw,state)
    end
    revision = sha([action.split('_').last,source,OpenClash.source_digest(source),sha(raw),sha(hook),sha(overlay),
                    repair,previous,support['layout'],YAML.dump(state)].join("\0"))
    summary = {'status'=>'ready','revision'=>revision,'hosts'=>state['hosts'],
               'resolvers'=>state['resolvers'].map { |ns| kind(ns).dup }}
    summary['repair'] = true if repair
    summary['backup'] = state['backup'] if remove
    return summary unless write
    return {'error'=>'changed'} unless stamp==revision && File.binread(HOOK)==hook && File.read(path)==raw &&
      OpenClash.uci('config_path')==source && OpenClash.active_pid(path)==pid && !File.exist?('/tmp/lock/openclash_subs.lock')
    return {'error'=>'changed'} unless source_pin=='-' || OpenClash.source_digest(source)==source_pin
    if repair
      return {'error'=>'changed'} unless File.binread("#{ROOT}/state")==previous && File.binread("#{ROOT}/overlay.rb")==helper
      backup = File.binread('/dev/urandom',12).unpack('H*').first
      Dir.mkdir("#{ROOT}/repair-#{backup}",0o700)
      save("repair-#{backup}/before.yaml",raw)
      save("repair-#{backup}/before.sh",hook)
      save("repair-#{backup}/state",previous)
      save("repair-#{backup}/overlay.rb",helper)
    elsif !remove
      Dir.mkdir(ROOT,0o700)
      state['backup'] = File.binread('/dev/urandom',12).unpack('H*').first
      save('before.sh',hook)
      save('before.yaml',raw)
      save('overlay.rb',overlay)
      save('state',YAML.dump(state))
    end
    backup ||= state['backup']
    begin
      if repair
        ViawispOverlay.atomic("#{ROOT}/overlay.rb",overlay)
        ViawispOverlay.atomic("#{ROOT}/state",YAML.dump(state))
      else
        ViawispOverlay.atomic(HOOK,next_hook)
      end
      ViawispOverlay.atomic(path,candidate)
      raise unless controller_reload(config,path)
      ok = 3.times.any? do
        sleep 2
        live?(config,host,!remove) && (remove || normal_https(host))
      end
      raise unless ok && File.binread(HOOK)==next_hook && File.read(path)==candidate
      File.rename(ROOT,"#{ROOT}.#{backup}") if remove
      {'status'=>remove ? 'restored' : 'installed','backup'=>backup,'direct'=>!remove}
    rescue StandardError
      begin
        raise unless [hook,next_hook].include?(File.binread(HOOK)) && [raw,candidate].include?(File.read(path))
        if repair
          raise unless [helper,overlay].include?(File.binread("#{ROOT}/overlay.rb")) &&
            [previous,YAML.dump(state)].include?(File.binread("#{ROOT}/state"))
          ViawispOverlay.atomic("#{ROOT}/overlay.rb",helper)
          ViawispOverlay.atomic("#{ROOT}/state",previous)
        else
          ViawispOverlay.atomic(HOOK,hook)
        end
        ViawispOverlay.atomic(path,raw)
        raise unless controller_reload(config,path) && live?(config,host,remove)
        File.rename(ROOT,"#{ROOT}.#{backup}") unless remove || repair
        {'error'=>'rolled_back','backup'=>backup}
      rescue StandardError
        {'error'=>'unverified','backup'=>backup}
      end
    end
  rescue StandardError
    {'error'=>write ? 'unverified' : 'incompatible'}
  end
end
