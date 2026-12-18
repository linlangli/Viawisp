# frozen_string_literal: true

# Rank only nodes already admitted by the normal probe and profile filters.
module AutoRanking
  module_function

  # A missing secondary probe means the time budget ran out, not a timeout.
  def tier(network)
    hits = network.fetch('successes')
    return 0 if hits >= 3 && network['secondary_ms']
    return 1 if hits >= 2 && (!network.key?('secondary_ms') || network['secondary_ms'])
    2
  end

  def speed(ms, scale)
    ms.nil? ? 0.5 : scale.to_f / (scale + ms)
  end

  def score(node, history)
    net = node.fetch('network')
    # One success and one failure as prior, so new nodes start neutral.
    passed, runs = history.fetch(node.fetch('key'), [0, 0])
    uptime = (passed + 1.0) / (runs + 2)
    rep = node['reputation'] || {}
    trust = (rep[:purity] || 50) / 100.0
    trust = 0 if rep.dig(:flags, 'tor') == true
    secondary = net.key?('secondary_ms') && net['secondary_ms'].nil? ? 0 : speed(net['secondary_ms'], 300)
    40 * speed(net['median_ms'], 250) + 20 * speed(net['jitter_ms'], 50) +
      20 * uptime + 15 * secondary + 5 * trust
  end

  def rank(names, observations, history)
    allowed = names.to_h { |name| [name, true] }
    candidates = observations.select do |node|
      net = node.fetch('network')
      # A lone hit contradicted by both retries and the second target is insufficient.
      unreliable = net['successes'] < 2 && net['samples_ms'].size >= 3 &&
                   net.key?('secondary_ms') && net['secondary_ms'].nil?
      node['reachable'] && allowed[node['name']] && !unreliable
    end
    candidates.sort_by do |node|
      [tier(node['network']), -score(node, history), node['key']]
    end.map { |node| node['name'] }
  end
end
