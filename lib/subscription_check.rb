# frozen_string_literal: true

require 'net/http'
require 'yaml'
require 'digest'
require_relative 'google_access'

# Download exactly what the client would receive. Never expose the URL or body.
module SubscriptionCheck
  class InvalidContent < RuntimeError; end
  FAILURE = '订阅下载或 YAML 内容验证失败，请核对原链接与发布状态。'
  module_function

  def download(origin, token, expected: nil, route: nil)
    raise '订阅令牌无效' unless token.is_a?(String) && token.match?(/\A[A-Za-z0-9_-]{43}\z/)
    http = Net::HTTP.new(origin.host, origin.port, nil)
    http.use_ssl = origin.scheme == 'https'
    http.open_timeout = 6
    http.read_timeout = 25
    response = http.get("/subscriptions/#{token}.yaml")
    # A missing link or a completed download with invalid content is
    # distinguishable from transport, authentication and service failures.
    raise InvalidContent, FAILURE if %w[404 410].include?(response.code)
    raise '下载失败' unless response.code == '200'
    result = validate(response, route: route)
    if expected
      raise InvalidContent, FAILURE unless expected.is_a?(String) && expected.match?(/\A[0-9a-f]{64}\z/) &&
                                           Digest::SHA256.hexdigest(response.body) == expected
      result['edition_match'] = true
    end
    result
  rescue InvalidContent
    raise
  rescue StandardError
    raise FAILURE
  end

  # Verify the first applicable explicit host rule; never infer rule-set
  # contents or return the downloaded YAML / domain list to the agent.
  def route_match?(config, host, target)
    return false unless %w[DIRECT REJECT].include?(target) ||
                        config.fetch('proxy-groups', []).any? { |g| g['name'] == target }
    config.fetch('rules', []).each do |line|
      kind, value, group = line.split(',', 3)
      return false unless value && group
      value = value.downcase
      match = case kind
              when 'DOMAIN' then host == value
              when 'DOMAIN-SUFFIX' then host == value || host.end_with?(".#{value}")
              when 'DOMAIN-KEYWORD' then host.include?(value)
              else return false
              end
      return group == target if match
    end
    false
  end

  def validate(response, route: nil)
    config = YAML.safe_load(response.body, permitted_classes: [], permitted_symbols: [], aliases: true)
    nodes = config.fetch('proxies')
    raise '节点列表无效' unless nodes.is_a?(Array) && !nodes.empty? && nodes.all? do |n|
      n.is_a?(Hash) && n['name'].is_a?(String) && !n['name'].strip.empty? && n['type'].is_a?(String) && !n['type'].empty?
    end
    groups = config.fetch('proxy-groups', [])
    rules = config.fetch('rules', [])
    raise '分组无效' unless groups.is_a?(Array) && groups.all? { |g| g.is_a?(Hash) && g['name'].is_a?(String) && g['type'].is_a?(String) }
    raise '规则无效' unless rules.is_a?(Array) && rules.all? { |r| r.is_a?(String) && !r.empty? }
    result = {'verified' => true, 'nodes' => nodes.size, 'groups' => groups.size, 'rules' => rules.size}
    # Mirror server/emergency.py is_emergency. Count delivered entries only.
    emergency = nodes.count do |node|
      node['type'] == 'vless' && node['name'].start_with?('🆘 Viawisp 应急节点') &&
        node['ws-opts'].is_a?(Hash) && node['ws-opts']['path'] == '/viawisp-emergency'
    end
    result['emergency_nodes'] = emergency if emergency.positive?
    result['google_access'] = true if GoogleAccess.verified?(config)
    if route
      host = route.fetch('domain').downcase
      result['route_match'] = route_match?(config, host, route.fetch('target'))
    end
    result
  rescue StandardError
    raise InvalidContent, FAILURE
  end

  def inventory(rows)
    rows.map { |row| row.slice('id', 'pid', 'name', 'paused') }.sort_by { |row| row.fetch('id') }
  end
end
