# frozen_string_literal: true

require_relative 'selection'
require_relative '../probe_output'

module ProbePipeline
  private

  def initial_probes(scheduler, port, nodes, groups)
    samples = nodes.to_h { |node| [node.fetch('name'), []] }
    chatgpt = {}
    completed = 0
    progress = Mutex.new
    scheduler.each(nodes) do |node, _|
      name = node.fetch('name')
      probe = scheduler.collect(:network, port: port, name: name, attempts: 2, early_stop: true)
      progress.synchronize do
        samples[name] = probe.fetch('samples_ms').dup
        completed += 1
        show_probe_progress(completed, nodes.length) if @menu_run
      end
      next unless probe['successes'].positive? && NodeSelection.ai_candidate?(node, @policy, groups)
      result = scheduler.collect(:chatgpt, port: port, name: name, attempts: AI_TEST_ATTEMPTS)
      progress.synchronize { chatgpt[name] = result }
    end
    puts if @menu_run
    [samples, chatgpt]
  end

  # Extra samples are collected after eligibility and AI ranking are final.
  def collect_measurements(scheduler, port, samples, reputation, chatgpt, extra)
    secondary = {}
    lock = Mutex.new
    scheduler.each(samples.keys, budget: 90) do |name, deadline|
      values = samples.fetch(name)
      while values.size < 3 && scheduler.clock < deadline
        probe = scheduler.collect(:network, slot: values.size, port: port, name: name, attempts: 1)
        values.concat(probe.fetch('samples_ms'))
      end
      next if scheduler.clock >= deadline
      delay = scheduler.collect(:secondary, port: port, name: name)
      lock.synchronize { secondary[name] = delay }
    end
    @observations['nodes'] = samples.map do |name, values|
      network = Measurements.network(values)
      network['secondary_ms'] = secondary[name] if secondary.key?(name)
      row = @node_metadata.fetch(name).merge('name' => name, 'reachable' => values.first(2).compact.any?,
                                             'network' => network, 'reputation' => reputation[name],
                                             'chatgpt' => chatgpt[name])
      row['extensions'] = extra[name] if extra.key?(name)
      row
    end
  end

  def group_facts(display_names)
    now = Time.now.to_i
    sources = @observations.fetch('sources').to_h { |row| [row['name'], row] }
    history = @policy.fetch('availability', {})
    @observations.fetch('nodes').to_h do |row|
      source = sources.fetch(row['source'])
      data = MetricSet.from(row, origin: :server, measured_at: now)
      data.add('provider', source['quota'])
      data.put('provider.state', collect_capability(:source, source: source))
      expiry = data['provider.expires_at']
      data.put('provider.seconds_to_expiry', expiry - now) if expiry
      counts = history[row['key']]
      data.put('history.online_percent', collect_capability(:history, counts: counts)) if counts
      name = row.fetch('name')
      [display_names.fetch(name, name), data]
    end
  end

  def healthy_nodes(nodes, isolate: false)
    return [[], [], {}] if nodes.empty?
    groups = custom_groups
    with_probe_kernel(nodes, isolate: isolate) do |port, listeners, validated|
      nodes = validated
      scheduler = ProbeScheduler.new(capabilities, origin: @policy ? :server : :device)
      samples, chatgpt = initial_probes(scheduler, port, nodes, groups)
      api(port, :get, '/version')
      reachable = samples.transform_values { |values| values.compact.any? }
      targets = listeners.select { |listener| reachable[listener['proxy']] }
      reputation = scheduler.collect(:exit, listeners: targets)
      metrics = samples.keys.to_h do |name|
        row = {'network' => Measurements.network(samples.fetch(name)), 'reachable' => reachable[name], 'reputation' => reputation[name], 'chatgpt' => chatgpt[name],
               'node_id' => @node_metadata.dig(name, 'node_id')}
        [name, MetricSet.from(row, origin: @policy ? :server : :device)]
      end
      results = NodeSelection.ai_rows(metrics)
      show_ai_probes(results, reputation)
      names, results, ranked = NodeSelection.select(metrics, results, reputation, @policy)
      report_probes(metrics, names) if isolate
      ranked.each do |row|
        reputation.fetch(row[:name]).merge!(ai_score: format('%.2f', row[:score]), ai_status: row[:status])
      end
      show_ai_rank(results, reputation, ranked, (@policy || {}).fetch('ranking', {}))
      ai_names = ranked.map { |row| row[:name] }
      if @observations && (@policy || groups.any? { |g| g['source'] == 'auto' })
        # Strategy-only probes cannot expand the built-in AI group.
        demand = Hash.new { |h, k| h[k] = [] }
        groups.each do |group|
          next unless group['strategy']
          # Auto ranking uses supplemental network measurements; its upper
          # bound here is the list of eligible nodes.
          candidates = source_members(group, names, ai_names, names)
          @strategies.fetch(group['strategy']).metrics.each { |key| demand[key].concat(candidates) }
        end
        extra = {}
        scheduler.supplement(demand, port) do |name, key, data|
          if key == 'chatgpt'
            chatgpt[name] = data
          else
            (extra[name] ||= {})[key] = data
          end
        end
        collect_measurements(scheduler, port, samples, reputation, chatgpt, extra)
      end
      record_probe_details(nodes, names, ai_names, results, reputation)
      selected = names.to_h { |name| [name, true] }
      [nodes.select { |node| selected[node['name']] }, ai_names, reputation]
    end
  end
end
