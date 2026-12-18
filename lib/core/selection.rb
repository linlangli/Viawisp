# frozen_string_literal: true
require_relative 'metrics'
require_relative '../ai_ranking'

# Eligibility applies only to the initial probes. Supplementary measurements
# must never admit a node that failed its original two attempts.
module NodeSelection
  module_function

  def ai_candidate?(node, policy, groups)
    return false unless groups.any? { |group| group['source'] == 'ai' }
    countries = policy && policy.dig('ranking', 'countries')
    return true if countries && countries != ['JP']
    node.fetch('name').split(' | ', 2).last.match?(/东京|東京|日本|japan|tokyo|🇯🇵|\bjp(?=\d|\b)/i)
  end

  def eligible?(metrics, policy)
    return false unless metrics['network.available']
    return true unless policy
    countries = policy.fetch('allowed_countries', [])
    minimum = policy.fetch('minimum_purity', 0)
    purity = metrics['ip.purity']
    (countries.empty? || countries.include?(metrics['ip.country'])) &&
      (minimum.zero? || (purity && purity >= minimum))
  end

  def ai_rows(metrics)
    metrics.map do |name, data|
      hits = data['chatgpt.successes']
      [name, hits, data['chatgpt.median_ms']] if hits
    end.compact.sort_by { |name, hits, median| [-hits, median || Float::INFINITY, name] }
  end

  def select(metrics, results, reputation, policy)
    eligible = metrics.select { |_, data| eligible?(data, policy) }
    results = results.select { |name, _, _| eligible.key?(name) }
    ranking = (policy || {}).fetch('ranking', {})
    ranked = AiRanking.rank(results, reputation, ranking)
    [eligible.keys, results, ranked]
  end
end
