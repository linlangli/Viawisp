# frozen_string_literal: true

require_relative 'selection'
require_relative '../probe_output'

module ProbePipeline
  private

  def initial_probes(port, nodes, groups)
    queue = Queue.new
    nodes.each { |node| queue << node }
    samples = nodes.to_h { |node| [node.fetch('name'), []] }
    chatgpt = {}
    completed = 0
    progress = Mutex.new
    capabilities # Initialize before worker threads share the registry.
    Array.new([nodes.length, 12].min) do
      Thread.new do
        loop do
          begin
            node = queue.pop(true)
          rescue ThreadError
            break
          end
          name = node.fetch('name')
          probe = collect_capability(:network, port: port, name: name, attempts: 2, early_stop: true)
          progress.synchronize do
            samples[name] = probe.fetch('samples_ms')
            completed += 1
            show_probe_progress(completed, nodes.length) if @menu_run
          end
          next unless probe['successes'].positive? && NodeSelection.ai_candidate?(node, @policy, groups)
          result = collect_capability(:chatgpt, port: port, name: name, attempts: AI_TEST_ATTEMPTS)
          progress.synchronize { chatgpt[name] = result }
        end
      end
    end.each(&:value)
    puts if @menu_run
    [samples, chatgpt]
  end

  # Extra samples are collected after eligibility and AI ranking are final.
  def collect_measurements(port, samples, reputation, chatgpt)
    queue = Queue.new
    samples.each_key { |name| queue << name }
    deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + 90
    secondary = {}
    lock = Mutex.new
    Array.new([samples.size, 12].min) do
      Thread.new do
        loop do
          begin
            name = queue.pop(true)
          rescue ThreadError
            break
          end
          values = samples.fetch(name)
          while values.size < 3 && Process.clock_gettime(Process::CLOCK_MONOTONIC) < deadline
            values.concat(collect_capability(:network, port: port, name: name, attempts: 1).fetch('samples_ms'))
          end
          break if Process.clock_gettime(Process::CLOCK_MONOTONIC) >= deadline
          delay = collect_capability(:secondary, port: port, name: name)
          lock.synchronize { secondary[name] = delay }
        end
      end
    end.each(&:value)
    @observations['nodes'] = samples.map do |name, values|
      network = Measurements.network(values)
      network['secondary_ms'] = secondary[name] if secondary.key?(name)
      @node_metadata.fetch(name).merge('name' => name, 'reachable' => values.first(2).compact.any?,
                                       'network' => network, 'reputation' => reputation[name],
                                       'chatgpt' => chatgpt[name])
    end
  end

  def healthy_nodes(nodes)
    return [[], [], {}] if nodes.empty?
    groups = custom_groups
    with_probe_kernel(nodes) do |port, listeners|
      samples, chatgpt = initial_probes(port, nodes, groups)
      api(port, :get, '/version')
      reachable = samples.transform_values { |values| values.compact.any? }
      targets = listeners.select { |listener| reachable[listener['proxy']] }
      reputation = collect_capability(:exit, listeners: targets)
      metrics = samples.keys.to_h do |name|
        row = {'network' => Measurements.network(samples.fetch(name)), 'reachable' => reachable[name], 'reputation' => reputation[name], 'chatgpt' => chatgpt[name],
               'node_id' => @node_metadata.dig(name, 'node_id')}
        [name, MetricSet.from(row, origin: @policy ? :server : :device)]
      end
      results = NodeSelection.ai_rows(metrics)
      show_ai_probes(results, reputation)
      names, results, ranked = NodeSelection.select(metrics, results, reputation, @policy)
      ranked.each do |row|
        reputation.fetch(row[:name]).merge!(ai_score: format('%.2f', row[:score]), ai_status: row[:status])
      end
      show_ai_rank(results, reputation, ranked, (@policy || {}).fetch('ranking', {}))
      ai_names = ranked.map { |row| row[:name] }
      if @observations && (@policy || groups.any? { |g| g['source'] == 'auto' })
        collect_measurements(port, samples, reputation, chatgpt)
      end
      record_probe_details(nodes, names, ai_names, results, reputation)
      selected = names.to_h { |name| [name, true] }
      [nodes.select { |node| selected[node['name']] }, ai_names, reputation]
    end
  end
end
