# frozen_string_literal: true

require 'json'
require 'digest'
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
                 when req.path == '/api/v2/health' && @business then '{"api":2,"router_metrics":1,"home_priority":1,"scene_priority":1,"scene_layout":1}'
                 when req.path == '/api/v2/health' then @router ? '{"api":2,"router_metrics":1,"home_priority":1}' : '{"api":2}'
                 when req.path == '/api/v2/routers' then JSON.generate([@router])
                 when req.path.end_with?('/priority')
                   @priority_writes = (@priority_writes || 0) + 1 if req.request_method != 'GET'
                   JSON.generate(router_id: @router[:router_id], subscription_id: 'daily', enabled: !!@business,
                                 **(@business ? {business: @business, layout: 'nested'} : {}),
                                 serving: false, revision: 'a' * 64, windows: 6, eligible: 1, reason: 'ready', published: [],
                                 top: [{index: 2, latest_at: Time.now.to_i, success: 5, attempts: 5,
                                        median_ms: 51, p95_ms: 82, jitter_ms: 4}])
                 when req.path.end_with?('/analysis')
                   JSON.generate(@analysis || {status: 'missing', groups: [], activity: []})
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
      PTY.spawn(@env, File.expand_path('../bin/viawisp', __dir__), 'maintenance') do |r, w, pid|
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

  def test_private_input_only_returns_handle
    FileUtils.mkdir_p(@state)
    File.write(@file, JSON.generate(url: 'https://service.test'))
    env = @env.merge('RUBYOPT' => '-r./test/remote_access_stub')
    PTY.spawn(env, File.expand_path('../bin/viawisp', __dir__), 'import-source') do |r, w, pid|
      assert r.expect('不回显', 5)
      w.puts 'https://source.test/private-input'
      output = r.read
      Process.wait(pid)
      assert_predicate $?, :success?
      refute_match(/private-input|source.test/, output)
      assert_includes output, 'b' * 32
    end
  end

  def test_emergency_export_without_subscriptions
    FileUtils.mkdir_p(@state)
    File.write(@file, JSON.generate(url: 'https://service.test', menu_role: 'admin'))
    env = @env.merge('RUBYOPT' => '-r./test/remote_access_stub')
    PTY.spawn(env, File.expand_path('../bin/viawisp', __dir__)) do |r, w, pid|
      assert r.expect('2. 导出独立应急节点', 5)
      w.puts '2'
      screen = r.expect('重新导出', 5).first
      refute_includes screen, '0465d74a'
      assert_includes screen, '已导出'
      w.puts
      assert r.expect('输入编号', 5)
      w.puts 'q'
      r.read
      Process.wait(pid)
      assert_predicate $?, :success?
    end
    files = Dir.glob(File.join(@state, 'exports', '*.yaml'))
    assert_equal 1, files.size
    assert_equal 0600, File.stat(files.first).mode & 0777
    assert_includes File.read(files.first), '0465d74a'
  end

  def test_daily_menu
    login('admin', @admin)
    File.write(@file, JSON.generate(url: @origin, menu_role: 'admin'))
    @subscriptions = [{id: 'daily', name: '日常', pid: 'default', paused: 0}]
    PTY.spawn(@env, File.expand_path('../bin/viawisp', __dir__)) do |r, w, pid|
      screen = r.expect('输入编号', 5).first
      assert_includes screen, '1. 查看运行状态'
      assert_includes screen, '2. 订阅地址与二维码'
      assert_includes screen, '3. 导出订阅文件'
      assert_includes screen, '4. 立即更新订阅'
      assert_includes screen, '5. 检查并更新服务端'
      refute_match(/授权|MCP|诊断与恢复|管理采集/, screen)
      w.puts 'q'
      r.read
      Process.wait(pid)
      assert_predicate $?, :success?
    end
  end

  def test_empty_admin_dashboard_only_offers_updates
    login('admin', @admin)
    File.write(@file, JSON.generate(url: @origin, menu_role: 'admin'))
    @calls.clear
    PTY.spawn(@env, File.expand_path('../bin/viawisp', __dir__)) do |r, w, pid|
      screen = r.expect('输入编号', 5).first
      assert_includes screen, '暂无订阅，请由 Agent 创建'
      assert_includes screen, '1. 检查并更新服务端'
      refute_match(/授权|MCP|管理采集|2\. /, screen)
      w.puts 'q'
      r.read
      Process.wait(pid)
      assert_predicate $?, :success?
    end
    assert_equal [['/api/v2/subscriptions', :admin]], @calls
  end

  def test_recovery_menu_pauses_without_contacting_cloud
    File.write(File.join(@home, 'ruby'), "#!/bin/sh\nexec /usr/bin/ruby -r./test/keychain_stub \"$@\"\n", perm: 0700)
    @env['PATH'] = "#{@home}:#{ENV.fetch('PATH')}"
    login('admin', @admin)
    @calls.clear
    directory = File.join(@state, 'openclash')
    Dir.mkdir(directory, 0700)
    service = Digest::SHA256.hexdigest(JSON.generate(@origin))[0, 24]
    ssh = {host: 'router.test'}
    connection = Digest::SHA256.hexdigest(JSON.generate([service, ssh]))[0, 24]
    record = {version: 1, service: service, ssh: ssh, subscription_id: 'daily'}
    File.write(File.join(directory, connection + '.json'), JSON.generate(record), perm: 0600)
    owner = 'a' * 32 + ':' + service + ':daily'
    File.write(File.join(@home, 'ssh'), <<~RUBY, perm: 0700)
      #!/usr/bin/ruby
      require 'json'
      abort unless ARGV[-2]=='router.test'
      case ARGV.last.split.last
      when 'probe' then puts 'running-policy #{owner}'
      when 'resources' then puts 'aarch64 #{'c' * 64} 1 20 20 60000 1 2 3 80000'
      when 'recover'
        abort unless STDIN.gets.strip=='#{owner}' && STDIN.gets.strip=='#{'c' * 64}'
        STDIN.gets
        task=JSON.parse(STDIN.gets)
        abort unless STDIN.read.start_with?("\\x7fELF")
        file=File.join(Dir.home,'paused')
        paused=File.exist?(file)
        backup='b'*24
        if task['action']=='status'
          route={kind:'youtube',mode:paused ? 'paused' : 'auto',event:paused ? 'pause' : 'enable',nodes:[1,2],
                 current:2,expected:2,previous:1,changed_at:0,cooldown_seconds:0}
          puts JSON.generate(status:'configured',state:'ready',backup:backup,routes:[route])
        elsif task['action']=='pause' && task['kind']=='youtube'
          if task['revision']=='d'*24
            File.write(file,'ok')
            puts JSON.generate(status:'paused',backup:backup)
          else
            puts JSON.generate(status:'ready',backup:backup,revision:'d'*24)
          end
        else
          abort
        end
      else
        abort
      end
    RUBY
    PTY.spawn(@env, File.expand_path('../bin/viawisp', __dir__), 'recover') do |r, w, pid|
      assert r.expect('本地恢复', 8)
      w.puts '1'
      assert r.expect('1. 安全暂停', 12)
      w.puts '1'
      assert r.expect('选择专用组', 6)
      w.puts '1'
      assert r.expect('2. 确认执行', 12)
      refute File.exist?(File.join(@home, 'paused'))
      w.puts '2'
      assert r.expect('状态 paused', 15)
      r.read
      Process.wait(pid)
      assert_predicate $?, :success?
    end
    assert_empty @calls
    assert File.exist?(File.join(@home, 'paused'))
  end

  def test_live_node_menu_shows_final_names_and_direct_without_refreshing
    login('admin', @admin)
    File.write(@file, JSON.generate(url: @origin, menu_role: 'admin'))
    @calls.clear
    @subscriptions = [{id: 'daily', name: '日常', pid: 'default', paused: 0}]
    node = Open3.capture2('node', '-p', 'process.execPath').first.strip
    File.write(File.join(@home, 'node'), <<~RUBY, perm: 0700)
      #!/usr/bin/ruby
      require 'json'
      exec(#{node.inspect}, *ARGV) unless ARGV.first.to_s.end_with?('/openclash-tui.mjs')
      request = JSON.parse(STDIN.read)
      id = 'c' * 24
      if request['name'] == 'openclash_plan'
        puts JSON.generate(next:{connections:[{connection_id:id,ssh:{host:'router.test'}}]})
      else
        abort unless request['name'] == 'viawisp_status' &&
                     request['args'] == {'connection_id'=>id,'view'=>'selection','include_names'=>true}
        puts JSON.generate(protocol:1,outcome:'selection',next:{kind:'done',message:'已核对'},
                           data:{connection_id:id,subscription_id:'daily',checked_at:100,publication_current:false,
                                 selections:{youtube:{state:'node',name:'KR04'},ps5:{state:'direct'}}})
      end
    RUBY
    @env['PATH'] = "#{@home}:#{ENV.fetch('PATH')}"
    PTY.spawn(@env, File.expand_path('../bin/viawisp', __dir__), 'maintenance') do |r, w, pid|
      screen = r.expect('输入编号', 7).first
      assert_includes screen, '6. 查看 YouTube 和 PS5 当前节点'
      refute_match(/授权|管理采集|MCP/, screen)
      w.puts '6'
      assert r.expect('YouTube  KR04', 7)
      assert r.expect('PS5  DIRECT（直连）', 7)
      assert r.expect('按软路由正在使用的订阅快照核对', 5)
      assert r.expect('按回车继续', 5)
      w.puts
      assert r.expect('查看 YouTube 和 PS5 当前节点', 5)
      w.puts 'q'
      r.read
      Process.wait(pid)
      assert_predicate $?, :success?
    end
    assert_equal [['/api/v2/subscriptions', :admin]], @calls.uniq
  end

  def test_cloud_report_distinguishes_network_failure_and_sync
    @analysis = {status: 'available', groups: [], activity: [], network_health: {
      level: 'critical', windows: 4, excluded: 0, issues: ['mass_failure'],
      groups: [{group: 2, expected: 86, tested: 86, failed: 85, eligible: 1, success_pct: 1.16,
                coverage_pct: 100, issues: ['mass_failure']}]},
      sync: {state: 'derived', base: 'a'*12, delivered: 'b'*12, observed: 'c'*12, archived: nil,
             published_at: Time.now.utc.iso8601, last_match_at: Time.now.to_i, changes: {added: 0, removed: 0, changed: 0}}}
    check_cloud_menu
  end

  def test_cloud_menu_needs_no_local_router_record
    check_cloud_menu
  end

  def check_cloud_menu
    # The SDK filters RUBYOPT for subprocesses. Keep the Keychain stand-in inside the test HOME.
    File.write(File.join(@home, 'ruby'), "#!/bin/sh\nexec /usr/bin/ruby -r./test/keychain_stub \"$@\"\n", perm: 0700)
    @env['PATH'] = "#{@home}:#{ENV.fetch('PATH')}"
    login('admin', @admin)
    File.write(@file, JSON.generate(url: @origin, menu_role: 'admin'))
    @calls.clear
    @subscriptions = [{id: 'daily', name: '日常', pid: 'default', paused: 0}]
    @router = {router_id: 'a' * 32, subscription_id: 'daily', state: 'waiting', last_sample: nil,
               available_kib: nil, rss_kib: nil, snapshots: nil, delay_nodes: 0}
    PTY.spawn(@env, File.expand_path('../bin/viawisp', __dir__), 'maintenance') do |r, w, pid|
      assert r.expect('5. 查看软路由云端分析', 5)
      w.puts '5'
      assert r.expect('1. 查看近 24 小时网页延迟和流量', 8)
      w.puts '1'
      if @analysis
        assert r.expect('家庭网络  严重异常', 8)
        assert r.expect('已测 86/86 · 失败 85 · 成功率 1.16%', 5)
        assert r.expect('最近确认一致', 5)
        assert r.expect('新增 0 · 删除 0 · 变更 0', 5)
      else
        assert r.expect('状态 missing', 8)
      end
      assert r.expect('按回车继续', 5)
      w.puts
      assert r.expect('查看软路由云端分析', 5)
      w.puts 'q'
      r.read
      Process.wait(pid)
      assert_predicate $?, :success?
    end
    assert_equal %w[/api/v2/subscriptions /api/v2/health /api/v2/routers] +
                 ["/api/v2/routers/#{@router[:router_id]}/analysis"], @calls.map(&:first).uniq
  end

  def test_home_ranking_is_read_only
    File.write(File.join(@home, 'ruby'), "#!/bin/sh\nexec /usr/bin/ruby -r./test/keychain_stub \"$@\"\n", perm: 0700)
    @env['PATH'] = "#{@home}:#{ENV.fetch('PATH')}"
    login('admin', @admin)
    File.write(@file, JSON.generate(url: @origin, menu_role: 'admin'))
    @subscriptions = [{id: 'daily', name: '日常', pid: 'default', paused: 0, home_priority: {enabled: true, serving: false}}]
    @router = {router_id: 'a' * 32, subscription_id: 'daily', state: 'healthy', last_sample: Time.now.to_i,
               available_kib: 100000, rss_kib: 12300, snapshots: 21, delay_nodes: 3}
    PTY.spawn(@env, File.expand_path('../bin/viawisp', __dir__), 'maintenance') do |r, w, pid|
      assert r.expect('当前下载沿用基础分组', 5)
      assert r.expect('5. 查看软路由云端分析', 5)
      w.puts '5'
      screen = r.expect('3. 家庭网络排序', 10).first
      refute_match(/撤销|授权|同步到订阅/, screen)
      w.puts '3'
      assert r.expect('预览 #2 · 中位 51 ms', 10)
      screen = r.expect('按回车继续', 5).first
      refute_match(/预览开启|预览合并|确认开启/, screen)
      w.puts
      assert r.expect('查看软路由云端分析', 5)
      w.puts 'q'
      r.read
      Process.wait(pid)
      assert_predicate $?, :success?
    end
    assert_nil @priority_writes
  end

  def test_business_menu_is_read_only
    File.write(File.join(@home, 'ruby'), "#!/bin/sh\nexec /usr/bin/ruby -r./test/keychain_stub \"$@\"\n", perm: 0700)
    @env['PATH'] = "#{@home}:#{ENV.fetch('PATH')}"
    login('admin', @admin)
    File.write(@file, JSON.generate(url: @origin, menu_role: 'admin'))
    @subscriptions = [{id: 'daily', name: '日常', pid: 'default', paused: 0, home_priority: {enabled: true, serving: true},
                       scene_priority: {ps5: {enabled: true, serving: false}}}]
    @router = {router_id: 'a' * 32, subscription_id: 'daily', state: 'healthy', last_sample: Time.now.to_i,
               available_kib: 100000, rss_kib: 12300, snapshots: 21, delay_nodes: 2}
    report = {enabled: false, supported: true, calibrated: false, batches: 0, measured_at: nil, valid_until: nil,
              reason: 'passive', top: [], published: []}
    cost = {multiplier: 0.5, state: 'normal', remaining_mib: 12800, expires_at: Time.now.to_i + 864000,
            daily_mib: 2560, fetched_at: Time.now.to_i}
    @business = {youtube: report.merge(cost_aware: true, economy: [{index: 2, cost: cost}]), ps5: report.merge(enabled: true)}
    PTY.spawn(@env, File.expand_path('../bin/viawisp', __dir__), 'maintenance') do |r, w, pid|
      assert r.expect('PS5  已开启 · 暂无专项排名', 5)
      assert r.expect('5. 查看软路由云端分析', 5)
      w.puts '5'
      screen = r.expect('3. 家庭网络排序', 10).first
      refute_match(/撤销|授权|同步到订阅/, screen)
      w.puts '3'
      assert r.expect('YouTube · 视频优选 · 已关闭 · 纯观察', 10)
      assert r.expect('家庭测速省流备用 #2 · 0.5 倍 · 余量 12800 MiB', 5)
      assert r.expect('日均可用约 2560 MiB', 5)
      screen = r.expect('按回车继续', 5).first
      refute_match(/预览开启|预览合并|确认开启/, screen)
      w.puts
      assert r.expect('查看软路由云端分析', 5)
      w.puts 'q'
      r.read
      Process.wait(pid)
      assert_predicate $?, :success?
    end
    assert_nil @priority_writes
  end

  def test_tui_refresh_waits_for_publication
    login('admin', @admin)
    login('operator', @operator)
    @subscription = {id: 'daily', name: '日常', pid: 'default', paused: 0}
    @job_states = [{state: 'running'}, {state: 'done', result: {passed: 5, isolated: 2, sources: [{state: 'cache'}]}},
                   {state: 'failed', result: {error: 'node_count_guard'}},
                   {state: 'failed', result: {error: 'build_failed', diagnostic: {
                     code: 'source_format', source_index: 2, message: 'private-message', advice: 'private-advice'}}}]
    @calls.clear
    PTY.spawn(@env, File.expand_path('../bin/viawisp', __dir__)) do |r, w, pid|
      ['可用节点 5', '更新失败，可用节点数低于保留阈值', '构建时的第 2 个来源，来源格式异常', '已暂停，无法更新'].each_with_index do |expected, index|
        assert r.expect('立即更新订阅', 5)
        w.puts '4'
        assert r.expect('服务器正在检测', 5) if index.zero?
        assert r.expect(expected, 6)
        feedback = r.expect('按回车继续', 5)
        assert feedback
        refute_includes feedback.first, 'AI 节点'
        assert_includes feedback.first, '使用缓存 1 个' if index.zero?
        assert_includes feedback.first, '已隔离 2 个配置无效的节点' if index.zero?
        refute_includes feedback.first, 'private-'
        assert_includes feedback.first, 'Mihomo' if index == 2
        @subscription[:paused] = 1 if index == 2
        w.puts
      end
      assert r.expect('立即更新订阅', 5)
      w.puts 'q'
      r.read
      Process.wait(pid)
      assert_predicate $?, :success?
    end
    assert_equal 3, @calls.count { |path, role| path.end_with?('/refresh') && role == :operator }
    assert_equal 4, @calls.count { |path, _| path.end_with?('/jobs/refresh1') }
  end

  def test_tui_distinguishes_subscriptions_with_the_same_name
    @env['TZ'] = 'Asia/Shanghai'
    login('operator', @operator)
    @subscriptions = [
      {id: 'paused-other', name: '日常·三机场', pid: 'other', paused: 1},
      {id: 'daily', name: '日常·三机场', pid: 'default', paused: 0,
       updated_at: '2026-12-18T18:26:05+00:00',
       summary: {passed: 5, candidates: 8, sources: [
                   {state: 'online', passed: 4, duplicates: 1, excluded: 2, tested: 5, unreachable: 1, filtered: 0},
                   {state: 'cache', passed: 1, duplicates: 2, excluded: 0, tested: 3, unreachable: 1, filtered: 1}],
                 ai: 2, preferred: {name: '示例机场 | 🇯🇵JP08 / 4.0x🌟'},
                 expires_at: '排除到期字段', remaining_bytes: '排除流量字段'}}
    ]
    @job_states = [{state: 'done'}]
    @calls.clear
    PTY.spawn(@env, File.expand_path('../bin/viawisp', __dir__), 'maintenance') do |r, w, pid|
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
      assert_includes detail.first, '实测 8 个 · 不可达 2 个 · 策略过滤 1 个'
      assert_includes detail.first, '去重 3 个 · 关键字排除 2 个'
      assert_includes detail.first, '订阅来源  共 2 个 · 在线 1 个 · 使用缓存 1 个'
      assert_includes detail.first, '缓存贡献  1/5 个可用节点 · 20.0%'
      refute_match(/AI 首选|AI 节点|JP08/, list.first + detail.first)
      assert_includes detail.first, "服务地址  #{@origin}"
      refute_match(/排除到期字段|排除流量字段/, list.first + detail.first)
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
    router = wizard(skipped: true, service: "\e[B\e[B\r")
    assert_includes router, 'OpenClash 软路由 my-router'
    refute_includes router, '空白主机'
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
    assert_includes guide, '查看日常订阅已有的测速报告'
    assert_includes guide, '电脑无需常驻'
    assert_includes guide, '单次诊断指定节点'
    refute_includes guide, '请在实际使用的设备和网络上运行插件'
    assert_includes guide, '基础模式只需在各设备导入同一订阅'
    assert_includes guide, 'OpenClash 软路由 my-router'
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
