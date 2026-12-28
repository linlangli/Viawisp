# Shared by desktop builds and isolated server jobs.
require_relative 'capabilities/builtins'
require_relative 'capabilities/exit'
require_relative 'core/probe_pipeline'
require_relative 'core/candidate_validation'
require_relative 'core/source_report'
require_relative 'quota_label'
include SourceReport
require_relative 'auto_ranking'
include CapabilityRuntime
include ExitProbes
include ProbeOutput
include ProbePipeline

# The worker only reads this marker on failure. Never put exceptions, request
# data, source names or Mihomo output into the diagnostic file.
def build_stage(code, source_index = nil)
  return unless @build_diagnostic
  @build_diagnostic = {'code' => code}
  @build_diagnostic['source_index'] = source_index if source_index
end

def source_failure_code(error)
  case error
  when Timeout::Error, Errno::ETIMEDOUT then 'source_timeout'
  when OpenSSL::SSL::SSLError then 'source_tls'
  when Psych::Exception, JSON::GeneratorError then 'source_format'
  when RuntimeError
    case error.message
    when /\A订阅返回 HTTP (401|403)\z/ then 'source_access'
    when /\A订阅返回 HTTP / then 'source_http'
    when /\A订阅(未返回|没有有效节点|内容过大)/ then 'source_format'
    else 'source_unavailable'
    end
  else 'source_unavailable'
  end
end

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
  [doc['proxies'], collect_capability(:quota, header: response['subscription-userinfo'])]
end

def synced_nodes(items)
  rows = []
  candidates = []
  @observations = {'sources' => [], 'nodes' => []}
  @node_metadata = {}
  items.each_with_index do |sub, index|
    fetch_error = nil
    received = nil
    build_stage('candidates_invalid', index + 1)
    observation = {'name' => sub.fetch('name'), 'state' => 'missing'}
    @observations['sources'] << observation
    cache = File.join(profile_state, 'cache', Digest::SHA256.hexdigest(sub.fetch('url')) + '.json')
    begin
      uri = URI(sub.fetch('url'))
      proxies, quota = subscription_proxies(uri, subscription_user_agent) ||
                       subscription_proxies(uri, 'clash.meta')
      raise '订阅未返回 YAML proxies 数组（已尝试两种客户端标识）' unless proxies
      received = proxies.length
      named = proxies.select { |x| x.is_a?(Hash) && x['name'].is_a?(String) }
      information = named.length
      hints = QuotaLabel.extract(named)
      information -= named.length
      nodes = named.select { |x| x['type'] }
      raise '订阅没有有效节点' if nodes.empty? && !proxies.empty?
      fetched_at = Time.now.to_i
      write_private(cache, JSON.generate({'time' => fetched_at, 'nodes' => nodes, 'quota' => quota, 'quota_hint' => hints}))
      source = '在线'
    rescue => e
      fetch_error = source_failure_code(e)
      begin
        cached = JSON.parse(File.read(cache))
        fetched_at = cached.fetch('time')
        quota = cached.fetch('quota', {})
        nodes = cached.fetch('nodes')
        raise '缓存格式错误' unless nodes.is_a?(Array) && nodes.all? { |n| n.is_a?(Hash) && n['name'].is_a?(String) && n['type'] }
        hints = cached.fetch('quota_hint') { QuotaLabel.extract(nodes) }
        source = "缓存（#{Time.at(cached.fetch('time')).strftime('%m-%d %H:%M')}）"
      rescue
        @missing_source ||= [source_failure_code(e), index + 1] if @build_diagnostic
        detail = e.instance_of?(RuntimeError) && e.message.start_with?('订阅') ? e.message : e.class
        run = @menu_run || @cli_run
        (run['sources'] ||= []) << {'name' => sub['name'], 'state' => 'missing', 'candidates' => 0} if run
        if @build_diagnostic && run
          run['sources'].last.merge!('fetch_error' => fetch_error, 'received' => received,
                                     'malformed' => received).compact!
        end
        if @menu_run
          (@menu_run['missing'] ||= []) << sub['name']
          rows << [sub['name'], "无可用缓存（#{detail}）", '—']
        else
          warn "#{sub['name']} 拉取失败，且无可用缓存（#{detail}）"
        end
        next
      end
    end
    observation['quota_hint'] = hints unless hints.empty?
    observation.merge!('state' => source == '在线' ? 'online' : 'cache',
                       'fetched_at' => fetched_at, 'quota' => quota, 'candidates' => nodes.length)
    run = @menu_run || @cli_run
    if run
      (run['sources'] ||= []) << {'name' => sub['name'], 'state' => source == '在线' ? 'online' : 'cache',
                                  'candidates' => nodes.length}
      if @build_diagnostic
        row = run['sources'].last
        row['excluded'] = source == '在线' ? information : 0
        row['candidates'] += row['excluded']
        if fetch_error
          row['fetch_error'] = fetch_error
        else
          row.merge!('received' => received, 'malformed' => received - row['candidates'])
        end
      end
    end
    if @menu_run
      label = QuotaLabel.label(observation, (@policy || {}).fetch('quota_label', {}), Time.now.to_i)
      rows << [sub['name'], [source, label].compact.join(' '), nodes.length]
    else
      puts "#{sub['name']}：#{source}，#{nodes.length} 个候选节点"
    end
    nodes.each do |node|
      if @policy && @policy.fetch('exclude_keywords', []).any? { |word| node['name'].include?(word) }
        row['excluded'] += 1 if @build_diagnostic && run
        next
      end
      hash = NodeIdentity.legacy_key(node)
      candidates << [hash, sub['name'], node]
    end
  end
  build_stage('candidates_invalid')
  TerminalTable.print_rows('订阅读取结果', %w[订阅 状态 候选节点], rows) if @menu_run
  unique = candidates.uniq { |x| x[0] }
  report_candidates(unique) if @build_diagnostic
  used_names = {}
  unique.map do |hash, source, node|
    name = "#{source} | #{node['name']}"
    if used_names[name]
      name = "#{name} (#{hash[0,8]})"
    end
    used_names[name] = true
    @node_metadata[name] = {'key' => hash, 'node_id' => NodeIdentity.id(node), 'source' => source,
                            'multiplier' => collect_capability(:multiplier, name: node.fetch('name'))}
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

def with_probe_kernel(nodes, targets = nodes, isolate: false)
  build_stage('kernel_start')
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
    reasons = {}
    begin
      validate_config = lambda do |candidate|
        File.write(path, YAML.dump(candidate))
        out, status = Open3.capture2e(mihomo_core, '-t', '-d', dir, '-f', path)
        [out, status.exitstatus]
      end
      if isolate && admission_source
        # New independent nodes can be checked offline before the merge.
        # Cross-source dependencies are only meaningful in the complete file.
        fresh = nodes.select { |node| @node_metadata[node['name']]['source'] == admission_source['name'] }
        unless fresh.any? { |node| node['dialer-proxy'] }
          output, status = validate_config.call(config.merge('proxies' => fresh, 'listeners' => []))
          # Only the merged validation may actually quarantine a node.
          CandidateValidation.check_rejection(output, status) unless status == 0
        end
      end
      checked, excluded = CandidateValidation.verify(config, isolate: isolate, reasons: reasons, &validate_config)
    rescue CandidateValidation::Rejected => error
      report_isolation(reasons) if isolate
      build_stage(error.code)
      raise
    end
    nodes = checked.fetch('proxies')
    listeners = checked.fetch('listeners')
    unless excluded.empty?
      @cli_run['isolated'] = excluded.length
    end
    report_isolation(reasons) if isolate
    if isolate && admission_source && admission_source['unique'] == admission_source['isolated']
      reject_admission('source_all_invalid')
    end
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
      build_stage('probe_failed')
      yield port, listeners, nodes
    ensure
      Process.kill('TERM', pid) rescue nil
      Process.wait(pid) rescue nil
    end
  end
end

def record_source_counts(nodes, field)
  counts = Hash.new(0)
  nodes.each { |node| counts[@node_metadata.fetch(node.fetch('name')).fetch('source')] += 1 }
  @cli_run.fetch('sources').each { |row| row[field] = counts[row['name']] }
end

def build_config(nodes, ai_names, auto_names = [])
  path = base_path
  raise '找不到基础配置 base.yaml' unless File.file?(path)
  config = YAML.safe_load(File.read(path), permitted_classes: [], permitted_symbols: [], aliases: true)
  config['rule-providers'] = @policy['rule_providers'] if @policy && @policy['rule_providers']
  specs = custom_groups
  groups = compile_groups(specs, nodes.map { |node| node.fetch('name') }, ai_names, auto_names,
                          strategies: @strategies || {}, facts: @group_facts || {})
  if @cli_run && specs.any? { |spec| spec['strategy'] }
    @cli_run['strategy_groups'] = specs.zip(groups).map do |spec, group|
      next unless spec['strategy']
      names = group.fetch('proxies') & nodes.map { |n| n.fetch('name') }
      {'group' => spec['name'], 'strategy' => spec['strategy'], 'count' => names.size, 'first' => names.first}
    end.compact
  end
  config['rules'] = configured_rules(specs)
  dns = config.fetch('dns', {})
  if dns['enhanced-mode'] == 'fake-ip'
    dns['fake-ip-filter'] = Array(dns['fake-ip-filter']) | domain_overrides.select { |r| r['target'] == 'DIRECT' && r['kind'] == 'DOMAIN-SUFFIX' }.map { |r| "+.#{r['value']}" }
  end
  config['proxies'] = nodes
  config['proxy-groups'] = groups
  config
end
