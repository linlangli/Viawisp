# frozen_string_literal: true

module ExitProbes
  private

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

    reputation = {}
    exits.each do |name, ip, ippure|
      result = results.fetch(ip, {})
      info = collect_capability(:purity, ippure: ippure, proxycheck: result)
      info[:exit_id] = Digest::SHA256.hexdigest(ip) if ip
      info[:flags] = (result['detections'] || {}).slice('proxy', 'vpn', 'tor', 'anonymous')
      reputation[name] = info
    end
    show_exits(exits, addresses, reputation)
    reputation
  end
end
