# frozen_string_literal: true

module Measurements
  module_function

  # Accept only explicit numeric fields. A missing or ambiguous quota is unknown.
  def quota(header)
    values = {}
    header.to_s.split(';').each do |part|
      match = /\A\s*(upload|download|total|expire)\s*=\s*(\d{1,19})\s*\z/i.match(part)
      next unless match
      key = match[1].downcase
      values[key] = values.key?(key) ? nil : match[2].to_i
    end
    result = {}
    %w[upload download total].each do |key|
      result["#{key}_bytes"] = values[key] if values[key]
    end
    if values['total'].to_i.positive? && values['upload'] && values['download']
      result['remaining_bytes'] = [values['total'] - values['upload'] - values['download'], 0].max
      result['remaining_percent'] = (100.0 * result['remaining_bytes'] / values['total']).round(2)
    end
    expiry = values['expire'].to_i
    result['expires_at'] = expiry if expiry.between?(1, 253402300799)
    result
  end

  def multiplier(name)
    matches = name.scan(/(?:倍率\s*[:：]?\s*(\d{1,3}(?:\.\d{1,4})?)(?![\d.])|(?<![\p{L}\d.])(\d{1,3}(?:\.\d{1,4})?)\s*(?:[xX×](?![a-zA-Z\d])|倍)|(?<![\p{L}\d.])[xX×]\s*(\d{1,3}(?:\.\d{1,4})?)(?![a-zA-Z\d.]))/)
    numbers = matches.flatten.compact.map(&:to_f).uniq
    numbers.first if numbers.length == 1 && numbers.first.positive?
  end

  def network(samples)
    valid = samples.compact
    sorted = valid.sort
    median = (sorted[(sorted.length - 1) / 2] + sorted[sorted.length / 2]) / 2.0 unless sorted.empty?
    changes = valid.each_cons(2).map { |a, b| (a - b).abs }
    {'samples_ms' => samples, 'successes' => valid.size,
     'success_percent' => (100.0 * valid.size / samples.size).round(2),
     'median_ms' => median, 'jitter_ms' => changes.empty? ? nil : changes.sum.to_f / changes.size}
  end
end
