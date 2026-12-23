# frozen_string_literal: true

# Observe a running collector's own outbound socket. No test traffic, raw
# connection data or log text is returned to the management computer.
module OpenClash
  module ServiceTrace
    module_function

    def local_ports(pid, port)
      raise unless File.readlink("/proc/#{pid}/exe") == '/etc/viawisp-collector/collector'
      sockets = {}
      Dir.glob("/proc/#{pid}/fd/*").each do |file|
        inode = File.readlink(file)[/\Asocket:\[(\d+)\]\z/, 1]
        sockets[inode] = true if inode
      rescue Errno::ENOENT
        next
      end
      ports = {}
      return ports if sockets.empty?
      %w[tcp tcp6].each do |table|
        path = "/proc/net/#{table}"
        next unless File.file?(path)
        File.foreach(path) do |line|
          fields = line.split
          next unless sockets[fields[9]] && fields[2].split(':').last.to_i(16) == port
          addr, num = fields[1].split(':')
          next unless addr.size == 8
          ports[num.to_i(16).to_s] = [addr.to_i(16)].pack('V').bytes.join('.')
        end
      end
      ports
    end

    def match(entries, ports, host, port, nodes)
      return unless entries.is_a?(Array) && entries.size <= 512
      entries.each do |entry|
        meta = entry['metadata']
        next unless meta.is_a?(Hash) && meta['network'] == 'tcp' &&
                    meta['host'].to_s.downcase == host && meta['destinationPort'].to_s == port.to_s
        addr = ports[meta['sourcePort'].to_s]
        next unless addr && addr == meta['sourceIP']
        chain = Array(entry['chains'])
        hits = nodes.each_index.select { |i| chain.include?(nodes[i]['name']) }
        rule = %w[Domain DomainSuffix RuleSet GeoIP Match SrcIPCIDR].include?(entry['rule']) ? entry['rule'] : 'other'
        return {'rule' => rule, 'direct' => chain.include?('DIRECT'), 'final' => chain.include?('Final'),
                'source_index' => hits.size == 1 ? hits.first + 1 : nil,
                'received' => entry['download'].to_i.positive?}
      end
      nil
    end

    def summarize(lines, host, port, now, servers = [], observed = {})
      oldest = nil
      evidence = Hash.new(0)
      correlated = Hash.new(0)
      servers = servers.reject(&:empty?).map(&:downcase).uniq
      implicated = {}
      result = Hash.new(0)
      latest = 0
      target = " --> #{host}:#{port} error:"
      lines.each_line do |line|
        next unless line.bytesize <= 4096 && line.include?('[TCP]') && line.include?(target)
        stamp = OpenClash.timestamp(line[/time="([^"]{1,48})"/, 1])
        next unless stamp && (now - stamp).between?(0, 3600)
        oldest = stamp if !oldest || stamp < oldest
        latest = [latest, stamp].max
        error = line.partition(target).last
        reason = case error
                 when /resolve.{0,80}fail|no such host|lookup |dns error|couldn't find ip|no ip address|failed to resolve/i then 'dns'
                 when /refused/i then 'refused'
                 when /unreachable|no route/i then 'unreachable'
                 when /reset by peer/i then 'reset'
                 when /tls|certificate/i then 'tls'
                 when /dial tcp.*(timeout|deadline)/i then 'dial_timeout'
                 when /timeout|deadline/i then 'timeout'
                 when /EOF/ then 'eof'
                 else 'other'
                 end
        result[reason] += 1
        prefix = line.partition(target).first
        facts = [reason]
        facts << 'final' if prefix.include?('dial Final ')
        facts << 'direct' if prefix.include?('dial DIRECT ')
        facts << 'match' if prefix.include?('(match Match')
        if reason == 'dns'
          # Identify only hostnames explicitly present in the error suffix.
          words = error.downcase.scan(/[a-z0-9_.-]+/)
          matched = servers & words
          facts << 'proxy_host' unless matched.empty?
          matched.each { |name| implicated[name] = true }
          if matched.any? { |name| /(?:\A|\s)#{Regexp.escape(name)}:\d+ connect error: (?:dns )?resolve/i.match?(error) }
            facts << 'proxy_resolve_failed'
          end
          facts << 'all_dns_failed' if /all dns requests failed/i.match?(error)
          facts << 'doh_error' if /(?:Post|Get) .*https:/i.match?(error)
          facts << 'udp_error' if /(?:read|dial) udp/i.match?(error)
          facts << 'tcp_error' if /(?:read|dial) tcp/i.match?(error)
          facts << 'service_host' if words.include?(host)
          facts << 'no_ip' if error.include?("couldn't find ip")
          facts << 'no_such_host' if error.include?('no such host')
          facts << 'dns_timeout' if /timeout|deadline/.match?(error)
        end
        source = prefix[/ ([0-9.]+:[0-9]+)\z/, 1]
        times = observed[source]
        facts.each do |fact|
          evidence[fact] += 1
          correlated[fact] += 1 if times && (times.first-1..times.last+2).cover?(stamp)
        end
      end
      {'earliest' => oldest, 'latest' => latest, 'counts' => result, 'proxy_hosts' => implicated.size, 'evidence' => evidence, 'collector' => correlated}
    end

    def recent_errors(host, port, servers, observed)
      path = '/tmp/openclash.log'
      return unless File.lstat(path).file?
      offset = [0, File.size(path) - 262_144].max
      summarize(File.binread(path, 262_144, offset), host, port, Time.now.to_i, servers, observed)
    rescue SystemCallError, ArgumentError
      nil
    end

    def read(config, original, pid, host, port)
      start = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      route = nil
      observed = {}
      errors = nil
      servers = config.fetch('proxies', []).map { |n| n['server'].to_s }
      dns = config['dns'] || {}
      info = {'unique_servers' => servers.uniq.size, 'domain_nodes' => servers.count { |v| /[a-z]/i.match?(v) && !v.include?(':') },
              'nameservers' => Array(dns['nameserver']).size, 'proxy_nameservers' => Array(dns['proxy-server-nameserver']).size,
              'respect_rules' => dns['respect-rules'] == true}
      info['fallback'] = Array(dns['fallback']).size
      info['protocols'] = Hash.new(0)
      Array(dns['nameserver']).each do |entry|
        protocol = entry.to_s.split('://', 2)
        key = protocol.size == 1 ? 'udp' : protocol.first
        info['protocols'][%w[udp tcp https tls quic dhcp system].include?(key) ? key : 'other'] += 1
      end
      loop do
        ports = local_ports(pid, port)
        unless ports.empty?
          errors = nil
          ports.each do |local, addr|
            key = "#{addr}:#{local}"
            now = Time.now.to_i
            observed[key] ||= [now, now]
            observed[key][1] = now
          end
          entries = OpenClash.controller(config, 'connections', 524_288, 2)['connections']
          route = match(entries, ports, host, port, original.fetch('proxies', []))
        end
        # A failed dial can vanish before the controller lists it.
        if ports.empty? && !observed.empty? && !errors
          errors = recent_errors(host, port, servers, observed) || {}
          break unless errors.fetch('collector', {}).empty?
        end
        break if route || Process.clock_gettime(Process::CLOCK_MONOTONIC) - start >= 65
        sleep 1
      end
      errors = recent_errors(host, port, servers, observed) if !errors || errors.fetch('collector', {}).empty?
      {'socket_seen' => !observed.empty?, 'route' => route, 'service_errors' => errors,
       'resolver' => info,
       'checked_at' => Time.now.to_i}
    end
  end
end
