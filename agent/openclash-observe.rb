# frozen_string_literal: true

# Only included by an authorized collection. No config, log, or state files on the router.
module OpenClash
  class Observer
    def initialize
      @points = []
      @devices = {}
      @bins = {}
      @previous = {}
      @incomplete = false
    end

    def delays(group, rows, url, configured_url)
      if configured_url && configured_url != url
        @incomplete = true
        return
      end
      rows.each do |row|
        if @points.size >= 2048
          @incomplete = true
          break
        end
        next unless row['source_index']
        @points << [group, row['source_index'], row['latest_at'], row['latest_ms'] || 0]
      end
    end

    # Keep addresses, the per-install salt and authorization data off the command line.
    def checksum(value)
      data = IO.popen(['sha256sum'], 'r+') do |io|
        io.write(value)
        io.close_write
        io.read(128)
      end
      data[/\A[0-9a-f]{64}/] if $?.success?
    rescue SystemCallError
      nil
    end

    def pseudonym(kind, value)
      checksum([OBSERVATION_SALT, kind, value].join("\0"))&.slice(0, 16)
    end

    def network
      route = File.readlines('/proc/net/route').map(&:split).find { |r| r[1] == '00000000' && r[7] == '00000000' }
      return unless route
      gateway = [route[2]].pack('H*').bytes.reverse.join('.')
      neighbor = File.readlines('/proc/net/arp').map(&:split).find { |r| r[0] == gateway && r[5] == route[0] }
      address = neighbor && neighbor[3]
      return if !address || address == '00:00:00:00:00:00'
      pseudonym('gateway', [route[0], gateway, address].join('|'))
    rescue SystemCallError, ArgumentError
      nil
    end

    def category(host, rule)
      value = host.to_s.downcase.delete_suffix('.')
      return 'youtube' if /(?:\A|\.)(?:youtube\.com|youtu\.be|googlevideo\.com|youtube-nocookie\.com)\z/.match?(value) ||
                          rule == 'youtube_domain'
      return 'psn' if /(?:\A|\.)(?:playstation\.com|playstation\.net|sonyentertainmentnetwork\.com)\z/.match?(value)
      return 'game' if %w[game_cn game games].include?(rule)
      'other'
    end

    def snapshot(entries, indices)
      return unless entries.is_a?(Array) && entries.size <= 512
      current = {}
      busy = false
      entries.each do |row|
        return unless row.is_a?(Hash)
        meta, id, chains, down, up = row.values_at('metadata', 'id', 'chains', 'download', 'upload')
        return unless meta.is_a?(Hash) && id.is_a?(String) && !id.empty? && !current.key?(id) &&
                      chains.is_a?(Array) && [down, up].all? { |n| n.is_a?(Integer) && n >= 0 }
        address = meta['sourceIP']
        if !address.is_a?(String) || address.empty? || address == '0.0.0.0' || address == '::'
          @unattributed = true
          device = 'unknown'
        else
          return if @devices.size >= 64 && !@devices.key?(address)
          device = @devices[address] ||= pseudonym('device', address)
          return unless device
        end
        topic = category(meta['host'], row['rulePayload'])
        transport = %w[tcp udp].include?(meta['network']) ? meta['network'] : 'unknown'
        busy ||= topic == 'psn' || topic == 'game'
        exit_index = chains.map { |name| indices[name] }.compact.first || (chains.include?('DIRECT') ? 0 : -1)
        rule = %w[RuleSet Domain DomainSuffix GeoIP Match SrcIPCIDR].include?(row['rule']) ? row['rule'] : 'other'
        key = [device, topic, transport, exit_index, rule]
        return if @bins.size >= 128 && !@bins.key?(key)
        bin = @bins[key] ||= [0, 0, 0]
        bin[0] += 1
        old = @previous[id]
        # Only subtract counters for the same observed connection and route.
        if old && old.first == key && down >= old[1] && up >= old[2]
          bin[1] += down - old[1]
          bin[2] += up - old[2]
        end
        current[id] = [key, down, up]
      end
      @previous = current
      busy
    end

    def collect(config, original, path, report, unchanged)
      runtime = OpenClash.source_digest(path)
      start_network = network
      start = Time.now.to_i
      indices = {}
      original.fetch('proxies', []).each_with_index { |node, i| indices[node['name']] = i + 1 }
      count = 0
      state = 'ok'
      deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + OBSERVATION_SECONDS
      if OBSERVATION_SECONDS.negative?
        state = 'not_requested'
      elsif !report['available_kib'] || report['available_kib'] < 32768
        state = 'memory_unknown_or_low'
      elsif !runtime || !report['proxies_read'] || !report['rules_read'] || report['mode'] != 'rule'
        state = 'unavailable'
      else
        loop do
          return unless unchanged.call
          # A closed SSH channel stops long observations even on servers that do
          # not send HUP when a non-interactive session is disconnected.
          if OBSERVATION_SECONDS > 1 && $PROGRAM_NAME == '-'
            STDOUT.puts
            STDOUT.flush
          end
          response = OpenClash.controller(config, 'connections', 512 * 1024)
          entries = response['connections']
          entries = [] if entries.nil? && response.key?('connections')
          busy = snapshot(entries, indices)
          if busy.nil?
            state = 'unavailable'
            break
          end
          count += 1
          remaining = deadline - Process.clock_gettime(Process::CLOCK_MONOTONIC)
          break if remaining <= 0
          sleep([remaining, busy ? 5 : 15].min)
        end
      end
      return if runtime != OpenClash.source_digest(path)
      state = 'unknown_device' if @unattributed && state == 'ok'
      end_network = network
      state = 'network_changed' if start_network != end_network
      arch = IO.popen(['uname', '-m'], &:read).strip rescue nil
      cores = File.read('/proc/cpuinfo').scan(/^processor\s*:/).length rescue nil
      {'started' => start, 'finished' => Time.now.to_i, 'network' => start_network, 'runtime' => runtime,
       'arch' => arch, 'cores' => cores, 'path_digest' => checksum(path),
       'snapshots' => count, 'state' => state, 'points' => @points, 'incomplete' => @incomplete,
       'traffic' => %w[ok unknown_device].include?(state) ? @bins.map { |key, counts| key + counts } : []}
    end
  end
end
