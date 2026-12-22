# frozen_string_literal: true

require 'json'

# Only trusted, packaged metadata is loaded. A profile cannot supply code or
# register a handler. External observations never enter GroupStrategy's input.
class ExtensionCatalog
  attr_reader :capabilities, :scenes, :business, :sources

  def initialize(data)
    raise ArgumentError, 'unsupported catalog version' unless data.fetch('version') == 1
    @capabilities = index(data.fetch('capabilities'))
    @scenes = index(data.fetch('scenes'))
    @business = @scenes.select { |_, row| row['execution'] == 'router' }
    @sources = {}
    @capabilities.each_value do |cap|
      origins = cap.fetch('origins')
      allowed = cap.fetch('adapter') == 'engine' ? %w[server device] : %w[router device client]
      types = cap.fetch('types')
      raise ArgumentError, 'invalid origins' if origins.empty? || !(origins - allowed).empty?
      raise ArgumentError, 'invalid capability scope' unless %w[node provider exit_ip].include?(cap['scope'])
      raise ArgumentError, 'invalid capability cost' unless %w[standard high].include?(cap['cost'])
      raise ArgumentError, 'invalid metrics' if types.empty? || !(types.values - %w[number boolean string]).empty?
    end
    @scenes.each_value do |scene|
      ids = scene.fetch('requires') + scene.fetch('optional')
      raise ArgumentError, 'invalid scene dependencies' if ids.uniq != ids || !(ids - @capabilities.keys).empty?
      if scene.key?('source')
        source = scene.fetch('source')
        raise ArgumentError, 'duplicate scene source' if @sources.key?(source)
        @sources[source] = scene.fetch('adapter')
      end
      next unless @business.key?(scene['id'])
      raise ArgumentError, 'missing scene adapter' unless scene.fetch('requires').any? do |id|
        @capabilities.fetch(id)['adapter'] == scene.fetch('adapter')
      end
    end
    [@sources, @business, @capabilities, @scenes].each(&:freeze)
  end

  def bind(registry, id, on_demand: nil, &handler)
    cap = @capabilities.fetch(id.to_s)
    raise ArgumentError, 'external capability' unless cap['adapter'] == 'engine'
    types = cap.fetch('types').transform_values(&:to_sym)
    registry.register(id, scope: cap.fetch('scope').to_sym, origins: cap['origins'].map(&:to_sym),
                      cost: cap.fetch('cost').to_sym, provides: types.keys, types: types,
                      on_demand: on_demand, &handler)
  end

  def describe(registry)
    bound = registry.catalog.to_h { |entry| [entry[:id].to_s, entry] }
    entries = @capabilities.map do |id, cap|
      if cap['adapter'] == 'engine'
        bound.fetch(id).merge(adapter: 'engine', server_metric: cap['origins'].include?('server'))
      else
        cap.merge('provides' => cap['types'].keys, 'on_demand' => false, 'server_metric' => false)
      end
    end
    {version: 1, capabilities: entries, scenes: @scenes.values}
  end

  private

  def index(rows)
    rows.each_with_object({}) do |row, map|
      id = row.fetch('id')
      raise ArgumentError, 'invalid or duplicate ID' unless id.match?(/\A[a-z][a-z0-9_]*\z/) && !map.key?(id)
      map[id] = row
    end
  end

  BUILTIN = new(JSON.parse(File.read(File.expand_path('../../router/catalog.json', __dir__)), freeze: true))
end
