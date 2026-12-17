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

  def wizard(action = 'setup', success: true, skipped: false)
    PTY.spawn(@env, File.expand_path('../bin/viawisp', __dir__), action) do |r, w, pid|
      if skipped
        assert r.expect('MCP 和 Skill 已安装，跳过安装。', 5)
      else
        assert r.expect('0 跳过', 5)
        w.puts
      end
      output = r.read
      assert_includes output, '帮我部署 Viawisp' if success && action == 'setup'
      Process.wait(pid)
      assert_equal success, $?.success?, output
      assert_empty @calls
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
    wizard(success: false)
    assert_equal 'http', JSON.parse(File.read(mcp)).dig('transport', 'type')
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
