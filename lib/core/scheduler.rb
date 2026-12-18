# frozen_string_literal: true

# One scheduler per probe kernel. Only identical requests in the same round
# share results. Retries/supplementary samples must have distinct slots.
class ProbeScheduler
  def initialize(registry, origin:, workers: 12, usage: nil)
    raise ArgumentError unless workers.positive?
    @registry, @origin, @workers = registry, origin, workers
    @usage = usage
    @slots, @guard = {}, Mutex.new
  end

  def collect(id, slot: :default, **args)
    key = [id, slot, args]
    lock, cached = @guard.synchronize { @slots[key] ||= [Mutex.new, []] }
    lock.synchronize do
      return cached.first unless cached.empty?
      result = @registry.call(id, origin: @origin, usage: @usage, **args)
      cached << result
      result
    end
  end

  # Demand is keyed by metric. Only providers with an explicit node-probe
  # adapter may run here. Never dispatch a device-only test from a policy.
  def supplement(demand, port)
    @registry.catalog.each do |entry|
      next unless entry[:on_demand] && entry[:origins].include?(@origin)
      names = (entry[:provides] & demand.keys).flat_map { |key| demand.fetch(key) }.uniq
      next if names.empty?
      id = entry.fetch(:id)
      args = @registry.fetch(id).on_demand.call
      lock = Mutex.new
      each(names) do |name, _|
        data = collect(id, port: port, name: name, **args)
        lock.synchronize { yield name, id.to_s, data }
      end
    end
  end

  def each(items, budget: nil)
    deadline = clock + budget if budget
    queue = Queue.new
    items.each { |item| queue << item }
    threads = Array.new([items.size, @workers].min) do
      Thread.new do
        loop do
          break if deadline && clock >= deadline
          begin
            item = queue.pop(true)
          rescue ThreadError
            break
          end
          yield item, deadline
        end
      end
    end
    threads.each(&:value)
  ensure
    threads&.each { |thread| thread.join rescue nil }
  end

  def clock
    Process.clock_gettime(Process::CLOCK_MONOTONIC)
  end
end
