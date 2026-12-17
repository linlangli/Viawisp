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
  CLI = File.expand_path('../bin/mihomo-pilot', __dir__)

  def setup
    @home = Dir.mktmpdir('pilot-auth-')
    @env = {'HOME' => @home, 'TERM' => 'dumb', 'PILOT_MENU' => nil, 'RUBYOPT' => '-r./test/keychain_stub'}
    @state = File.join(@home, '.config/mihomo-pilot')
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
    assert_equal 'https://mihomo.offerpilot.life', command('auth', 'status')['url']
    login('operator', @admin, success: false)
    refute File.exist?(@file)
    login('admin', @admin)
    assert_equal({'url' => @origin}, JSON.parse(File.read(@file)))
    assert_equal 0600, File.stat(@file).mode & 0777
    login('admin', @operator, success: false)
    login('admin', 'x' * 43, success: false)
    assert_equal 2, command('doctor')['api']
    assert_equal ['/api/v2/health', :admin], @calls.last
    2.times do |i|
      PTY.spawn(@env, CLI) do |r, w, pid|
        assert r.expect('3. 导出订阅文件', 5)
        w.puts '2'
        if i.zero?
          assert r.expect('输入服务器操作密钥', 5)
          w.puts @operator
        end
        assert r.expect('暂无订阅', 5)
        w.puts
        w.puts '0'
        r.read
        Process.wait(pid)
        assert_equal ['/api/v2/subscriptions', :operator], @calls.last
      end
    end
    assert_equal [true, true], command('auth', 'status').values_at('operator', 'admin')
    @admin = SecureRandom.urlsafe_base64(32)
    login('admin', @admin)
    assert_equal 2, command('doctor')['api']
    command('auth', 'logout', 'admin')
    assert_equal [true, false], command('auth', 'status').values_at('operator', 'admin')
    assert_match(/auth login admin/, command('doctor', success: false)['error'])
  end

  def wizard(key = nil, success: true, skipped: false)
    args = key ? ['setup', '--server', @origin] : ['uninstall']
    PTY.spawn(@env, CLI, *args) do |r, w, pid|
      if key
        prompt = r.expect(/回车沿用|回车取消/, 5)
        assert prompt
        if prompt.first.include?('回车沿用')
          w.puts '1'
          assert r.expect('回车取消', 5)
        end
        w.puts key
      end
      if skipped
        assert r.expect('MCP 和 Skill 已安装，跳过安装。', 5)
        w.puts '0'
      elsif key == @admin || !key
        assert r.expect('0 跳过', 5)
        w.puts
      end
      output = r.read
      refute_includes output, '选择要接入' if skipped
      refute_includes output, key if key
      Process.wait(pid)
      assert_equal success, $?.success?, output
    end
  end

  def test_setup_modes_and_conflicts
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
    mcp = File.join(@home, 'mcp')
    skill = File.join(@home, '.agents/skills/mihomo-pilot')
    wizard('x' * 43, success: false)
    refute File.exist?(@file)
    wizard(@operator)
    refute File.exist?(skill)
    refute File.exist?(mcp)
    wizard(@admin)
    wizard(@admin, skipped: true)
    File.unlink(skill)
    wizard(@admin)
    assert File.file?(File.join(skill, 'SKILL.md'))
    File.unlink(mcp)
    wizard(@admin)
    assert File.file?(File.join(skill, 'SKILL.md'))
    assert_equal 'admin', JSON.parse(File.read(@file))['menu_role']
    assert File.file?(mcp)
    wizard
    refute File.exist?(skill)
    refute File.exist?(mcp)
    File.write(mcp, '{"transport":{"type":"http"}}')
    wizard(@admin, success: false)
    assert_equal 'http', JSON.parse(File.read(mcp)).dig('transport', 'type')
  end

  def test_setup_migrates_and_reuses_admin_without_reentry
    FileUtils.mkdir_p(@state)
    File.write(@file, JSON.generate(url: @origin, key: @admin))
    2.times do
      PTY.spawn(@env, CLI, 'setup') do |r, w, pid|
        assert r.expect('回车沿用', 5)
        w.puts
        assert r.expect('密钥权限验证通过', 5)
        w.puts '0'
        refute_includes r.read, @admin
        Process.wait(pid)
        assert $?.success?
      end
      settings = JSON.parse(File.read(@file))
      refute settings.key?('key')
      assert_equal 'admin', settings['menu_role']
    end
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
