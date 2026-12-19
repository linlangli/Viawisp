# frozen_string_literal: true

require_relative 'device_probe'

class PilotRemote < PilotMenu
  include DeviceProbe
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
    nodes = profile_yaml(body).fetch('proxies')
    return {'nodes' => nodes.map { |node| node.fetch('name') }} if mode == 'list'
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
    unless publishing_settings['url']
      return puts 'Viawisp · 尚未连接。请告诉 Agent「帮我部署 Viawisp」或「连接已有的订阅服务」。'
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
    heading.concat(subscription_stats(entry['summary'] || {}))
    heading << "服务地址  #{origin}"
    heading = heading.map do |line|
      line.to_s.gsub(/[[:cntrl:]]/, ' ')
    end.reject(&:empty?)
    if columns.positive?
      heading = heading.flat_map { |line| TerminalTable.wrap(line, [columns - 1, 2].max) }
    end
    actions = ['查看订阅地址', '导出订阅文件', '立即更新订阅']
    actions << SERVICE_UPDATE if can_update && list.length == 1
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
    when 3 then update_service(origin, settings)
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
