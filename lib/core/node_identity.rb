# frozen_string_literal: true
require_relative '../quota_label'
require 'json'
require 'digest'

module NodeIdentity
  module_function

  # Preserve the original deduplication, tie-break and availability keys.
  def legacy_key(node)
    Digest::SHA256.hexdigest(JSON.generate(node.reject { |k, _| k == 'name' }.sort.to_h))
  end

  # The publisher also decorates names referenced by dialer-proxy.
  def id(node)
    config = node.reject { |key, _| key == 'name' }
    if config['dialer-proxy'].is_a?(String)
      config['dialer-proxy'] = config['dialer-proxy'].sub(QuotaLabel::DECORATION, '').sub(/【纯净度 (?:未知|[0-9.]+\/100)】\z/, '')
    end
    'v1_' + Digest::SHA256.hexdigest(JSON.generate(canonical(config)))
  end

  def canonical(value)
    case value
    when Hash
      # Maps are tagged so numeric encodings cannot collide with user strings.
      {'map' => value.sort_by { |key, _| key.to_s }.map { |k, v| [k.to_s, canonical(v)] }}
    when Float then {'float' => [value].pack('G').unpack1('H*')}
    when Array then value.map { |v| canonical(v) }
    else value
    end
  end
end
