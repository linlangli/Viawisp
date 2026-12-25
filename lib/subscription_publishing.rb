# frozen_string_literal: true

require 'openssl'
require_relative 'client_auth'
require_relative 'google_access'

module PilotSubscriptionPublishing
  include PilotClientAuth
  API_PATH = '/api/v1/subscriptions'
  ID_PATTERN = /\A[0-9a-f]{32}\z/
  TOKEN_PATTERN = /\A[A-Za-z0-9_-]{43}\z/

  def publishing_settings_path
    File.join(STATE, 'subscription-server.json')
  end

  def publishing_origin(value)
    uri = URI.parse(value.to_s.strip)
    local = uri.scheme == 'http' && uri.host == '127.0.0.1'
    unless (uri.scheme == 'https' || local) && !uri.host.to_s.empty? && !uri.userinfo &&
           !uri.query && !uri.fragment && ['', '/'].include?(uri.path)
      raise '请输入 HTTPS 服务器根地址，例如 https://sub.example.com。'
    end
    uri.path = ''
    uri
  rescue URI::InvalidURIError
    raise '服务器地址格式无效。'
  end

  def publishing_settings
    return {} unless File.file?(publishing_settings_path)

    JSON.parse(File.read(publishing_settings_path))
  end

  def publishing_key?(value)
    value.is_a?(String) && value.match?(TOKEN_PATTERN)
  end

  def publishing_request(method, id: nil, payload: nil, route: nil, key: nil)
    settings = access_settings
    uri = publishing_origin(settings.fetch('url'))
    token = client_token(uri, settings, route)
    server_request(uri, token, method, id: id, payload: payload, route: route, key: key)
  end

  def server_request(uri, token, method, id: nil, payload: nil, route: nil, key: nil)
    raise '服务器返回了无效的订阅编号。' if id && !id.match?(ID_PATTERN)

    http = Net::HTTP.new(uri.host, uri.port, nil)
    http.use_ssl = uri.scheme == 'https'
    http.verify_mode = OpenSSL::SSL::VERIFY_PEER if http.use_ssl?
    http.open_timeout = 5
    http.read_timeout = 20
    http.write_timeout = 20
    path = id ? "#{API_PATH}/#{id}" : API_PATH
    path = "/api/v2/#{route}" if route
    request = Net::HTTPGenericRequest.new(method, !payload.nil?, method != 'HEAD', path,
                                          {'Authorization' => "Bearer #{token}", 'Accept' => 'application/json'})
    request['Idempotency-Key'] = key if key
    if payload
      request['Content-Type'] = 'application/json'
      request.body = JSON.generate(payload)
    end
    response = http.request(request)
    if route && !response.is_a?(Net::HTTPSuccess)
      detail = JSON.parse(response.body) rescue {}
      code = detail['detail'].to_s
      code = 'request_failed' unless code.match?(/\A[a-z_]+\z/)
      if response.code == '401'
        raise 'API v2 HTTP 401，密钥无效或已过期，请让 Agent 重新连接 Viawisp。'
      end
      raise "API v2 HTTP #{response.code} (#{code})"
    end
    case response.code.to_i
    when 204 then nil
    when 200, 201, 202 then JSON.parse(response.body)
    when 401 then raise '订阅服务器拒绝访问，请检查管理密钥。'
    when 404 then raise '订阅地址不存在或已删除。'
    when 409 then raise '已有同名订阅地址，请使用其他名称。'
    when 413 then raise '订阅配置超过服务器大小限制。'
    else raise "订阅服务器请求失败（HTTP #{response.code}）。"
    end
  rescue SocketError, SystemCallError, IOError, Timeout::Error, OpenSSL::SSL::SSLError
    raise '无法连接订阅服务器，请检查服务器地址、网络及 HTTPS 证书。'
  rescue JSON::ParserError
    raise '订阅服务器返回的内容无效，或本机服务器设置文件损坏。'
  end

  def publisher_id(id = profile_id)
    parts = [Socket.gethostname, STATE, publishing_settings.fetch('url')]
    parts << id unless id == PilotSavedProfiles::DEFAULT_PROFILE
    Digest::SHA256.hexdigest(parts.join("\0"))
  end

  def publication_bindings
    path = File.join(STATE, 'publication-profiles.json')
    File.file?(path) ? JSON.parse(File.read(path)) : {}
  end

  def publication_profile(entry)
    origin = publishing_origin(publishing_settings.fetch('url')).to_s
    publication_bindings.dig(origin, entry.fetch('id')) || PilotSavedProfiles::DEFAULT_PROFILE
  end

  def create_publication(name, data, id)
    origin = publishing_origin(publishing_settings.fetch('url')).to_s
    with_profile_catalog_lock do
      bindings = publication_bindings
      entry = publishing_request('POST', payload: {'name' => name, 'yaml' => data})
      (bindings[origin] ||= {})[entry.fetch('id')] = id
      write_private(File.join(STATE, 'publication-profiles.json'), JSON.pretty_generate(bindings))
      entry
    end
  end

  def refresh_publications
    entries = publishing_request('GET')
    updated = 0
    failed = []
    saved_profiles.each do |id, name|
      owner = publisher_id(id)
      next unless entries.any? { |entry| entry['publisher'] == owner && entry['paused'] == 0 }

      begin
        data = with_profile(id) { execute_pipeline('publish', {}) }
        result = publishing_request('PUT', payload: {'publisher' => owner, 'yaml' => data})
        updated += result.fetch('updated')
      rescue StandardError => error
        warn "配置「#{name}」更新失败：#{safe_run_error(error)}"
        failed << name
      end
    end
    puts "已更新 #{updated} 个订阅地址。"
    raise '部分配置更新失败，相关订阅继续使用已发布的版本。' unless failed.empty?
  end

  def published_url(entry)
    token = entry.fetch('token')
    raise '服务器返回了无效的订阅令牌。' unless publishing_key?(token)
    "#{publishing_origin(publishing_settings.fetch('url'))}/subscriptions/#{token}.yaml"
  end

  def published_profile(config)
    profile = config.select { |key, _| %w[proxies proxy-groups rules rule-providers].include?(key) }
    if @policy && @policy['google_access']
      profile['dns'] = GoogleAccess.dns(rule_target(custom_groups, 'proxy'))
    end
    profile.fetch('rule-providers', {}).each do |name, provider|
      next if provider['type'] == 'inline'

      url = URI.parse(provider['url'].to_s) rescue nil
      unless provider['type'] == 'http' && url.is_a?(URI::HTTP) && !url.host.to_s.empty?
        raise "规则集「#{name}」需要可远程访问的 HTTP(S) 地址才能发布订阅。"
      end
    end
    if profile.key?('rule-providers')
      profile['rule-providers'] = profile['rule-providers'].transform_values { |provider| provider.reject { |key, _| key == 'path' } }
    end
    profile.merge('mode' => 'rule')
  end
end
