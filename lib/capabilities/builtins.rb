# frozen_string_literal: true
require 'open3'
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
    delay = runtime.method(:node_delay)
    exits = runtime.method(:report_exit_ips)
    registry.register(:network, types: {'network.available' => :boolean},
                      scope: :node, provides: %w[network.available network.median_ms network.jitter_ms network.successes network.success_percent]) do |port:, name:, attempts:, early_stop: false|
      values = []
      attempts.times do
        values << delay.call(port, name, TEST_URL, '204')
        break if early_stop && values.last
      end
      Measurements.network(values)
    end
    registry.register(:secondary, types: {'network.secondary_available' => :boolean},
                      scope: :node, provides: %w[network.secondary_ms network.secondary_available]) do |port:, name:|
      delay.call(port, name, EXIT_IP_URL, '200')
    end
    registry.register(:chatgpt, types: {'chatgpt.available' => :boolean},
                      scope: :node, on_demand: -> { {attempts: AI_TEST_ATTEMPTS} },
                      provides: %w[chatgpt.available chatgpt.successes chatgpt.median_ms chatgpt.success_percent]) do |port:, name:, attempts:|
      Measurements.network(Array.new(attempts) { delay.call(port, name, AI_TEST_URL, '200') })
    end
    registry.register(:exit, scope: :node,
                      types: {'ip.exit_id' => :string, 'ip.country' => :string, 'ip.flags.tor' => :boolean,
                              'ip.flags.vpn' => :boolean, 'ip.flags.proxy' => :boolean, 'ip.flags.anonymous' => :boolean},
                      provides: %w[ip.exit_id ip.country ip.purity ip.flags.tor ip.flags.vpn ip.flags.proxy ip.flags.anonymous ip.ippure_risk ip.proxycheck_risk]) do |listeners:|
      exits.call(listeners)
    end
    registry.register(:purity, types: {'ip.country' => :string},
                      scope: :exit_ip, provides: %w[ip.purity ip.country]) do |ippure:, proxycheck:|
      IpReputation.combine(ippure, proxycheck)
    end
    registry.register(:quota, scope: :provider, provides: %w[provider.total_bytes provider.remaining_bytes provider.remaining_percent provider.expires_at provider.seconds_to_expiry]) do |header:|
      Measurements.quota(header)
    end
    registry.register(:multiplier, scope: :node, provides: %w[provider.multiplier]) do |name:|
      Measurements.multiplier(name)
    end
    registry.register(:history, scope: :node, origins: [:server], provides: %w[history.online_percent]) do |counts:|
      passed, runs = counts
      runs.positive? ? (100.0 * passed / runs).round(2) : nil
    end
    registry.register(:source, types: {'provider.state' => :string},
                      scope: :provider, provides: %w[provider.state]) { |source:| source['state'] }
    %w[download youtube both].each do |mode|
      outputs = []
      outputs.concat(%w[download.mbps download.first_byte_ms download.total_ms]) unless mode == 'youtube'
      outputs.concat(%w[youtube.resolution youtube.stalls youtube.startup_ms youtube.dropped_frames youtube.buffering_ms]) unless mode == 'download'
      types = mode == 'download' ? {} : {'youtube.resolution' => :string}
      registry.register(mode.to_sym, scope: :node, origins: [:device], cost: :high, types: types, provides: outputs) do |port:, video: nil|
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
