# frozen_string_literal: true

# Business presets and explicit user rules share one schema. DNS entries
# select existing groups; resolver URLs are never supplied by profiles.
module GoogleAccess
  SUFFIXES = %w[gstatic.com googleapis.com googleusercontent.com].freeze
  HOSTS = %w[accounts.google.com mail.google.com].freeze
  DNS_DOMAINS = (SUFFIXES + %w[google.com gmail.com]).freeze
  module_function

  def template(proxy)
    {'exact' => HOSTS.to_h { |d| [d, proxy] },
     'suffix' => SUFFIXES.to_h { |d| [d, proxy] },
     'dns' => DNS_DOMAINS.to_h { |d| ["+.#{d}", proxy] }}
  end

  def rules(proxy)
    SUFFIXES.map { |d| "DOMAIN-SUFFIX,#{d},#{proxy}" } + HOSTS.map { |d| "DOMAIN,#{d},#{proxy}" }
  end

  def dns(proxy)
    DomainPolicy.dns(template(proxy)['dns'])
  end

  def verified?(config)
    return false unless DomainPolicy.generated_dns?(config['dns'])
    keys = config['dns']['nameserver-policy'].keys
    return false unless DNS_DOMAINS.all? { |domain| keys.include?("+.#{domain}") }

    groups = config.fetch('proxy-groups', []).map { |g| g['name'] }
    first = config.fetch('rules', []).take_while { |s| !s.start_with?('RULE-SET,', 'MATCH,') }
    rules('').all? do |prefix|
      rule = first.find { |s| s.start_with?(prefix) }
      rule && groups.include?(rule.delete_prefix(prefix))
    end
  end
end

module DomainPolicy
  module_function

  def dns(entries)
    return if entries.empty?
    policy = entries.transform_values do |group|
      raise ArgumentError, '专用 DNS 需要可引用的代理分组' if
        !group.is_a?(String) || group.empty? || %w[DIRECT REJECT].include?(group) || group.match?(/[#,;&%?\x00-\x1f]/)
      %w[8.8.8.8 1.1.1.1].map { |ip| "https://#{ip}/dns-query##{group}" }
    end
    {'enable' => true, 'enhanced-mode' => 'redir-host', 'nameserver' => ['system'],
     'proxy-server-nameserver' => ['system'], 'nameserver-policy' => policy}
  end

  def generated_dns?(config)
    return false unless config.is_a?(Hash)
    policy = config['nameserver-policy']
    return false unless policy.is_a?(Hash) && !policy.empty?
    targets = policy.transform_values { |urls| Array(urls).first.to_s.split('#', 2).last }
    config == dns(targets)
  rescue ArgumentError
    false
  end

  def resolve(policy, proxy, groups)
    user = policy.fetch('routing', {})
    presets = {'exact' => {}, 'suffix' => {}, 'dns' => {}}
    policy.fetch('route_templates', {}).each_value do |template|
      template.each do |kind, entries|
        presets.fetch(kind).merge!(entries) { raise '业务模板包含重复的域名规则' }
      end
    end
    google = GoogleAccess.template(proxy)
    google.each do |kind, entries|
      enabled = kind == 'dns' ? policy.fetch('google_dns', policy['google_access']) : policy['google_access']
      presets[kind] = entries.merge(presets[kind]) if enabled
    end
    [user, presets].each do |layer|
      layer.each do |kind, entries|
        entries.each do |key, target|
          domain = kind == 'dns' ? key.delete_prefix('+.') : key
          raise '路由域名无效' unless yield(domain) == domain
          next if groups.include?(target) || (kind != 'dns' && %w[DIRECT REJECT].include?(target))
          raise '路由目标分组不存在'
        end
      end
    end
    [user, presets, dns(presets['dns'].merge(user.fetch('dns', {})))]
  end

  def render(layer)
    %w[exact suffix].flat_map do |kind|
      prefix = kind == 'exact' ? 'DOMAIN' : 'DOMAIN-SUFFIX'
      layer.fetch(kind, {}).sort_by { |key, _| -key.length }.map { |key, target| "#{prefix},#{key},#{target}" }
    end
  end
end
