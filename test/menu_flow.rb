# Run with MIHOMO_CORE=/path/to/mihomo ruby test/menu_flow.rb
# Uses a real kernel and controller, local substitutes for internet probes.
require 'tmpdir'
require 'pty'
require 'io/console'
require 'expect'
require 'socket'
require 'webrick'
require 'yaml'
require 'json'
require 'fileutils'
require 'net/http'
require 'timeout'
require 'open3'
require 'securerandom'

project = File.expand_path('..', __dir__)
core = ENV.fetch('MIHOMO_CORE', File.expand_path('~/Library/Application Support/com.metacubex.ClashX.meta/.private_core/com.metacubex.ClashX.ProxyConfigHelper.meta'))
abort '请通过 MIHOMO_CORE 指定本地 Mihomo 内核' unless File.executable?(core)
Dir.mktmpdir('pilot-flow-') do |dir|
  state = File.join(dir, '.config/viawisp')
  home = File.join(dir, '.config/clash.meta')
  FileUtils.mkdir_p([File.join(state, 'cache'), home])
  controller_port = TCPServer.open('127.0.0.1', 0) { |s| s.addr[1] }
  server = WEBrick::HTTPServer.new(BindAddress: '127.0.0.1', Port: 0, AccessLog: [], Logger: WEBrick::Log.new(File::NULL))
  requests = []
  server.mount_proc('/') do |req, res|
    requests << req.path
    case req.path
    when '/sub'
      if File.exist?(File.join(dir, 'offline'))
        res.status = 410
      else
        res.body = YAML.dump('proxies' => [{'name' => 'JP Tokyo 01', 'type' => 'direct'}])
      end
    when '/204' then res.status = 204
    when '/rules' then res.body = "sample.example.org\n"
    when '/ippure'
      next res.status = 503 if File.exist?(File.join(dir, 'ippure-offline'))
      res.body = JSON.generate(ip: '203.0.113.9', countryCode: 'JP', fraudScore: 50, isResidential: false, isBroadcast: true)
    when '/trace' then res.body = "ip=203.0.113.9\n"
    when '/ai' then res.body = 'ok'
    else res.status = 404
    end
  end
  worker = Thread.new { server.start }
  url = "http://127.0.0.1:#{server.config[:Port]}"
  base = YAML.load_file(File.join(project, 'templates/base.yaml'))
  base.merge!('mixed-port' => 0, 'external-controller' => "127.0.0.1:#{controller_port}")
  base['rule-providers'].each_value { |v| v.replace('type' => 'inline', 'behavior' => 'domain', 'payload' => ['example.org']) }
  File.write(File.join(state, 'base.yaml'), YAML.dump(base))
  File.write(File.join(state, 'menu-settings.json'), JSON.generate(core: core))
  reputation = {'203.0.113.9' => {checked_at: Time.now.to_i, result: {location: {country_code: 'JP'}, detections: {risk: 2}}}}
  File.write(File.join(state, 'cache/proxycheck.json'), JSON.generate(reputation))
  # Route the fixed third-party probe URLs to the local HTTP fixture.
  fixture = File.join(dir, 'fixture.rb')
  File.write(fixture, <<~CODE)
    require #{File.join(project, 'test/keychain_stub').inspect}
    TracePoint.new(:call) do |event|
      next unless event.method_id == :run_pipeline
      event.disable
      [:AI_TEST_URL, :EXIT_IP_URL, :IPPURE_URL].each { |key| Object.send(:remove_const, key) }
      Object.const_set(:AI_TEST_URL, '#{url}/ai')
      Object.const_set(:IPPURE_URL, '#{url}/ippure')
      Object.const_set(:EXIT_IP_URL, '#{url}/trace')
    end.enable
    # Keep every sync test isolated from other running desktop clients.
    TracePoint.new(:end) do |event|
      next unless event.self.to_s == 'PilotMihomoClients'
      event.disable
      PilotMihomoClients.prepend(Module.new do
        def running_mihomo_clients
          super.select { |client| client[:root] == #{home.inspect} }
        end
      end)
    end.enable
  CODE
  initial = File.join(home, 'initial.yaml')
  File.write(initial, YAML.dump(base.merge('rules' => ['MATCH,DIRECT'])))
  kernel = spawn(core, '-d', home, '-f', initial, out: File.join(dir, 'kernel.log'), err: [:child, :out])
  begin
    Timeout.timeout(5) do
      loop do
        begin
          TCPSocket.open('127.0.0.1', controller_port, &:close)
          break
        rescue Errno::ECONNREFUSED
          sleep 0.05
        end
      end
    end
    env = {'PILOT_MENU' => 'advanced', 'HOME' => dir, 'TERM' => 'xterm-256color', 'OFFERPILOT_API_PORT' => controller_port.to_s,
           'OFFERPILOT_API_SECRET' => nil, 'RUBYOPT' => "-r#{fixture}", 'OFFERPILOT_TEST_URL' => "#{url}/204"}
    PTY.spawn(env, File.join(project, 'bin/viawisp.rb')) do |r,w,pid|
      r.winsize = [32, 100]
      wait = ->(str) { raise "未出现：#{str}" unless r.expect(str, 15) }
      send_key = ->(s) { w.write(s); w.flush }
      begin
        wait.call('q 退出'); send_key.call("\r")
        wait.call('订阅名称'); send_key.call("测试来源\n")
        wait.call('输入时隐藏'); send_key.call("#{url}/sub\n")
        wait.call('按回车继续'); send_key.call("\n")
        wait.call('❯ 2. 预演并检查配置'); wait.call('q 退出'); send_key.call("\e[B")
        wait.call('选择导出路径'); wait.call('q 退出'); send_key.call("\e[B")
        wait.call('＋ 添加订阅'); wait.call('2. 测试来源'); wait.call('q 退出'); send_key.call("\e[C")
        wait.call('❯ 1. ＋ 添加订阅'); wait.call('Esc 返回'); send_key.call("\e[D")
        wait.call('❯ 4. 管理订阅'); wait.call('q 退出'); send_key.call('7')
        [core, home, state].each_with_index do |current, offset|
          wait.call('Esc 返回'); send_key.call((offset + 2).to_s)
          source = offset.zero? ? '自定义' : '默认'
          wait.call("当前路径（#{source}）：#{current}")
          wait.call('新路径（Esc 或留空返回）：'); send_key.call("\e")
          wait.call("❯ #{offset + 2}. 更换")
        end
        wait.call('Esc 返回'); send_key.call("\e")
        wait.call('❯ 7. 设置与诊断'); wait.call('q 退出'); send_key.call('2')
        wait.call('预览完成，配置已通过内核校验')
        raise '预演写入了目标配置' if File.exist?(File.join(home, 'offerpilot.yaml'))
        wait.call('按回车继续'); send_key.call("\n")
        wait.call('Esc 返回'); send_key.call("\e[B")
        wait.call('Esc 返回'); send_key.call("\r")
        wait.call('普通可用节点'); wait.call('Esc 返回'); send_key.call('1')
        wait.call('Esc 返回'); send_key.call('1')
        wait.call('Ai 结果：首选 · Ai 推荐分 81.52'); wait.call('按回车继续'); send_key.call("\n")
        wait.call('Esc 返回'); send_key.call("\e")
        wait.call('Esc 返回'); send_key.call("\r")
        wait.call('已生成并加载'); wait.call('按回车继续'); send_key.call("\n")
        wait.call('q 退出'); send_key.call('q')
        Timeout.timeout(8) do
          begin
            loop { r.readpartial(1024) }
          rescue EOFError, Errno::EIO
            Process.wait(pid)
          end
        end
        raise '菜单退出失败' unless $?.success?
      ensure
        Process.kill('TERM', pid) rescue nil
      end
    end
    target = YAML.load_file(File.join(home, 'offerpilot.yaml'))
    summary = JSON.parse(File.read(File.join(state, 'menu-history.json')))
    raise '同步摘要错误' unless summary['sync'] && summary['last'].values_at('passed','ai','loaded') == [1,1,true]
    ai = JSON.parse(Net::HTTP.new('127.0.0.1', controller_port, nil).get('/proxies/Ai').body)
    raise '控制器未应用生成的节点' unless ai['all'] == target['proxies'].map { |p| p['name'] }
    detail = summary.fetch('detection').fetch('details').first
    raise '评分来源未保存' unless detail.values_at('ippure_risk', 'proxycheck_risk', 'residential', 'broadcast') == [50, 2, false, true]
    raise '双源评分错误' unless ai['all'].first.end_with?('【纯净度 69.2/100】')
    raise '应用预演时重新拉取了订阅' unless requests.count('/sub') == 1
    binary = File.join(project, 'bin/viawisp.rb')
    PTY.spawn(env.merge('TERM' => 'dumb'), binary) do |r,w,pid|
      Timeout.timeout(20) do
        wait = ->(s) { raise "未出现：#{s}" unless r.expect(s, 10) }
        wait.call('输入编号'); w.puts '5'
        wait.call('输入编号'); w.puts '1'
        wait.call('输入完整域名'); w.puts 'Example.ORG'
        wait.call('按回车继续'); w.puts
        wait.call('输入编号'); w.puts '3'
        wait.call('保存到'); w.puts File.join(dir, 'export.yaml')
        wait.call('配置已生成'); wait.call('按回车继续'); w.puts
        wait.call('输入编号'); w.puts '0'
        r.read rescue nil
        Process.wait(pid)
      end
    end
    exported = YAML.load_file(File.join(dir, 'export.yaml'))
    raise '代理域名规则缺失' unless exported.fetch('rules').include?('DOMAIN-SUFFIX,example.org,Proxies')
    cli = lambda do |args, input = ''|
      out, err, status = Open3.capture3(env, binary, *args, stdin_data: input)
      raise "命令失败：#{args.first} #{out} #{err}" unless status.success?
      out
    end
    cli.call(%w[sub add backup], "#{url}/sub\n")
    cli.call(%w[sub edit backup], "#{url}/sub\n")
    raise '订阅列表缺失' unless cli.call(%w[sub list]).include?('backup')
    cli.call(%w[sub remove backup])
    cli.call(['build', '--core', core, '-o', File.join(dir, 'cli.yaml')])
    cli.call(['sync', '--dry-run', '--core', core])
    cli.call(['sync', '--core', core])
    target_path = File.join(home, 'offerpilot.yaml')
    previous = File.binread(target_path)
    PTY.spawn(env.merge('TERM' => 'dumb'), binary) do |r,w,pid|
      Timeout.timeout(45) do
        wait = ->(s) { raise "未出现：#{s}" unless r.expect(s, 8) }
        choose = ->(n) { wait.call('输入编号'); w.puts n }
        choose.call(8); choose.call(1)
        wait.call('给分组起名'); w.puts '我的 AI'
        choose.call(2); choose.call(2)
        wait.call('输入要交给这个组的域名'); w.puts 'tools.example.org'
        choose.call(1); wait.call('按回车继续'); w.puts
        choose.call(5); choose.call(2)
        wait.call('要查询的域名'); w.puts 'chat.tools.example.org'
        wait.call('chat.tools.example.org → 我的 AI'); wait.call('需实际连接确认')
        wait.call('按回车继续'); w.puts
        choose.call(2); wait.call('新增 1'); wait.call('预览完成')
        wait.call('按回车继续'); w.puts
        # A concurrent settings change between preview and recheck must require consent.
        registry = File.join(state, 'proxy-domains.json')
        File.write(registry, JSON.generate(%w[example.org changed.example.net]))
        choose.call(1); wait.call('预演过期或输入已变化'); wait.call('按回车继续'); w.puts
        choose.call(1)
        choose.call(2); wait.call('预览完成'); wait.call('按回车继续'); w.puts
        File.write(registry, JSON.generate(%w[example.org changed-again.example.net]))
        choose.call(3); wait.call('重新检测的配置与预演不同'); choose.call(1)
        wait.call('已取消加载'); wait.call('按回车继续'); w.puts
        raise '取消时覆盖了目标配置' unless File.binread(target_path) == previous
        choose.call(1); wait.call('已生成并加载'); wait.call('按回车继续'); w.puts
        loaded = YAML.load_file(target_path)
        group = loaded.fetch('proxy-groups').find { |g| g['name'] == '我的 AI' }
        raise '自定义策略或成员错误' unless group && group['type'] == 'url-test' && group['proxies'] == ai['all']
        rules = loaded.fetch('rules')
        raise '自定义域名没有优先于通用 Ai 规则' unless rules.index('DOMAIN-SUFFIX,tools.example.org,我的 AI') < rules.index('RULE-SET,ai,Ai')
        backup = File.join(home, '.offerpilot.previous.yaml')
        raise '旧配置备份有误' unless File.binread(backup) == previous && (File.stat(backup).mode & 0777) == 0600
        choose.call(6); wait.call('按回车继续'); w.puts
        choose.call(3); choose.call(2)
        wait.call('已生成并加载'); wait.call('按回车继续'); w.puts
        raise '回退内容有误' unless File.binread(target_path) == previous
        running = JSON.parse(Net::HTTP.new('127.0.0.1', controller_port, nil).get('/proxies').body)
        raise '回退后仍有自定义组' if running.fetch('proxies').key?('我的 AI')
        choose.call(0)
        r.read rescue nil
        Process.wait(pid)
      end
    end
    # Edit the default Ai group, redirect the built-in role, then remove Final.
    PTY.spawn(env.merge('TERM' => 'dumb'), binary) do |r, w, pid|
      Timeout.timeout(30) do
        wait = ->(str) { raise "未出现：#{str}" unless r.expect(str, 8) }
        choose = ->(n) { wait.call('输入编号'); w.puts n }
        choose.call(8); choose.call(4); choose.call(3)
        wait.call('新的组名'); w.puts '应用代理'
        wait.call('按回车继续'); w.puts
        choose.call(8); choose.call(4); choose.call(1); choose.call(3); choose.call(1)
        wait.call('输入要交给这个组的域名'); w.puts
        choose.call(1); wait.call('按回车继续'); w.puts
        choose.call(8); choose.call(4); choose.call(5); choose.call(3)
        wait.call('按回车继续'); w.puts
        choose.call(8); choose.call(5); choose.call(2); choose.call(2)
        wait.call('按回车继续'); w.puts
        choose.call(5); choose.call(3); choose.call(1); choose.call(1)
        wait.call('输入匹配值'); w.puts 'ads.example.org'
        choose.call(2); choose.call(1); wait.call('按回车继续'); w.puts
        wait.call('最近成功同步'); choose.call(0)
        r.read rescue nil
        Process.wait(pid)
      end
    end
    # An Ai-sourced custom group still exists; make the exit non-JP to verify
    # that an empty Ai candidate list cannot block unrelated groups.
    FileUtils.touch(File.join(dir, 'ippure-offline'))
    reputation['203.0.113.9'][:result][:location][:country_code] = 'US'
    File.write(File.join(state, 'cache/proxycheck.json'), JSON.generate(reputation))
    cli.call(['sync', '--core', core])
    loaded = YAML.load_file(target_path)
    File.delete(File.join(dir, 'ippure-offline'))
    raise '单源回退失败' unless requests.include?('/trace') && loaded['proxies'].first['name'].end_with?('【纯净度 98/100】')
    app = loaded['proxy-groups'].find { |g| g['name'] == '应用代理' }
    raise '默认组未按编辑后的策略加载' unless app['type'] == 'select' && app['proxies'].size == 1 && app['proxies'] != ['REJECT']
    raise '已删除的默认组仍存在' if loaded['proxy-groups'].any? { |g| %w[Ai Final].include?(g['name']) }
    raise '默认规则指向错误' unless loaded['rules'].last == 'MATCH,应用代理' && loaded['rules'].include?('RULE-SET,ai,应用代理')
    raise '拒绝规则未加载' unless loaded['rules'].include?('DOMAIN-SUFFIX,ads.example.org,REJECT')
    key = SecureRandom.urlsafe_base64(32)
    publisher = File.join(project, 'server/subscriptions.py')
    Open3.popen2({'PILOT_SUBSCRIPTION_ADMIN_KEY' => key}, 'python3', publisher,
                 '--port', '0', '--data-dir', File.join(dir, 'published')) do |stdin, stdout, process|
      stdin.close
      begin
        # A cold Python start and HTTPServer's hostname lookup can be slow on hosted macOS.
        raise '订阅测试服务在 45 秒内未就绪' unless IO.select([stdout], nil, nil, 45)
        ready = stdout.gets
        raise '订阅测试服务未返回本地监听地址' unless ready&.match?(/\AListening on 127\.0\.0\.1:\d+\s*\z/)
        port = Integer(ready.split(':').last)
        origin = "http://127.0.0.1:#{port}"
        http = Net::HTTP.new('127.0.0.1', port, nil)
        api = '/api/v1/subscriptions'
        admin = {'Authorization' => "Bearer #{key}"}
        raise '管理 API 未授权时仍可使用' unless http.get(api).code == '401'
        original = File.binread(target_path)
        base['secret'] = 'local-controller-secret'
        base['rule-providers']['apple_domain'] = {'type' => 'http', 'format' => 'text', 'behavior' => 'domain',
                                                       'url' => "#{url}/rules", 'path' => './apple-local.txt'}
        File.write(File.join(state, 'base.yaml'), YAML.dump(base))
        PTY.spawn(env.merge('TERM' => 'dumb'), binary) do |r, w, pid|
          Timeout.timeout(40) do
            wait = ->(str) { r.expect(str, 8) || raise("未出现：#{str}") }
            choose = ->(n) { wait.call('输入编号'); w.puts n }
            choose.call(9); wait.call('服务器 未连接')
            choose.call(5); wait.call('输入订阅服务器地址'); w.puts origin
            wait.call('输入服务器管理密钥'); w.puts key
            wait.call('设置已保存'); wait.call('按回车继续'); w.puts
            choose.call(9); choose.call(1); wait.call('输入新订阅地址的名称'); w.puts '测试发布'
            choose.call(1)
            match = wait.call(%r{http://127\.0\.0\.1:\d+(/subscriptions/[A-Za-z0-9_-]{43}\.yaml)})
            path = match[1]
            wait.call('按回车继续')
            first = http.get(path)
            raise '订阅未下载' unless first.code == '200' && first['Cache-Control'] == 'no-store'
            raise 'HEAD 订阅失败' unless http.head(path).code == '200'
            profile = YAML.safe_load(first.body, aliases: true)
            raise '发布配置缺少节点、规则或分组' unless %w[proxies proxy-groups rules rule-providers].all? { |k| profile.fetch(k).any? }
            raise '发布配置包含桌面设置' if %w[external-controller secret mixed-port].any? { |k| profile.key?(k) }
            raise '远程规则集不应包含本机缓存路径' if profile['rule-providers']['apple_domain'].key?('path')
            entries = JSON.parse(http.get(api, admin).body)
            raise '列表不应包含订阅令牌' unless entries.size == 1 && !entries.first.key?('token')

            # Default menu must still work with a V1-only server.
            archive = Open3.capture2('npm', 'pack', '--ignore-scripts', '--silent', '--pack-destination', dir, chdir: project)
            raise '无法打包 Viawisp' unless archive.last.success?
            raise '无法解包 Viawisp' unless system('tar', '-xf', File.join(dir, archive.first.strip), '-C', dir)
            script_dir = File.realpath(File.join(dir, 'package', 'bin'))
            PTY.spawn(env.merge('TERM' => 'dumb'), File.join(script_dir, 'viawisp')) do |input, output, child|
              stem = File.join(script_dir, "viawisp-#{entries.first.fetch('id')}")
              ["#{stem}.yaml", "#{stem}-2.yaml"].each do |exported|
                raise '缺少极简菜单' unless input.expect('3. 导出订阅文件', 5)
                output.puts '3'
                result = input.expect(/(?:已导出 |操作失败：)[^\r\n]+\r?\n/, 5)
                raise "没有直接导出到脚本目录：#{result&.first}" unless result&.first&.include?("已导出 #{exported}")
                raise '导出内容变化' unless File.binread(exported) == first.body.b
                raise '导出权限错误' unless File.stat(exported).mode & 0777 == 0600
                raise '没有导出完成提示' unless input.expect('按回车继续', 5)
                output.puts
              end
              raise '首次导出的文件被替换' unless File.binread("#{stem}.yaml") == first.body.b
              raise '没有返回订阅菜单' unless input.expect('3. 导出订阅文件', 5)
              output.puts '0'
              input.read rescue nil
              Process.wait(child)
            end

            bad_template = Marshal.load(Marshal.dump(base))
            bad_template['rule-providers']['apple_domain'] = {'type' => 'file', 'behavior' => 'domain', 'path' => './local-rules.yaml'}
            File.write(File.join(state, 'base.yaml'), YAML.dump(bad_template))
            w.puts
            choose.call(9); choose.call(2); choose.call(1)
            wait.call('需要可远程访问'); wait.call('按回车继续')
            raise '校验失败时已发布的配置发生变化' unless http.get(path).body == first.body
            File.write(File.join(state, 'base.yaml'), YAML.dump(base))
            File.write(File.join(state, 'proxy-domains.json'), JSON.generate(%w[example.org published.example.com]))
            w.puts
            choose.call(9); choose.call(2); choose.call(1)
            wait.call('原订阅地址继续有效'); wait.call('按回车继续')
            second = http.get(path)
            raise '原地址未更新' unless second.code == '200' && second.body.include?('DOMAIN-SUFFIX,published.example.com,Proxies')
            raise '发布改变了本地运行配置' unless original == File.binread(target_path)
            endpoint = "#{api}/#{entries.first.fetch('id')}"
            json_auth = admin.merge('Content-Type' => 'application/json')
            change = lambda do |action, fields = {}|
              result = http.patch(endpoint, JSON.generate(fields.merge('action' => action)), json_auth)
              raise "设备操作失败：#{action}" unless result.code == '204'
            end
            change.call('pause')
            raise '暂停链接仍可下载' unless http.get(path).code == '404'
            change.call('resume')
            raise '恢复链接失败' unless http.get(path).code == '200'
            change.call('rotate')
            raise '旧令牌仍有效' unless http.get(path).code == '404'
            token = JSON.parse(http.get(endpoint, admin).body).fetch('token')
            path = "/subscriptions/#{token}.yaml"
            owner = 'a' * 64
            change.call('subscribe', {'publisher' => owner})
            updated = http.put(api, JSON.generate('publisher' => owner, 'yaml' => first.body.dup.force_encoding('UTF-8')), json_auth)
            raise '批量更新失败' unless JSON.parse(updated.body)['updated'] == 1 && http.get(path).body == first.body
            w.puts
            choose.call(9); choose.call(3); choose.call(1); choose.call(2)
            wait.call('订阅地址已删除'); wait.call('按回车继续')
            raise '已删除的地址仍可下载' unless http.get(path).code == '404'
            w.puts
            choose.call(10); choose.call(2)
            wait.call('输入新配置名称'); w.puts '视频配置'
            choose.call(5); choose.call(1)
            wait.call('输入完整域名'); w.puts 'video-profile.example.net'
            wait.call('按回车继续'); w.puts
            choose.call(10); choose.call(3); choose.call(1)
            choose.call(9); choose.call(1)
            wait.call('输入新订阅地址的名称'); w.puts '视频地址'
            choose.call(2); choose.call(1)
            video_path = wait.call(%r{http://127\.0\.0\.1:\d+(/subscriptions/[A-Za-z0-9_-]{43}\.yaml)})[1]
            wait.call('按回车继续')
            rule = 'DOMAIN-SUFFIX,video-profile.example.net,Proxies'
            raise '订阅未采用所选配置' unless http.get(video_path).body.include?(rule)
            w.puts
            choose.call(9); choose.call(2); choose.call(1)
            wait.call('原订阅地址继续有效'); wait.call('按回车继续'); w.puts
            raise '更新地址误用了默认配置' unless http.get(video_path).body.include?(rule)
            choose.call(1); choose.call(2)
            wait.call('已生成并加载'); wait.call('按回车继续'); w.puts
            raise '同步未采用所选配置' unless File.read(target_path).include?(rule)
            raise '配置之间的规则未隔离' if File.read(File.join(state, 'proxy-domains.json')).include?('video-profile')
            choose.call(9); choose.call(8); choose.call(1)
            wait.call('已开启此订阅'); wait.call('按回车继续'); w.puts
            choose.call(10); choose.call(3); choose.call(2)
            choose.call(5); choose.call(1)
            wait.call('输入完整域名'); w.puts 'refresh-profile.example.net'
            wait.call('按回车继续'); w.puts
            choose.call(10); choose.call(4)
            wait.call('输入新的配置名称'); w.puts '视频新名称'
            choose.call(9); choose.call(9)
            wait.call('已更新 1 个订阅地址'); wait.call('按回车继续')
            raise '改名后自动刷新丢失绑定' unless http.get(video_path).body.include?('DOMAIN-SUFFIX,refresh-profile.example.net,Proxies')
            w.puts
            choose.call(0)
            r.read rescue nil
            Process.wait(pid)
          end
        end
        base.delete('secret')
        base['rule-providers']['apple_domain'] = {'type' => 'inline', 'behavior' => 'domain', 'payload' => ['example.org']}
        File.write(File.join(state, 'base.yaml'), YAML.dump(base))
        puts '通过：在菜单配置发布服务、生成并下载订阅、原链接更新、删除失效。'
      ensure
        Process.kill('TERM', process.pid) if process.alive?
        process.join
      end
    end
    # Worker mode uses the same real kernel and isolated test endpoints.
    worker_state = File.join(dir, 'worker-state')
    FileUtils.mkdir_p(File.join(worker_state, 'cache'))
    FileUtils.cp(File.join(state, 'cache/proxycheck.json'), File.join(worker_state, 'cache'))
    FileUtils.cp(File.join(state, 'subscriptions.json'), worker_state)
    FileUtils.cp(File.join(state, 'base.yaml'), worker_state)
    args = [binary, 'engine', '--core', core, '--state-dir', worker_state, '--home', worker_state]
    _, status = Open3.capture2e(env, *args, stdin_data: '{}')
    raise '后台引擎未能生成订阅' unless status.success? && File.file?(File.join(worker_state, 'result.yaml'))
    _, status = Open3.capture2e(env, *args, stdin_data: JSON.generate(exclude_keywords: ['Tokyo']))
    raise '过滤全部节点时仍发布' if status.success?
    # Offline sources retain the last downloaded bytes; current health is always measured.
    require 'digest'
    cache = File.join(state, 'cache', Digest::SHA256.hexdigest("#{url}/sub") + '.json')
    cached = JSON.parse(File.read(cache))
    cached['time'] -= 30 * 86400
    cached['nodes'] << {'name' => 'JP unreachable', 'type' => 'socks5', 'server' => '127.0.0.1', 'port' => 1}
    File.write(cache, JSON.generate(cached))
    original_cache = File.binread(cache)
    File.write(File.join(dir, 'offline'), '')
    Open3.capture2e(env, *args, stdin_data: '{}')
    observation = JSON.parse(File.read(File.join(worker_state, 'measurements.json'))).fetch('sources').first
    raise '缓存拉取原因未保留' unless observation.values_at('state', 'fetch_error') == %w[cache source_http]
    raise '来源观察不应包含原始地址' if observation.to_s.include?(url)
    cli.call(['sync', '--core', core])
    raise '失效订阅被更新' unless original_cache == File.binread(cache)
    loaded = YAML.load_file(target_path)
    raise '旧缓存中的失效节点仍在配置里' unless loaded.fetch('proxies').size == 1 && !loaded.to_s.include?('unreachable')
    stats = JSON.parse(cli.call(%w[status --json])).fetch('last')
    raise '缓存来源状态错误' unless stats['sources'].first['state'] == 'cache' && stats.values_at('passed','candidates') == [1,2]
    cached['nodes'].shift
    File.write(cache, JSON.generate(cached))
    cli.call(['sync', '--core', core])
    running = JSON.parse(Net::HTTP.new('127.0.0.1', controller_port, nil).get('/proxies').body).fetch('proxies')
    raise 'Clash 中保留了失效节点' if running.keys.any? { |name| name.include?('测试来源 |') }
    raise '空分组应拒绝连接' unless %w[应用代理 自动切换].all? { |name| running.fetch(name)['all'] == ['REJECT'] }
    no_configured_port = TCPServer.open('127.0.0.1', 0) { |s| s.addr[1] }
    detected_env = env.merge('TERM' => 'dumb', 'OFFERPILOT_API_PORT' => no_configured_port.to_s)
    initial_bytes = File.binread(initial)
    [true, false].each do |running_kernel|
      unless running_kernel
        Process.kill('TERM', kernel)
        Process.wait(kernel)
        kernel = nil
      end
      PTY.spawn(detected_env, binary) do |r, w, pid|
        Timeout.timeout(20) do
          wait = ->(str) { r.expect(str, 8) || raise("未出现：#{str}") }
          wait.call('输入编号'); w.puts 1
          wait.call('选择要立即同步'); wait.call('输入编号'); w.puts 1
          if running_kernel
            wait.call('同步目标：')
            wait.call('已生成并加载'); wait.call('按回车继续')
            detected = YAML.load_file(File.join(home, 'viawisp.yaml'))
            raise '控制器地址未保留' unless detected['external-controller'] == base['external-controller']
            raise '客户端原配置被覆盖' unless File.binread(initial) == initial_bytes
          else
            wait.call('未识别到可同步的本机 Mihomo 应用')
            wait.call('按回车继续')
          end
          w.puts
          wait.call('输入编号'); w.puts 0
          r.read rescue nil
          Process.wait(pid)
        end
      end
    end
    puts '通过：自动发现独立 Mihomo、保留客户端源配置、未找到目标时提示。'
    puts '通过：旧缓存重新检测、不可用节点从真实控制器移除、全失效时拒绝代理流量、CLI 状态。'
    puts '通过：自定义组向导、子域名查询、预演差异确认、真实控制器加载与回退。'
    puts '通过：编号菜单、代理域名、导出与 sub / build / sync 原有命令。'
    puts "本地探测请求：#{requests.group_by(&:itself).transform_values(&:size)}"
    puts '通过：真实 Mihomo 内核已加载隔离配置，预演和同步均已完成。'
  ensure
    Process.kill('TERM', kernel) rescue nil
    Process.wait(kernel) rescue nil
    server.shutdown
    worker.join
  end
end
