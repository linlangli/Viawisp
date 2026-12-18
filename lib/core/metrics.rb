# frozen_string_literal: true
require 'time'
require_relative '../measurements'

# A common read view over existing wire formats. Missing is distinct from a
# completed negative probe, an explicit error and an expired observation.
class MetricSet
  DEVICE_TTL = {'network' => 1800, 'download' => 3600, 'youtube' => 3600}.freeze
  USAGE_ORIGIN = {user_experience: :device, server_health: :server}.freeze

  Point = Struct.new(:value, :status, :unit, keyword_init: true)
  UNITS = {'ms' => 'ms', 'percent' => '%', 'bytes' => 'bytes', 'mbps' => 'Mbps',
           'expires_at' => 'unix_s', 'seconds_to_expiry' => 's', 'purity' => 'points'}.freeze
  attr_reader :origin, :node_id, :measured_at, :device, :network

  def initialize(origin:, node_id: nil, measured_at: nil, device: nil, network: nil)
    @origin, @node_id, @measured_at = origin, node_id, measured_at
    @device, @network = device, network
    @points = {}
  end

  def put(key, value, status: nil, unit: nil)
    field = key.split('.').last
    unit ||= UNITS[field] || UNITS[field.split('_').last]
    status ||= value.nil? ? :unknown : :ok
    @points[key] = Point.new(value: value, status: status, unit: unit).freeze
  end

  def point(key, max_age: nil, now: Time.now.to_i, usage: nil, device: nil, network: nil)
    if usage
      return Point.new(status: :wrong_origin) unless origin == USAGE_ORIGIN.fetch(usage)
      if usage == :user_experience
        return Point.new(status: :wrong_scope) unless device && network && device == @device && network == @network
        ttl = DEVICE_TTL[key.split('.').first]
        return Point.new(status: :unsupported) unless ttl
        max_age = [max_age, ttl].compact.min
        return Point.new(status: :unknown) unless measured_at && measured_at <= now
      end
    end
    data = @points[key]
    return Point.new(status: :failed) if !data && @points[key.split('.').first]&.status == :failed
    return Point.new(status: :unmeasured) unless data
    return data unless max_age && measured_at
    age = now - measured_at
    return data if age < max_age || (!usage && age == max_age)
    Point.new(value: usage ? nil : data.value, status: :expired, unit: data.unit)
  end

  def [](key)
    point(key).value
  end

  def add(prefix, fields)
    (fields || {}).each do |key, value|
      path = "#{prefix}.#{key}"
      value.is_a?(Hash) ? add(path, value) : put(path, value)
    end
    self
  end

  def self.from(row, origin:, measured_at: nil, device: nil, network: nil)
    stamp = row['fetched_at'] || row['measured_at'] || measured_at
    stamp = Time.iso8601(stamp).to_i if stamp.is_a?(String)
    if row['origin'] && row['origin'] != origin.to_s
      raise ArgumentError, 'measurement origin mismatch'
    end
    if (device && row['device'] && device != row['device']) || (network && row['network_id'] && network != row['network_id'])
      raise ArgumentError, 'measurement scope mismatch'
    end
    device ||= row['device']
    network ||= row['network_id']
    set = new(origin: origin, node_id: row['node_id'], measured_at: stamp, device: device, network: network)
    row.fetch('extensions', {}).each { |namespace, fields| set.add(namespace, fields) }
    net = row['network']
    net = Measurements.network(row['samples_ms']) if row['samples_ms']
    set.add('network', net).add('ip', row['reputation']).add('chatgpt', row['chatgpt'])
    if row['chatgpt']
      set.put('chatgpt.available', row['chatgpt'].fetch('successes').positive?)
    end
    set.add('history', row['history']).add('provider', row['quota']).add('provider.fetch', row['fetch_history'])
    set.put('provider.multiplier', row['multiplier']) if row.key?('multiplier')
    set.put('provider.state', row['state']) if row.key?('state')
    set.put('provider.node_online_percent', row['node_online_percent']) if row.key?('node_online_percent')
    if row.key?('reachable') || (net && net.key?('successes'))
      set.put('network.available', row.fetch('reachable') { net['successes'].positive? })
    end
    if net && net.key?('secondary_ms')
      set.put('network.secondary_available', !net['secondary_ms'].nil?)
    end
    %w[download youtube].each do |kind|
      next unless row[kind]
      set.add(kind, row[kind])
      set.put(kind, nil, status: :failed) if row[kind]['error']
    end
    set
  end
end
