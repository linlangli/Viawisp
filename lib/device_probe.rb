# frozen_string_literal: true

require 'securerandom'
require 'cgi'
require 'rbconfig'

module DeviceProbe
  def device_network(device, label)
    return identifier(label) if label
    if RUBY_PLATFORM.include?('darwin')
      route = Open3.capture2('/sbin/route', '-n', 'get', 'default').first
      gateway = route[/gateway:\s+([\d.]+)/, 1]
      interface = route[/interface:\s+(\S+)/, 1]
      neighbor = Open3.capture2('/usr/sbin/arp', '-n', gateway).first if gateway
    else
      route = Open3.capture2('ip', '-4', 'route', 'show', 'default').first.lines.first.to_s
      gateway = route[/via\s+([\d.]+)/, 1]
      interface = route[/dev\s+(\S+)/, 1]
      neighbor = Open3.capture2('ip', 'neigh', 'show', gateway, 'dev', interface).first if gateway && interface
    end
    mac = neighbor.to_s[/\b(?:[0-9a-f]{1,2}:){5}[0-9a-f]{1,2}\b/i]
    raise '无法识别网关，请指定 network 网络代号。' unless mac && interface
    Digest::SHA256.hexdigest([device, interface, mac].join('|'))[0, 20]
  rescue Errno::ENOENT
    raise '需要系统网络工具或指定 network 网络代号。'
  end

  def probe_timer(path, minutes)
    key = Digest::SHA256.hexdigest(path)[0, 20]
    label = "io.viawisp.probe.#{key}"
    argv = [RbConfig.ruby, File.expand_path('../bin/viawisp.rb', __dir__), 'subscription', 'device', '--file', path]
    if RUBY_PLATFORM.include?('darwin')
      plist = File.expand_path("~/Library/LaunchAgents/#{label}.plist")
      domain = "gui/#{Process.uid}"
      if File.file?(plist)
        if system('/bin/launchctl', 'print', "#{domain}/#{label}", out: File::NULL, err: File::NULL)
          raise '停止探测失败' unless system('/bin/launchctl', 'bootout', "#{domain}/#{label}")
        end
        File.unlink(plist)
      end
      return unless minutes
      args = argv.map { |arg| "<string>#{CGI.escapeHTML(arg)}</string>" }.join
      write_private(plist, <<~XML)
        <?xml version="1.0" encoding="UTF-8"?>
        <plist version="1.0"><dict>
        <key>Label</key><string>#{label}</string>
        <key>ProgramArguments</key><array>#{args}</array>
        <key>StartInterval</key><integer>#{minutes * 60}</integer>
        <key>RunAtLoad</key><true/>
        </dict></plist>
      XML
      raise '加载 launchd 探测任务失败' unless system('/bin/launchctl', 'bootstrap', domain, plist)
    else
      unit = File.join(ENV.fetch('XDG_CONFIG_HOME', File.expand_path('~/.config')), 'systemd/user', label)
      ctl = lambda do |*args|
        raise '请确认 systemd 用户服务可用' unless system('systemctl', '--user', *args, out: File::NULL)
      end
      if File.file?(unit + '.timer')
        ctl.call('disable', '--now', label + '.timer')
        ctl.call('stop', label + '.service')
        %w[.timer .service].each { |ext| File.unlink(unit + ext) if File.file?(unit + ext) }
        ctl.call('daemon-reload')
      end
      return unless minutes
      command = argv.map { |arg| arg.dump.gsub('%', '%%').gsub('$', '$$') }.join(' ')
      write_private(unit + '.service', "[Service]\nType=oneshot\nTimeoutStartSec=30min\nExecStart=#{command}\n")
      write_private(unit + '.timer', "[Timer]\nOnActiveSec=5s\nOnUnitActiveSec=#{minutes}min\n[Install]\nWantedBy=timers.target\n")
      ctl.call('daemon-reload')
      ctl.call('enable', '--now', label + '.timer')
    end
  end

  def device_id(origin)
    dir = File.join(STATE, 'device-probes', Digest::SHA256.hexdigest(origin))
    FileUtils.mkdir_p(dir, mode: 0700)
    key = File.join(dir, 'device')
    File.open(key, File::RDWR | File::CREAT, 0600) do |f|
      f.flock(File::LOCK_EX)
      f.write(SecureRandom.hex(16)) if f.size.zero?
    end
    identifier(File.read(key))
  end

  def verify_device_context(origin, device, network, label)
    raise '测速期间网络变化，请重试' if network && network != device_network(device, label)
    raise '服务地址已改变' unless publishing_origin(access_settings.fetch('url')).to_s == origin
  end

  def upload_sample(id, body, index, sample)
    report = {digest: Digest::SHA256.hexdigest(body), index: index,
              measured_at: Time.iso8601(sample.fetch('measured_at')).to_i}
    if sample['network']
      report[:network] = sample['network'].slice('samples_ms', 'secondary_ms')
    end
    %w[download youtube].each do |kind|
      values = sample[kind]
      next unless values
      fields = kind == 'download' ? %w[bytes complete first_byte_ms total_ms mbps] :
        %w[startup_ms sample_ms played_ms resolution stalls buffering_ms buffering_percent
           min_buffer_ms frames dropped_frames dropped_percent]
      report[kind] = values['error'] ? {error: 'failed'} : values.slice(*fields)
    end
    v2('PUT', "subscriptions/#{id}/devices/#{sample.fetch('device')}/#{sample.fetch('network_id')}/metrics", report)
  end

  def device_action(data)
    id = identifier(data.fetch('id'))
    action = data.fetch('action')
    raise '请先确认测速和上传或停用任务' if %w[enable disable run].include?(action) && data['confirm'] != true
    raise '请指定设备和网络代号' if %w[ranking metrics].include?(action) && (!data['device'] || !data['network'])
    origin = publishing_origin(access_settings.fetch('url')).to_s
    raise '服务地址已改变，请重新设置探测' if data['origin'] && data['origin'] != origin
    route = "subscriptions/#{id}/devices"
    return v2('GET', route) if action == 'list'
    if %w[ranking metrics].include?(action)
      path = "#{route}/#{identifier(data.fetch('device'))}/#{identifier(data.fetch('network'))}"
      return v2('GET', action == 'metrics' ? path + '/metrics' : path)
    end
    dir = File.join(STATE, 'device-probes', Digest::SHA256.hexdigest(origin))
    FileUtils.mkdir_p(dir, mode: 0700)
    path = File.join(dir, "#{id}.json")
    result = path + '.last'
    if action == 'status'
      return {configured: File.file?(path), last: File.file?(result) && JSON.parse(File.read(result))}
    end
    if action == 'disable'
      probe_timer(path, nil)
      File.unlink(path) if File.file?(path)
      return {configured: false}
    end
    raise '未知操作' unless %w[enable run tick].include?(action)
    File.open(path + '.lock', File::RDWR | File::CREAT, 0600) do |lock|
      raise '本订阅正在测速' unless lock.flock(File::LOCK_EX | File::LOCK_NB)
      device = device_id(origin)
      node_core = data['core'] || ENV['VIAWISP_MIHOMO'] || CORE
      unless File.executable?(node_core) && File.file?(node_core)
        node_core = ENV.fetch('PATH', '').split(':').map { |d| File.join(d, 'mihomo') }.find { |p| File.executable?(p) }
      end
      raise '请安装 Mihomo 或设置 VIAWISP_MIHOMO' unless node_core
      network = device_network(device, data['network'])
      entry = entries.find { |row| row['id'] == id && row['pid'] && row['paused'] == 0 }
      raise '需要已绑定且未暂停的订阅' unless entry
      v2('GET', route)
      if action == 'enable'
        if v2('GET', 'health')['router_metrics'] == 1
          registered = v2('GET', 'routers').any? { |r| r['subscription_id'] == id && r['state'] != 'revoked' }
          raise '此订阅已有软路由采集，请使用单次诊断' if registered
        end
        minutes = data.fetch('minutes', 30)
        raise '探测间隔应为 5 至 1440 分钟' unless minutes.is_a?(Integer) && minutes.between?(5, 1440)
        config = {action: 'tick', origin: origin, id: id, core: File.realpath(node_core), network: data['network'], minutes: minutes}
        write_private(path, JSON.generate(config))
        begin
          probe_timer(path, minutes)
        rescue StandardError
          File.unlink(path) if File.file?(path)
          raise
        end
        return {configured: true, device: device, network: network, minutes: minutes}
      end
      supports_metrics = v2('GET', 'health')['device_metrics'] == 1
      report = measure_device(entry, node_core)
      verify_device_context(origin, device, network, data['network'])
      report[:interval_minutes] = data['minutes'] if action == 'tick' && data['minutes']
      report = report.slice(:digest, :nodes) unless supports_metrics
      uploaded = v2('PUT', "#{route}/#{device}/#{network}", report)
      write_private(result, JSON.generate(uploaded))
      uploaded
    end
  rescue StandardError
    write_private(result, JSON.generate(failed_at: Time.now.to_i)) if result && action == 'tick'
    raise
  end

  def measure_device(entry, core)
    body = Dir.mktmpdir('viawisp-device-') do |dir|
      path = File.join(dir, 'subscription.yaml')
      export(entry, path)
      File.binread(path)
    end
    nodes = profile_yaml(body.force_encoding('UTF-8')).fetch('proxies')
    nodes.pop if nodes.last && nodes.last['type'] == 'vless' && nodes.last['name'].start_with?('🆘 Viawisp 应急节点') &&
                 nodes.last.dig('ws-opts', 'path') == '/viawisp-emergency'
    raise '仅支持 1 至 2000 个节点' unless nodes.size.between?(1, 2000)
    started = Time.now.to_i
    samples = Array.new(nodes.size)
    with_sync_client(core: core) do
      with_probe_kernel(nodes, []) do |port, _|
        scheduler = ProbeScheduler.new(capabilities, origin: :device, usage: :user_experience, workers: 6)
        scheduler.each(nodes.each_index.to_a) do |index, _|
          name = nodes[index].fetch('name')
          result = scheduler.collect(:network, port: port, name: name, attempts: 3)
          samples[index] = {index: index, samples_ms: result.fetch('samples_ms')}
        end
        api(port, :get, '/version')
      end
    end
    {digest: Digest::SHA256.hexdigest(body), nodes: samples, measured_at: started}
  end
end
