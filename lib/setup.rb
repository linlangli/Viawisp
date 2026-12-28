# frozen_string_literal: true

require 'io/console'
require_relative 'subscription_check'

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
    if remove && Dir.glob(File.expand_path('~/.config/viawisp/collectors/*/enabled.json')).any?
      puts '  检测到 OpenClash 后台任务。解除 Agent 集成不会停用它，请先让 Agent 帮你停用。'
    end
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

  def router_guide
    puts '  OpenClash · 由 Agent 核对已有软路由'
    puts '  将示例别名换成这台设备信任的软路由 SSH 别名。'
    puts '  「用 Viawisp 检查 OpenClash 软路由 my-router，核对已有订阅，先预览本机关联。」'
    puts '  单独检查软路由无需云端凭证。关联需连接已有服务，不会部署或重启软路由。'
    puts '  保存关联后可说「预检软路由常驻采集和云端分析，先不安装」。'
    puts '  已采集时可说「分别查看 YouTube 实播和 PS5 同区回显建议，先不切换」。'
    puts '  其他电脑接入同一服务后，可直接查询软路由云端分析。电脑端采集仅作为本地选项。'
    puts '  仅需软路由任务的 MCP 客户端可用 viawisp mcp --guided。云端离线时用 viawisp recover 复查本机关联。'
    puts '  不要在对话中发送密码、密钥或带令牌的地址。'
  end

  def agent_guide(action)
    puts
    puts style('  下一步 · 用 Agent 管理 Viawisp', '1')
    puts '  重启已接入的 Codex 或 Claude Code，打开新会话。'
    puts '  默认使用六个工作流工具。让 Agent 先检查环境、预览影响，再按提示授权。'
    puts '  日常变更可直接执行，涉及网络中断等风险时请核对客户端或系统弹窗。'
    puts '  新机场链接只粘贴到私密窗口。需要检查交互时，可说「测试 Viawisp 确认弹窗」。'
    puts '  中途断开可说「查 Viawisp 最近任务和回执，不要重新执行」。'
    case action
    when :router
      return router_guide
    when :connect
      puts '  将示例地址替换成服务根地址，发送给 Agent'
      puts '  「用 Viawisp 连接 https://sub.example.com，复用订阅和定时计划，列出已有订阅。」'
    when :deploy
      puts '  将示例 IP 换成你的服务器 IP，有域名也一起提供'
      puts '  「用 Viawisp 先检查是否已有服务。目标是 192.0.2.10，已有就连接，空白主机再向我确认部署。」'
    when :connected
      puts '  「用 Viawisp 检查当前服务，列出订阅名称、分组和更新计划。」'
    end
    unless action == :connected
      puts '  如需配对，按 Agent 提示在本机终端执行配对命令。'
      puts '  请勿在对话中粘贴密码、私钥、管理密钥或带令牌的下载链接。'
    end
    puts
    puts style('  连接后可直接对 Agent 说', '1')
    puts '  检查  「检查 Viawisp 的版本、可用能力和已连接服务，先不修改。」'
    puts '  导入  告诉 Agent 机场简称，在私密窗口粘贴链接。无桌面时可用 viawisp import-source 获取导入编号。'
    puts '  新建  「帮我接入机场，创建日常订阅，每 6 小时更新。」'
    puts '  修改  「给日常订阅加一个日本分组，先预演给我看。」'
    puts '  网络  「查看日常订阅已有的测速报告，告诉我数据来源和时间，先不要测速。」'
    puts '  向导  可直接答「选第 2 项」「选错了」「返回上一步」或「取消」。'
    puts '        中断后说「恢复上次的多分组草稿」，核对目标后再授权。'
    puts '  维护  「检查 Viawisp 服务是否需要升级，说明影响后等我确认。」'
    puts
    puts '  多设备  「帮我检查日常订阅能否让手机和电脑各自测速选路，先预演基础模式。」'
    puts '  基础模式只需在各设备导入同一订阅，由兼容的 Mihomo 客户端自动测速。'
    puts '  已接入软路由时，Agent 可直接查云端家庭报告，电脑无需常驻。'
    puts '  仅想核对本机体验时说「在这台电脑单次诊断指定节点，先告诉我流量开销。」'
    puts '  电脑关机后，服务器仍可定时更新订阅和检测出口 IP 信誉。'
    puts '  在终端运行 viawisp 可查看订阅地址、导出或手动刷新。'
    puts '  连接、授权和策略配置交给 Agent，例如「帮我检查当前订阅的分组设置」。'
    router_guide if action == :connected
  end

  def guidance
    puts "  #{style('服务配置', '1')}\n\n"
    status = auth_status
    return reuse_service(status) if status['url']

    options = {connect: '连接已有服务', deploy: '部署新服务', router: '接入 OpenClash 软路由', later: '稍后配置'}
    action = pick(options.keys) do |current|
      options.map { |key, label| choice_row(label, current == key) }
    end
    return puts '  已跳过服务配置。稍后可运行 viawisp setup。' unless [:connect, :deploy, :router].include?(action)
    agent_guide(action)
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
    puts "  #{style('✓', '32')} 已连接已有服务。"
    if status['v1']
      puts '  当前为旧版服务，沿用本地兼容模式。'
    elsif status['admin']
      sync_service(origin, token, health) if origin.scheme == 'https' && origin.port == 443
      agent_guide(:connected)
    else
      puts '  当前仅有本地操作权限。若需 Agent 管理，请接入此服务的管理员凭证。'
    end
  end

  SYNC_STAGES = {
    'viawisp:build' => '正在构建服务镜像，首次下载依赖可能需要几分钟…',
    'viawisp:backup' => '镜像已构建，正在备份数据库…',
    'viawisp:restart' => '正在切换版本并重启服务，等待容器就绪…',
    'viawisp:rollback' => '新版本启动失败，正在尝试恢复原版本…',
    'viawisp:verify' => '正在验证服务组件、实例身份和 HTTPS 连接…'
  }.freeze

  def sync_command(action, params = {})
    output, status = Open3.popen3('node', SYNC_TOOL) do |input, out, err, process|
      reader = Thread.new { out.read }
      input.write(JSON.generate(params.merge(action: action)))
      input.close
      err.each_line do |line|
        stage = line.chomp
        if (label = SYNC_STAGES[stage])
          puts "  #{label}"
        elsif (snapshot = stage[/\Aviawisp:snapshot:([a-f0-9]{24})\z/, 1])
          puts "  ✓ 数据库已备份，快照编号 #{snapshot}"
        end
        $stdout.flush
      end
      [reader.value, process.value]
    end
    result = JSON.parse(output)
    unless status.success?
      hint = case result['error']
             when 'host_key_changed' then '主机指纹已变化，请先向服务器提供商核实。'
             when 'unknown_host_key', 'authentication_failed' then '主机未配对或认证失败，请通过 Viawisp MCP 检查配对。'
             when 'sudo_required' then '部署账号权限不足，请检查部署主机的权限配置。'
             when 'instance_mismatch', 'release_changed', 'local_changed' then '实例或版本已变化，请重新检查更新。'
             when 'api_route_or_auth_failed', 'https_not_ready' then 'HTTPS 或管理接口验证失败，请检查证书和反向代理。'
             else '请通过 Viawisp MCP 的 server_verify 核对主机连接和服务组件状态。'
             end
      raise SyncError, hint
    end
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
    puts comparison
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
    notice = current ? '发现版本差异，可将服务端同步到本机包版本。' : '旧服务未提供版本指纹，无法判断版本新旧。'
    puts "  #{notice}" unless current == digest
    unless ssh
      return puts '  尚未关联部署主机，未执行更新。请让 Agent 通过 Viawisp MCP 的 server.connect 关联已有实例。'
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
    puts '  ✓ 已确认部署主机与 HTTPS 服务属于同一实例。'
    auto = current && saved['auto_from'] == current && saved.slice('ssh', 'instance') == binding
    impact = "目标 #{origin.host} · #{ssh['host']}\n更新影响全部订阅，使用较旧的本机包会导致降级。\n先备份数据库，再重启容器，订阅下载可能短暂中断。"
    puts impact unless manual
    if manual
      return puts '  已取消，服务端未改动。' unless yield "Viawisp · 更新服务端\n#{notice}\n#{comparison}\n#{impact}"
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
    puts '  正在复核管理员权限、服务版本和任务队列…'
    server_request(origin, token, 'GET', route: 'profiles')
    inventory = SubscriptionCheck.inventory(server_request(origin, token, 'GET', route: 'subscriptions'))
    latest = server_request(origin, token, 'GET', route: 'health')
    raise SyncError, '服务版本已变化，请重新检查。' unless latest['server_digest'] == current
    raise SyncError, '有更新任务排队或运行中，请完成后重试。' unless latest['pending'] == 0
    puts "  正在向 #{origin.host} 同步本机包 v#{version}，请保持终端开启…"
    $stdout.flush
    result = sync_command('sync', target.merge(expected: release, digest: digest))
    puts '  正在核对运行中的服务版本…'
    after = server_request(origin, token, 'GET', route: 'health')
    unless result['verified'] && after['api'] == 2 && after['server_digest'] == digest && after['server_version'] == version
      raise SyncError, '升级后实例或版本验证失败。'
    end
    puts '  正在核对原订阅、策略绑定及可用订阅的下载内容…'
    begin
      rows = SubscriptionCheck.inventory(server_request(origin, token, 'GET', route: 'subscriptions'))
      raise unless inventory == rows
      active = rows.reject { |row| [true, 1].include?(row['paused']) }
      active.each do |row|
        id = row.fetch('id')
        raise unless /\A[a-zA-Z0-9_-]{1,64}\z/.match?(id)
        info = server_request(origin, token, 'GET', route: "subscriptions/#{id}")
        raise unless info.fetch('id') == id
        SubscriptionCheck.download(origin, info.fetch('token'))
      end
      puts "  ✓ 已核对 #{rows.size} 条订阅及绑定，#{active.size} 条下载及 YAML 检查通过，跳过暂停 #{rows.size - active.size} 条。"
    rescue StandardError
      raise SyncError, '版本已切换，订阅验收未通过。请保留备份并让 Agent 核对订阅，勿重复升级。'
    end
    binding['auto_from'] = digest if auto
    write_private(path, JSON.generate(binding))
    puts "  ✓ #{origin.host} 已同步至本机包 v#{version} · #{digest[0, 10]}，组件和 HTTPS 验证通过。"
  rescue SyncError
    raise
  rescue StandardError
    raise SyncError, '请检查部署记录、管理员权限及服务状态。'
  end
end
