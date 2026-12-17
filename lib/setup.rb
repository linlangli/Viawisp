# frozen_string_literal: true

module PilotSetup
  extend self
  NAME = 'viawisp'
  CLI = File.expand_path('../bin/viawisp', __dir__)
  SKILL_TOOL = File.expand_path('../agent/skill.mjs', __dir__)
  CLIENTS = {'codex' => 'agents', 'claude' => 'claude'}.freeze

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
                '--no-audit', '--no-fund', File.expand_path('..', __dir__))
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

  def run(command)
    raise '请在本机终端运行安装向导。' unless STDIN.tty?
    raise '需要 Node.js 20+。' unless system('node', '-e', 'process.exit(parseInt(process.versions.node) >= 20 ? 0 : 1)')
    persist_npx(command)
    remove = command == 'uninstall'
    clients = CLIENTS.keys.select { |name| installed?(name) }
    if clients.empty?
      return puts "未检测到 Codex 或 Claude Code CLI。请安装后重新运行 viawisp #{command}。"
    end
    unless remove
      clients.reject! do |client|
        next false unless integration_ready?(client)
        puts "#{client} · MCP 和 Skill 已安装，跳过安装。"
        true
      end
      return guidance if clients.empty?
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
    remove ? puts('已保留 CLI、订阅和凭证。') : guidance
  end

  def guidance
    puts <<~MESSAGE
      Viawisp 已就绪。请重启 Agent，在新会话中直接说：
        「我只有服务器公网 IP 和密码，请帮我部署 Viawisp」
        「帮我连接已有的订阅服务，保留原链接」
        「添加机场，过滤无效节点，创建日常和 AI 分组，每 6 小时更新」
        「帮我更新订阅并检查结果」
      运行 viawisp 查看链接或导出文件。请勿在对话里粘贴密码、SSH 私钥或管理密钥。
    MESSAGE
  end
end
