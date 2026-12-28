# frozen_string_literal: true
require 'yaml'

module ViawispNetwork
  module_function
  HOOK = '/etc/openclash/custom/openclash_custom_overwrite.sh'
  INIT = '/etc/init.d/openclash'
  ROOT = '/etc/viawisp-network'
  CORE = '/etc/openclash'
  def tools
    %w[curl nslookup dig timeout su runuser setpriv busybox sha256sum].select do |cmd|
      ENV.fetch('PATH', '').split(':').any? { |dir| File.executable?(File.join(dir, cmd)) }
    end
  end

  def kind(entry)
    value = entry.to_s
    return value if %w[system 223.5.5.5 223.6.6.6 119.29.29.29 180.76.76.76 114.114.114.114 1.1.1.1 8.8.8.8].include?(value)
    return 'local' if /\A(127\.|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.match?(value)
    return 'ipv4' if /\A[0-9.]+(:\d+)?\z/.match?(value)
    %w[https tls tcp udp dhcp quic].find { |p| value.start_with?(p+'://') } || 'other'
  end

  # Describe the native overwrite interface without returning script text or
  # config names. A managed hook alone does not prove the core loaded it.
  def hook_info(init, hook, config)
    lines = init.lines.map(&:strip).reject { |s| s.empty? || s.start_with?('#') }
    call = lines.find { |line| line.start_with?(HOOK + ' ') }
    args = call.to_s.split.drop(1).reject { |w| w.match?(%r{\A[12]?>&?(?:/dev/null|[12])\z}) }
    argument = args.index { |word| word.delete('"{}') == '$TMP_CONFIG_FILE' }
    assignment = lines.find { |s| s.match?(%r{\bTMP_CONFIG_FILE=["']?/tmp/}) }.to_s
    layout = if assignment.match?(%r{TMP_CONFIG_FILE=["']?/tmp/yaml_config_tmp_}) &&
                assignment.include?('openclash.config.config_path') && assignment.include?('$5')
               'prefixed'
             elsif assignment.match?(%r{/tmp/\$\{?CONFIG_NAME\}?["']?\z})
               'basename'
             else
               'unknown'
             end
    managed = hook.include?('# Viawisp network v1')
    present = Array(config['proxy-groups']).any? { |g| g['name']=='Viawisp service' }
    {'argument'=>argument ? argument+1 : 0, 'executable'=>File.executable?(HOOK),
     'layout'=>layout,
     'overlay'=>!managed ? 'unmanaged' : present ? 'present' : 'missing'}
  end

  def facts(config, pid)
    dns = config.fetch('dns', {})
    hook = File.file?(HOOK) && !File.symlink?(HOOK) ? File.binread(HOOK, 65536) : ''
    init = File.binread(INIT)
    call = init.lines.find { |l| l.strip.start_with?(HOOK + ' ') }
    uid = File.read("/proc/#{pid}/status")[/^Uid:\s+(\d+)/, 1]
    socket = begin
      require 'socket'
      true
    rescue LoadError
      false
    end
    {'tools' => tools, 'socket' => socket, 'uid' => uid.to_i, 'root' => Process.uid.zero?,
     'hook' => hook.start_with?('#!/') && !call.nil?, 'temp' => !!(call && call.include?('TMP_CONFIG_FILE')),
     'ends_exit' => hook.lines.reject { |line| line.strip.empty? || line.strip.start_with?('#') }.last.to_s.strip == 'exit 0',
     'bypass' => !!(init =~ /(?:uid-owner|skuid)\s+65534/),
     'exit_lines' => hook.lines.count { |line| line.strip.start_with?('exit ') },
     'core_path' => !!(init =~ %r{TMP_CONFIG_FILE=["']?/tmp/}),
     'active_lines' => hook.lines.count { |line| !line.strip.empty? && !line.strip.start_with?('#') },
     'exists' => File.exist?(ROOT), 'managed' => hook.include?('# Viawisp network v1'),
     'overwrite' => hook_info(init, hook, config),
     'nameservers' => Array(dns['nameserver']).map { |n| kind(n).dup },
     'proxy_resolvers' => Array(dns['proxy-server-nameserver']).map { |n| kind(n).dup },
     'fallback' => Array(dns['fallback']).map { |n| kind(n).dup },
     'policy_count' => (dns['nameserver-policy'] || {}).size,
     'direct_count' => Array(dns['direct-nameserver']).size,
     'proxy_count' => Array(dns['proxy-server-nameserver']).size,
     'dns_enabled' => !!dns['enable'], 'filter' => (dns['fake-ip-filter-mode'] || 'blacklist').to_s,
     'core_standard' => File.readlink("/proc/#{pid}/exe").start_with?('/etc/openclash/', '/tmp/etc/openclash/')}
  end
end

module ViawispNetwork
  # Test only the active profile's DNS upstreams and host names. Use the
  # same unprivileged uid as the core, without changing routing or DNS.
  def self.public_v4?(text)
    return false unless /\A(?:\d{1,3}\.){3}\d{1,3}\z/.match?(text)
    a,b,c,d = text.split('.').map(&:to_i)
    return false if [a,b,c,d].max > 255 || [a,b,c,d].join('.') != text
    !([0,10,127].include?(a) || a >= 224 || (a==100 && b.between?(64,127)) ||
      (a==169 && b==254) || (a==172 && b.between?(16,31)) || (a==192 && [0,168].include?(b)) ||
      (a==198 && [18,19,51].include?(b)) || (a==203 && b==0 && c==113))
  end

  def self.unprivileged(*cmd)
    data = IO.popen(cmd, 'r', uid: 65534, gid: 65534, err: '/dev/null') { |io| io.read(16384) }
    $?.success? ? data.to_s.strip : ''
  end

  def self.address(name, upstream, tcp)
    return unless /\A[a-z0-9][a-z0-9.-]{0,251}\.[a-z]{2,63}\z/i.match?(name) && public_v4?(upstream)
    args = ['dig', '@'+upstream, name+'.', 'A', '+short', '+time=2', '+tries=1', '+noall', '+answer']
    args << '+tcp' if tcp
    unprivileged(*args).lines.map { |l| l.split.last }.compact.find { |ip| public_v4?(ip) }
  end

  def self.https(host, ip)
    return false unless public_v4?(ip)
    unprivileged('curl', '-q', '--noproxy', '*', '--proto', '=https', '--resolve', "#{host}:443:#{ip}",
                 '--connect-timeout', '5', '--max-time', '8', '-s', '-o', '/dev/null', '-w', '%{http_code}',
                 "https://#{host}/.well-known/viawisp") == '200'
  end

  def self.check(config, host, pid)
    info = facts(config, pid)
    return {'reason'=>'uid'} unless info['uid']==65534 && unprivileged('id','-u')=='65534'
    upstreams = Array(config.dig('dns','nameserver')).map(&:to_s).select { |v| public_v4?(v) }.uniq.first(4)
    if upstreams.empty? && info.dig('overwrite','overlay')=='present'
      upstreams = Array(config.dig('dns','proxy-server-nameserver')).map(&:to_s).select { |v| public_v4?(v) }.uniq.first(4)
    end
    names = config.fetch('proxies', []).map { |n| n['server'].to_s.downcase }.reject { |s| public_v4?(s) }.uniq
    return {'reason'=>'scope'} if names.empty? || names.size>16 || upstreams.empty?
    rows = []
    [false,true].each do |tcp|
      upstreams.each_with_index do |ns,i|
        ip = address(host,ns,tcp)
        resolved = names.take_while { |n| address(n,ns,tcp) }.size
        node = resolved == names.size
        ok = false
        if ip
          ok = https(host,ip)
        end
        rows << {'index'=>i+1,'tcp'=>tcp,'service'=>!!ip,'resolved'=>resolved,'node'=>!!node,'direct'=>ok}
      end
      break if rows.count { |r| r['node'] && r['direct'] } >= 2
    end
    {'rows'=>rows,'hosts'=>names.size,'uid'=>true}
  rescue StandardError => e
    {'reason'=>%w[ArgumentError TypeError Errno::ENOENT Errno::EPERM].include?(e.class.name) ? e.class.name : 'failed'}
  end
end
