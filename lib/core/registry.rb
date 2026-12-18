# frozen_string_literal: true

require_relative 'metrics'

class CapabilityRegistry
  Entry = Struct.new(:scope, :origins, :provides, :on_demand, :cost, :types, :usage_origins, :device_ttl_seconds, :handler, keyword_init: true)

  def initialize
    @entries = {}
  end

  def register(id, scope:, provides:, origins: [:server, :device], on_demand: nil, cost: :standard, types: {}, &handler)
    raise ArgumentError, "duplicate capability #{id}" if @entries.key?(id)
    raise ArgumentError, 'missing capability handler or outputs' unless handler && !provides.empty?
    raise ArgumentError, 'invalid metric type' unless (types.keys - provides).empty? &&
      (types.values - [:number, :string, :boolean]).empty?
    usages = {}
    usages[:server_health] = :server if origins.include?(:server)
    if origins.include?(:device)
      limits = provides.map { |key| MetricSet::DEVICE_TTL[key.split('.').first] }
      ttl = limits.min if limits.all?
      usages[:user_experience] = :device if ttl
    end
    @entries[id] = Entry.new(scope: scope, origins: origins.freeze, provides: provides.freeze,
                             usage_origins: usages.freeze, device_ttl_seconds: ttl,
                             on_demand: on_demand, cost: cost, handler: handler,
                             types: provides.to_h { |key| [key, types.fetch(key, :number)] }.freeze).freeze
    self
  end

  def catalog
    @entries.map do |id, entry|
      {usage_origins: entry.usage_origins, device_ttl_seconds: entry.device_ttl_seconds,
       id: id, scope: entry.scope, origins: entry.origins, provides: entry.provides,
       on_demand: !entry.on_demand.nil?, cost: entry.cost,
       types: entry.types}
    end
  end

  def fetch(id)
    @entries.fetch(id)
  end

  def call(id, origin:, usage: nil, **args)
    entry = fetch(id)
    raise ArgumentError, "unsupported origin for #{id}" unless entry.origins.include?(origin)
    if usage
      raise ArgumentError, 'unsupported measurement usage' unless entry.usage_origins[usage] == origin
    end
    entry.handler.call(**args)
  end
end
