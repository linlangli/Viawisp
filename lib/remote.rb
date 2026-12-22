# frozen_string_literal: true

require 'securerandom'
require 'open3'
require_relative 'device_probe'
require_relative 'core/extensions'

class PilotRemote < PilotMenu
  include DeviceProbe
  BUSINESS = ExtensionCatalog::BUILTIN.business
  BUSINESS_NAMES = BUSINESS.transform_values { |row| row.fetch('group') }.freeze
  SERVICE_UPDATE = '检查并更新服务端'

  def split_screen?
    false
  end

  def identifier(value)
    raise '需要有效的 ID' unless value.to_s.match?(/\A[a-zA-Z0-9_-]{1,64}\z/)
    value
  end

  def v2(method, route, data = nil)
    key = ENV['PILOT_REQUEST_ID'] if method == 'POST'
    publishing_request(method, route: route, payload: data, key: key && identifier(key))
  end

  def entries
    return publishing_request('GET') if @interactive && access_settings['v1']
    v2('GET', 'subscriptions')
  rescue RuntimeError => error
    raise unless error.message.start_with?('API v2 HTTP 404 ')
    publishing_request('GET')
  end

  def entry_info(entry)
    id = identifier(entry.fetch('id'))
    entry.key?('pid') ? v2('GET', "subscriptions/#{id}") : publishing_request('GET', id: id)
  end

  def export(entry, file = nil)
    path = File.expand_path(file) if file
    if path && (!path.match?(/\.ya?ml\z/i) || File.exist?(path))
      raise '请指定新的 .yaml 或 .yml 文件'
    end
    base = File.expand_path("../bin/viawisp-#{identifier(entry.fetch('id'))}", __dir__) unless path
    uri = URI(published_url(entry_info(entry)))
    http = Net::HTTP.new(uri.host, uri.port, nil)
    http.use_ssl = uri.scheme == 'https'
    http.open_timeout = 6
    http.read_timeout = 25
    response = http.get(uri.path)
    raise '下载失败，订阅可能已暂停。' unless response.code == '200' && response.body.to_s.bytesize.positive?
    raise '下载内容不含有效节点' unless profile_yaml(response.body).fetch('proxies', []).any?
    number = 1
    loop do
      destination = path || "#{base}#{number == 1 ? '' : "-#{number}"}.yaml"
      begin
        File.open(destination, File::WRONLY | File::CREAT | File::EXCL, 0600) { |f| f.write(response.body) }
        return {'file' => destination}
      rescue Errno::EEXIST
        raise '请指定新的 .yaml 或 .yml 文件' if path
        number += 1
      rescue Errno::EACCES, Errno::EROFS
        raise '没有权限写入导出目录' if path
        raise 'Viawisp 脚本目录不可写，请使用有写入权限的本机安装。'
      end
    end
  end

  def local_measurements(id, sample = nil)
    origin = publishing_origin(access_settings.fetch('url')).to_s
    directory = File.join(STATE, 'measurements', Digest::SHA256.hexdigest(origin))
    path = File.join(directory, "#{id}.json")
    return [] unless sample || File.file?(path)
    FileUtils.mkdir_p(directory, mode: 0700)
    File.open(path + '.lock', File::RDWR | File::CREAT, 0600) do |lock|
      lock.flock(File::LOCK_EX)
      rows = File.file?(path) ? JSON.parse(File.read(path)) : []
      cutoff = (Time.now.utc - 30 * 86_400).iso8601
      rows.select! { |row| row.fetch('measured_at') >= cutoff }
      if sample
        rows.unshift(sample)
        write_private(path, JSON.generate(rows.first(500)))
      end
      rows.each do |row|
        age = Time.now.to_i - Time.iso8601(row.fetch('measured_at')).to_i
        row['freshness'] = MetricSet::DEVICE_TTL.each_with_object({}) do |(kind, ttl), states|
          next unless row[kind]
          states[kind] = if !row['device'] || !row['network_id'] || age.negative?
                           'unknown'
                         elsif age >= ttl
                           'expired'
                         else
                           row[kind]['error'] ? 'failed' : 'fresh'
                         end
        end
      end unless sample
      rows
    end
  end

  def probe_subscription(data)
    id = identifier(data.fetch('id'))
    entry = entries.find { |row| row['id'] == id }
    raise '未知订阅 ID' unless entry
    mode = data.fetch('mode')
    raise '未知检测模式' unless %w[list network download youtube both].include?(mode)
    upload = data['upload'] == true
    raise '请先确认上传本次测速结果' if upload && data['confirm'] != true
    if upload
      raise '需要已绑定且未暂停的订阅' unless entry['pid'] && entry['paused'] == 0
      raise '请先升级 Viawisp 服务端以支持单次测速回传' unless v2('GET', 'health')['device_metrics'] == 1
    end
    origin = publishing_origin(access_settings.fetch('url')).to_s
    body = Dir.mktmpdir('viawisp-probe-') do |dir|
      path = File.join(dir, 'subscription.yaml')
      export(entry, path)
      File.read(path)
    end
    config = profile_yaml(body)
    nodes = config.fetch('proxies')
    if mode == 'list'
      if data['identities'] == true
        return {'nodes' => nodes.map { |node| NodeIdentity.id(node) }, 'digest' => Digest::SHA256.hexdigest(body)}
      end
      groups = Array(config['proxy-groups']).select { |g| g.is_a?(Hash) && g['name'].is_a?(String) }
      hidden, visible = groups.partition { |g| g['hidden'] == true }
      names = nodes.map { |node| node.fetch('name') }
      result = {'nodes' => names, 'digest' => Digest::SHA256.hexdigest(body),
                'visible_groups' => visible.map { |g| g['name'] }, 'hidden_group_count' => hidden.length}
      services = {}
      indices = names.each_with_index.to_h
      BUSINESS_NAMES.each do |kind, name|
        group = visible.find { |g| g['name'] == name }
        next unless group && group['proxies'].is_a?(Array)
        members = group['proxies']
        type = %w[select fallback url-test load-balance].include?(group['type']) ? group['type'] : 'other'
        nodes_only = !members.empty? && members.uniq.size == members.size && members.all? do |n|
          indices.key?(n) && !%w[DIRECT REJECT REJECT-DROP PASS COMPATIBLE].include?(n) &&
            !%w[direct reject reject-drop pass].include?(nodes[indices[n]]['type'])
        end
        services[kind] = {'type' => type, 'members' => members.size, 'nodes_only' => nodes_only,
                          'direct' => members.include?('DIRECT'), 'first_index' => indices[members.first]&.succ}
        services[kind]['node_indices'] = members.map { |n| indices.fetch(n) + 1 } if nodes_only
      end
      result['service_groups'] = services unless services.empty?
      return result
    end
    targets = nodes.select { |node| node.fetch('name') == data['node'] }
    raise '请用 list 查询并指定唯一的完整节点名' unless targets.size == 1
    raise '请通过 VIAWISP_MIHOMO 指定本机 Mihomo 路径' unless File.executable?(mihomo_core)
    device = device_id(origin)
    begin
      network_id = device_network(device, data['network'])
    rescue RuntimeError
      raise if upload
    end
    started = Time.now.utc.iso8601
    sample = with_probe_kernel(nodes, targets) do |port, listeners|
      scheduler = ProbeScheduler.new(capabilities, origin: :device, usage: :user_experience)
      if mode == 'network'
        network = scheduler.collect(:network, port: port, name: data.fetch('node'), attempts: 3)
        network['secondary_ms'] = scheduler.collect(:secondary, port: port, name: data.fetch('node'))
        next {'network' => network}
      end
      scheduler.collect(mode.to_sym, port: listeners.first.fetch('port'), video: data['video'])
    end
    sample.merge!('node' => data.fetch('node'), 'node_id' => NodeIdentity.id(targets.first),
                  'origin' => 'device', 'device' => device, 'network_id' => network_id, 'measured_at' => started)
    verify_device_context(origin, device, network_id, data['network'])
    local_measurements(id, sample)
    sample['uploaded'] = upload_sample(id, body, nodes.index(targets.first), sample) if upload
    sample
  end

  def wait_for(job)
    return job unless job['job']
    last = nil
    puts '已提交更新，正在查询进度…' if @interactive
    deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + 1200
    loop do
      if Process.clock_gettime(Process::CLOCK_MONOTONIC) > deadline
        raise "等待超时，任务未取消。请让 Agent 查询任务 #{job['job']}。"
      end
      result = v2('GET', "jobs/#{identifier(job['job'])}")
      return result unless %w[queued running].include?(result['state'])
      if @interactive && result['state'] != last
        last = result['state']
        puts last == 'queued' ? '已加入服务器队列…' : '服务器正在检测并校验配置…'
      end
      sleep 2
    end
  end

  def refresh(entry)
    id = entry.fetch('id')
    raise '已暂停，无法更新' if entry['paused'] == 1
    return v2('POST', "subscriptions/#{identifier(id)}/refresh") if entry['pid']
    if entry.key?('pid')
      # Until explicitly bound, keep the verified v1 publisher working.
      entry = publishing_request('GET').find { |item| item['id'] == id }
      raise '未找到旧订阅或订阅已暂停。' unless entry && entry['paused'] == 0
    end
    # Never guess the default profile for an unbound link.
    origin = publishing_origin(publishing_settings.fetch('url')).to_s
    local = publication_bindings.dig(origin, id)
    local ||= saved_profiles.keys.find { |pid| publisher_id(pid) == entry['publisher'] }
    raise '尚未绑定配置，请由 Agent 绑定已有订阅。' unless local
    raise '发布来源与本机不匹配' if entry['publisher'] && entry['publisher'] != publisher_id(local)
    original = $stdout
    begin
      $stdout = STDERR unless @interactive
      body = with_profile(local) { execute_pipeline('publish', {}) }
    ensure
      $stdout = original
    end
    publishing_request('PUT', id: id, payload: {'yaml' => body})
    {'id' => id, 'state' => 'done'}
  end

  def run
    @interactive = true
    @rich = ENV.fetch('TERM', '') != 'dumb' && STDOUT.winsize.last >= 44
    return catch(:back) { router_recovery } if ENV['VIAWISP_RECOVERY_MENU'] == '1'
    unless publishing_settings['url']
      puts 'Viawisp · 尚未连接。请告诉 Agent「连接已有的订阅服务」或「帮我部署 Viawisp」。'
      return puts '单独检查 OpenClash 可告诉 Agent「只读检查我的软路由」，无需先部署。'
    end
    loop do
      catch(:back) { dashboard }
    end
  rescue Interrupt, EOFError
    puts
  rescue StandardError => error
    puts "Viawisp · #{message(error)}"
  end

  def update_subscription(entry)
    puts "正在更新「#{entry.fetch('name')}」…"
    job = wait_for(refresh(entry))
    result = job['result'] || {}
    case job['state']
    when 'done'
      puts '更新成功，订阅地址不变。'
      puts subscription_stats(result)
    when 'cancelled'
      puts '更新已取消。'
    else
      reason = case result['error']
               when 'all_sources_offline' then '所有来源均离线'
               when 'node_count_guard' then '可用节点数低于保留阈值'
               when 'inputs_changed' then '检测期间配置发生变化'
               else '请让 Agent 检查任务状态'
               end
      puts "更新失败，#{reason}。"
    end
  rescue StandardError => error
    puts "无法完成更新检查：#{message(error)}"
  end

  def update_service(origin, settings)
    require_relative 'setup'
    unless origin.scheme == 'https' && origin.port == 443
      return puts '服务端更新仅支持使用 HTTPS 默认端口的 Viawisp Compose 实例。'
    end
    token = client_token(origin, settings, 'health')
    puts "正在检查 #{origin.host} 的服务版本…"
    health = server_request(origin, token, 'GET', route: 'health')
    raise '无法确认服务端版本。' unless health.is_a?(Hash) && health['api'] == 2
    PilotSetup.sync_service(origin, token, health) do |summary|
      menu(summary, ['返回，暂不更新', '备份并更新服务端']) == 1
    end
  rescue PilotSetup::SyncError => error
    puts "服务端更新未完成。#{error.message}"
  rescue StandardError => error
    puts "服务端检查未完成。#{message(error)}"
  ensure
    pause
  end

  def local_update_time(value, compact: false)
    time = Time.iso8601(value.to_s).getlocal
    time.strftime(compact ? '%Y-%m-%d %H:%M' : '%Y-%m-%d %H:%M（本地时间）')
  rescue ArgumentError
    '时间未知'
  end

  # The adapter sends the hash of the write-only credential. No raw key crosses this boundary.
  def router_action(data)
    settings = access_settings
    origin = publishing_origin(settings.fetch('url'))
    raise '服务已变更，请复核关联。' unless origin.to_s == data.fetch('service')
    rid = identifier(data.fetch('router_id')) unless %w[status match].include?(data['action'])
    case data.fetch('action')
    when 'status'
      method, route = 'GET', 'routers'
    when 'match'
      method, route = 'POST', "subscriptions/#{identifier(data.fetch('subscription_id'))}/router-match"
      payload = data.slice('digest','router_id')
      payload['include_names'] = true if data['include_names'] == true
    when 'scenes'
      method, route = 'GET', "routers/#{rid}/scenes"
      if (nodes = data['video_nodes'])
        raise '实播候选无效' unless nodes.is_a?(Array) && (1..4).cover?(nodes.size) && nodes.uniq == nodes &&
                                       nodes.all? { |n| n.is_a?(Integer) && (1..2000).cover?(n) }
        route += '?' + nodes.map { |n| "video_node=#{n}" }.join('&')
      end
    when 'selection'
      method, route = 'GET', "routers/#{rid}/selection"
      route += '?names=true' if data['include_names'] == true
    when 'collection'
      raise '采集策略需要授权' unless data['confirm'] == true
      method, route = 'PUT', "routers/#{rid}/collection"
      payload = data.slice('generation','mode','seconds','report_choices','video_probe','confirm')
    when 'priority'
      method, route = 'GET', "routers/#{rid}/priority"
      if data.key?('enabled')
        raise '家庭排序需要确认预检。' unless data['confirm'] == true && [true,false].include?(data['enabled']) &&
                                             data['revision'].to_s.match?(/\A[0-9a-f]{64}\z/)
        method = 'PUT'
        raise '业务类型无效' if data.key?('kind') && !%w[youtube ps5].include?(data['kind'])
        if data.key?('verified')
          raise '校准确认无效' unless data['kind'] == 'ps5' && data['enabled'] && data['verified'] == true
        end
        if data.key?('layout')
          raise '业务分组布局无效' unless %w[flat nested].include?(data['layout']) && data['enabled'] && !data.key?('kind')
        end
        payload = data.slice('enabled','revision','confirm','kind','verified','layout')
      end
    when 'rank'
      hours, limit = Integer(data.fetch('hours')), Integer(data.fetch('limit'))
      raise '查询范围无效' unless (1..168).cover?(hours) && (1..20).cover?(limit)
      method, route = 'GET', "routers/#{rid}/analysis?hours=#{hours}&limit=#{limit}"
    when 'enroll'
      method, route = 'POST', "subscriptions/#{identifier(data.fetch('subscription_id'))}/routers"
      payload = {'router_id' => rid, 'token_hash' => data.fetch('token_hash'), 'digest' => data.fetch('digest')}
      payload['source_version'] = data['source_version'] if data.key?('source_version')
    when 'revoke'
      method, route = 'DELETE', "routers/#{rid}"
    else raise '未知采集操作'
    end
    server_request(origin, client_token(origin, settings, route), method, route: route, payload: payload)
  end

  def router_tool(name, fields)
    bridge = File.expand_path('../agent/openclash-tui.mjs', __dir__)
    result = nil
    Open3.popen2('node', bridge, err: File::NULL) do |input, output, wait|
      input.write(JSON.generate(name: name, args: fields))
      input.close
      output.each_line do |line|
        value = JSON.parse(line)
        if value.key?('stage')
          puts value['stage']
        else
          result = value
        end
      end
      raise '本机采集工具不可用' unless wait.value.success? && result
    end
    result
  end

  def router_task(name, fields)
    result = router_tool("viawisp_#{name}", fields)
    raise '任务协议不匹配，请检查安装包。' unless result['protocol'] == 1
    result.fetch('data').merge('status' => result.fetch('outcome'), 'phase' => result['phase'],
                               'planned_phase' => result['planned_phase'], 'next' => result.fetch('next'))
  end

  def router_phase(row)
    label = {'none' => '未配置', 'passive' => '纯观察', 'fixed' => '固定出口', 'testing' => '主动实测',
             'auto' => '自动切换', 'mixed' => '按业务分别设置'}[row['phase']] || '未核验'
    label += ' · 等待空闲探测' if row['test_state'] == 'scheduled'
    label += ' · 实测中' if row['test_state'] == 'running'
    label += ' · 自动切换已授权' if row['auto_enabled'] && row['phase'] != 'auto'
    label += ' · 已暂停' if row['paused']
    label
  end

  def router_recovery
    list = router_task('discover', local_only: true)
    choices = list['connections']
    return puts list.dig('next', 'message') unless choices
    return puts '本机还没有经过核验的关联。' if choices.empty?
    labels = choices.map do |row|
      target = row.fetch('ssh')
      [target['user'], target['host']].compact.join('@') + " · 端口 #{target['port'] || 'SSH 配置'} · 订阅 #{row['subscription_id']}"
    end
    choice = menu('本地恢复 · 仅访问已关联的软路由', labels)
    return unless choice
    router_policy(choices.fetch(choice).fetch('connection_id'), labels.fetch(choice), recovery: true)
  end

  def router_cloud
    result = router_tool('openclash_router_status', subscription_id: identifier(@selected_subscription_id))
    return puts result.dig('next', 'message') unless result['routers']
    routers = result.fetch('routers')
    return puts '没有云端登记。请先从「管理采集」预检软路由常驻服务。' if routers.empty?
    labels = routers.map do |r|
      at = r['last_sample'] ? Time.at(r['last_sample']).getlocal.strftime('%m-%d %H:%M') : '暂无'
      "#{r['router_id'][0, 10]} · #{r['state']} · 最近上报 #{at}"
    end
    selected = routers.length == 1 ? 0 : menu("软路由云端分析 · #{result['service']}", labels)
    return unless selected
    row = routers.fetch(selected)
    id = row.fetch('router_id')
    puts '路由器使用已核验的旧发布版本。数据只适用于该运行配置。' if row['publication_current'] == false
    puts "#{labels[selected]} · 采集器常驻内存 #{row['rss_kib'] || '未知'} KiB"
    if (policy = row['collection'])
      puts "云端采集  #{policy['link']} · #{policy.dig('desired','mode')} · #{policy['applied'] ? '已回执' : '待确认'}"
      puts 'YouTube 轻量探测  已请求开启' if policy.dig('desired','video_probe')
      if (health = policy['health'])
        puts "上报积压 #{health['queued']} · 已补传 #{health['recovered']} · 丢弃 #{health['dropped']} · 最近错误 #{health['error']}"
      end
    end
    choice = menu("设备 #{id}\n#{result['service']}", ['查看近 24 小时网页延迟和流量', '仅撤销云端上报授权', 'YouTube 和 PS5 实测排名与建议', '家庭网络排序 · 同步到订阅'])
    return unless choice
    return router_scenes(id) if choice == 2
    return router_priority(id) if choice == 3
    if choice == 1
      warning = "撤销 #{id} 的上报权限并停用该设备的家庭排序。路由器安装和近 7 天内的历史将保留，恢复需重新安装。"
      return puts '已取消。' unless menu(warning, ['取消', '确认撤销']) == 1
      response = router_tool('openclash_router_revoke', router_id: id, confirm: true)
      return puts response.dig('next', 'message')
    end
    rank = router_task('status', router_id: id, view: 'rank')
    puts rank.dig('next', 'message')
    return unless rank['activity']
    puts "状态 #{rank['status']} · 覆盖 #{rank['covered_seconds'] || 0} 秒 · 不完整窗口 #{rank['partial'] || 0}"
    rank['groups'].each do |group|
      group['best'].each do |node|
        puts "组 ##{group['group']} · 节点 ##{node['source_index']} · 成功 #{node['success']}/#{node['attempts']} · 中位 #{node['median_ms']} ms · P95 #{node['p95_ms']} ms"
      end
    end
    rank['activity'].each do |item|
      puts "#{item['device']} · #{item['topic']} #{item['protocol']} · 出口 #{item['exit']} · 下载 #{item['download_bytes']} B · 上传 #{item['upload_bytes']} B"
    end
    puts "另有 #{rank['omitted']} 条未展示" if rank['omitted'].to_i.positive?
  rescue StandardError
    puts '无法核对云端数据，请检查 Viawisp 管理连接。'
  end

  def video_cost_label(cost)
    return '' unless cost
    rate = cost['multiplier'] ? "#{cost['multiplier']} 倍" : '倍率未知'
    remaining = cost['remaining_mib']
    balance = remaining ? "余量 #{remaining} MiB" : '余量未知'
    expiry = cost['expires_at'] ? Time.at(cost['expires_at']).getlocal.strftime('%Y-%m-%d %H:%M 到期') : '到期时间未知'
    budget = "日均可用约 #{cost['daily_mib']} MiB" if cost['daily_mib']
    warning = {'expired'=>'已到期','exhausted'=>'已用尽','low'=>'预算紧张','stale'=>'流量数据已过期'}[cost['state']]
    ' · ' + [rate, balance, expiry, budget, warning].compact.join(' · ')
  end

  def show_business_priority(business, flat: false)
    hints = {
      'passive'=>'纯观察，暂无专项实测', 'no_window'=>'等待完整家庭上报', 'guarded'=>'采集保护中',
      'missing'=>'缺少近期专项实测', 'unsupported_group'=>'请核对订阅分组及规则', 'need_second_run'=>'等待第二次配对实播',
      'decoder_limited'=>'解码掉帧过多', 'no_matching_node'=>'当前订阅没有可核验的对应节点',
      'no_qualified_node'=>'没有达标节点', 'cost_limited'=>'因套餐或倍率暂缓下发实播候选', 'ready'=>'有达标实测'
    }
    business.each do |kind, item|
      video = kind == 'youtube'
      next unless BUSINESS.key?(kind)
      title = flat ? BUSINESS_NAMES[kind] : BUSINESS[kind].values_at('group', 'preferred').join(' · ')
      puts "#{title} · #{item['enabled'] ? '已开启' : '已关闭'} · #{hints[item['reason']]}"
      if item['enabled']
        order = item['published'].map { |n| '#' + n.to_s }
        order.concat(Array(item['published_network']).map { |n| "网络优选 ##{n}" })
        order.concat(Array(item['published_economy']).map { |n| "省流备用 ##{n}" })
        puts(order.empty? ? '当前未下发专项排名' : "当前下发 #{(order + [flat ? '其他候选节点' : '自动切换']).join(' → ')}")
        puts "预览有效至 #{Time.at(item['valid_until']).getlocal.strftime('%m-%d %H:%M:%S')}" if item['valid_until']
        puts '同区 UDP 样本须经当前游戏和区服的实战校准后才会下发。' if !video && !item['calibrated']
      end
      if video
        Array(item['economy']).each do |node|
          puts "家庭测速省流备用 ##{node['index']}#{video_cost_label(node['cost'])}"
        end
        Array(item['deferred']).each do |node|
          puts "暂缓下发 ##{node['index']}#{video_cost_label(node['cost'])}"
        end
      end
      item['top'].each do |node|
        if video
          rate = node['media_kbps'] ? " · 媒体均速 #{node['media_kbps']} kbps" : ''
          puts "预览 ##{node['index']} · #{item['streams']} 路 #{item['height']}p · 达标 #{node['quality_pct']}% · 起播 #{node['startup_ms']} ms · 最低缓冲 #{node['buffer_ms']} ms#{rate}#{video_cost_label(node['cost'])}"
        else
          puts "预览 ##{node['index']} · 同区 UDP 丢包 #{node['loss_pct']}% · P95 抖动 #{node['jitter_p95_ms']} ms · P95 延迟 #{node['p95_ms']} ms"
        end
      end
    end
  end

  def router_priority(id)
    state = router_task('status', router_id: id, view: 'priority')
    puts state.dig('next', 'message')
    return unless state['status'] == 'priority' && state['subscription_id'] == @selected_subscription_id
    show = lambda do |report|
      puts "订阅 #{report['subscription_id']} · #{report['service']} · 家庭排序#{report['enabled'] ? '已开启' : '已关闭'}"
      puts "网页组#{report['serving'] ? '采用家庭排名' : '沿用基础分组'} · 完整窗口 #{report['windows']} · 合格 #{report['eligible']}"
      if report['layout'] == 'flat'
        puts '业务分组直接按节点顺序回退，不自动直连。未校准的 PS5 使用通用候选。'
      elsif report['serving']
        puts '辅助组在兼容面板上隐藏。业务组保留手选和直连。'
      end
      puts "排名有效至 #{Time.at(report['valid_until']).getlocal.strftime('%m-%d %H:%M:%S')}" if report['serving']
      puts "当前下载优先顺序 #{report['published'].map { |s| '#' + s['index'].to_s }.join(' → ')}" if report['serving']
      report['top'].each do |s|
        puts "预览 ##{s['index']} · 中位 #{s['median_ms']} ms · P95 #{s['p95_ms']} ms · 抖动 #{s['jitter_ms']} ms · 成功 #{s['success']}/#{s['attempts']}"
      end
      show_business_priority(report['business'] || {}, flat: report['layout'] == 'flat')
    end
    show.call(state)
    return unless state['enabled'] || state['sample_state'] == 'ready'
    actions = [[state['enabled'] ? '关闭家庭及专项排序' : '开启家庭排序',
                {goal: state['enabled'] ? 'unprioritize' : 'prioritize'}]]
    (state['business'] || {}).each do |kind, scene|
      next unless scene['enabled'] || scene['supported']
      next unless BUSINESS.key?(kind)
      title = BUSINESS[kind]['preferred']
      actions << [(scene['enabled'] ? '关闭' : '开启') + title,
                  {goal: scene['enabled'] ? 'unprioritize' : 'prioritize', kind: kind}]
      if kind == 'ps5' && !scene['calibrated'] && !scene['top'].empty?
        actions << ['按当前游戏和区服实战校准，发布游戏优选', {goal: 'prioritize', kind: kind, verified: true}]
      end
    end
    if state['layout'] && (state['business'] || {}).values.any? { |item| item['enabled'] }
      flat = state['layout'] == 'flat'
      actions << [flat ? '恢复业务手选组和直连' : '合并业务分组，直接显示节点',
                  {goal: 'prioritize', layout: flat ? 'nested' : 'flat'}]
    end
    choice = menu('家庭网络排序', ['返回'] + actions.map { |name, _| '预览' + name })
    return unless choice && choice > 0
    label, fields = actions.fetch(choice - 1)
    if fields[:verified]
      return unless menu('当前游戏和区服已实战验证，组队、语音正常，延迟与同区回显一致？',
                         ['尚未确认，返回', '已实战确认']) == 1
    end
    plan = router_task('plan', fields.merge(router_id: id))
    return puts plan.dig('next','message') unless plan['status'] == 'ready' && plan.dig('next','tool') == 'viawisp_execute' &&
                                                  plan['subscription_id'] == @selected_subscription_id && plan['service'] == state['service']
    show.call(plan)
    return puts '已取消，订阅未更改。' unless menu(plan.dig('next','message'), ['取消', '确认' + label]) == 1
    result = router_task('execute', plan.dig('next','arguments').merge('confirm' => true))
    puts result.dig('next','message')
    show.call(result) if %w[prioritized unprioritized scene_prioritized scene_unprioritized layout_changed current].include?(result['status'])
  end

  def router_scenes(id)
    result = router_task('status', router_id: id, include_names: true)
    puts result.dig('next', 'message')
    return unless result['scenes']
    puts "设备 #{id} · #{result['state']} · #{result['service']} · 最近上报 #{router_phase(result)}"
    puts '以下活动仅供识别业务，无法判断实际卡顿或对局延迟。'
    if (obs = result['observation'])
      puts "纯观察 · #{obs['windows']} 个完整窗口 · #{obs['snapshots']} 次采样 · 覆盖 #{obs['covered_seconds']} 秒"
      puts "活动窗口 · YouTube #{obs['youtube']} · PSN #{obs['psn']} · 游戏 #{obs['game']}"
    end
    result['activity'].each do |item|
      puts "#{item['topic']} · 出口 ##{item['exit']} · 近一天 #{item['devices']} 个匿名来源 · 下载 #{item['download_bytes']} B"
    end
    result['scenes'].each do |scene|
      video = scene['kind'] == 'youtube'
      title = video ? "YouTube · #{scene['streams']} 路 #{scene['height']}p" : 'PS5 · 同区 UDP 回显'
      at = scene['measured_at'] ? Time.at(scene['measured_at']).getlocal.strftime('%m-%d %H:%M') : '尚无实测'
      puts "#{title} · #{at} · #{router_phase(scene)} · #{scene['guard']}"
      puts "当前 ##{scene['current']} · 达标首选 #{scene['best'] || '无'} · 切换建议 #{scene['suggested'] || '保持'} · #{scene['reason']}"
      scene['ranking'].each do |row|
        quality = if video
                    "达画质 #{row['quality_pct']}% · 起播 #{row['startup_ms']} ms · 卡顿 #{row['stalls']} 次 · 掉帧 #{row['dropped_pct']}%#{video_cost_label(row['cost'])}"
                  else
                    "中位 #{row['median_ms'] || '缺测'} ms · P95 #{row['p95_ms'] || '缺测'} ms · 抖动 P95 #{row['jitter_p95_ms'] || '缺测'} ms · 丢包 #{row['loss_pct']}%"
                  end
        puts "##{row['source_index']} #{row['name']} · #{quality} · #{row['eligible'] ? '达标' : '未达标'}"
      end
    end
  end

  def router_candidates
    ask('按当前运行版本输入 2–4 个节点序号，逗号分隔，第一项为初始出口').split(/[,，]/).map { |n| Integer(n.strip, 10) }
  end

  def router_options
    scenes = menu('选择目标业务', ['YouTube', 'PS5', '两项业务'])
    throw :back unless scenes
    options = {}
    if scenes != 1
      puts 'YouTube · 只接管原 youtube_domain 规则'
      options[:youtube] = {nodes: router_candidates, streams: Integer(ask('并发路数 1 或 2')),
                           height: Integer(ask('目标画质 1080 或 2160'))}
    end
    if scenes != 0
      puts 'PS5 · 仅匹配指定主机、目标和 UDP 端口。请核对固定租约和区服，禁止向游戏服发送回显包。'
      options[:ps5] = {nodes: router_candidates, device: ask('主机固定内网 IPv4'),
                       game: ask('游戏代号，限英文数字、连字符和下划线'), region: ask('区服代号'),
                       destination: ask('已验证的游戏目标 IPv4'), port: Integer(ask('游戏 UDP 端口')),
                       echo: ask('获准使用的同区 UDP 回显 IPv4'), echo_port: Integer(ask('回显 UDP 端口'))}
    end
    options
  end

  def router_policy(id, label, recovery: false)
    puts "正在核对 #{label} 的路由策略和程序指纹…"
    state = router_task('recover', connection_id: id, goal: 'status')
    puts state.dig('next', 'message')
    return unless %w[absent configured observing].include?(state['status'])
    puts "#{state['service']} · 设备 #{state['router_id']} · #{router_phase(state)} · 备份 #{state['backup'] || '暂无'}"
    if state['compatibility_recovery']
      recovery = true
      puts '程序指纹不同，仅提供受限恢复。不会替换采集器，无法据此推断版本新旧。'
    end
    routes = state.fetch('routes', [])
    routes.each do |r|
      puts "#{r['kind']} · #{router_phase(r)} · 当前 #{r['current'].positive? ? r['current'] : '未核验'} · 上次 #{r['previous'].positive? ? r['previous'] : '无'} · 冷却 #{r['cooldown_seconds']} 秒 · #{r['event']}"
    end
    actions = if state['status'] == 'observing'
                {'remove' => '结束纯观察，保留常驻采集'}
              elsif routes.empty?
                {'observe' => '纯观察，保留现有分流和选择', 'prepare' => '准备专用分组，立即固定到首项'}
              else
                {'test' => '启动主动实测', 'enable' => '启用或恢复自动切换', 'pause' => '安全暂停自动切换和定时探测',
                 'rollback' => '回退上次选择', 'remove' => '移除临时分流并恢复原配置'}
              end
    actions.select! { |key, _| %w[pause rollback remove].include?(key) } if recovery
    return puts '没有可恢复的临时策略。' if actions.empty?
    selected = menu("智能选路 · #{label}", actions.values)
    return unless selected
    action = actions.keys.fetch(selected)
    args = {connection_id: id, goal: action}
    case action
    when 'prepare'
      args[:options] = router_options
    when 'test', 'enable', 'pause', 'rollback'
      choice = menu('选择专用组', routes.map { |r| r['kind'] })
      return unless choice
      args[:kind] = routes[choice]['kind']
      if args[:kind] == 'youtube' && action == 'test'
        args[:videos] = ask('每路一个公开 YouTube 样片 ID，英文逗号分隔').split(',').map(&:strip)
      end
      if args[:kind] == 'ps5' && action == 'enable'
        return puts '保持原状态。' unless menu('确认该区服的实战、语音和组队正常，回显对比符合对局表现', ['未核实', '已核实']) == 1
        args[:verified] = true
      end
    end
    plan = router_task(%w[pause rollback remove].include?(action) ? 'recover' : 'plan', args)
    return puts plan.dig('next', 'message') unless plan['status'] == 'ready' && plan.dig('next', 'tool') == 'viawisp_execute'
    summary = [actions[action], "目标 #{label} · #{plan['service']} · 备份 #{plan['backup'] || (action == 'prepare' ? '准备时创建' : '无需更改分流')}"]
    summary << "业务 #{args[:kind]}" if args[:kind]
    args[:options]&.each { |k, v| summary << "#{k} · 固定到 ##{v[:nodes].first}" }
    summary << "从 ##{plan['current']} 回退到 ##{plan['previous']}" if action == 'rollback'
    summary << plan.dig('next', 'message')
    return puts '已取消，未执行。' unless menu(summary.join("\n"), ['取消', '确认执行']) == 1
    result = router_task('execute', plan.dig('next', 'arguments').merge('confirm' => true))
    puts result.dig('next', 'message')
    puts "状态 #{result['status']} · #{router_phase(result)} · 备份 #{result['backup'] || '无'}"
  rescue StandardError
    puts '无法确认智能选路状态。请核对输入、云端及路由器版本，先复查状态再操作。'
  end

  def router_resident(id, label, action)
    puts "正在核对 #{label} 的服务归属、运行条件与云端能力…"
    plan = router_task('plan', connection_id: id, goal: action == 'remove' ? 'uninstall' : action)
    puts "目标 #{label} · #{plan['service']} · 订阅 #{plan['subscription_id']}"
    puts "路由器使用历史版本 #{plan['source_version']}，不会更新配置。" if plan['source_version']
    puts "架构 #{plan['arch']} · 可用内存 #{plan['available_kib']} KiB · 可用存储 #{plan['free_kib']} KiB" if plan['available_kib']
    puts "设备 #{plan['router_id']} · 服务 #{plan['procd']}" if plan['router_id']
    if (stats = plan['process'])
      puts "采集器常驻内存 #{stats['rss_kib']} KiB · 峰值 #{stats['peak_rss_kib']} KiB · 系统可用 #{stats['available_kib']} KiB"
      puts '运行程序和本机安装包指纹不同，未推断版本新旧。' if stats['binary_matches'] == false
    end
    return puts plan.dig('next', 'message') unless plan['status'] == 'ready' && plan.dig('next','tool') == 'viawisp_execute'
    operation = {'install' => '确认安装和上报', 'remove' => '确认移除和撤销', 'upgrade' => '确认替换采集程序'}
    summary = "#{label} · #{plan['service']} · 订阅 #{plan['subscription_id']}\n#{plan.dig('next', 'message')}"
    return puts '已取消，未执行。' unless menu(summary, ['取消', operation.fetch(action)]) == 1
    puts '正在确认云端连接…'
    result = router_task('execute', plan.dig('next', 'arguments').merge('confirm' => true))
    puts result.dig('next', 'message')
    puts "设备 #{result['router_id']} · #{result['status']}" if result['router_id']
    puts "首轮状态 #{result.dig('collector', 'state')}" if result['collector']
    puts "已移除 #{result['removed']} · 已撤销 #{result['revoked']}" if result.key?('removed')
  end

  def router_sync(id, label, goal)
    puts "正在核对 #{label} 的活动配置、绑定地址和 OpenClash 原生更新能力…"
    plan = router_task('plan', connection_id: id, goal: goal)
    puts plan.dig('next', 'message')
    return unless plan['subscription_id'] == @selected_subscription_id && plan['connection_id'] == id
    puts "服务 #{plan['service']} · 订阅 #{plan['subscription_name']} · 其他启用记录 #{plan['others']}" if plan.key?('others')
    puts "更新设置备份 #{plan['backup']}" if plan['backup']
    puts "单文件更新 · 每小时第 #{plan['minute']} 分钟 · 最近更新状态 #{plan['refresh_stage']}" if plan['scoped'] && plan['minute']
    return unless plan['status'] == 'ready' && plan.dig('next', 'kind') == 'confirm' && plan.dig('next', 'arguments', 'goal') == goal
    return puts '已取消，保留现有设置。' unless menu(label, ['取消', '确认执行']) == 1
    puts '正在重新核对目标和订阅，执行后将回读验证…'
    result = router_task('execute', plan.dig('next', 'arguments').merge('confirm' => true))
    puts result.dig('next', 'message')
    puts "更新设置备份 #{result['backup']}" if result['backup']
    puts "运行节点 #{result['nodes']} · 每 #{result['minutes']} 分钟自动更新" if result['status'] == 'synced'
    puts "单文件更新 · 每小时第 #{result['minute']} 分钟 · 全局开关保持关闭" if result['status'] == 'scheduled'
  end

  def router_selection(id)
    puts '正在读取 OpenClash 分组并核对运行版本…'
    state = router_task('status', connection_id: id, view: 'selection', include_names: true)
    return puts state.dig('next', 'message') unless state['status'] == 'selection'
    unless state['subscription_id'] == @selected_subscription_id && state['connection_id'] == id
      return puts '关联已变化，无法确认当前节点。'
    end
    puts "软路由当前选中 · #{Time.at(state.fetch('checked_at')).getlocal.strftime('%H:%M:%S')}"
    BUSINESS_NAMES.each do |kind, title|
      item = state.fetch('selections').fetch(kind)
      label = case item['state']
              when 'node' then item['name'] || "节点 ##{item['source_index']}（名称无法确认）"
              when 'direct' then 'DIRECT（直连）'
              when 'reject' then 'REJECT（拒绝）'
              when 'missing' then '未找到此分组'
              else '无法确认'
              end
      puts "#{title}  #{label.gsub(/[[:cntrl:]]/, ' ')}"
    end
    puts '按软路由正在使用的订阅快照核对。' if state['publication_current'] == false
    puts state.dig('next', 'message')
  rescue StandardError
    puts '无法核对当前节点，请检查软路由关联和服务连接。'
  end

  def router_menu(selection: false)
    list = router_tool('openclash_plan', subscription_id: identifier(@selected_subscription_id))
    choices = list.dig('next', 'connections')
    if !choices || choices.empty?
      require_relative 'setup'
      PilotSetup.router_guide
      puts "  当前订阅 ID  #{@selected_subscription_id}"
      return
    end
    labels = choices.map do |row|
      target = row.fetch('ssh')
      [target['user'], target['host']].compact.join('@') + (target['port'] ? " · 端口 #{target['port']}" : '')
    end
    selected = choices.length == 1 ? 0 : menu('选择已关联的软路由', labels)
    return unless selected
    id = choices.fetch(selected).fetch('connection_id')
    return router_selection(id) if selection
    placement = menu(labels[selected], ['预检或安装软路由常驻采集', '移除软路由常驻采集', '管理此电脑的本地采集', 'YouTube 和 PS5 智能选路', '检查或更新采集程序并保留历史', '开启 OpenClash 订阅自动更新', '恢复原订阅更新设置', '重新安排单文件更新', '立即执行单文件刷新'])
    return unless placement
    return router_policy(id, labels[selected]) if placement == 3
    return router_resident(id, labels[selected], 'upgrade') if placement == 4
    return router_sync(id, labels[selected], placement == 5 ? 'sync' : 'unsync') if [5, 6].include?(placement)
    return router_sync(id, labels[selected], 'reschedule') if placement == 7
    return router_sync(id, labels[selected], 'refresh') if placement == 8
    return router_resident(id, labels[selected], placement == 0 ? 'install' : 'remove') unless placement == 2
    result = router_tool('openclash_status', connection_id: id)
    state = result.fetch('collectors').first
    last = state['last_sample'] ? Time.at(state['last_sample']).getlocal.strftime('%m-%d %H:%M') : '暂无'
    states = {'disabled' => '未启用', 'not_running' => '未运行', 'starting' => '等待首轮', 'healthy' => '正常',
              'partial' => '数据不完整', 'stale' => '数据已过期', 'failed' => '采集失败'}
    heading = "OpenClash · #{labels[selected]}\n采集状态  #{states.fetch(state['state'])} · 最近样本  #{last}"
    heading += "\n上次失败  #{state['last_error']}" if state['last_error']
    configured = state['configured']
    options = ['查看近期延迟排名', '查看最近连接活动', configured ? '停用后台采集' : '检查能力并启用后台采集']
    options << '单次采集' unless configured
    choice = menu(heading, options)
    return unless choice
    if choice == 0
      rank = router_tool('openclash_rank', connection_id: id)
      puts '近 24 小时 · 网页延迟 · 节点编号按订阅源文件排列'
      return puts "暂无可用排名（#{rank['status']}）" unless rank['status'] == 'available'
      rank['groups'].each do |group|
        puts group['name']
        group['best'].each do |node|
          puts "  ##{node['source_index']}  中位数 #{node['median_ms']} ms  P95 #{node['p95_ms']} ms  成功 #{node['success']}/#{node['attempts']}"
        end
      end
      return
    end
    if choice == 1
      activity = state['activity']
      return puts '暂无样本' unless activity
      puts "连接快照 #{activity['snapshots']} 次 · #{activity['seconds']} 秒 · #{activity['state']}"
      activity['topics'].each do |topic, item|
        puts "  #{topic}  #{item['devices']} 台设备  下载增量 #{item['download_bytes']} B  上传增量 #{item['upload_bytes']} B"
      end
      return
    end
    if configured
      args = {'connection_id' => id, 'action' => 'disable'}
      details = '停止该关联的本机后台服务，保留已有记录。'
    else
      puts '正在检查控制端、软路由和订阅版本…'
      plan = router_tool('openclash_capabilities', connection_id: id, intent: choice == 3 ? 'run' : 'enable')
      return puts plan.dig('next', 'message') unless plan['status'] == 'ready'
      args = plan.dig('next', 'arguments')
      details = "控制端 #{plan.dig('host', 'platform')} · #{plan.dig('host', 'backend')} · 路由器可用内存 #{plan.dig('router', 'available_kib') / 1024} MiB\n#{plan.dig('next', 'message')}"
    end
    caption = {'disable' => '确认停用', 'enable' => '确认启用', 'run' => '确认单次采集'}.fetch(args['action'])
    return puts '已取消，未执行。' unless menu("#{labels[selected]}\n#{details}", ['取消', caption]) == 1
    puts '正在执行并核对结果…'
    response = router_tool('openclash_collector', args.merge('confirm' => true))
    puts response.dig('next', 'message')
    puts "连接状态  #{response.dig('activity', 'state')}" if response['activity']
  rescue StandardError
    puts '采集操作未确认。请通过 Agent 检查 OpenClash 关联与任务状态。'
  end

  def subscription_stats(summary)
    lines = []
    passed = summary['passed']
    total = summary['candidates']
    if passed
      nodes = +"节点统计  可用节点 #{passed} 个"
      if total && total.positive? && passed <= total
        nodes << " · 候选 #{total} 个 · 通过率 #{(100.0 * passed / total).round(1)}%"
      end
      lines << nodes
    end
    sources = Array(summary['sources'])
    unless sources.empty?
      online = sources.count { |source| source['state'] == 'online' }
      cached = sources.count { |source| source['state'] == 'cache' }
      status = +"订阅来源  共 #{sources.size} 个 · 在线 #{online} 个"
      status << " · 使用缓存 #{cached} 个" if cached.positive?
      missing = sources.size - online - cached
      status << " · 不可用 #{missing} 个" if missing.positive?
      lines << status
    end
    lines
  end

  def connection_menu(origin, settings, admin, home: false)
    puts "服务地址  #{origin} · #{menu_role(settings)}"
    return puts '远程授权需要 HTTPS 管理员连接。更换连接请让 Agent 执行接入向导。' unless admin && origin.scheme == 'https'
    route = 'remote-access'
    token = client_token(origin, settings, route)
    enabled = server_request(origin, token, 'GET', route: route).fetch('enabled')
    labels = [enabled ? '轮换远程 MCP 凭证' : '启用远程 MCP']
    labels << '撤销远程 MCP 凭证' if enabled
    index = menu("远程 Agent 连接  #{origin}/api/v2/mcp", labels, 0, home: home)
    exit if home && !index
    return unless index
    warning = '原凭证将失效。'
    warning += '新凭证可查看所有订阅的设备报告并修改采集与排序。将复制到系统剪贴板，请避免剪贴板同步，粘贴到客户端的 Bearer 密钥栏后清空。' if index.zero?
    return puts '已取消。' unless menu(warning, ['取消', labels[index]]) == 1
    hash = nil
    if index.zero?
      secret = SecureRandom.urlsafe_base64(32)
      clipboard = RUBY_PLATFORM.include?('darwin') ? '/usr/bin/pbcopy' : 'wl-copy'
      _, _, status = Open3.capture3(clipboard, stdin_data: secret)
      return puts '复制失败，未修改授权。' unless status.success?
      hash = Digest::SHA256.hexdigest(secret)
    end
    server_request(origin, token, 'PUT', route: route, payload: {'confirm'=>true, 'token_hash'=>hash})
    checked = server_request(origin, token, 'GET', route: route)
    raise '未能核验远程授权，请重新检查。' unless checked['enabled'] == index.zero?
    puts index.zero? ? "已启用并复制凭证。Streamable HTTP  #{origin}/api/v2/mcp" : '已撤销远程授权。'
  rescue Errno::ENOENT
    puts '缺少系统剪贴板工具，未修改授权。'
  end

  def daily_menu(heading, entry, origin, settings, single)
    labels = ['查看运行状态', '订阅地址与二维码', '导出订阅文件', '连接与授权', '诊断与恢复']
    choice = menu(heading.first, labels, 0, home: single)
    exit if single && !choice
    return unless choice
    admin = !settings['v1'] && menu_role(settings) == 'admin'
    case choice
    when 0
      puts heading
      if admin
        v2('GET', 'routers').each do |r|
          next unless r['subscription_id'] == entry['id']
          state = r['collection'] || {}
          puts 'YouTube 轻量探测  已请求开启' if state.dig('desired','video_probe')
          puts "设备 #{r['router_id'][0,10]} · #{r['state']} · #{state['link']} · #{state.dig('desired','mode')} · #{state['applied'] ? '已回执' : '待确认'}"
        end
      end
    when 1 then return show_subscription_address(entry_info(entry))
    when 2 then puts "已导出 #{export(entry)['file']}"
    when 3 then connection_menu(origin, settings, admin)
    when 4
      action = menu('诊断与恢复', ['检查服务连接', '本地恢复临时策略'])
      return unless action
      return router_recovery if action == 1
      puts "服务 #{origin} · API #{v2('GET', 'health').fetch('api')} · #{menu_role(settings)}"
      puts '请让 Agent 运行 viawisp_diagnose 检查采集回执。云端离线可运行 viawisp recover。'
    end
    pause
  end

  def dashboard
    settings = access_settings
    origin = publishing_origin(settings.fetch('url'))
    list = entries
    can_update = !settings['v1'] && menu_role(settings) == 'admin'
    unless ENV['VIAWISP_MAINTENANCE'] == '1'
      return connection_menu(origin, settings, true, home: true) if list.empty? && can_update && origin.scheme == 'https'
      can_update = false
    end
    if list.empty? && !can_update
      puts "Viawisp · #{origin} · 暂无订阅，请由 Agent 创建。"
      exit
    end
    title = list.empty? ? 'Viawisp · 暂无订阅，请由 Agent 创建。' : "Viawisp · 我的订阅（#{list.length}）"
    names = list.map { |row| row.fetch('name').gsub(/[[:cntrl:]]/, ' ') }
    counts = names.each_with_object(Hash.new(0)) { |name, totals| totals[name] += 1 }
    columns = STDOUT.winsize.last
    labels = list.each_with_index.map do |row, i|
      name = names[i]
      suffix = counts.fetch(name) > 1 ? " · ##{row.fetch('id')[0, 8]}" : ''
      suffix += ' · 已暂停' if row['paused'] == 1
      passed = row.dig('summary', 'passed')
      extras = []
      extras << "可用 #{passed} 个" if passed
      extras << "更新于 #{local_update_time(row['updated_at'], compact: true)}" if row['updated_at']
      width = columns - list.length.to_s.size - 7
      extras.each do |extra|
        candidate = "#{suffix} · #{extra}"
        break if @rich && TerminalTable.width(candidate) + [TerminalTable.width(name), 14].min > width
        suffix = candidate
      end
      name = clipped(name, [width - TerminalTable.width(suffix), 2].max) if @rich
      name + suffix
    end
    selected = list.index { |row| row['id'] == @selected_subscription_id } || 0
    labels << SERVICE_UPDATE if can_update && list.length != 1
    index = list.length == 1 ? 0 : menu("#{title}\n服务地址  #{origin}", labels, selected, home: true)
    exit unless index
    return update_service(origin, settings) if index == list.length
    entry = list.fetch(index)
    @selected_subscription_id = entry.fetch('id')
    name = names.fetch(index)
    title = +"Viawisp · #{name}"
    title << " · ID #{@selected_subscription_id}" if counts.fetch(name) > 1
    title << ' · 已暂停' if entry['paused'] == 1
    heading = [title]
    heading << "最近更新  #{local_update_time(entry['updated_at'])}" if entry['updated_at']
    if entry.dig('home_priority','enabled')
      heading << (entry.dig('home_priority','serving') ? '家庭排序  已开启 · 当前下载采用家庭排名' :
                                                        '家庭排序  已开启 · 当前下载沿用基础分组')
    end
    BUSINESS_NAMES.each do |kind, title|
      next unless entry.dig('scene_priority', kind, 'enabled')
      delivery = if entry.dig('scene_priority', kind, 'serving')
                   '已下发专项排名'
                 elsif entry.dig('scene_priority', kind, 'network')
                   '已下发网络排名 · 未验证实播'
                 elsif entry.dig('scene_priority', kind, 'economy')
                   '已下发家庭测速省流备用'
                 else
                   '暂无专项排名'
                 end
      heading << "#{title}  已开启 · #{delivery}"
    end
    heading.concat(subscription_stats(entry['summary'] || {}))
    heading << "服务地址  #{origin}"
    heading = heading.map do |line|
      line.to_s.gsub(/[[:cntrl:]]/, ' ')
    end.reject(&:empty?)
    if columns.positive?
      heading = heading.flat_map { |line| TerminalTable.wrap(line, [columns - 1, 2].max) }
    end
    unless ENV['VIAWISP_MAINTENANCE'] == '1'
      return daily_menu(heading, entry, origin, settings, list.length == 1)
    end
    actions = ['查看订阅地址', '导出订阅文件', '立即更新订阅']
    actions << SERVICE_UPDATE if can_update && list.length == 1
    actions << '通过 Agent 接入 OpenClash · 管理采集' if can_update
    actions << '查看软路由云端分析' if can_update
    actions << '查看 YouTube 和 PS5 当前节点' if can_update
    action = menu(heading.join("\n"), actions, 0, home: list.length == 1)
    exit if !action && list.length == 1
    case action
    when 0 then show_subscription_address(entry_info(entry))
    when 1
      result = export(entry)
      puts "已导出 #{result['file']}"
      pause
    when 2
      update_subscription(entry)
      pause
    when Integer
      case actions[action]
      when SERVICE_UPDATE then return update_service(origin, settings)
      when '查看软路由云端分析' then router_cloud
      when '查看 YouTube 和 PS5 当前节点' then router_menu(selection: true)
      else router_menu
      end
      pause
    end
  end

  def migrate(local, dry)
    with_profile(identifier(local)) do
      sources = subscriptions.map do |source|
        raise '迁移需要 HTTPS 机场来源' unless URI(source.fetch('url')).is_a?(URI::HTTPS)
        source.slice('name', 'url').merge('id' => 'src-' + Digest::SHA256.hexdigest(source.fetch('name'))[0, 20])
      end
      raise '配置没有机场来源' if sources.empty?
      validate_groups(custom_groups)
      configured_rules(custom_groups)
      providers = published_profile(profile_yaml(File.read(base_path))).fetch('rule-providers')
      spec = {'id' => local, 'name' => saved_profiles.fetch(local), 'sources' => sources.map { |s| s['id'] },
              'groups' => custom_groups, 'proxy_domains' => proxy_domains, 'rule_providers' => providers,
              'overrides' => domain_overrides, 'interval_hours' => 0}
      return {'profile' => local, 'sources' => sources.size, 'groups' => custom_groups.size,
              'providers' => providers.size, 'dry_run' => true} if dry
      v2('POST', 'import', {'profile' => spec, 'sources' => sources})
    end
  end

  def command(resource, args, opts)
    action, id = args
    raise '此操作不支持预演' if opts[:dry] && [resource, action] != ['profile', 'migrate']
    raise '参数过多' if args.size > 2
    file = opts[:file]
    data = if file == '-'
             JSON.parse(STDIN.read)
           elsif file
             YAML.safe_load(File.read(file), permitted_classes: [], permitted_symbols: [], aliases: false)
           end
    result = case [resource, action]
             when ['capability', 'catalog'], ['capability', 'scenes'], ['capability', 'scene']
               extension = if data && data['origin'] == 'server'
                             v2('GET', 'extensions')
                           else
                             JSON.parse(JSON.generate(ExtensionCatalog::BUILTIN.describe(capabilities)))
                           end
               if action == 'catalog'
                 extension
               elsif action == 'scenes'
                 extension.fetch('scenes')
               else
                 scene = extension.fetch('scenes').find { |row| row['id'] == identifier(data.fetch('id')) }
                 raise '未知业务场景' unless scene
                 ids = scene['requires'] + scene['optional']
                 scene.merge('capabilities' => extension['capabilities'].select { |cap| ids.include?(cap['id']) })
               end
             when ['capability', 'list'], ['capability', 'describe']
               catalog = data && data['origin'] == 'server' ? v2('GET', 'capabilities') : JSON.parse(JSON.generate(capabilities.catalog))
               if action == 'describe'
                 catalog.find { |entry| entry['id'] == identifier(data.fetch('id')) } || raise('未知采集能力')
               else
                 catalog
               end
             when ['server', 'connect'] then connect_server(data)
             when ['profile', 'remove'] then v2('DELETE', "profiles/#{identifier(id)}")
             when ['subscription', 'remove'] then v2('DELETE', "subscriptions/#{identifier(id)}")
             when ['subscription', 'edit'] then v2('PATCH', "subscriptions/#{identifier(data.fetch('id'))}", data.reject { |k, _| k == 'id' })
             when ['source', 'list'], ['profile', 'list']
               v2('GET', "#{resource}s")
             when ['source', 'apply'], ['profile', 'apply']
               v2('PUT', "#{resource}s/#{identifier(data.fetch('id'))}", data)
             when ['source', 'remove'] then v2('DELETE', "sources/#{identifier(id)}")
             when ['profile', 'migrate'] then migrate(id, opts[:dry])
             when ['profile', 'validate'] then v2('POST', 'profiles/validate', data)
             when ['profile', 'get'] then v2('GET', "profiles/#{identifier(id)}")
             when ['profile', 'metrics'] then v2('GET', "profiles/#{identifier(id)}/metrics")
             when ['subscription', 'measurements'] then local_measurements(identifier(id))
             when ['profile', 'preview'] then v2('POST', "profiles/#{identifier(id)}/preview")
             when ['subscription', 'list'] then entries
             when ['subscription', 'probe'] then probe_subscription(data)
             when ['subscription', 'device'] then device_action(data)
             when ['subscription', 'router'] then router_action(data)
             when ['subscription', 'create']
               v2('POST', 'subscriptions', {'name' => opts.fetch(:name), 'profile' => identifier(opts[:profile])})
             when ['subscription', 'unbind'] then v2('DELETE', "subscriptions/#{identifier(id)}/binding")
             when ['subscription', 'bind']
               v2('PUT', "subscriptions/#{identifier(id)}/binding", {'profile' => identifier(opts[:profile])})
             when ['subscription', 'update'], ['subscription', 'export'], ['subscription', 'url']
               list = entries
               if opts[:all] && action == 'update' && !id
                 raise '批量更新不能共用一个请求 ID' if ENV['PILOT_REQUEST_ID']
                 list.reject { |r| r['paused'] == 1 }.map do |row|
                   refresh(row)
                 rescue RuntimeError => error
                   {'id' => row['id'], 'state' => 'failed', 'error' => error.message}
                 end
               else
                 entry = list.find { |row| row['id'] == id }
                 raise '未知订阅 ID' unless entry
                 case action
                 when 'update' then refresh(entry)
                 when 'export' then export(entry, opts[:output])
                 when 'url' then {'url' => published_url(entry_info(entry))}
                 end
               end
             when ['history', 'list'] then v2('GET', "subscriptions/#{identifier(id)}/versions")
             when ['job', 'status'] then v2('GET', "jobs/#{identifier(id)}")
             else
               case resource
               when 'doctor' then v2('GET', 'health')
               when 'rollback'
                 v2('POST', "subscriptions/#{identifier(action)}/rollback", {'version' => Integer(opts.fetch(:version))})
               else raise '未知操作，请查看 --help'
               end
             end
    result = {'job' => identifier(id)} if opts[:wait] && resource == 'job' && action == 'status'
    if opts[:wait]
      result = result.is_a?(Array) ? result.map { |r| wait_for(r) } : wait_for(result)
    end
    puts JSON.generate(result)
    exit 1 if [result].flatten.any? { |r| %w[failed cancelled].include?(r['state']) }
  end
end
