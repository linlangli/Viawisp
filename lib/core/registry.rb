# frozen_string_literal: true

class CapabilityRegistry
  Entry = Struct.new(:scope, :origins, :provides, :handler, keyword_init: true)

  def initialize
    @entries = {}
  end

  def register(id, scope:, provides:, origins: [:server, :device], &handler)
    raise ArgumentError, "duplicate capability #{id}" if @entries.key?(id)
    raise ArgumentError, 'missing capability handler or outputs' unless handler && !provides.empty?
    @entries[id] = Entry.new(scope: scope, origins: origins.freeze, provides: provides.freeze, handler: handler).freeze
    self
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
