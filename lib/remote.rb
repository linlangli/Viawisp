# frozen_string_literal: true

require 'securerandom'
require 'open3'
require_relative 'device_probe'
require_relative 'subscription_check'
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
    raise '请先确认本机测速及可能的上传' if (mode != 'list' || upload) && data['confirm'] != true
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
    raise '服务已变更' if data['origin'] && data['origin'] != origin
    raise '订阅已变更' if data['digest'] && data['digest'] != Digest::SHA256.hexdigest(body)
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
    if %w[queued running].include?(entry['source_admission'])
      return puts '机场预检正在进行，已跳过重复刷新。请让 Agent 查询原任务。'
    end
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
      puts "更新失败，#{build_failure_message(result)}"
    end
  rescue StandardError => error
    puts "无法完成更新检查：#{message(error)}"
  end

  def build_failure_message(result)
    catalog = JSON.parse(File.read(File.expand_path('../server/build_diagnostics.json', __dir__)))
    detail = result['diagnostic'].is_a?(Hash) ? result['diagnostic'] : {}
    reason = result['error']
    reason = detail['code'] if reason == 'build_failed' && catalog.key?(detail['code'])
    stage, title, advice = catalog.fetch(reason, catalog.fetch('build_failed'))
    index = detail['source_index']
    indexed = (%w[source candidates].include?(stage) || reason.to_s.start_with?('source_')) &&
              reason == detail['code'] && index.is_a?(Integer) && index.between?(1, 10_000)
    source = indexed ? "构建时的第 #{index} 个来源，" : ''
    "#{source}#{title}。#{advice}"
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
      payload = data.slice('generation','mode','seconds','report_choices','video_probe','download_probe','confirm')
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
    recover_policy(choices.fetch(choice).fetch('connection_id'), labels.fetch(choice))
  end

  def router_cloud
    result = router_tool('openclash_router_status', subscription_id: identifier(@selected_subscription_id))
    return puts result.dig('next', 'message') unless result['routers']
    routers = result.fetch('routers')
    return puts '没有云端登记。请让 Agent 预检软路由常驻服务。' if routers.empty?
    labels = routers.map do |r|
      at = r['last_sample'] ? Time.at(r['last_sample']).getlocal.strftime('%m-%d %H:%M') : '暂无'
      "#{r['router_id'][0, 10]} · #{r['state']} · 最近上报 #{at}"
    end
    selected = routers.length == 1 ? 0 : menu("软路由云端分析 · #{result['service']}", labels)
    return unless selected
    row = routers.fetch(selected)
    id = row.fetch('router_id')
    puts '路由器与当前下发内容不同，请在网页延迟报告中核对版本关系。' if row['publication_current'] == false
    puts "#{labels[selected]} · 采集器常驻内存 #{row['rss_kib'] || '未知'} KiB"
    if (policy = row['collection'])
      puts "云端采集  #{policy['link']} · #{policy.dig('desired','mode')} · #{policy['applied'] ? '已回执' : '待确认'}"
      puts 'YouTube 轻量探测  已请求开启' if policy.dig('desired','video_probe')
      if (health = policy['health'])
        puts "上报积压 #{health['queued']} · 已补传 #{health['recovered']} · 丢弃 #{health['dropped']} · 最近错误 #{health['error']}"
      end
    end
    choice = menu("设备 #{id}\n#{result['service']}", ['查看近 24 小时网页延迟和流量', 'YouTube 和 PS5 实测排名与建议', '家庭网络排序 · 查看排名'])
    return unless choice
    return router_scenes(id) if choice == 1
    return router_priority(id) if choice == 2
    rank = router_task('status', router_id: id, view: 'rank')
    puts rank.dig('next', 'message')
    return unless rank['activity']
    show_network_diagnostics(rank)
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

  def show_network_diagnostics(rank)
    if (health = rank['network_health'])
      labels = {'critical' => '严重异常', 'warning' => '需关注', 'normal' => '正常', 'unknown' => '待核实'}
      puts "家庭网络  #{labels.fetch(health['level'], '待核实')} · 近 15 分钟"
      health['groups'].each do |g|
        success = g['success_pct'] ? "#{g['success_pct']}%" : '暂无'
        puts "组 ##{g['group']}  已测 #{g['tested']}/#{g['expected'] || '?'} · 失败 #{g['failed']} · 成功率 #{success} · 网页排名合格 #{g['eligible']}"
      end
    end
    if (diagnosis = rank['diagnosis'])
      Array(diagnosis['findings']).first(3).each { |f| puts "提示  #{f['fact']} · #{f['advice']}" }
      puts '原因待核实，未触发额外测速。' unless Array(diagnosis['unconfirmed']).empty?
    end
    return unless (sync = rank['sync'])
    puts "基础 #{sync['base']} · 下发 #{sync['delivered']} · 路由 #{sync['observed']}"
    puts "最近确认一致  #{local_update_time(Time.at(sync['last_match_at']).utc.iso8601)}" if sync['last_match_at']
    return unless (diff = sync['changes'])
    puts "相对路由器  新增 #{diff['added']} · 删除 #{diff['removed']} · 变更 #{diff['changed']}"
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
    report = router_task('status', router_id: id, view: 'priority')
    puts report.dig('next', 'message')
    return unless report['status'] == 'priority' && report['subscription_id'] == @selected_subscription_id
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

  def router_scenes(id)
    result = router_task('status', router_id: id, include_names: true)
    puts result.dig('next', 'message')
    return unless result['scenes']
    puts "设备 #{id} · #{result['state']} · #{result['service']} · 最近上报 #{router_phase(result)}"
    puts '以下活动仅供识别业务，无法判断实际卡顿或对局延迟。'
    if (obs = result['observation'])
      puts "被动业务统计 · #{obs['windows']} 个完整窗口 · #{obs['snapshots']} 次采样 · 覆盖 #{obs['covered_seconds']} 秒"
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

  def recover_policy(id, label)
    puts "正在核对 #{label} 的路由策略和程序指纹…"
    state = router_task('recover', connection_id: id, goal: 'status')
    puts state.dig('next', 'message')
    return unless %w[absent configured observing].include?(state['status'])
    puts "#{state['service']} · 设备 #{state['router_id']} · #{router_phase(state)} · 备份 #{state['backup'] || '暂无'}"
    if state['compatibility_recovery']
      puts '程序指纹不同，仅提供受限恢复。不会替换采集器，无法据此推断版本新旧。'
    end
    routes = state.fetch('routes', [])
    routes.each do |r|
      puts "#{r['kind']} · #{router_phase(r)} · 当前 #{r['current'].positive? ? r['current'] : '未核验'} · 上次 #{r['previous'].positive? ? r['previous'] : '无'} · 冷却 #{r['cooldown_seconds']} 秒 · #{r['event']}"
    end
    actions = {}
    actions['remove'] = '清除旧版观察标记，保留常驻采集' if state['status'] == 'observing'
    unless routes.empty?
      actions = {'pause' => '安全暂停自动切换和定时探测', 'rollback' => '回退上次选择',
                 'remove' => '移除临时分流并恢复原配置'}
    end
    return puts '没有可恢复的临时策略。' if actions.empty?
    selected = menu("智能选路 · #{label}", actions.values)
    return unless selected
    action = actions.keys.fetch(selected)
    args = {connection_id: id, goal: action}
    if %w[pause rollback].include?(action)
      choice = menu('选择专用组', routes.map { |r| r['kind'] })
      return unless choice
      args[:kind] = routes[choice]['kind']
    end
    plan = router_task('recover', args)
    return puts plan.dig('next', 'message') unless plan['status'] == 'ready' && plan.dig('next', 'tool') == 'viawisp_execute'
    summary = [actions[action], "目标 #{label} · #{plan['service']} · 备份 #{plan['backup'] || '无需更改分流'}"]
    summary << "业务 #{args[:kind]}" if args[:kind]
    summary << "从 ##{plan['current']} 回退到 ##{plan['previous']}" if action == 'rollback'
    summary << plan.dig('next', 'message')
    return puts '已取消，未执行。' unless menu(summary.join("\n"), ['取消', '确认执行']) == 1
    result = router_task('execute', plan.dig('next', 'arguments').merge('confirm' => true))
    puts result.dig('next', 'message')
    puts "状态 #{result['status']} · #{router_phase(result)} · 备份 #{result['backup'] || '无'}"
  rescue StandardError
    puts '无法确认智能选路状态。请核对输入、云端及路由器版本，先复查状态再操作。'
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

  def current_router_nodes
    list = router_tool('openclash_plan', subscription_id: identifier(@selected_subscription_id))
    choices = list.dig('next', 'connections')
    return puts '未找到已核验的软路由，请让 Agent 检查关联。' if !choices || choices.empty?
    labels = choices.map do |row|
      target = row.fetch('ssh')
      [target['user'], target['host']].compact.join('@') + (target['port'] ? " · 端口 #{target['port']}" : '')
    end
    selected = choices.length == 1 ? 0 : menu('选择已关联的软路由', labels)
    return unless selected
    router_selection(choices.fetch(selected).fetch('connection_id'))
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
      isolated = summary['isolated']
      lines << "配置校验  已隔离 #{isolated} 个配置无效的节点，未参与测速" if isolated.is_a?(Integer) && isolated.positive?
    end
    lines << 'Google 分流规则与专用加密 DNS 已发布' if summary['google_access'] == true
    sources = Array(summary['sources'])
    unless sources.empty?
      online = sources.count { |source| source['state'] == 'online' }
      cached = sources.count { |source| source['state'] == 'cache' }
      status = +"订阅来源  共 #{sources.size} 个 · 在线 #{online} 个"
      status << " · 使用缓存 #{cached} 个" if cached.positive?
      missing = sources.size - online - cached
      status << " · 不可用 #{missing} 个" if missing.positive?
      lines << status
      if cached.positive? && passed.is_a?(Integer) && passed.positive? &&
         sources.all? { |s| %w[online cache missing].include?(s['state']) && s['passed'].is_a?(Integer) && s['passed'] >= 0 } &&
         sources.sum { |s| s['passed'] } == passed
        contribution = sources.select { |s| s['state'] == 'cache' }.sum { |s| s['passed'] }
        lines << "缓存贡献  #{contribution}/#{passed} 个可用节点 · #{(100.0 * contribution / passed).round(1)}%"
      end
      keys = %w[duplicates excluded tested unreachable filtered]
      if sources.all? { |s| keys.all? { |k| s[k].is_a?(Integer) && s[k] >= 0 } }
        dupes, excluded, tested, unreachable, filtered = keys.map { |key| sources.sum { |s| s[key] } }
        lines << "检测明细  实测 #{tested} 个 · 不可达 #{unreachable} 个 · 策略过滤 #{filtered} 个"
        lines << "候选整理  去重 #{dupes} 个 · 关键字排除 #{excluded} 个" if (dupes + excluded).positive?
      end
    end
    lines
  end

  # Only the local, full MCP can provision a remote client. Keep the bearer out of JSON.
  def remote_credential_hash
    secret = SecureRandom.urlsafe_base64(32)
    clipboard = RUBY_PLATFORM.include?('darwin') ? '/usr/bin/pbcopy' : 'wl-copy'
    _, _, status = Open3.capture3(clipboard, stdin_data: secret)
    raise '复制失败，未修改授权。' unless status.success?
    Digest::SHA256.hexdigest(secret)
  rescue SystemCallError
    raise '无法使用本机剪贴板，未修改授权。'
  end

  def remote_client(origin, token, data)
    route = 'remote-clients'
    clients = server_request(origin, token, 'GET', route: route)
    clean = lambda { |row| row.slice('id', 'role', 'expires', 'revision') }
    return clients.map(&clean) unless data
    id = identifier(data.fetch('client'))
    old = clients.find { |row| row['id'] == id }
    action = data['action']
    unless data['confirm'] == true && data['endpoint'] == "#{origin}/api/v2/mcp" &&
           %w[enable rotate revoke].include?(action) && old.nil? == (action == 'enable') &&
           (old && old['revision']) == data['revision']
      raise '授权已变化，请重新预览。'
    end
    payload = data.slice('confirm', 'action', 'role', 'days', 'revision')
    payload['token_hash'] = action == 'revoke' ? nil : remote_credential_hash
    begin
      result = server_request(origin, token, 'PUT', route: "#{route}/#{id}", payload: payload)
      row = server_request(origin, token, 'GET', route: route).find { |item| item['id'] == id }
      if action == 'revoke'
        raise unless result['removed'] && !row
        return {id: id, removed: true, copied: false}
      end
      raise unless row && row['revision'] == result['revision'] && row['role'] == payload['role']
      clean.call(row).merge('copied'=>true, 'endpoint'=>data['endpoint'])
    rescue StandardError
      raise '未能核验客户端授权，请清空剪贴板并复查状态。'
    end
  end

  def remote_mcp(action, data)
    settings = publishing_settings
    raise '请先让 Agent 连接 Viawisp 服务。' unless settings['url']
    origin = publishing_origin(settings['url'])
    raise '远程授权需要 HTTPS v2 管理员连接。' if settings['v1'] || origin.scheme != 'https'
    endpoint = "#{origin}/api/v2/mcp"
    route = 'remote-access'
    token = client_token(origin, settings, route)
    return remote_client(origin, token, data) if action == 'clients'
    read_enabled = lambda do
      result = server_request(origin, token, 'GET', route: route)
      raise '无法核对远程授权状态。' unless result.is_a?(Hash) && [true, false].include?(result['enabled'])
      result['enabled']
    end
    return {endpoint: endpoint, enabled: read_enabled.call} if action == 'remote_mcp_status'
    unless data.is_a?(Hash) && data['confirm'] == true && data['endpoint'] == endpoint &&
           %w[enable rotate revoke].include?(data['action'])
      raise '请核对当前实例地址、操作和用户授权。'
    end
    operation = data['action']
    unless read_enabled.call == (operation != 'enable')
      raise '远程授权状态与操作不符，请重新查询。'
    end
    enabled = operation != 'revoke'
    hash = remote_credential_hash if enabled
    begin
      result = server_request(origin, token, 'PUT', route: route, payload: {'confirm'=>true, 'token_hash'=>hash})
      raise unless result.is_a?(Hash) && result['enabled'] == enabled && read_enabled.call == enabled
    rescue StandardError
      raise '未能核验远程授权结果，请清空剪贴板并重新查询状态，勿自动重试。'
    end
    {endpoint: endpoint, enabled: enabled, copied: enabled, action: operation}
  end

  EMERGENCY_EXPORT = '导出独立应急节点'

  def emergency_export
    config = v2('GET', 'emergency/export')
    node = config.fetch('proxies').first
    raise unless config['proxies'].size == 1 && node['name'] == '🆘 Viawisp 应急节点' &&
                 node['type'] == 'vless' && node['tls'] == true && node['skip-cert-verify'] == false &&
                 node['uuid'].match?(/\A[0-9a-f-]{36}\z/) && config['rules'] == ['MATCH,Proxies']
    folder = File.join(STATE, 'exports')
    FileUtils.mkdir_p(folder, mode: 0700)
    path = File.join(folder, "emergency-#{SecureRandom.hex(6)}.yaml")
    File.open(path, File::WRONLY | File::CREAT | File::EXCL, 0600) { |file| file.write(YAML.dump(config)) }
    puts "已导出 #{path}", '此文件含独立凭据。请妥善保管，轮换后需重新导出。'
  rescue StandardError
    puts '未能导出。请让 Agent 检查服务版本、应急节点状态和本机目录权限。'
  ensure
    pause
  end

  def emergency_request(data)
    settings = access_settings
    origin = publishing_origin(settings.fetch('url'))
    raise '应急节点需要 HTTPS。' unless origin.scheme == 'https' && !settings['v1']
    token = client_token(origin, settings, 'emergency')
    if data
      raise '请核实应急节点计划。' unless data['origin'] == origin.to_s && data['confirm'] == true
      return server_request(origin, token, 'PUT', route: 'emergency', payload: data.slice('action', 'revision', 'confirm'))
    end
    server_request(origin, token, 'GET', route: 'emergency')
  end

  def subscription_menu(heading, entry, origin, settings, single, admin)
    reports = ENV['VIAWISP_MAINTENANCE'] == '1'
    actions = {}
    actions[:status] = '查看运行状态' unless reports
    actions[:address] = '订阅地址与二维码'
    actions[:export] = '导出订阅文件'
    actions[:refresh] = '立即更新订阅'
    actions[:upgrade] = SERVICE_UPDATE if admin && single
    actions[:emergency] = EMERGENCY_EXPORT if admin && single && origin.scheme == 'https'
    if reports && admin
      actions[:analysis] = '查看软路由云端分析'
      actions[:nodes] = '查看 YouTube 和 PS5 当前节点'
    end
    choice = menu(heading.join("\n"), actions.values, 0, home: single)
    exit if single && !choice
    return unless choice
    case actions.keys.fetch(choice)
    when :status
      puts heading
      if admin
        v2('GET', 'routers').each do |r|
          next unless r['subscription_id'] == entry['id']
          state = r['collection'] || {}
          puts 'YouTube 轻量探测  已请求开启' if state.dig('desired','video_probe')
          puts "设备 #{r['router_id'][0,10]} · #{r['state']} · #{state['link']} · #{state.dig('desired','mode')} · #{state['applied'] ? '已回执' : '待确认'}"
        end
      end
    when :address then return show_subscription_address(entry_info(entry))
    when :export then puts "已导出 #{export(entry)['file']}"
    when :refresh then update_subscription(entry)
    when :upgrade then return update_service(origin, settings)
    when :emergency then return emergency_export
    when :analysis then router_cloud
    when :nodes then current_router_nodes
    end
    pause
  end

  def dashboard
    settings = access_settings
    origin = publishing_origin(settings.fetch('url'))
    list = entries
    can_update = !settings['v1'] && menu_role(settings) == 'admin'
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
    labels << EMERGENCY_EXPORT if can_update && list.length != 1 && origin.scheme == 'https'
    index = list.length == 1 ? 0 : menu("#{title}\n服务地址  #{origin}", labels, selected, home: true)
    exit unless index
    return update_service(origin, settings) if index == list.length
    return emergency_export if index == list.length + 1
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
    heading << '机场预检中，以上为上次发布结果' if %w[queued running].include?(entry['source_admission'])
    heading << "服务地址  #{origin}"
    heading = heading.map do |line|
      line.to_s.gsub(/[[:cntrl:]]/, ' ')
    end.reject(&:empty?)
    if columns.positive?
      heading = heading.flat_map { |line| TerminalTable.wrap(line, [columns - 1, 2].max) }
    end
    subscription_menu(heading, entry, origin, settings, list.length == 1, can_update)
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

  def private_source_window(data)
    require 'open3'
    settings = publishing_settings
    origin = publishing_origin(settings['url'])
    raise unless !settings['v1'] && origin.scheme == 'https' && origin == publishing_origin(data.fetch('origin'))
    token = client_token(origin, settings, 'tasks/import')
    prompt = "Viawisp · 机场链接仅提交至 #{origin.host}，请粘贴 HTTPS 地址"
    if RUBY_PLATFORM.include?('darwin')
      script = <<~APPLE
        on run argv
          set reply to display dialog (item 1 of argv) default answer "" with hidden answer buttons {"取消","导入"} default button "导入" cancel button "取消" giving up after 120
          if not (gave up of reply) then return text returned of reply
        end run
      APPLE
      url, _, status = Open3.capture3('/usr/bin/osascript', '-e', script, prompt)
    else
      url, _, status = Open3.capture3('/usr/bin/zenity','--entry','--hide-text','--no-markup','--timeout=120',"--text=#{prompt}")
    end
    return {'cancelled'=>true} unless status.success? && !url.strip.empty?
    raise unless URI.parse(url.strip).is_a?(URI::HTTPS)
    response = server_request(origin, token, 'POST', route: 'tasks/import', payload: {'url'=>url.strip})
    {'handle'=>response.fetch('handle')}
  rescue StandardError
    {'unavailable'=>true}
  end

  def stage_private_source
    raise '请本人在本机交互终端中运行 viawisp import-source。' unless STDIN.tty? && STDOUT.tty?
    settings = publishing_settings
    origin = publishing_origin(settings['url'])
    raise '需要 HTTPS v2 管理员连接。' if settings['v1'] || origin.scheme != 'https'
    token = client_token(origin, settings, 'tasks/import')
    raise '服务端需升级。' unless server_request(origin, token, 'GET', route: 'health')['task_protocol'] == 1
    puts "目标 #{origin} · 链接仅提交到此实例，导入编号 10 分钟内有效，回车取消。"
    print '私密输入 HTTPS 机场地址（不回显）  '
    url = STDIN.noecho(&:gets).to_s.strip
    puts
    return puts '已取消。' if url.empty?
    begin
      raise unless URI.parse(url).is_a?(URI::HTTPS)
      response = server_request(origin, token, 'POST', route: 'tasks/import', payload: {'url'=>url})
      handle = response.fetch('handle')
      raise unless handle.match?(/\A[a-f0-9]{32}\z/)
      puts "只将此导入编号交给 Agent  #{handle}"
    rescue StandardError
      raise '导入未确认，请检查地址和服务版本。请勿发送原始链接。'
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
    return stage_private_source if [resource, action] == ['source', 'stage']
    result = case [resource, action]
             when ['source', 'diagnosis']
               raise '服务目标已变化' unless data.fetch('origin') == publishing_origin(publishing_settings.fetch('url')).to_s
               v2('POST', "subscriptions/#{identifier(data.fetch('id'))}/source-diagnosis",
                  data.slice('source_id', 'confirm', 'revision', 'router_id', 'url_digest'))
             when ['source', 'window'] then private_source_window(data)
             when ['server', 'emergency'] then emergency_request(data)
             when ['server', 'binding']
               origin = publishing_origin(publishing_settings.fetch('url'))
               path = deployment_path(origin)
               saved = File.file?(path) ? JSON.parse(File.read(path)).slice('ssh', 'instance') : {}
               saved.merge('domain' => origin.host)
             when ['server', 'clients'] then remote_mcp(action, data)
             when ['server', 'task_plan'], ['server', 'task_execute'], ['server', 'policy_compile']
               settings = publishing_settings
               origin = publishing_origin(settings['url'])
               raise '目标已变更。' unless data['origin'] == origin.to_s
               route = action == 'policy_compile' ? 'policies/compile' : "tasks/#{action.delete_prefix('task_')}"
               server_request(origin, client_token(origin, settings, route), 'POST', route: route, payload: data.fetch('body'))
             when ['server', 'receipts'] then v2('GET', 'tasks/receipts')
             when ['server', 'receipt'] then v2('GET', "tasks/receipts/#{identifier(id)}")
             when ['capability', 'catalog'], ['capability', 'scenes'], ['capability', 'scene'],
                  ['capability', 'list'], ['capability', 'describe']
               extension = if data && data['origin'] == 'server'
                             begin
                               v2('GET', 'extensions')
                             rescue RuntimeError => error
                               # Older servers expose only the engine subset. Never
                               # substitute the local registry for a remote request.
                               raise unless %w[list describe].include?(action) && error.message.start_with?('API v2 HTTP 404 ')
                               {'capabilities' => v2('GET', 'capabilities')}
                             end
                           else
                             JSON.parse(JSON.generate(ExtensionCatalog::BUILTIN.describe(capabilities)))
                           end
               catalog = extension.fetch('capabilities')
               case action
               when 'catalog' then extension
               when 'list' then catalog
               when 'describe'
                 catalog.find { |entry| entry['id'] == identifier(data.fetch('id')) } || raise('未知采集能力')
               when 'scenes' then extension.fetch('scenes')
               when 'scene'
                 scene = extension.fetch('scenes').find { |row| row['id'] == identifier(data.fetch('id')) }
                 raise '未知业务场景' unless scene
                 ids = scene['requires'] + scene['optional']
                 scene.merge('capabilities' => catalog.select { |cap| ids.include?(cap['id']) })
               end
             when ['server', 'remote_mcp_status'], ['server', 'remote_mcp_configure']
               remote_mcp(action, data)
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
             when ['subscription', 'health'] then v2('GET', "subscriptions/#{identifier(id)}/health")
             when ['subscription', 'verify']
               origin = publishing_origin(access_settings.fetch('url'))
               raise '服务目标已变化' unless origin.to_s == data.fetch('origin')
               entry = server_request(origin, client_token(origin, access_settings, 'subscriptions'), 'GET',
                                      route: "subscriptions/#{identifier(id)}")
               raise '订阅不匹配' unless entry.fetch('id') == id
               begin
                 SubscriptionCheck.download(origin, entry.fetch('token'), expected: data['expected_edition'], route: data['route']).merge('id' => id)
               rescue SubscriptionCheck::InvalidContent
                 raise unless data['report_failure'] == true
                 {'id' => id, 'verified' => false, 'reason' => 'invalid_content'}
               end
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
    exit 1 if !%w[receipt receipts task_execute].include?(action) && [result].flatten.any? { |r| %w[failed cancelled].include?(r['state']) }
  end
end
