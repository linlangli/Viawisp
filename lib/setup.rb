# frozen_string_literal: true

require 'io/console'

module PilotSetup
  extend self
  NAME = 'viawisp'
  CLI = File.expand_path('../bin/viawisp', __dir__)
  SKILL_TOOL = File.expand_path('../agent/skill.mjs', __dir__)
  SYNC_TOOL = File.expand_path('../agent/sync.mjs', __dir__)
  class SyncError < RuntimeError; end
  CLIENTS = {'codex' => 'agents', 'claude' => 'claude'}.freeze
  LABELS = {'codex' => 'Codex', 'claude' => 'Claude Code'}.freeze

  def installed?(name)
    ENV.fetch('PATH', '').split(File::PATH_SEPARATOR).any? do |dir|
      path = File.join(dir, name)
      File.file?(path) && File.executable?(path)
    end
  end

  # npx caches may be removed at any time. Register only a persistent installation.
  def persist_npx(command)
    return unless CLI.include?('/_npx/') || ENV['npm_command'] == 'exec'
    prefix, status = Open3.capture2('npm', 'prefix', '-g')
    raise '无法确定 npm 全局路径。' unless status.success?
    target = File.join(prefix.strip, 'bin', NAME)
    if File.exist?(target) || File.symlink?(target)
      raise "已有全局安装，请直接执行 #{target} #{command}。" unless File.identical?(CLI, target)
      return
    end
    raise '未找到全局安装。' unless command == 'setup'
    ok = system('npm', 'install', '--global', '--install-links', '--ignore-scripts',
                '--no-audit', '--no-fund', '--no-progress', File.expand_path('..', __dir__), out: File::NULL)
    raise '全局安装失败，请检查 npm prefix 的写入权限。' unless ok && File.executable?(target)
    raise '安装路径不能指向 npx 缓存。' if File.realpath(target).include?('/_npx/')
    exec({'npm_command' => nil}, target, 'setup')
  end

  def registration(client)
    args = [client, 'mcp', 'get', NAME]
    args << '--json' if client == 'codex'
    out, err, status = Open3.capture3(*args)
    unless status.success?
      return :missing if (out + err).match?(/No MCP server (named|found with name:)/i)
      raise '无法查询 MCP 配置，未修改。'
    end
    if client == 'codex'
      transport = JSON.parse(out).fetch('transport')
      path = transport['command'] if transport['type'] == 'stdio' && transport['args'] == ['mcp']
    elsif out.match?(/^\s*Scope: User config/) && out.match?(/^\s*Args: mcp\s*$/)
      path = out[/^\s*Command: (.+)$/, 1]&.strip
    end
    path && File.identical?(path, CLI) ? :ours : :other
  end

  def integration_ready?(client)
    return false unless registration(client) == :ours
    out, _, status = Open3.capture3('node', SKILL_TOOL, 'status', CLIENTS.fetch(client))
    status.success? && out.strip == 'installed'
  rescue JSON::ParserError, KeyError, RuntimeError, SystemCallError
    # Let change report the error only if the user selects this client.
    false
  end

  def run_quietly(*args)
    output, status = Open3.capture2e(*args)
    warn output unless status.success? || output.empty?
    status.success?
  end

  def change(client, remove)
    state = registration(client)
    raise '已有其他同名 MCP，已保留。' if state == :other
    args = [client, 'mcp', remove ? 'remove' : 'add']
    args += ['--scope', 'user'] if client == 'claude'
    args << NAME
    args += ['--', CLI, 'mcp'] unless remove
    unless state == (remove ? :missing : :ours)
      raise 'MCP 配置失败。' unless run_quietly(*args)
      raise 'MCP 配置验证失败。' unless registration(client) == (remove ? :missing : :ours)
    end
    ok = run_quietly('node', SKILL_TOOL, remove ? 'remove' : 'install', CLIENTS.fetch(client))
    raise 'Skill 配置失败，请检查同名路径。' unless ok
  end

  def run(command)
    raise '请在本机终端运行安装向导。' unless STDIN.tty?
    raise '需要 Node.js 20+。' unless system('node', '-e', 'process.exit(parseInt(process.versions.node) >= 20 ? 0 : 1)')
    persist_npx(command)
    remove = command == 'uninstall'
    puts "\n  #{style('Viawisp', '1;36')}  ·  #{remove ? '移除' : '接入'} Agent\n\n"
    clients = CLIENTS.keys.select { |name| installed?(name) }
    if clients.empty?
      return puts "未检测到 Codex 或 Claude Code CLI。请安装后重新运行 viawisp #{command}。"
    end
    ready = remove ? [] : clients.select { |client| integration_ready?(client) }
    selected = ready == clients ? [] : select_clients(clients, ready)
    return puts('  已取消。') if selected.nil?
    return puts('  未选择 Agent，已跳过。') if selected.empty? && ready != clients
    ready.each { |client| puts ready_row(client) }
    failed = selected.reject do |client|
      begin
        change(client, remove)
        puts ready_row(client, remove)
        true
      rescue StandardError => error
        reason = error.instance_of?(RuntimeError) ? error.message : "配置失败（#{error.class}）"
        warn "    #{style('×', '31')}  #{LABELS.fetch(client).ljust(13)}#{reason}"
        false
      end
    end
    raise '部分配置未完成，请修复后重新运行。' unless failed.empty?
    puts
    remove ? puts('  已保留 CLI、订阅和凭证。') : guidance
  end

  def interactive_output?
    STDOUT.tty? && ENV['TERM'] != 'dumb'
  end

  def style(text, code)
    return text unless interactive_output? && !ENV.key?('NO_COLOR')
    "\e[#{code}m#{text}\e[0m"
  end

  def ready_row(client, remove = false)
    "    #{style('✓', '32')}  #{LABELS.fetch(client).ljust(13)}#{remove ? '已移除' : '已接入'}"
  end

  def select_clients(clients, ready)
    choices = clients - ready
    pick(choices, multiple: true) do |current, selected|
      clients.map do |client|
        next ready_row(client) if ready.include?(client)
        checked = selected.include?(client)
        row = "#{checked ? '●' : '○'}  #{LABELS.fetch(client).ljust(13)}#{checked ? '已选' : '未选'}"
        choice_row(row, current == client)
      end
    end
  end

  def choice_row(label, active)
    active ? style("  ❯ #{label}", '1;36') : "    #{label}"
  end

  def pick(choices, multiple: false)
    selected = choices.dup
    cursor = 0
    hints = ['Enter 确认', 'q 取消']
    hints.unshift('空格 切换') if multiple
    hints.unshift('↑↓ 移动') if choices.size > 1
    width = STDOUT.tty? ? STDOUT.winsize.last : 0
    per_line = width.between?(1, 44) ? 2 : hints.size
    footer = hints.each_slice(per_line).map { |keys| style("  #{keys.join('   ')}", '2') }
    STDIN.raw do |input|
      loop do
        rows = yield choices[cursor], selected
        print (rows + [''] + footer).join("\r\n"), "\r\n"
        STDOUT.flush
        key = input.getc
        print "\e[#{rows.size + footer.size + 1}A\e[J" if interactive_output?
        case key
        when nil, 'q', "\u0003", "\u0004" then return nil
        when "\r", "\n" then return multiple ? choices & selected : choices[cursor]
        when "\e"
          return nil unless IO.select([input], nil, nil, 0.1)
          next unless ['[', 'O'].include?(input.getc) && IO.select([input], nil, nil, 0.1)
          case input.getc
          when 'A' then cursor = (cursor - 1) % choices.size
          when 'B' then cursor = (cursor + 1) % choices.size
          end
        when ' '
          next unless multiple
          client = choices[cursor]
          selected.include?(client) ? selected.delete(client) : selected << client
        end
      end
    end
  end

  def guidance
    puts "  #{style('服务配置', '1')}\n\n"
    status = auth_status
    return reuse_service(status) if status['url']

    options = {connect: '连接已有服务', deploy: '部署新服务', later: '稍后配置'}
    action = pick(options.keys) do |current|
      options.map { |key, label| choice_row(label, current == key) }
    end
    case action
    when :connect
      puts '  重启 Agent，提供服务域名或公网 IP，在新会话中说'
      puts '  「帮我连接已有的 Viawisp 服务，复用订阅和定时计划。」'
    when :deploy
      puts '  重启 Agent，提供服务器 IP，在新会话中说'
      puts '  「先检查是否已有 Viawisp 服务，已有就连接，确认是空白主机后再部署。」'
    else
      return puts '  已跳过服务配置。稍后可运行 viawisp setup。'
    end
    puts style('  请勿在对话里粘贴密码、SSH 私钥或管理密钥。', '2')
  rescue SyncError => error
    warn "  服务端同步未完成。#{error.message}"
    exit 1
  rescue StandardError => error
    warn "  服务检查未完成。#{error.instance_of?(RuntimeError) ? error.message : '请检查本机配置。'}"
    puts '  重启 Agent 后说「请检查并恢复已有的 Viawisp 连接」。'
  end

  def reuse_service(status)
    origin = publishing_origin(status.fetch('url'))
    puts "  已配置  #{origin}"
    if status['migration_pending']
      return puts '  重启 Agent 后说「核对原服务地址并迁移本机旧凭证」。'
    end
    role = status['admin'] ? 'admin' : 'operator'
    unless status[role]
      return puts '  缺少本机凭证。重启 Agent 后说「重新连接已配置的 Viawisp 服务」。'
    end
    token = keychain_access(origin, role, :read)
    if status['v1']
      raise '旧版服务响应异常。' unless server_request(origin, token, 'GET').is_a?(Array)
    else
      health = server_request(origin, token, 'GET', route: 'health')
      raise '服务版本无法确认。' unless health.is_a?(Hash) && health['api'] == 2
    end
    puts "  #{style('✓', '32')} 已连接已有服务。运行 viawisp 查看、更新订阅或导出 YAML。"
    if status['v1']
      puts '  当前为旧版服务，沿用本地兼容模式。'
    elsif status['admin']
      puts '  重启 Agent 后加载最新 MCP 工具和 Skill。'
      sync_service(origin, token, health) if origin.scheme == 'https' && origin.port == 443
    else
      puts '  当前仅有本地操作权限。若需 Agent 管理，请接入此服务的管理员凭证。'
    end
  end

  def sync_command(action, params = {})
    output, _, status = Open3.capture3('node', SYNC_TOOL, stdin_data: JSON.generate(params.merge(action: action)))
    result = JSON.parse(output)
    raise SyncError, "请核对 SSH、实例和服务状态（#{result['error']}）。" unless status.success?
    result
  end

  def sync_service(origin, token, health)
    # A TUI check is always interactive, even when setup has permission to auto-sync.
    manual = block_given?
    return puts '  已选择仅更新本地。' if !manual && ENV['VIAWISP_SETUP_LOCAL'] == '1'
    override = ENV['VIAWISP_SETUP_SSH'] unless manual
    digest = sync_command('digest').fetch('digest')
    current = health['server_digest']
    raise SyncError, '服务端指纹异常。' unless current.nil? || /\A[a-f0-9]{64}\z/.match?(current)
    version = JSON.parse(File.read(File.expand_path('../package.json', __dir__))).fetch('version')
    comparison = "服务端  #{current ? current[0, 10] : '旧版（无指纹）'}\n本机包  v#{version} · #{digest[0, 10]}"
    puts comparison if manual
    path = deployment_path(origin)
    saved = File.file?(path) ? JSON.parse(File.read(path)) : {}
    if !manual && ENV['VIAWISP_SETUP_ASK'] == '1' && saved.delete('auto_from')
      write_private(path, JSON.generate(saved))
      puts '  已关闭此实例在本机的自动同步。'
    end
    ssh = saved['ssh']
    if override
      user, _, host = override.rpartition('@')
      ssh = {'host' => host}
      ssh['user'] = user unless user.empty?
    end
    if current == digest && !override
      return puts '  ✓ 服务端与本机包一致，无需更新。'
    end
    unless ssh
      puts current ? '  服务端与本地版本不同。' : '  旧服务未提供版本指纹。'
      return puts '  请用 viawisp setup --ssh 用户@主机 关联已有服务器，或让 Agent 通过 SSH 连接已有实例。'
    end
    puts "  正在核对 #{origin.host} 的 SSH 主机和 HTTPS 实例…"
    target = {domain: origin.host, ssh: ssh}
    release = sync_command('verify', target)
    if saved['instance'] && saved['instance'] != release.fetch('instance')
      raise SyncError, '实例标识已变化。请通过 Agent 重新核对并连接。'
    end
    raise SyncError, '运行中的服务与部署目录版本不一致。' unless release['digest'] == current
    binding = {'ssh' => ssh, 'instance' => release.fetch('instance')}
    write_private(path, JSON.generate(binding)) if override && saved.slice('ssh', 'instance') != binding
    if current == digest
      return puts "  ✓ 服务端已是当前版本  #{digest[0, 10]}"
    end
    puts comparison unless manual
    auto = current && saved['auto_from'] == current && saved.slice('ssh', 'instance') == binding
    impact = "目标 #{origin.host} · #{ssh['host']}\n将使用本机包覆盖服务端，旧包可能导致降级。\n先备份数据库，再重启容器，订阅下载可能短暂中断。"
    puts impact unless manual
    if manual
      return puts '  已取消，服务端未改动。' unless yield "Viawisp · 更新服务端\n#{comparison}\n#{impact}"
      auto = saved.key?('auto_from') && saved.slice('ssh', 'instance') == binding
    elsif auto
      puts '  已启用此实例的自动同步。'
    else
      choices = {once: '同步升级服务端', auto: '同步升级，以后安装时自动同步此实例', skip: '稍后处理'}
      action = pick(choices.keys) do |active|
        choices.map { |key, label| choice_row(label, active == key) }
      end
      return puts '  已跳过服务端升级。' if !action || action == :skip
      auto = action == :auto
    end
    server_request(origin, token, 'GET', route: 'profiles')
    latest = server_request(origin, token, 'GET', route: 'health')
    raise SyncError, '服务版本已变化，请重新检查。' unless latest['server_digest'] == current
    raise SyncError, '有更新任务排队或运行中，请完成后重试。' unless latest['pending'] == 0
    puts '  正在构建并升级服务端…'
    result = sync_command('sync', target.merge(expected: release, digest: digest))
    puts "  数据库快照  #{result.fetch('backup')}"
    after = server_request(origin, token, 'GET', route: 'health')
    raise SyncError, '升级后实例或版本验证失败。' unless result['verified'] && after['server_digest'] == digest
    binding['auto_from'] = digest if auto
    write_private(path, JSON.generate(binding))
    puts "  ✓ 服务端已同步，组件和 HTTPS 验证通过  #{digest[0, 10]}"
  rescue SyncError
    raise
  rescue StandardError
    raise SyncError, '请检查部署记录、管理员权限及服务状态。'
  end
end
