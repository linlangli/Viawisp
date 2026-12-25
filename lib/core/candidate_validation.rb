# frozen_string_literal: true

# Only server publication may narrow the candidate set. The validator runs
# Mihomo -t, never a live proxy or a speed test. No kernel text leaves it.
class CandidateValidation
  MAX_ISOLATED = 128
  MAX_CHECKS = 512
  BUDGET_SECONDS = 20

  class Rejected < RuntimeError
    attr_reader :code

    def initialize(code = 'kernel_config')
      @code = code
      super('候选配置未通过 Mihomo 校验，未启动测速')
    end
  end

  def self.verify(config, isolate: false, reasons: {}, &validator)
    output, exit_code = validator.call(config)
    return [config, []] if exit_code == 0
    raise Rejected unless isolate

    check_rejection(output, exit_code)
    new(config, validator, reasons).isolate
  end

  # A normal configuration rejection is different from a process crash,
  # timeout, I/O error or inability to start the kernel.
  def self.check_rejection(output, exit_code)
    data = output.b
    unless exit_code == 1 && data.match?(/^configuration file [^\r\n]+ test failed\r?$/)
      raise Rejected.new('kernel_check_failed')
    end
    line = data.each_line.find { |s| s.match?(/\A(?:time="[^"]+" )?level=error /) }
    if !line || line.match?(/timeout|timed out|permission denied|too many open files|out of memory|connection refused|no space left|no such file|network is unreachable/i)
      raise Rejected.new('kernel_check_failed')
    end
    # Compare only in memory, without timestamps. Never raise the raw message.
    line.sub(/\Atime="[^"]+" /, '')
  end

  def initialize(config, validator, reasons)
    @config, @validator = config, validator
    @reasons = reasons
    @nodes, @listeners = config.fetch('proxies'), config.fetch('listeners')
    @deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + BUDGET_SECONDS
    @checks = 0
    @excluded = {}
  end

  def isolate
    raise Rejected unless @nodes.size == @listeners.size &&
                          @nodes.each_index.all? { |i| @nodes[i]['name'] == @listeners[i]['proxy'] }

    # Splitting must never manufacture a missing dependency. Nodes relying
    # on another candidate stay in the final batch, never in a solo trial.
    names = @nodes.to_h { |node| [node.fetch('name'), true] }
    raise Rejected.new('kernel_name_conflict') if names.length != @nodes.length
    dependencies = @nodes.map { |node| node['dialer-proxy'] }.compact
    if dependencies.any? { |key| !names.key?(key) && !%w[DIRECT REJECT].include?(key) }
      raise Rejected.new('kernel_dependency')
    end
    independent = @nodes.each_index.reject { |i| names.key?(@nodes[i]['dialer-proxy']) }
    inspect_batch(independent) unless independent.empty?
    raise Rejected.new('kernel_all_invalid') if @excluded.size == @nodes.size
    raise Rejected.new('kernel_conflict') if @excluded.empty?

    keep = @nodes.each_index.reject { |i| @excluded.key?(i) }
    final = @config.merge('proxies' => @nodes.values_at(*keep), 'listeners' => @listeners.values_at(*keep))
    # The last file validated must be the complete config the core will use.
    raise Rejected.new('kernel_conflict') if check(final)
    [final, @excluded.values]
  end

  private

  def check(config)
    @checks += 1
    if @checks > MAX_CHECKS || Process.clock_gettime(Process::CLOCK_MONOTONIC) >= @deadline
      raise Rejected.new('kernel_isolation_limit')
    end
    output, exit_code = @validator.call(config)
    return nil if exit_code == 0
    self.class.check_rejection(output, exit_code)
  end

  def inspect_batch(indices)
    sample = @config.merge('proxies' => @nodes.values_at(*indices), 'listeners' => [])
    cause = check(sample)
    return unless cause
    if indices.size > 1
      left, right = indices.each_slice((indices.size + 1) / 2).to_a
      inspect_batch(left)
      inspect_batch(right)
      return
    end

    # The same node alone must fail twice with the same reason. A known
    # good proxy with its exact name must pass in the very same environment.
    node = sample['proxies'].first
    control = sample.merge('proxies' => [{'name' => node.fetch('name'), 'type' => 'direct'}])
    raise Rejected.new('kernel_unconfirmed') if check(control) || check(sample) != cause
    raise Rejected.new('kernel_isolation_limit') if @excluded.size >= MAX_ISOLATED
    @excluded[indices.first] = node
    # Advisory only. Unknown wording must never decide eligibility.
    @reasons[node.fetch('name')] = case cause
                                   when /unsupport(ed)? (proxy )?(type|protocol)/i then 'kernel_protocol'
                                   when /unset fields|missing (field|parameter)|invalid (port|parameter)|must (be|provide)/i then 'kernel_parameter'
                                   else 'kernel_config'
                                   end
  end
end
