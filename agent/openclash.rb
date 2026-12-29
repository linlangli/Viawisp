# frozen_string_literal: true

# Runs via the plugin on OpenWrt. Only an allowlisted summary leaves the router.
require 'yaml'

module OpenClash
  module_function

  FLAGS = %w[enable enable_udp_proxy disable_udp_quic ipv6_enable router_self_proxy
             enable_custom_clash_rules auto_update stream_auto_select].freeze
  LABELS = %w[Proxies 自动切换 家庭测速 视频优选 游戏优选 Ai Final YouTube Youtube PS5 游戏 游戏加速 DIRECT REJECT GLOBAL].freeze
  PROVIDERS = %w[youtube_domain google_domain google-cn_domain google_ip game_cn].freeze
  TOPICS = {
    'video' => /youtube|googlevideo|ytimg|youtu\.be/i,
    'playstation' => /playstation|sonyentertainment|(^|[.,_-])ps[n5]([.,_-]|$)/i,
    'game' => /game|gaming|游戏/i,
    'google' => /google/i,
    'source' => /src-?ip|src-?geo/i,
    'udp' => /\budp\b|quic/i,
    'final' => /^match$/i
  }.freeze

  def uci(key)
    IO.popen(['uci', '-q', 'get', "openclash.config.#{key}"], &:read).strip
  end

  def load_yaml(path)
    raise 'invalid file size' unless File.size(path).between?(1, 4 * 1024 * 1024)
    data = YAML.safe_load(File.read(path), aliases: true)
    raise 'invalid config' unless data.is_a?(Hash)
    data
  end

  def active_pid(path)
    Dir.glob('/proc/[0-9]*/cmdline').each do |file|
      args = File.binread(file).split("\0")
      next unless %w[clash mihomo clash_meta].include?(File.basename(args.first.to_s))
      return File.basename(File.dirname(file)) if args.each_cons(2).include?(['-f', path.b])
    rescue Errno::ENOENT, Errno::EACCES, Errno::ESRCH
      next
    end
    nil
  end

  def package_version
    control = '/usr/lib/opkg/info/luci-app-openclash.control'
    return File.read(control)[/^Version:\s*v?(\d+(?:\.\d+)+(?:[-+]\d+)?)/, 1] if File.file?(control)
    file = '/usr/share/openclash/res/openclash_version'
    File.read(file, 128).to_s[/v?\d+(?:\.\d+)+/] if File.file?(file)
  end

  def source_digest(path)
    result = IO.popen(['sha256sum', path], &:read)
    result[/\A[0-9a-f]{64}/] if $?.success?
  rescue Errno::ENOENT
    nil
  end

  # Pass the authorization header on stdin, never through argv, a file or a redirect.
  def controller(config, endpoint, limit = 2 * 1024 * 1024, timeout = 4)
    port = config['external-controller'].to_s[/:(\d{1,5})\z/, 1].to_i
    secret = config['secret'].to_s
    return {} unless port.between?(1, 65535) && !secret.match?(/[[:cntrl:]]/)
    command = ['curl', '-q', '--noproxy', '*', '-sS', '-w', '%{http_code}', '--max-time', timeout.to_s,
               '-H', '@-', "http://127.0.0.1:#{port}/#{endpoint}"]
    body = IO.popen(command, 'r+') do |io|
      io.puts("Authorization: Bearer #{secret}") unless secret.empty?
      io.close_write
      io.read(limit + 4)
    end
    return {} unless $?.success? && body && body.bytesize.between?(3, limit + 3)
    status = body.slice!(-3, 3).to_i
    return {'controller_status' => status} unless status == 200
    # OpenClash ships ruby-yaml. On small images ruby-json may be absent.
    data = YAML.safe_load(body)
    data.is_a?(Hash) ? data : {}
  rescue SystemCallError, Psych::Exception, ArgumentError
    {}
  end

  def label(name, labels)
    return nil if name.nil?
    labels.fetch(name) { LABELS.include?(name) ? name : 'other' }
  end

  # Minimal OpenWrt builds may lack ruby-time. Mihomo returns RFC3339 timestamps.
  def timestamp(value)
    m = /\A(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.\d+)?(Z|[+-]\d\d:\d\d)\z/.match(value.to_s)
    return unless m
    Time.new(*m.captures.first(6).map(&:to_i), m[7] == 'Z' ? '+00:00' : m[7]).to_i
  rescue ArgumentError
    nil
  end

  # Use only the group's own URL. Global history can mix unrelated test targets.
  def delays(active, proxies, labels, source_indices, now)
    url = active['testUrl']
    return unless url.is_a?(String) && !url.empty?
    rows = []
    Array(active['all']).uniq.each do |name|
      next unless labels[name]&.start_with?('node_')
      history = proxies.dig(name, 'extra', url, 'history')
      next unless history.is_a?(Array)
      samples = history.last(5).map do |sample|
        time = timestamp(sample['time'])
        delay = sample['delay']
        [time, delay] if time && (now - time).between?(0, 1800) && delay.is_a?(Integer)
      end.compact.sort_by(&:first)
      next if samples.empty? || now - samples.last.first > 600
      valid = samples.map(&:last).select(&:positive?).sort
      median = (valid[(valid.size - 1) / 2] + valid[valid.size / 2]) / 2.0 unless valid.empty?
      rows << {'node' => labels[name], 'source_index' => source_indices[name], 'samples' => samples.size,
               'success' => valid.size, 'median_ms' => median, 'max_ms' => valid.last,
               'latest_ms' => samples.last.last.nonzero?,
               'latest_at' => samples.last.first}
    end
    yield rows, url if block_given?
    stable = rows.select { |r| r['samples'] >= 3 && r['samples'] == r['success'] }
    stable.sort_by! { |r| [r['median_ms'], r['latest_ms'], r['node']] }
    # Keep the report free of YAML aliases when the current node is in the top five.
    current = rows.find { |r| r['node'] == labels[active['now']] }
    fastest = rows.select { |r| r['latest_ms'] }.min_by { |r| r['latest_ms'] }
    {'checked_at' => now, 'target' => (url == 'https://www.gstatic.com/generate_204' ? 'gstatic_204' : 'other'),
     'observed' => rows.size, 'qualified' => stable.size, 'best' => stable.first(5),
     'current' => current&.dup, 'lowest_latest' => fastest&.dup}
  end

  # Follow only the live 'now' chain in one controller snapshot. Never use
  # the first YAML member, a latency winner or an index in the runtime list.
  def selected_node(aliases, groups, proxies, indices)
    roots = aliases.select { |name| groups.key?(name) }
    return {'state' => 'missing'} if roots.empty?
    unknown = {'state' => 'unknown'}
    return unknown unless roots.size == 1 && proxies
    seen = {}
    name = roots.first
    while groups.key?(name)
      return unknown if seen[name] || groups[name].length != 1
      seen[name] = true
      group = groups[name].first
      return unknown unless %w[select url-test fallback].include?(group['type'])
      live = proxies[name]
      member = live && live['now']
      return unknown unless member.is_a?(String) && Array(live['all']).include?(member) &&
                            Array(group['proxies']).include?(member)
      name = member
    end
    return {'state' => 'direct'} if name == 'DIRECT'
    return {'state' => 'reject'} if name == 'REJECT'
    index = indices[name]
    return unknown unless index && proxies.key?(name)
    {'state' => 'node', 'source_index' => index}
  end

  def compare_paths(config, original, proxies, encoded_url)
    return unless proxies.is_a?(Hash) && proxies.dig('DIRECT', 'type').to_s.downcase == 'direct'
    groups = config.fetch('proxy-groups', []).group_by { |g| g['name'] }
    nodes = original.fetch('proxies', [])
    indices = {}
    nodes.each_with_index do |node, i|
      name = node['name']
      indices[name] = indices.key?(name) ? nil : i + 1
    end
    %w[Final Proxies 自动切换].each do |root|
      choice = selected_node([root], groups, proxies, indices)
      next unless choice['state'] == 'node'
      index = choice['source_index']
      node = nodes[index - 1]
      name = node['name']
      live = config.fetch('proxies', []).select { |n| n['name'] == name }
      keys = %w[type server port]
      next unless live.size == 1 && !node.values_at(*keys).include?(nil) && node.values_at(*keys) == live.first.values_at(*keys)
      next if %w[direct reject pass].include?(node['type'].downcase) || %w[. ..].include?(name)
      encoded = name.bytes.map { |b| '%%%02X' % b }.join
      statuses = []
      probe = lambda do |path|
        reply = controller(config, "proxies/#{path}/delay?timeout=6000&url=#{encoded_url}", 4096, 8)
        delay = reply['delay']
        statuses << (delay ? 200 : reply.fetch('controller_status', 0))
        delay if delay.is_a?(Integer) && delay.between?(1, 65_535)
      end
      direct = [probe.call('DIRECT')]
      proxy = [probe.call(encoded), probe.call(encoded)]
      direct << probe.call('DIRECT')
      return {'group' => root, 'source_index' => index, 'direct_ms' => direct, 'proxy_ms' => proxy,
              'direct_controller' => [statuses.first, statuses.last], 'proxy_controller' => statuses[1, 2]}
    end
    nil
  end

  def describe(config, proxies, rules, original, observer = nil)
    nodes = config.fetch('proxies', [])
    groups = config.fetch('proxy-groups', [])
    source_nodes = original.fetch('proxies', [])
    source_indices = {}
    source_nodes.each_with_index do |node, i|
      name = node['name']
      source_indices[name] = source_indices.key?(name) ? nil : i + 1
    end
    labels = {}
    nodes.each_with_index do |node, i|
      name = node['name']
      labels[name] = "node_#{i + 1}"
      index = source_indices[name]
      next unless index
      keys = %w[type server port]
      values = node.values_at(*keys)
      source_indices[name] = nil if values.any?(&:nil?) || source_nodes[index - 1].values_at(*keys) != values
    end
    groups.each_with_index do |group, i|
      name = group['name']
      labels[name] = LABELS.include?(name) ? name : "group_#{i + 1}"
    end
    now = Time.now.to_i
    summary = groups.map.with_index do |group, i|
      name = group['name']
      active = proxies&.dig(name)
      metrics = if active && group['type'] == 'url-test'
                  delays(active, proxies, labels, source_indices, now) do |rows, url|
                    observer&.delays(i, rows, url, group['url'])
                  end
                end
      {
        'name' => labels[name], 'type' => group['type'], 'members' => group.fetch('proxies', []).length,
        'config_hidden' => group['hidden'] == true, 'hidden' => active&.dig('hidden'),
        'interval' => group['interval'], 'tolerance' => group['tolerance'],
        'active_members' => active&.dig('all')&.length, 'now' => label(active&.dig('now'), labels),
        'url_test' => metrics
      }
    end
    matches = []
    Array(rules).each_with_index do |rule, i|
      type, value, target = rule.values_at('type', 'payload', 'proxy')
      topic = TOPICS.find { |_, pattern| pattern.match?(type.to_s) || pattern.match?(value.to_s) }
      next unless topic
      provider = value if type == 'RuleSet' && PROVIDERS.include?(value)
      matches << {'order' => i + 1, 'topic' => topic.first, 'target' => label(target, labels), 'provider' => provider}
    end
    active_nodes = nodes.map { |node| proxies[node['name']] }.compact if proxies
    aligned = nodes.map { |node| source_indices[node['name']] }.compact.uniq.length
    by_name = groups.group_by { |group| group['name'] }
    selections = {'youtube' => selected_node(%w[YouTube Youtube], by_name, proxies, source_indices),
                  'ps5' => selected_node(%w[PS5], by_name, proxies, source_indices)}
    {
      'selections' => selections, 'checked_at' => now,
      'nodes' => nodes.length, 'aligned_nodes' => aligned, 'chained' => nodes.count { |n| n['dialer-proxy'] },
      'providers' => config.fetch('proxy-providers', {}).size,
      'active_nodes' => active_nodes&.length, 'udp_capable' => active_nodes&.count { |n| n['udp'] == true },
      'rules' => rules&.size, 'matches' => matches.first(60), 'matches_total' => (matches.size if rules), 'groups' => summary
    }
  end

  def report(observer = nil)
    source = uci('config_path')
    return {'error' => 'missing_config'} unless %r{\A/etc/openclash/config/[^/\x00-\x1f]+\.ya?ml\z}i.match?(source)
    path = File.join('/etc/openclash', File.basename(source))
    pid = active_pid(path)
    return {'error' => 'runtime_not_matched'} unless pid
    modified = [File.mtime(source), File.mtime(path)]
    original = load_yaml(source)
    config = load_yaml(path)
    proxies = controller(config, 'proxies')['proxies']
    rules = controller(config, 'rules')['rules']
    live = controller(config, 'configs')
    version = controller(config, 'version')['version']
    memory = File.read('/proc/meminfo')
    status = File.read("/proc/#{pid}/status")
    flags = FLAGS.to_h { |key| [key, {'0' => false, '1' => true}[uci(key)]] }
    digest = source_digest(source)
    unchanged = lambda do
      source == uci('config_path') && pid == active_pid(path) && modified == [File.mtime(source), File.mtime(path)]
    end
    result = {
      'openclash' => package_version, 'source_digest' => digest, 'source_modified' => modified.first.to_i, 'runtime_modified' => modified.last.to_i,
      'core' => version.to_s[/v?\d+(?:\.\d+)+/],
      'memory_kib' => memory[/^MemTotal:\s+(\d+)/, 1].to_i,
      'available_kib' => memory[/^MemAvailable:\s+(\d+)/, 1]&.to_i,
      'core_rss_kib' => status[/^VmRSS:\s+(\d+)/, 1]&.to_i,
      'router_collector' => File.exist?('/etc/viawisp-collector') || File.exist?('/etc/init.d/viawisp-collector'),
      'flags' => flags, 'dns' => config.dig('dns', 'enhanced-mode'),
      'tun' => config.dig('tun', 'enable'), 'sniffer' => config.dig('sniffer', 'enable'),
      'store_selected' => config.dig('profile', 'store-selected'),
      'mode' => live['mode'], 'source_nodes' => original.fetch('proxies', []).length,
      'source_groups' => original.fetch('proxy-groups', []).length, 'source_rules' => original.fetch('rules', []).length,
      'proxies_read' => !proxies.nil?, 'rules_read' => !rules.nil?,
      'runtime' => describe(config, proxies, rules, original, observer)
    }
    if defined?(ViawispNetwork) && unchanged.call
      result['network_support'] = ViawispNetwork.facts(config, pid)
      result['resolver_test'] = ViawispNetwork.check(config, TEST_ORIGIN, pid) if defined?(TEST_ORIGIN)
    end
    if defined?(TRACE_TARGET) && unchanged.call
      result['trace'] = ServiceTrace.read(config, original, *TRACE_TARGET)
    end
    if defined?(COMPARE_URL) && unchanged.call
      result['comparison'] = compare_paths(config, original, proxies, COMPARE_URL)
    end
    if observer
      proxies = rules = nil
      result['observation'] = observer.collect(config, original, path, result, unchanged)
      return {'error' => 'runtime_changed'} unless result['observation']
    end
    return {'error' => 'runtime_changed'} unless unchanged.call
    result
  end
end

if $PROGRAM_NAME == '-' && !defined?(VIAWISP_NETWORK_JOB)
  begin
    puts YAML.dump(OpenClash.report(defined?(OpenClash::Observer) ? OpenClash::Observer.new : nil))
  rescue StandardError
    puts YAML.dump('error' => 'inspect_failed')
  end
end
