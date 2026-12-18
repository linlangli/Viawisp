# frozen_string_literal: true
require 'open3'
require_relative '../ip_reputation'
require_relative '../core/registry'
require_relative '../core/metrics'
require_relative '../core/node_identity'

module BuiltinCapabilities
  module_function

  def build(runtime)
    registry = CapabilityRegistry.new
    delay = runtime.method(:node_delay)
    exits = runtime.method(:report_exit_ips)
    registry.register(:network, scope: :node, provides: %w[network.available network.median_ms network.jitter_ms]) do |port:, name:, attempts:, early_stop: false|
      values = []
      attempts.times do
        values << delay.call(port, name, TEST_URL, '204')
        break if early_stop && values.last
      end
      Measurements.network(values)
    end
    registry.register(:secondary, scope: :node, provides: %w[network.secondary_ms]) do |port:, name:|
      delay.call(port, name, EXIT_IP_URL, '200')
    end
    registry.register(:chatgpt, scope: :node, provides: %w[chatgpt.successes chatgpt.median_ms]) do |port:, name:, attempts:|
      Measurements.network(Array.new(attempts) { delay.call(port, name, AI_TEST_URL, '200') })
    end
    registry.register(:exit, scope: :node, provides: %w[ip.exit_id ip.country ip.purity ip.flags]) do |listeners:|
      exits.call(listeners)
    end
    registry.register(:purity, scope: :exit_ip, provides: %w[ip.purity ip.country]) do |ippure:, proxycheck:|
      IpReputation.combine(ippure, proxycheck)
    end
    registry.register(:quota, scope: :provider, provides: %w[provider.remaining_bytes provider.expires_at]) do |header:|
      Measurements.quota(header)
    end
    registry.register(:multiplier, scope: :node, provides: %w[provider.multiplier]) do |name:|
      Measurements.multiplier(name)
    end
    %w[download youtube both].each do |mode|
      outputs = mode == 'both' ? %w[download youtube] : [mode]
      registry.register(mode.to_sym, scope: :node, origins: [:device], provides: outputs) do |port:, video: nil|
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
