# frozen_string_literal: true

module AiRanking
  ATTEMPTS = 3
  MIN_PURITY = 60
  MAX_DELAY = 3000

  def self.rank(results, reputation, policy = {})
    weights = policy.fetch('weights', {})
    countries = policy.fetch('countries', ['JP'])
    candidates = results.select do |name, hits, _|
      hits.positive? && countries.include?(reputation.fetch(name, {})[:country])
    end
    fastest = candidates.map(&:last).min
    ranked = candidates.map do |name, hits, delay|
      purity = reputation.fetch(name)[:purity]
      reasons = []
      reasons << '探测未全通过' if hits < ATTEMPTS
      reasons << '延迟过高' if delay > policy.fetch('max_delay', MAX_DELAY)
      reasons << (purity ? '纯净度偏低' : '纯净度未知') if (purity || 50) < policy.fetch('min_purity', MIN_PURITY)
      latency = delay.zero? ? 1.0 : fastest.to_f / delay
      score = weights.fetch('purity', 60) * (purity || 50) / 100.0 +
              weights.fetch('connectivity', 30) * hits / ATTEMPTS.to_f +
              weights.fetch('latency', 10) * latency
      {name: name, hits: hits, delay: delay, purity: purity, score: score, reasons: reasons}
    end
    ranked.sort_by! do |row|
      [row[:reasons].empty? ? 0 : 1, -row[:score], -row[:hits], row[:delay], row[:name]]
    end
    ranked.each_with_index do |row, index|
      role = index.zero? ? (row[:reasons].empty? ? '首选' : '降级首选') : '备用'
      row[:status] = ([role] + row[:reasons]).join(' · ')
    end
  end
end
