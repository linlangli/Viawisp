# frozen_string_literal: true

require_relative 'core/extensions'
require_relative 'google_access'
require_relative 'quota_label'

module PilotProfile
  # The registry selects an existing list. Its order belongs to the ranker.
  SOURCES = ExtensionCatalog::BUILTIN.sources
  STRATEGIES = {'fallback' => '故障切换 · 按顺序使用首个可用节点',
                'url-test' => '自动测速 · 优先低延迟节点',
                'select' => '手动选择 · 在 ClashX 中切换节点'}.freeze

  def domain_policy(specs)
    DomainPolicy.resolve(@policy || {}, rule_target(specs, 'proxy'), specs.map { |g| g.fetch('name') }) do |domain|
      normalize_proxy_domain(domain)
    end
  end

  def configured_rules(specs = custom_groups)
    proxy = rule_target(specs, 'proxy')
    youtube = rule_target(specs, 'youtube', proxy)
    user, presets = domain_policy(specs)
    # DNS alone must not reorder existing private, AI or custom domain rules.
    custom = specs.flat_map { |g| g.fetch('domains').map { |d| [d, g.fetch('name')] } }
    custom.sort_by! { |domain, _| -domain.length }
    custom_rules = custom.map { |domain, group| "DOMAIN-SUFFIX,#{domain},#{group}" }
    domain_rules = proxy_domains.map { |domain| "DOMAIN-SUFFIX,#{domain},#{proxy}" }
    # Preserve existing explicit bindings when adding a single new host.
    exact, suffix, keywords = {}, {}, []
    domain_overrides.each do |rule|
      key, target = rule.values_at('value', 'target')
      case rule['kind']
      when 'DOMAIN' then exact[key.downcase] ||= target
      when 'DOMAIN-SUFFIX' then suffix[key.downcase] ||= target
      when 'DOMAIN-KEYWORD' then keywords << "DOMAIN-KEYWORD,#{key},#{target}"
      end
    end
    exact.merge!(user.fetch('exact', {}))
    suffix.merge!(user.fetch('suffix', {}))
    # No duplicate or unreachable template rule after an explicit override.
    %w[exact suffix].each do |kind|
      presets[kind].delete_if do |domain, _|
        (kind == 'exact' && exact.key?(domain)) ||
          suffix.keys.any? { |d| domain == d || domain.end_with?(".#{d}") }
      end
    end
    explicit_rules = DomainPolicy.render('exact' => exact, 'suffix' => suffix) +
                     DomainPolicy.render(presets) + keywords.sort_by { |s| -s.split(',')[1].length }
    direct_rules = %w[private_ip private_domain google-cn_domain microsoft-update_domain bilibili_domain game_cn cn_domain cn_ip].map do |provider|
      suffix = provider == 'private_ip' ? ',no-resolve' : ''
      "RULE-SET,#{provider},DIRECT#{suffix}"
    end
    overseas = %w[github_domain youtube_domain google_domain microsoft_domain apple_domain tiktok_domain telegram_domain netflix_domain bahamut_domain disney_domain hbomax_domain spotify_domain steam_domain paypal_domain google_ip telegram_ip netflix_ip apple_ip gfw].map do |provider|
      "RULE-SET,#{provider},#{provider == 'youtube_domain' ? youtube : proxy}"
    end
    explicit_rules + direct_rules.first(2) + custom_rules + ["RULE-SET,ai,#{rule_target(specs, 'ai')}"] +
      domain_rules + direct_rules.drop(2) + overseas + ["MATCH,#{rule_target(specs, 'final')}"]
  end

  def normalize_proxy_domain(value)
    domain = value.to_s.strip.downcase.sub(/\.\z/, '')
    labels = domain.split('.', -1)
    valid = domain.bytesize <= 253 && labels.length >= 2 &&
            labels.all? { |label| label.match?(/\A[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\z/) } &&
            labels.last.match?(/[a-z]/)
    raise '请输入完整域名，例如 example.com；不要包含协议、端口、路径或通配符。国际化域名请使用 Punycode。' unless valid
    domain
  end

  def plain_node(name)
    name.sub(QuotaLabel::DECORATION, '').sub(/【纯净度 (?:\d+(?:\.\d+)?\/100|未知)】\z/, '')
  end

  def default_groups
    [
      ['Proxies', 'select', 'all', ['自动切换'], 'proxy'],
      ['自动切换', 'fallback', 'all', [], nil],
      ['Ai', 'fallback', 'ai', [], 'ai'],
      ['Final', 'select', 'none', ['DIRECT', 'Proxies'], 'final']
    ].map do |name, type, source, refs, role|
      {'name' => name, 'type' => type, 'source' => source, 'include' => refs,
       'domains' => [], 'roles' => Array(role)}
    end
  end

  def group_path
    File.join(profile_state, 'policies.json')
  end

  def custom_groups
    return JSON.parse(File.read(group_path)) if File.file?(group_path)
    legacy = File.join(profile_state, 'groups.json')
    default_groups + (File.file?(legacy) ? JSON.parse(File.read(legacy)) : [])
  end

  def rule_target(specs, role, fallback = 'REJECT')
    group = specs.find { |g| Array(g['roles']).include?(role) }
    group ? group.fetch('name') : fallback
  end

  def validate_groups(groups)
    names = %w[DIRECT REJECT REJECT-DROP PASS COMPATIBLE GLOBAL].map(&:downcase)
    domains = []
    roles = []
    groups.each do |g|
      name = g.fetch('name')
      raise '组名已占用或含有逗号、控制字符，请使用其他名称（例如「我的 AI」）' if name.strip.empty? || name.match?(/[,[:cntrl:]]/) || names.include?(name.downcase)
      names << name.downcase
      raise '不支持的策略' unless STRATEGIES.key?(g['type'])
      raise '请选择成员来源' unless SOURCES.key?(g['source']) || %w[keyword selected none].include?(g['source'])
      raise '请输入节点关键字' if g['source'] == 'keyword' && g['keyword'].to_s.empty?
      raise '至少选择一个成员' if g['source'] == 'selected' && Array(g['members']).empty?
      assigned = Array(g['roles'])
      raise '默认规则归属重复或未知' unless (assigned - %w[proxy ai final youtube]).empty? && (roles & assigned).empty? && assigned.uniq == assigned
      roles.concat(assigned)
      if g['check']
        check = g.fetch('check')
        if check.key?('url')
          uri = URI.parse(check['url']) rescue nil
          raise '探测地址需要完整的 HTTP(S) URL' unless uri.is_a?(URI::HTTP) && !uri.host.to_s.empty?
        end
        %w[interval timeout].each do |key|
          next unless check.key?(key)
          raise '探测间隔和超时必须是正整数' unless check[key].is_a?(Integer) && check[key].positive?
        end
        if check.key?('expected-status')
          code = check['expected-status']
          raise '期望状态码须在 100 到 599 之间' unless code.is_a?(Integer) && code.between?(100, 599)
        end
        if check.key?('tolerance')
          tolerance = check['tolerance']
          raise '仅自动测速组支持切换容差' unless g['type'] == 'url-test'
          raise '切换容差须为 0 到 65535 毫秒的整数' unless tolerance.is_a?(Integer) && tolerance.between?(0, 65_535)
        end
      end
      g.fetch('domains').each do |domain|
        raise '域名格式有误' unless normalize_proxy_domain(domain) == domain
        raise "域名 #{domain} 已绑定分组" if domains.include?(domain)
        domains << domain
      end
    end
    edges = groups.to_h { |g| [g.fetch('name'), Array(g['include'])] }
    done = {}
    visit = lambda do |name, stack|
      return if done[name]
      raise "分组循环引用：#{(stack + [name]).join(' → ')}" if stack.include?(name)
      edges.fetch(name).each do |ref|
        next if %w[DIRECT REJECT].include?(ref)
        raise "策略组 #{name} 引用了不存在的成员 #{ref}" unless edges.key?(ref)
        visit.call(ref, stack + [name])
      end
      done[name] = true
    end
    edges.each_key { |name| visit.call(name, []) }
  end

  def source_members(g, normal, ai, automatic)
    case SOURCES.fetch(g['source'], g['source'])
    when 'none' then []
    when 'url_test' then normal
    when 'auto' then automatic
    when 'ai' then ai
    when 'keyword' then normal.select { |n| plain_node(n).downcase.include?(g.fetch('keyword').downcase) }
    when 'selected'
      available = (normal | ai).map { |n| [plain_node(n), n] }.to_h
      g.fetch('members').map { |n| available[n] }.compact
    end
  end

  def compile_groups(specs, normal, ai, automatic = [], strategies: {}, facts: {})
    validate_groups(specs)
    specs.map do |g|
      members = source_members(g, normal, ai, automatic)
      if g['strategy']
        members = strategies.fetch(g['strategy']).apply(members, facts)
      end
      members = (Array(g['include']) + members).uniq
      if members.empty?
        puts "「#{g['name']}」没有可用成员，暂时拒绝此组流量"
        members = ['REJECT']
      end
      group = {'name' => g['name'], 'type' => g['type'], 'proxies' => members}
      unless g['type'] == 'select'
        url = g['source'] == 'ai' ? AI_TEST_URL : TEST_URL
        group.merge!('url' => url, 'interval' => 300, 'timeout' => TIMEOUT, 'lazy' => false,
                     'expected-status' => g['source'] == 'ai' ? 200 : 204)
        group.merge!(g.fetch('check', {}).select { |k, _| %w[url interval timeout expected-status tolerance].include?(k) })
      end
      group
    end
  end

  def profile_yaml(data)
    YAML.safe_load(data, permitted_classes: [], permitted_symbols: [], aliases: true)
  end

  def profile_summary(config)
    groups = config.fetch('proxy-groups')
    ai_rule = config.fetch('rules').find { |rule| rule.start_with?('RULE-SET,ai,') }
    ai = groups.find { |g| ai_rule && g['name'] == ai_rule.split(',')[2] }
    nodes = config.fetch('proxies').to_h do |n|
      key = plain_node(n.fetch('name'))
      [key, Digest::SHA256.hexdigest(JSON.generate(n.reject { |k, _| k == 'name' }.sort.to_h))]
    end
    policies = groups.to_h do |g|
      [g.fetch('name'), [g['type'], Array(g['proxies']).map { |member| plain_node(member) },
                         Digest::SHA256.hexdigest(JSON.generate(g.reject { |k, _| %w[name type proxies].include?(k) }))]]
    end
    {nodes: nodes.keys, node_settings: nodes, groups: policies.keys, policies: policies,
     settings: config.reject { |k, _| %w[proxies proxy-groups rules].include?(k) }.transform_values { |v| Digest::SHA256.hexdigest(JSON.generate(v)) },
     ai: ai && plain_node(ai.fetch('proxies').first.to_s), rules: config.fetch('rules')}
  end

  def print_diff(old, current)
    puts '首次生成，本工作目录尚无已同步的配置。' unless old
    if old
      before, after = old.fetch(:settings, {}), current.fetch(:settings, {})
      changed_keys = (before.keys | after.keys).select { |key| before[key] != after[key] }
      puts "基础配置变化：#{changed_keys.join('、')}" unless changed_keys.empty?
    end
    old ||= {nodes: [], rules: [], groups: [], ai: nil}
    {nodes: '节点', groups: '策略组', rules: '规则'}.each do |key, label|
      added = current[key] - old[key]
      removed = old[key] - current[key]
      puts "#{label}：新增 #{added.size} · 移除 #{removed.size}"
      puts "  ＋ #{added.join('、')}" if added.any? && (key != :rules || old[:rules].any?)
      puts "  － #{removed.join('、')}" if removed.any?
    end
    (old[:groups] & current[:groups]).each do |name|
      previous = old[:policies][name]
      policy = current[:policies][name]
      next if previous == policy
      puts "策略组「#{name}」：#{previous.first} → #{policy.first}，成员或顺序#{previous[1] == policy[1] ? '保持一致' : '已更新'}"
      puts "  探测参数已变化" if previous[2] != policy[2]
    end
    changed = (old[:nodes] & current[:nodes]).select { |n| old[:node_settings][n] != current[:node_settings][n] }
    puts "节点连接参数更新：#{changed.join('、')}" unless changed.empty?
    if old[:rules] != current[:rules] && old[:rules].sort == current[:rules].sort
      puts '规则匹配顺序已变化。'
    end
    puts "Ai 首选：#{old[:ai] || '无'} → #{current[:ai]}" if old[:ai] != current[:ai]
  end

  def explain_route(domain, rules)
    uncertain = []
    rules.each do |rule|
      kind, value, target = rule.split(',')
      matches = case kind
                when 'DOMAIN' then domain == value
                when 'DOMAIN-SUFFIX' then domain == value || domain.end_with?(".#{value}")
                when 'DOMAIN-KEYWORD' then domain.include?(value)
                when 'MATCH' then true
                else
                  uncertain << value
                  false
                end
      next unless matches
      puts "#{domain} → #{target || value}（#{rule}）"
      puts "前置规则集或 IP 条件可能先命中，需实际连接确认：#{uncertain.join('、')}" unless uncertain.empty?
      return
    end
    puts '需实际连接确认。'
  end
end
