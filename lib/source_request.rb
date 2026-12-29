# frozen_string_literal: true

require 'net/http'
require 'openssl'
require 'open3'
require 'json'
require 'yaml'
require 'timeout'

# The trace is deliberately a closed vocabulary. No URLs, headers, exception
# strings, response bodies or node names can enter a measurement.
module SourceRequest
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
    headers = {'User-Agent' => user_agent, 'Accept-Encoding' => 'identity'}
    trace = @source_trace
    if trace
      trace['stage'] = 'request'
      trace['client'] = user_agent == 'clash.meta' ? 'clash.meta' : 'mihomo'
      trace['response'] = 'unknown'
      trace.delete('http_status')
    end
    begin
      response = source_get(http, uri, headers)
    rescue SocketError, Net::OpenTimeout, Net::ReadTimeout, OpenSSL::SSL::SSLError, SystemCallError => e
      if trace
        trace['stage'] = case e
                         when OpenSSL::SSL::SSLError then 'tls'
                         when SocketError then 'dns'
                         when Net::ReadTimeout then 'read'
                         when Net::OpenTimeout, Errno::ECONNREFUSED, Errno::ENETUNREACH then 'connect'
                         else 'request'
                         end
      end
      raise
    end
    if trace
      trace['stage'] = 'http'
      trace['http_status'] = response.code.to_i
      trace['first_status'] ||= trace['http_status']
      trace['response'] = case response['content-type'].to_s.split(';').first.to_s.strip.downcase
                          when 'text/html' then 'html'
                          when 'application/json' then 'json'
                          when 'text/yaml', 'application/yaml', 'application/x-yaml', 'text/x-yaml' then 'yaml'
                          when 'text/plain' then 'text'
                          when '' then 'unknown'
                          else 'other'
                          end
    end
    if response.is_a?(Net::HTTPRedirection) && response['location']
      if trace
        trace['stage'] = 'redirect'
        trace['redirects'] += 1
      end
      return request(URI.join(uri, response['location']), user_agent, redirects - 1)
    end
    raise "订阅返回 HTTP #{response.code}" unless response.is_a?(Net::HTTPSuccess)
    raise '订阅内容过大' if response.body.bytesize > 20 * 1024 * 1024
    response
  end

  def source_get(http, uri, headers)
    http.get(uri.request_uri, headers)
  end

  def source_document(uri, agent)
    @source_trace['attempts'] += 1 if @source_trace
    response = request(uri, agent)
    @source_trace['stage'] = 'parse' if @source_trace
    doc = YAML.safe_load(response.body, permitted_classes: [], permitted_symbols: [], aliases: true)
    return unless doc.is_a?(Hash) && doc['proxies'].is_a?(Array)
    @source_trace['stage'] = 'proxies' if @source_trace
    [doc['proxies'], response]
  end

  def start_source_trace
    @source_trace = {'attempts' => 0, 'redirects' => 0, 'stage' => 'prepare',
                     'client' => 'unknown', 'response' => 'unknown'}
  end
end

# Isolated child. Read one stored URL from stdin, never load the worker or
# cache, and never run node tests. Only this mode restricts diagnostic redirects.
class SourceDiagnosis
  include SourceRequest

  def mihomo_core
    ENV.fetch('MIHOMO_CORE', '/usr/local/bin/mihomo')
  end

  def source_get(http, uri, headers)
    require 'ipaddr'
    raise 'unsafe' unless uri.is_a?(URI::HTTPS) && !uri.userinfo && !uri.fragment
    address = IPAddr.new(Addrinfo.getaddrinfo(uri.hostname, nil, nil, :STREAM).first.ip_address).native
    blocked = %w[0.0.0.0/8 100.64.0.0/10 224.0.0.0/4 240.0.0.0/4 ::/128 ff00::/8]
    raise 'unsafe' if address.private? || address.loopback? || address.link_local? ||
                      blocked.any? { |range| IPAddr.new(range).include?(address) }
    http.ipaddr = address.to_s
    http.max_retries = 0
    body = +''
    http.request(Net::HTTP::Get.new(uri.request_uri, headers)) do |response|
      response.read_body do |chunk|
        raise '订阅内容过大' if body.bytesize + chunk.bytesize > 20 * 1024 * 1024
        body << chunk
      end
      response.body = body
    end
  end

  def diagnose(uri)
    trace = start_source_trace
    agent = nil
    begin
      Timeout.timeout(12) do
        agent = subscription_user_agent
        result = source_document(uri, agent) || source_document(uri, 'clash.meta')
        raise '订阅未返回节点' unless result
        trace['usable_format'] = result.first.any? { |n| n.is_a?(Hash) && n['name'].is_a?(String) && n['type'] }
        trace['error'] = 'source_format' unless trace['usable_format']
      end
    rescue StandardError => e
      trace['error'] = source_failure_code(e)
    end
    trace.merge('user_agent' => agent)
  end
end

puts JSON.generate(SourceDiagnosis.new.diagnose(URI(STDIN.read))) if $PROGRAM_NAME == __FILE__
