# frozen_string_literal: true

module PilotMihomoClients
  def running_mihomo_clients
    output, status = Open3.capture2('/bin/ps', '-axww', '-o', 'command=')
    return [] unless status.success?
    output.lines.map { |line| mihomo_client_from_process(line.strip) }.compact
  rescue SystemCallError
    []
  end

  def mihomo_client_from_process(line)
    executable, arguments = line.split(/\s+(?=-{1,2}[a-z])/, 2)
    return unless arguments && executable && File.executable?(executable)
    return unless File.basename(executable).match?(/\A(?:mihomo|verge-mihomo|clash-meta|com\.metacubex\.ClashX\.ProxyConfigHelper\.meta)(?:[-_.].*)?\z/i)
    flags = arguments.scan(/(?:\A|\s)--?([\w-]+)(?:=|\s+)(.*?)(?=\s+--?[a-z][\w-]*(?:[=\s]|\z)|\z)/).to_h
    root = flags['d']
    source = flags['f']
    return unless root&.start_with?('/') && source
    source = File.expand_path(source, root)
    return unless File.file?(source) && File.readable?(source)
    config = profile_yaml(File.read(source))
    return unless config.is_a?(Hash)

    address = flags['ext-ctl'] || config['external-controller']
    socket_path = flags['ext-ctl-unix'] || config['external-controller-unix']
    port = loopback_port(address)
    local_socket = File.expand_path(socket_path, root) if socket_path.is_a?(String) && !socket_path.empty?
    local_socket = nil if local_socket && !File.socket?(local_socket)
    return unless port || local_socket
    label = executable[%r{([^/]+)\.app/Contents/}, 1] || File.basename(executable)
    {name: label, root: root, core: executable, source: source,
     port: port, socket: local_socket, secret: flags['secret'] || config['secret'],
     overrides: {'external-controller' => flags['ext-ctl'], 'external-controller-unix' => flags['ext-ctl-unix'],
                 'secret' => flags['secret']}.compact}
  rescue SystemCallError, Psych::Exception, ArgumentError
    nil
  end

  def loopback_port(address)
    match = /\A(?:127\.0\.0\.1|localhost|0\.0\.0\.0)?:(\d+)\z/.match(address.to_s)
    port = match && match[1].to_i
    port if port && port.between?(1, 65_535)
  end

  def with_sync_client(client)
    previous = @sync_client
    @sync_client = client
    yield
  ensure
    @sync_client = previous
  end

  def mihomo_controller?
    controller_api(:get, '/version')['meta'] == true && controller_api(:get, '/configs').is_a?(Hash)
  rescue IOError, SystemCallError, Timeout::Error, JSON::ParserError, RuntimeError
    false
  end

  def controller_api(method, path, body = nil)
    if @sync_client && @sync_client[:socket]
      args = ['/usr/bin/curl', '-q', '--silent', '--fail', '--noproxy', '*',
              '--max-time', '15', '--unix-socket', @sync_client.fetch(:socket),
              '-X', method.to_s.upcase, "http://localhost#{path}"]
      args.concat(['-H', 'Content-Type: application/json', '--data-binary', '@-']) if body
      result, status = Open3.capture2(*args, stdin_data: body ? JSON.generate(body) : '')
      raise 'Mihomo Unix 控制接口请求失败。' unless status.success?
      return result.empty? ? {} : JSON.parse(result)
    end
    secret = @sync_client ? @sync_client[:secret] : controller_secret
    api(active_port, method, path, body, secret)
  end

  def choose_sync_client
    clients = running_mihomo_clients
    port = active_port
    identified = clients.find { |client| client[:port] == port }
    if File.executable?(CORE) && (!identified || File.expand_path(identified[:root]) == ROOT) && mihomo_controller?
      label = identified ? identified.fetch(:name) : '本机 Mihomo（已配置）'
      clients.reject! { |client| client[:port] == port }
      clients.unshift({name: label, port: port})
    end
    clients.uniq! { |client| client[:socket] || client[:port] }
    clients.select! { |client| with_sync_client(client[:source] && client) { mihomo_controller? } }
    if clients.empty?
      installed = [File.expand_path('~/Applications'), '/Applications'].flat_map { |dir| Dir.glob(File.join(dir, '*.app')) }
      names = installed.map { |path| File.basename(path, '.app') }.grep(/clash|mihomo|flclash|nyanpasu/i)
      puts '未识别到可同步的本机 Mihomo 应用。请启动应用并启用本地控制器，或使用「导出配置文件」导入。'
      puts "检测到可能兼容的已安装应用：#{names.uniq.join('、')}" unless names.empty?
      pause
      return
    end
    return clients.first if clients.size == 1
    i = menu('选择要同步的本机 Mihomo 应用', clients.map { |client| "#{client[:name]} · #{client[:socket] || "127.0.0.1:#{client[:port]}"}" })
    clients[i] if i
  end

  def mihomo_core
    @sync_client ? @sync_client.fetch(:core) : CORE
  end

  def mihomo_root
    @sync_client ? @sync_client.fetch(:root) : ROOT
  end

  def sync_path
    return TARGET unless @sync_client
    path = File.join(mihomo_root, 'viawisp.yaml')
    raise '客户端已占用 Viawisp 的输出路径。' if File.expand_path(@sync_client[:source]) == path ||
      (File.exist?(path) && File.identical?(@sync_client[:source], path))
    path
  end

  def sync_backup
    @sync_client ? File.join(mihomo_root, '.viawisp.previous.yaml') : BACKUP
  end
end
