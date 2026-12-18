# frozen_string_literal: true

require 'json'
require 'tmpdir'
require 'open3'
require 'pty'
require 'expect'
require 'webrick'
require 'securerandom'
require 'minitest/autorun'

class ClientAuthTest < Minitest::Test
  CLI = File.expand_path('../bin/viawisp.rb', __dir__)

  def setup
    @home = Dir.mktmpdir('pilot-auth-')
    @env = {'HOME' => @home, 'TERM' => 'dumb', 'PILOT_MENU' => nil, 'RUBYOPT' => '-r./test/keychain_stub'}
    @state = File.join(@home, '.config/viawisp')
    @file = File.join(@state, 'subscription-server.json')
    @admin, @operator = Array.new(2) { SecureRandom.urlsafe_base64(32) }
    @calls = []
    @server = WEBrick::HTTPServer.new(BindAddress: '127.0.0.1', Port: 0, AccessLog: [],
                                      Logger: WEBrick::Log.new(File::NULL))
    @origin = "http://127.0.0.1:#{@server.config[:Port]}"
    @server.mount_proc('/') do |req, res|
      role = {"Bearer #{@admin}" => :admin, "Bearer #{@operator}" => :operator}[req['Authorization']]
      @calls << [req.path, role]
      res.body = case
                 when !role
                   res.status = 401
                   '{"detail":"unauthorized"}'
                 when req.path == '/api/v2/health' then '{"api":2}'
                 when req.path == '/api/v2/sources' && role == :operator
                   res.status = 403
                   '{"detail":"admin_required"}'
                 when req.path == '/api/v2/subscriptions'
                   JSON.generate(@subscriptions || [@subscription].compact)
                 when req.request_method == 'POST' && req.path == '/api/v2/subscriptions/daily/refresh'
                   '{"job":"refresh1"}'
                 when req.path == '/api/v2/jobs/refresh1'
                   JSON.generate(@job_states.shift)
                 else '[]'
                 end
    end
    @thread = Thread.new { @server.start }
  end

  def teardown
    @server.shutdown
    @thread.join
    FileUtils.remove_entry(@home)
  end

  def command(*args, success: true)
    out, err, status = Open3.capture3(@env, CLI, *args)
    refute_includes out + err, @admin
    refute_includes out + err, @operator
    assert_equal success, status.success?, out
    JSON.parse(out)
  end

  def login(role, key, success: true)
    PTY.spawn(@env, CLI, 'auth', 'login', role, '--server', @origin) do |r, w, pid|
      assert r.expect('回车取消', 5)
      w.puts key
      output = r.read
      refute_includes output, key
      Process.wait(pid)
      assert_equal success, $?.success?, output
    end
  end

  def test_first_use_and_role_separation
    assert_nil command('auth', 'status')['url']
    login('operator', @admin, success: false)
    refute File.exist?(@file)
    login('admin', @admin)
    assert_equal({'url' => @origin}, JSON.parse(File.read(@file)))
    assert_equal 0600, File.stat(@file).mode & 0777
    login('admin', @operator, success: false)
    login('admin', 'x' * 43, success: false)
    assert_equal 2, command('doctor')['api']
    assert_equal ['/api/v2/health', :admin], @calls.last
    login('operator', @operator)
    PTY.spawn(@env, File.expand_path('../bin/viawisp', __dir__)) do |r, _w, pid|
      assert r.expect('暂无订阅', 5)
      Process.wait(pid)
      assert_equal ['/api/v2/subscriptions', :operator], @calls.last
    end
    assert_equal [true, true], command('auth', 'status').values_at('operator', 'admin')
    @admin = SecureRandom.urlsafe_base64(32)
    login('admin', @admin)
    assert_equal 2, command('doctor')['api']
    command('auth', 'logout', 'admin')
    assert_equal [true, false], command('auth', 'status').values_at('operator', 'admin')
    assert_match(/Agent/, command('doctor', success: false)['error'])
  end

  def test_tui_service_update_is_global_with_zero_one_or_many_subscriptions
    login('admin', @admin)
    File.write(@file, JSON.generate(url: @origin, menu_role: 'admin'))
    @calls.clear
    [0, 1, 2].each do |count|
      @subscriptions = Array.new(count) { |i| {id: "test#{i}", name: "线路#{i}"} }
      PTY.spawn(@env, File.expand_path('../bin/viawisp', __dir__)) do |r, w, pid|
        number = count == 1 ? 4 : count + 1
        assert r.expect("#{number}. 检查并更新服务端", 5)
        w.puts number
        assert r.expect('仅支持使用 HTTPS 默认端口', 5)
        assert r.expect('按回车继续', 5)
        w.puts
        assert r.expect('检查并更新服务端', 5)
        w.puts 'q'
        r.read
        Process.wait(pid)
        assert_predicate $?, :success?
      end
    end
    assert_equal [['/api/v2/subscriptions', :admin]], @calls.uniq
  end

  def test_tui_refresh_waits_for_publication
    login('admin', @admin)
    login('operator', @operator)
    @subscription = {id: 'daily', name: '日常', pid: 'default', paused: 0}
    @job_states = [{state: 'running'}, {state: 'done', result: {passed: 5, sources: [{state: 'cache'}]}},
                   {state: 'failed', result: {error: 'node_count_guard'}}]
    @calls.clear
    PTY.spawn(@env, File.expand_path('../bin/viawisp', __dir__)) do |r, w, pid|
      ['可用节点 5', '更新失败，可用节点数低于保留阈值', '已暂停，无法更新'].each_with_index do |expected, index|
        assert r.expect('立即更新订阅', 5)
        w.puts '3'
        assert r.expect('服务器正在检测', 5) if index.zero?
        assert r.expect(expected, 6)
        feedback = r.expect('按回车继续', 5)
        assert feedback
        refute_includes feedback.first, 'AI 节点'
        assert_includes feedback.first, '使用缓存 1 个' if index.zero?
        @subscription[:paused] = 1 if index == 1
        w.puts
      end
      assert r.expect('立即更新订阅', 5)
      w.puts 'q'
      r.read
      Process.wait(pid)
      assert_predicate $?, :success?
    end
    assert_equal 2, @calls.count { |path, role| path.end_with?('/refresh') && role == :operator }
    assert_equal 3, @calls.count { |path, _| path.end_with?('/jobs/refresh1') }
  end

  def test_tui_distinguishes_subscriptions_with_the_same_name
    @env['TZ'] = 'Asia/Shanghai'
    login('operator', @operator)
    @subscriptions = [
      {id: 'paused-other', name: '日常·三机场', pid: 'other', paused: 1},
      {id: 'daily', name: '日常·三机场', pid: 'default', paused: 0,
       updated_at: '2026-12-18T18:26:05+00:00',
       summary: {passed: 5, candidates: 8, sources: [{state: 'online'}, {state: 'cache'}],
                 ai: 2, preferred: {name: '示例机场 | 🇯🇵JP08 / 4.0x🌟'},
                 expires_at: '排除到期字段', remaining_bytes: '排除流量字段'}}
    ]
    @job_states = [{state: 'done'}]
    @calls.clear
    PTY.spawn(@env, File.expand_path('../bin/viawisp', __dir__)) do |r, w, pid|
      list = r.expect('输入编号', 5)
      assert list
      assert_includes list.first, '日常·三机场 · #paused-o · 已暂停'
      assert_includes list.first, '日常·三机场 · #daily · 可用 5 个 · 更新于 2026-12-19 02:26'
      refute_includes list.first, '检查并更新服务端'
      w.puts '2'
      detail = r.expect('输入编号', 5)
      assert detail
      assert_includes detail.first, 'ID daily'
      assert_includes detail.first, '最近更新  2026-12-19 02:26（本地时间）'
      assert_includes detail.first, '可用节点 5 个 · 候选 8 个 · 通过率 62.5%'
      assert_includes detail.first, '订阅来源  共 2 个 · 在线 1 个 · 使用缓存 1 个'
      refute_match(/AI 首选|AI 节点|JP08/, list.first + detail.first)
      assert_includes detail.first, "服务地址  #{@origin}"
      refute_includes list.first + detail.first, '排除'
      w.puts '3'
      assert r.expect('更新成功', 5)
      assert r.expect('按回车继续', 5)
      w.puts
      assert r.expect('回车选 2', 5)
      w.puts 'q'
      r.read
      Process.wait(pid)
      assert_predicate $?, :success?
    end
    assert_equal [['/api/v2/subscriptions/daily/refresh', :operator]],
                 @calls.select { |path, _| path.end_with?('/refresh') }
  end

  def wizard(action = 'setup', success: true, skipped: false, keys: "\r", service: "\r")
    env = @env.merge('TERM' => 'xterm-256color', 'NO_COLOR' => '1')
    PTY.spawn(env, File.expand_path('../bin/viawisp', __dir__), action) do |r, w, pid|
      unless skipped
        prompt = r.expect('q 取消', 5)
        assert prompt
        yield prompt.first if block_given?
        w.write(keys)
      end
      output = +''
      if success && action == 'setup' && service
        choices = r.expect(/服务配置.*q 取消/m, 5)
        assert choices
        output << choices.first
        assert_includes output, '❯ 连接已有服务'
        w.write(service)
      end
      output << r.read
      assert_includes output, '已接入' if skipped
      refute_includes output, '空格' if skipped
      refute_includes output, 'Skill 已就绪'
      Process.wait(pid)
      assert_equal success, $?.success?, output
      assert_empty @calls if service
      return output
    end
  end

  def setup_tools
    # Only this fixture may receive MCP commands during this test.
    tools = File.join(@home, 'bin')
    Dir.mkdir(tools)
    @env['PATH'] = tools + ':/usr/bin:/bin'
    node = ENV.fetch('PATH').split(':').map { |dir| File.join(dir, 'node') }.find { |p| File.executable?(p) }
    File.symlink(node, File.join(tools, 'node'))
    File.symlink('/usr/bin/ruby', File.join(tools, 'ruby'))
    tool = File.join(tools, 'codex')
    File.write(tool, <<~'SH')
      #!/bin/sh
      case "$2" in
        get) if test -f "$HOME/mcp"; then /bin/cat "$HOME/mcp"; else echo 'No MCP server named' >&2; exit 1; fi ;;
        add) printf '{"transport":{"type":"stdio","command":"%s","args":["mcp"]}}' "$5" > "$HOME/mcp" ;;
        remove) /bin/rm "$HOME/mcp" ;;
        *) exit 1 ;;
      esac
    SH
    File.chmod(0700, tool)
    tools
  end

  def test_service_choices
    setup_tools
    guide = wizard
    assert_includes guide, '复用订阅和定时计划'
    assert_includes guide, '在本机终端执行配对命令'
    assert_includes guide, '创建日常订阅'
    assert_includes wizard(skipped: true, service: "\e[B\r"), '先检查是否已有'
    assert_includes wizard(skipped: true, service: "\e[A\r"), '已跳过服务配置'
    refute File.exist?(@file)
  end

  def test_setup_reuses_existing_connection
    setup_tools
    login('admin', @admin)
    @calls.clear
    original = File.binread(@file)
    guide = wizard(service: nil)
    assert_includes guide, '已连接已有服务'
    assert_includes guide, '先预演'
    assert_includes guide, '实际使用的设备和网络'
    assert_includes guide, '基础模式只需在各设备导入同一订阅'
    refute_includes guide, '空白主机'
    assert_equal [['/api/v2/health', :admin]], @calls
    @admin = SecureRandom.urlsafe_base64(32)
    output = wizard(skipped: true, service: nil)
    assert_includes output, '恢复已有'
    refute_includes output, '部署新服务'
    @server.shutdown
    @thread.join
    output = wizard(skipped: true, service: nil)
    assert_includes output, '恢复已有'
    refute_includes output, '部署新服务'
    assert_equal original, File.binread(@file)
  end

  def test_setup_reuses_operator_connection
    setup_tools
    login('operator', @operator)
    @calls.clear
    assert_includes wizard(service: nil), '仅有本地操作权限'
    assert_equal [['/api/v2/health', :operator]], @calls
  end

  def test_setup_modes_and_conflicts
    setup_tools
    mcp = File.join(@home, 'mcp')
    skill = File.join(@home, '.agents/skills/viawisp')
    wizard
    wizard(skipped: true)
    refute File.exist?(@file)
    File.unlink(skill)
    wizard
    assert File.file?(File.join(skill, 'SKILL.md'))
    File.unlink(mcp)
    wizard
    assert File.file?(File.join(skill, 'SKILL.md'))
    refute File.exist?(@file)
    assert File.file?(mcp)
    wizard('uninstall')
    refute File.exist?(skill)
    refute File.exist?(mcp)
    File.write(mcp, '{"transport":{"type":"http"}}')
    output = wizard(success: false)
    assert_match(/Codex +已有其他同名 MCP/, output)
    refute_includes output, '{"error"'
    assert_equal 'http', JSON.parse(File.read(mcp)).dig('transport', 'type')
  end

  def test_setup_selection_and_cancel
    claude = File.join(setup_tools, 'claude')
    File.write(claude, <<~'SH')
      #!/bin/sh
      test "$2" = get && echo 'No MCP server named' >&2
      exit 1
    SH
    File.chmod(0700, claude)
    mcp = File.join(@home, 'mcp')
    assert_includes wizard(keys: 'q', service: nil), '已取消'
    refute File.exist?(mcp)
    wizard(keys: "\e[B \r") { |prompt| assert_includes prompt, '↑↓ 移动' }
    assert File.file?(mcp)
    output = wizard(keys: " \r", service: nil) do |prompt|
      assert_match(/✓  Codex +已接入\r\n  ❯ ●  Claude Code +已选/, prompt)
      refute_includes prompt, '↑↓ 移动'
    end
    assert_includes output, '已跳过'
  end

  def test_migration_failure_and_scope
    FileUtils.mkdir_p(@state)
    original = JSON.generate(url: @origin, key: 'x' * 43)
    File.write(@file, original)
    assert command('auth', 'status')['migration_pending']
    assert_empty @calls
    command('auth', 'migrate', success: false)
    assert_equal original, File.read(@file)
    File.write(@file, JSON.generate(url: @origin, key: @operator))
    assert command('auth', 'migrate')['operator']
    refute_includes File.read(@file), @operator
    File.write(@file, JSON.generate(url: 'https://another.example.org'))
    refute command('auth', 'status')['operator']
    File.write(@file, JSON.generate(url: @origin))
    other = File.join(@home, 'other')
    FileUtils.mkdir_p(other)
    FileUtils.cp(@file, other)
    refute command('auth', 'status', '--state-dir', other)['operator']
  end
end
