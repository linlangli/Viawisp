# Shared by desktop builds and isolated server jobs.
require_relative 'measurements'
require_relative 'auto_ranking'
def proxy_domains
  return [] unless File.exist?(proxy_domains_path)
  domains = JSON.parse(File.read(proxy_domains_path))
  raise 'proxy-domains.json 必须是域名数组' unless domains.is_a?(Array)
  domains.map { |domain| normalize_proxy_domain(domain) }.uniq
end

def subscription_user_agent
  (@subscription_user_agents ||= {})[mihomo_core] ||= begin
    version_output, status = Open3.capture2e(mihomo_core, '-v')
    version = version_output[/\bMihomo Meta v([0-9][^\s]*)/, 1]
    raise '无法读取 Mihomo 内核版本' unless status.success? && version
    "mihomo/#{version}"
  end
end

def request(uri, user_agent, redirects = 4)
  raise '订阅重定向次数过多' if redirects < 0
  raise '订阅地址必须使用 HTTP 或 HTTPS' unless %w[http https].include?(uri.scheme)
  http = Net::HTTP.new(uri.host, uri.port, nil)
  http.use_ssl = uri.scheme == 'https'
  http.open_timeout = 15
  http.read_timeout = 30
  response = http.get(uri.request_uri, {'User-Agent' => user_agent, 'Accept-Encoding' => 'identity'})
  return request(URI.join(uri, response['location']), user_agent, redirects - 1) if response.is_a?(Net::HTTPRedirection) && response['location']
  raise "订阅返回 HTTP #{response.code}" unless response.is_a?(Net::HTTPSuccess)
  raise '订阅内容过大' if response.body.bytesize > 20 * 1024 * 1024
  response
end

def api(port, method, path, body = nil, secret = nil)
  http = Net::HTTP.new('127.0.0.1', port, nil)
  http.open_timeout = 3
  http.read_timeout = 15
  klass = method == :put ? Net::HTTP::Put : Net::HTTP::Get
  req = klass.new(path)
  req['Authorization'] = "Bearer #{secret}" if secret && !secret.empty?
  if body
    req['Content-Type'] = 'application/json'
    req.body = JSON.generate(body)
  end
  res = http.request(req)
  raise "控制接口返回 HTTP #{res.code}" unless res.is_a?(Net::HTTPSuccess)
  res.body.nil? || res.body.empty? ? {} : JSON.parse(res.body)
end

def validate(path)
  out, status = Open3.capture2e(mihomo_core, '-t', '-d', mihomo_root, '-f', path)
  raise "内核配置校验失败（详情可能包含敏感信息，已隐藏）" unless status.success?
end

def subscription_proxies(uri, user_agent)
  response = request(uri, user_agent)
  doc = YAML.safe_load(response.body, permitted_classes: [], permitted_symbols: [], aliases: true)
  return unless doc.is_a?(Hash) && doc['proxies'].is_a?(Array)
  [doc['proxies'], Measurements.quota(response['subscription-userinfo'])]
end

def synced_nodes(items)
  rows = []
  candidates = []
  @observations = {'sources' => [], 'nodes' => []}
  @node_metadata = {}
  items.each do |sub|
    observation = {'name' => sub.fetch('name'), 'state' => 'missing'}
    @observations['sources'] << observation
    cache = File.join(profile_state, 'cache', Digest::SHA256.hexdigest(sub.fetch('url')) + '.json')
    begin
      uri = URI(sub.fetch('url'))
      proxies, quota = subscription_proxies(uri, subscription_user_agent) ||
                       subscription_proxies(uri, 'clash.meta')
      raise '订阅未返回 YAML proxies 数组（已尝试两种客户端标识）' unless proxies
      nodes = proxies.select { |x| x.is_a?(Hash) && x['name'].is_a?(String) && x['type'] }
      raise '订阅没有有效节点' if nodes.empty? && !proxies.empty?
      fetched_at = Time.now.to_i
      write_private(cache, JSON.generate({'time' => fetched_at, 'nodes' => nodes, 'quota' => quota}))
      source = '在线'
    rescue => e
      begin
        cached = JSON.parse(File.read(cache))
        fetched_at = cached.fetch('time')
        quota = cached.fetch('quota', {})
        nodes = cached.fetch('nodes')
        raise '缓存格式错误' unless nodes.is_a?(Array) && nodes.all? { |n| n.is_a?(Hash) && n['name'].is_a?(String) && n['type'] }
        source = "缓存（#{Time.at(cached.fetch('time')).strftime('%m-%d %H:%M')}）"
      rescue
        detail = e.instance_of?(RuntimeError) && e.message.start_with?('订阅') ? e.message : e.class
        run = @menu_run || @cli_run
        (run['sources'] ||= []) << {'name' => sub['name'], 'state' => 'missing', 'candidates' => 0} if run
        if @menu_run
          (@menu_run['missing'] ||= []) << sub['name']
          rows << [sub['name'], "无可用缓存（#{detail}）", '—']
        else
          warn "#{sub['name']} 拉取失败，且无可用缓存（#{detail}）"
        end
        next
      end
    end
    observation.merge!('state' => source == '在线' ? 'online' : 'cache',
                       'fetched_at' => fetched_at, 'quota' => quota, 'candidates' => nodes.length)
    run = @menu_run || @cli_run
    if run
      (run['sources'] ||= []) << {'name' => sub['name'], 'state' => source == '在线' ? 'online' : 'cache',
                                  'candidates' => nodes.length}
    end
    if @menu_run
      rows << [sub['name'], source, nodes.length]
    else
      puts "#{sub['name']}：#{source}，#{nodes.length} 个候选节点"
    end
    nodes.each do |node|
      next if @policy && @policy.fetch('exclude_keywords', []).any? { |word| node['name'].include?(word) }
      identity = node.reject { |k, _| k == 'name' }.sort.to_h
      hash = Digest::SHA256.hexdigest(JSON.generate(identity))
      candidates << [hash, sub['name'], node]
    end
  end
  TerminalTable.print_rows('订阅读取结果', %w[订阅 状态 候选节点], rows) if @menu_run
  unique = candidates.uniq { |x| x[0] }
  used_names = {}
  unique.map do |hash, source, node|
    name = "#{source} | #{node['name']}"
    if used_names[name]
      name = "#{name} (#{hash[0,8]})"
    end
    used_names[name] = true
    @node_metadata[name] = {'key' => hash, 'source' => source,
                            'multiplier' => Measurements.multiplier(node.fetch('name'))}
    node.merge('name' => name)
  end
end

def node_delay(port, name, url, expected_status)
  encoded_name = URI.encode_www_form_component(name).gsub('+', '%20')
  query = URI.encode_www_form(url: url, timeout: TIMEOUT, expected: expected_status)
  delay = api(port, :get, "/proxies/#{encoded_name}/delay?#{query}")['delay']
  delay if delay.is_a?(Integer) && delay >= 0
rescue IOError, SystemCallError, Timeout::Error, JSON::ParserError, RuntimeError
  nil
end

def japanese_node?(node)
  node.fetch('name').split(' | ', 2).last.match?(/东京|東京|日本|japan|tokyo|🇯🇵|\bjp(?=\d|\b)/i)
end

def exit_response(port, url)
  body, status = Open3.capture2('/usr/bin/curl', '-q', '--silent', '--fail',
                               '--location', '--max-redirs', '2', '--proto-redir', '=https',
                               '--noproxy', '', '--proxy', "http://127.0.0.1:#{port}",
                               '--max-time', '6', url)
  status.success? ? body : ''
rescue SystemCallError
  ''
end

def probe_exit(port)
  # Query proxycheck for exactly the IP observed by IPPure, even on rotating exits.
  result = IpReputation.parse_ippure(exit_response(port, IPPURE_URL))
  return result if result

  2.times do
    ip = IpReputation.address(exit_response(port, EXIT_IP_URL)[/^ip=([0-9a-fA-F:.]+)\r?$/, 1])
    return [ip, {}] if ip
  end
  [nil, {}]
end

def proxycheck_lookup(addresses)
  uri = URI('https://proxycheck.io/v3/')
  options = {tag: '0'}
  key = ENV['PROXYCHECK_API_KEY'].to_s.strip
  key = File.read(PROXYCHECK_KEY).strip if key.empty? && File.file?(PROXYCHECK_KEY)
  options[:key] = key unless key.empty?
  uri.query = URI.encode_www_form(options)

  http = Net::HTTP.new(uri.host, uri.port, nil)
  http.use_ssl = true
  http.open_timeout = 4
  http.read_timeout = 6
  request = Net::HTTP::Post.new(uri.request_uri)
  request.set_form_data('ips' => addresses.join(','))
  response = http.request(request)
  unless response.is_a?(Net::HTTPSuccess)
    warn "proxycheck.io 查询失败（HTTP #{response.code}）"
    return {}
  end

  data = JSON.parse(response.body)
  return data if data.is_a?(Hash) && %w[ok warning].include?(data['status'])

  warn 'proxycheck.io 未返回有效查询结果'
  {}
rescue IOError, SystemCallError, SocketError, Timeout::Error, OpenSSL::SSL::SSLError, JSON::ParserError
  warn 'proxycheck.io 请求失败，风险结果不可用'
  {}
end

def read_proxycheck_cache(now)
  return {} unless File.file?(PROXYCHECK_CACHE)

  data = JSON.parse(File.read(PROXYCHECK_CACHE))
  return {} unless data.is_a?(Hash)

  data.select do |_, entry|
    entry.is_a?(Hash) && entry['checked_at'].is_a?(Integer) &&
      (now - entry['checked_at']).between?(0, PROXYCHECK_CACHE_AGE - 1) &&
      entry['result'].is_a?(Hash)
  end
rescue JSON::ParserError, SystemCallError
  warn '无法读取 IP 信誉缓存，本轮重新查询'
  {}
end

def cached_proxycheck_lookup(addresses)
  cache = read_proxycheck_cache(Time.now.to_i)
  missing = addresses.reject { |ip| cache.key?(ip) }
  puts "proxycheck.io：复用 #{addresses.size - missing.size} 个 IP，查询 #{missing.size} 个 IP"
  results = {}
  addresses.each { |ip| results[ip] = cache[ip]['result'] if cache.key?(ip) }
  updated = false

  missing.each_slice(100) do |batch|
    response = proxycheck_lookup(batch)
    checked_at = Time.now.to_i
    batch.each do |ip|
      result = response[ip]
      next unless result.is_a?(Hash) && result['detections'].is_a?(Hash)

      results[ip] = result
      risk = result['detections']['risk']
      next unless IpReputation.risk(risk)

      cache[ip] = {'checked_at' => checked_at, 'result' => result}
      updated = true
    end
  end

  if updated
    begin
      write_private(PROXYCHECK_CACHE, JSON.generate(cache))
    rescue SystemCallError, IOError
      warn 'IP 信誉结果已获取，但缓存写入失败'
    end
  end
  results
end

def report_exit_ips(listeners)
  return {} if listeners.empty?

  exits = listeners.each_slice(12).flat_map do |batch|
    batch.map do |listener|
      Thread.new do
        port = listener.fetch('port')
        [listener.fetch('proxy'), *probe_exit(port)]
      end
    end.map(&:value)
  end
  addresses = exits.map { |_, ip, _| ip }.compact.uniq
  results = cached_proxycheck_lookup(addresses)

  puts "节点出口检测：#{exits.size} 个节点，#{addresses.size} 个不同出口 IP"
  rows = []
  reputation = {}
  exits.each do |name, ip, ippure|
    result = results.fetch(ip, {})
    info = IpReputation.combine(ippure, result)
    info[:exit_id] = Digest::SHA256.hexdigest(ip) if ip
    info[:flags] = (result['detections'] || {}).slice('proxy', 'vpn', 'tor', 'anonymous')
    reputation[name] = info
    detection = result['detections'] || {}
    fields = %w[proxy vpn tor anonymous]
    flags = fields.map { |field| {true => '是', false => '否'}.fetch(detection[field], '未知') }
    a, b, purity = info.values_at(:ippure_risk, :proxycheck_risk, :purity).map { |v| v || '未知' }
    if @menu_run
      rows << [name, ip || '未获取', a, b, purity, *flags]
    else
      details = fields.zip(flags).map { |field, value| "#{field}=#{value}" }
      puts "出口 #{name}：#{ip || '未获取'}，IPPure 风险 #{a}，proxycheck 风险 #{b}，纯净度 #{purity}，#{details.join('，')}"
    end
  end
  TerminalTable.print_rows('出口信誉', %w[节点 出口IP IPPure风险 PC风险 纯净度 代理 VPN Tor 匿名], rows) if @menu_run
  reputation
end

def rank_ai_nodes(results, reputation)
  policy = (@policy || {}).fetch('ranking', {})
  ranked = AiRanking.rank(results, reputation, policy)
  results.each do |name, hits, _|
    country = reputation.fetch(name, {})[:country] || '未知'
    puts "Ai 跳过 #{name}，出口地区 #{country}" if hits.positive? && !policy.fetch('countries', ['JP']).include?(country)
  end
  return [] if ranked.empty?

  weights = policy.fetch('weights', {})
  puts "Ai 排名 · IP 纯净度 #{weights.fetch('purity', 60)}% · 连通性 #{weights.fetch('connectivity', 30)}% · 延迟 #{weights.fetch('latency', 10)}%"
  puts "优先条件：#{AI_TEST_ATTEMPTS} 次全通过、纯净度 ≥ #{policy['min_purity'] || AiRanking::MIN_PURITY}、延迟 ≤ #{policy['max_delay'] || AiRanking::MAX_DELAY} ms。无达标节点时按推荐分降级选择。"
  rows = ranked.map do |row|
    name = row[:name]
    score = format('%.2f', row[:score])
    reputation[name].merge!(ai_score: score, ai_status: row[:status])
    [name, row[:purity] || '未知', "#{row[:hits]}/#{AI_TEST_ATTEMPTS}", row[:delay], score, row[:status]]
  end
  if @menu_run
    TerminalTable.print_rows('Ai 节点优先顺序', %w[节点 IP纯净度 连通性 延迟(ms) Ai推荐分 状态], rows)
  else
    rows.each do |name, purity, hits, delay, score, status|
      puts "#{name}  IP纯净度 #{purity}  连通性 #{hits}  延迟 #{delay} ms  Ai推荐分 #{score}  #{status}"
    end
  end
  rows.map(&:first)
end

def with_probe_kernel(nodes, targets = nodes)
  Dir.mktmpdir('offerpilot-') do |dir|
    sockets = []
    begin
      sockets << TCPServer.new('127.0.0.1', 0)
      port = sockets.first.addr[1]
      listeners = targets.map.with_index do |node, index|
        sockets << TCPServer.new('127.0.0.1', 0)
        {'name' => "exit-probe-#{index}", 'type' => 'mixed', 'listen' => '127.0.0.1',
         'port' => sockets.last.addr[1], 'proxy' => node.fetch('name')}
      end
    ensure
      sockets.each(&:close)
    end
    config = {'mixed-port' => 0, 'allow-lan' => false, 'log-level' => 'silent', 'external-controller' => "127.0.0.1:#{port}", 'proxies' => nodes, 'listeners' => listeners, 'rules' => ['MATCH,DIRECT']}
    path = File.join(dir, 'test.yaml')
    File.write(path, YAML.dump(config))
    out, status = Open3.capture2e(mihomo_core, '-t', '-d', dir, '-f', path)
    raise '候选节点配置无法通过内核校验，请检查订阅格式和内核支持的协议' unless status.success?
    pid = Process.spawn(mihomo_core, '-d', dir, '-f', path, out: File::NULL, err: File::NULL)
    begin
      # The controller can answer /version before it registers the test proxies.
      ready = false
      50.times do
        begin
          registered = api(port, :get, '/proxies').fetch('proxies', {})
          ready = nodes.all? { |node| registered.key?(node.fetch('name')) }
          break if ready
        rescue IOError, SystemCallError, Timeout::Error, JSON::ParserError, RuntimeError
          # The controller is still starting.
        end
        sleep 0.1
      end
      raise '测试内核未能加载全部候选节点' unless ready
      yield port, listeners
    ensure
      Process.kill('TERM', pid) rescue nil
      Process.wait(pid) rescue nil
    end
  end
end

# Extra samples are collected after eligibility and AI ranking are final.
def collect_measurements(port, samples, reputation)
  queue = Queue.new
  samples.each_key { |name| queue << name }
  deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + 90
  secondary = {}
  lock = Mutex.new
  Array.new([samples.size, 12].min) do
    Thread.new do
      loop do
        begin
          name = queue.pop(true)
        rescue ThreadError
          break
        end
        values = samples.fetch(name)
        while values.size < 3 && Process.clock_gettime(Process::CLOCK_MONOTONIC) < deadline
          values << node_delay(port, name, TEST_URL, '204')
        end
        break if Process.clock_gettime(Process::CLOCK_MONOTONIC) >= deadline
        delay = node_delay(port, name, EXIT_IP_URL, '200')
        lock.synchronize { secondary[name] = delay }
      end
    end
  end.each(&:value)
  @observations['nodes'] = samples.map do |name, values|
    network = Measurements.network(values)
    network['secondary_ms'] = secondary[name] if secondary.key?(name)
    @node_metadata.fetch(name).merge('name' => name, 'reachable' => values.first(2).compact.any?,
                                     'network' => network, 'reputation' => reputation[name])
  end
end

def healthy_nodes(nodes)
  return [[], [], {}] if nodes.empty?
  japan_only = !@policy || @policy.dig('ranking', 'countries').nil? || @policy.dig('ranking', 'countries') == ['JP']
  probe_ai = custom_groups.any? { |g| g['source'] == 'ai' }
  with_probe_kernel(nodes) do |port, listeners|
    queue = Queue.new
    nodes.each { |node| queue << node }
    passed = Queue.new
    samples = nodes.to_h { |node| [node.fetch('name'), []] }
    ai_results = Queue.new
    completed = 0
    progress = Mutex.new
    threads = Array.new([nodes.length, 12].min) do
      Thread.new do
        loop do
          begin
            node = queue.pop(true)
          rescue ThreadError
            break
          end
          name = node.fetch('name')
          reachable = 2.times.any? do
            delay = node_delay(port, name, TEST_URL, '204')
            samples.fetch(name) << delay
            delay
          end
          passed << name if reachable
          if @menu_run
            progress.synchronize do
              completed += 1
              print "\r普通检测 #{completed} / #{nodes.size}"; STDOUT.flush
            end
          end
          next unless reachable && probe_ai && (!japan_only || japanese_node?(node))

          delays = AI_TEST_ATTEMPTS.times.map { node_delay(port, name, AI_TEST_URL, '200') }.compact.sort
          median = (delays[(delays.size - 1) / 2] + delays[delays.size / 2]) / 2.0 unless delays.empty?
          ai_results << [name, delays.size, median]
        end
      end
    end
    threads.each(&:value)
    puts if @menu_run
    names = []
    names << passed.pop until passed.empty?
    results = []
    results << ai_results.pop until ai_results.empty?
    results.sort_by! { |name, successes, median| [-successes, median || Float::INFINITY, name] }
    if @menu_run
      rows = results.map { |name, successes, median| [name, "#{successes}/#{AI_TEST_ATTEMPTS}", median || '—'] }
      TerminalTable.print_rows('Ai 检测', %w[节点 成功次数 延迟中位数(ms)], rows)
    else
      results.each do |name, successes, median|
        timing = median ? "，延迟中位数 #{median} ms" : ''
        puts "Ai 检测 #{name}：#{successes}/#{AI_TEST_ATTEMPTS} 成功#{timing}"
      end
    end
    # A crashed test kernel must not be mistaken for every node going offline.
    api(port, :get, '/version')
    ai_names = results.select { |_, successes, _| successes.positive? }.map(&:first)
    reputation = report_exit_ips(listeners.select { |listener| names.include?(listener['proxy']) })
    if @menu_run
      puts "日本名称候选 #{results.size} · ChatGPT 探测成功 #{ai_names.size} · 成功且确认为 JP #{ai_names.count { |n| reputation.fetch(n, {})[:country] == 'JP' }}"
    end
    if @policy
      countries = @policy.fetch('allowed_countries', [])
      minimum = @policy.fetch('minimum_purity', 0)
      names.select! do |name|
        info = reputation.fetch(name, {})
        (countries.empty? || countries.include?(info[:country])) &&
          (minimum.zero? || (info[:purity] && info[:purity] >= minimum))
      end
      results.select! { |name, _, _| names.include?(name) }
    end
    ai_names = rank_ai_nodes(results, reputation)
    if @observations && (@policy || custom_groups.any? { |g| g['source'] == 'auto' })
      collect_measurements(port, samples, reputation)
    end
    if (run = @menu_run || @cli_run)
      probes = results.map { |name, successes, median| [name, [successes, median]] }.to_h
      run['details'] = nodes.map do |node|
        name = node.fetch('name')
        hits, delay = probes[name]
        info = reputation.fetch(name, {})
        {'name' => name, 'passed' => names.include?(name), 'ai' => ai_names.include?(name),
         'hits' => hits, 'delay' => delay}.merge(info.transform_keys(&:to_s))
      end
    end
    [nodes.select { |node| names.include?(node['name']) }, ai_names, reputation]
  end
end

def build_config(nodes, ai_names, auto_names = [])
  path = base_path
  raise '找不到基础配置 base.yaml' unless File.file?(path)
  config = YAML.safe_load(File.read(path), permitted_classes: [], permitted_symbols: [], aliases: true)
  config['rule-providers'] = @policy['rule_providers'] if @policy && @policy['rule_providers']
  specs = custom_groups
  groups = compile_groups(specs, nodes.map { |node| node.fetch('name') }, ai_names, auto_names)
  config['rules'] = configured_rules(specs)
  dns = config.fetch('dns', {})
  if dns['enhanced-mode'] == 'fake-ip'
    dns['fake-ip-filter'] = Array(dns['fake-ip-filter']) | domain_overrides.select { |r| r['target'] == 'DIRECT' && r['kind'] == 'DOMAIN-SUFFIX' }.map { |r| "+.#{r['value']}" }
  end
  config['proxies'] = nodes
  config['proxy-groups'] = groups
  config
end
