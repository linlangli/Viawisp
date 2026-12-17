# frozen_string_literal: true

module PilotSetup
  extend self
  NAME = 'mihomo-pilot'
  CLI = File.expand_path('../bin/mihomo-pilot', __dir__)
  SKILL_TOOL = File.expand_path('../agent/skill.mjs', __dir__)
  CLIENTS = {'codex' => 'agents', 'claude' => 'claude'}.freeze

  def installed?(name)
    ENV.fetch('PATH', '').split(File::PATH_SEPARATOR).any? do |dir|
      path = File.join(dir, name)
      File.file?(path) && File.executable?(path)
    end
  end

  # npx caches may be removed at any time. Register only a persistent installation.
  def persist_npx(command, server)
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
                '--no-audit', '--no-fund', File.expand_path('..', __dir__))
    raise '全局安装失败，请检查 npm prefix 的写入权限。' unless ok && File.executable?(target)
    raise '安装路径不能指向 npx 缓存。' if File.realpath(target).include?('/_npx/')
    exec({'npm_command' => nil}, target, 'setup', *(server ? ['--server', server] : []))
  end

  def registration(client)
    args = [client, 'mcp', 'get', NAME]
    args << '--json' if client == 'codex'
    out, err, status = Open3.capture3(*args)
    unless status.success?
      return :missing if (out + err).match?(/No MCP server (named|found with name:)/i)
      raise "无法查询 #{client} 的 MCP 配置，未修改。"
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
    out, status = Open3.capture2('node', SKILL_TOOL, 'status', CLIENTS.fetch(client))
    status.success? && out.strip == 'installed'
  rescue JSON::ParserError, KeyError, RuntimeError, SystemCallError
    # Let change report the error only if the user selects this client.
    false
  end

  def change(client, remove)
    state = registration(client)
    raise "#{client} 已有其他同名 MCP，已保留。" if state == :other
    args = [client, 'mcp', remove ? 'remove' : 'add']
    args += ['--scope', 'user'] if client == 'claude'
    args << NAME
    args += ['--', CLI, 'mcp'] unless remove
    unless state == (remove ? :missing : :ours)
      raise "#{client} MCP 配置失败。" unless system(*args)
      raise "#{client} MCP 配置验证失败。" unless registration(client) == (remove ? :missing : :ours)
    end
    ok = system('node', SKILL_TOOL, remove ? 'remove' : 'install', CLIENTS.fetch(client))
    raise "#{client} Skill 配置失败，请检查同名路径。" unless ok
    puts "#{client} · MCP 和 Skill 已#{remove ? '移除' : '就绪'}"
  end

  def run(command, server)
    raise '请在本机终端运行安装向导。' unless STDIN.tty?
    raise '需要 Node.js 20+。' unless system('node', '-e', 'process.exit(parseInt(process.versions.node) >= 20 ? 0 : 1)')
    persist_npx(command, server)
    remove = command == 'uninstall'
    unless remove
      origin = publishing_origin(server || publishing_settings.fetch('url'))
      role = setup_access(origin)
      puts '密钥权限验证通过，已存入 macOS 钥匙串。'
      return puts '普通用户模式已就绪。运行 mihomo-pilot 打开菜单。' if role == 'operator'
      return puts '已接入 v1 服务，升级到 v2 后可启用 Agent 管理。' if publishing_settings['v1']
    end
    clients = CLIENTS.keys.select { |name| installed?(name) }
    if clients.empty?
      return puts "未检测到 Codex 或 Claude Code CLI。可手动配置 stdio 命令 #{CLI} mcp。"
    end
    unless remove
      clients.reject! do |client|
        next false unless integration_ready?(client)
        puts "#{client} · MCP 和 Skill 已安装，跳过安装。"
        true
      end
      return if clients.empty?
    end
    puts "选择要#{remove ? '移除' : '接入'}的 Agent（#{clients.join(', ')}）。输入名称，多个用逗号分隔，回车全部，0 跳过。"
    input = STDIN.gets&.strip
    return if !input || input == '0'
    selected = input.empty? ? clients : input.split(',').map(&:strip).uniq
    raise '请选择检测到的 Agent。' if selected.empty? || !(selected - clients).empty?
    failed = selected.reject do |client|
      begin
        change(client, remove)
        true
      rescue StandardError => error
        warn(error.instance_of?(RuntimeError) ? error.message : "#{client} 配置失败（#{error.class}）")
        false
      end
    end
    raise "未完成：#{failed.join(', ')}。修复后可重新运行。" unless failed.empty?
    puts remove ? '已保留 CLI 和钥匙串。可用 auth logout 按角色退出。' : '管理员模式已就绪，请新开 Agent 会话。'
  end
end
