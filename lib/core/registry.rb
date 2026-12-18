# frozen_string_literal: true

class CapabilityRegistry
  Entry = Struct.new(:scope, :origins, :provides, :on_demand, :cost, :types, :handler, keyword_init: true)

  def initialize
    @entries = {}
  end

  def register(id, scope:, provides:, origins: [:server, :device], on_demand: nil, cost: :standard, types: {}, &handler)
    raise ArgumentError, "duplicate capability #{id}" if @entries.key?(id)
    raise ArgumentError, 'missing capability handler or outputs' unless handler && !provides.empty?
    raise ArgumentError, 'invalid metric type' unless (types.keys - provides).empty? &&
      (types.values - [:number, :string, :boolean]).empty?
    @entries[id] = Entry.new(scope: scope, origins: origins.freeze, provides: provides.freeze,
                             on_demand: on_demand, cost: cost, handler: handler,
                             types: provides.to_h { |key| [key, types.fetch(key, :number)] }.freeze).freeze
    self
  end

  def catalog
    @entries.map do |id, entry|
      {id: id, scope: entry.scope, origins: entry.origins, provides: entry.provides,
       on_demand: !entry.on_demand.nil?, cost: entry.cost,
       types: entry.types}
    end
  end

  def fetch(id)
    @entries.fetch(id)
  end

  def call(id, origin:, **args)
    entry = fetch(id)
    raise ArgumentError, "unsupported origin for #{id}" unless entry.origins.include?(origin)
    entry.handler.call(**args)
  end
end
