# frozen_string_literal: true

require 'io/console'

module PilotSetup
  extend self
  NAME = 'viawisp'
  CLI = File.expand_path('../bin/viawisp', __dir__)
  SKILL_TOOL = File.expand_path('../agent/skill.mjs', __dir__)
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
    selected = choices.dup
    cursor = 0
    hints = ['空格 切换', 'Enter 确认', 'q 取消']
    hints.unshift('↑↓ 移动') if choices.size > 1
    width = STDOUT.tty? ? STDOUT.winsize.last : 0
    per_line = width.between?(1, 44) ? 2 : hints.size
    footer = hints.each_slice(per_line).map { |keys| style("  #{keys.join('   ')}", '2') }
    clear = interactive_output? ? "\e[#{clients.size + footer.size + 1}A\e[J" : ''
    STDIN.raw do |input|
      loop do
        rows = clients.map do |client|
          next ready_row(client) if ready.include?(client)
          active = client == choices[cursor]
          checked = selected.include?(client)
          row = "  #{active ? '❯' : ' '} #{checked ? '●' : '○'}  #{LABELS.fetch(client).ljust(13)}#{checked ? '已选' : '未选'}"
          active ? style(row, '1;36') : row
        end
        print (rows + [''] + footer).join("\r\n"), "\r\n"
        STDOUT.flush
        key = input.getc
        print clear
        case key
        when nil, 'q', "\u0003", "\u0004" then return nil
        when "\r", "\n" then return choices & selected
        when "\e"
          return nil unless IO.select([input], nil, nil, 0.1)
          next unless ['[', 'O'].include?(input.getc) && IO.select([input], nil, nil, 0.1)
          case input.getc
          when 'A' then cursor = (cursor - 1) % choices.size
          when 'B' then cursor = (cursor + 1) % choices.size
          end
        when ' '
          client = choices[cursor]
          selected.include?(client) ? selected.delete(client) : selected << client
        end
      end
    end
  end

  def guidance
    puts '  重启 Agent，在新会话中说「帮我部署 Viawisp」。'
    puts '  运行 viawisp 查看、更新订阅或导出 YAML。'
    puts style('  请勿在对话里粘贴密码、SSH 私钥或管理密钥。', '2')
  end
end
