# frozen_string_literal: true

# This opt-in is rendered from a fixed policy, never from arbitrary resolver URLs
# or client-local DNS settings. It does not bind a DNS port.
module GoogleAccess
  SUFFIXES = %w[gstatic.com googleapis.com googleusercontent.com].freeze
  HOSTS = %w[accounts.google.com mail.google.com].freeze
  DNS_DOMAINS = (SUFFIXES + %w[google.com gmail.com]).freeze
  module_function

  def rules(proxy)
    SUFFIXES.map { |d| "DOMAIN-SUFFIX,#{d},#{proxy}" } + HOSTS.map { |d| "DOMAIN,#{d},#{proxy}" }
  end

  def dns(proxy)
    raise ArgumentError, 'Google 专用 DNS 需要可引用的代理分组' if
      !proxy.is_a?(String) || proxy.empty? || %w[DIRECT REJECT].include?(proxy) || proxy.match?(/[#,;&%?\x00-\x1f]/)

    policy = DNS_DOMAINS.each_with_object({}) do |domain, entries|
      entries["+.#{domain}"] = %w[8.8.8.8 1.1.1.1].map { |ip| "https://#{ip}/dns-query##{proxy}" }
    end
    {'enable' => true, 'enhanced-mode' => 'redir-host', 'nameserver' => ['system'],
     'proxy-server-nameserver' => ['system'], 'nameserver-policy' => policy}
  end

  def verified?(config)
    return false unless config['dns'].is_a?(Hash)

    list = config.fetch('rules', [])
    boundary = list.index { |rule| rule.start_with?('RULE-SET,', 'MATCH,') } || list.length
    first = list.take(boundary)
    proxy = first.find { |rule| rule.start_with?('DOMAIN,accounts.google.com,') }&.split(',')&.last
    proxy && config.fetch('proxy-groups', []).any? { |g| g['name'] == proxy } &&
      (rules(proxy) - first).empty? && config['dns'] == dns(proxy)
  rescue ArgumentError
    false
  end
end
