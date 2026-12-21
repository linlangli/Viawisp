# frozen_string_literal: true
require 'open3'
require_relative '../core/extensions'
require_relative '../core/scheduler'
require_relative '../core/strategy'
require_relative '../ip_reputation'
require_relative '../core/registry'
require_relative '../core/metrics'
require_relative '../core/node_identity'

module BuiltinCapabilities
  module_function

  def build(runtime)
    registry = CapabilityRegistry.new
    catalog = ExtensionCatalog::BUILTIN
    delay = runtime.method(:node_delay)
    exits = runtime.method(:report_exit_ips)
    catalog.bind(registry, :network) do |port:, name:, attempts:, early_stop: false|
      values = []
      attempts.times do
        values << delay.call(port, name, TEST_URL, '204')
        break if early_stop && values.last
      end
      Measurements.network(values)
    end
    catalog.bind(registry, :secondary) do |port:, name:|
      delay.call(port, name, EXIT_IP_URL, '200')
    end
    catalog.bind(registry, :chatgpt, on_demand: -> { {attempts: AI_TEST_ATTEMPTS} }) do |port:, name:, attempts:|
      Measurements.network(Array.new(attempts) { delay.call(port, name, AI_TEST_URL, '200') })
    end
    catalog.bind(registry, :exit) do |listeners:|
      exits.call(listeners)
    end
    catalog.bind(registry, :purity) do |ippure:, proxycheck:|
      IpReputation.combine(ippure, proxycheck)
    end
    catalog.bind(registry, :quota) do |header:|
      Measurements.quota(header)
    end
    catalog.bind(registry, :multiplier) do |name:|
      Measurements.multiplier(name)
    end
    catalog.bind(registry, :history) do |counts:|
      passed, runs = counts
      runs.positive? ? (100.0 * passed / runs).round(2) : nil
    end
    catalog.bind(registry, :source) { |source:| source['state'] }
    %w[download youtube both].each do |mode|
      catalog.bind(registry, mode.to_sym) do |port:, video: nil|
        script = File.expand_path('../../agent/probe.mjs', __dir__)
        input = {port: port, mode: mode, video: video}
        output, status = Open3.capture2('node', script, stdin_data: JSON.generate(input))
        raise '本机采集失败，请检查 Node.js 和依赖' unless status.success?
        JSON.parse(output)
      end
    end
    registry
  end
end

module CapabilityRuntime
  def capabilities
    @capabilities ||= BuiltinCapabilities.build(self)
  end

  def collect_capability(id, **args)
    capabilities.call(id, origin: @policy ? :server : :device, **args)
  end
end
