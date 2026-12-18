# frozen_string_literal: true

# Rules only see measured values, never proxy credentials or executable code.
class GroupStrategy
  attr_reader :metrics

  def initialize(spec, catalog)
    @filters = spec.fetch('filters', [])
    @tiers = spec.fetch('tiers', [])
    @score = spec.fetch('score', [])
    @select = spec.fetch('select', {})
    @distinct = @select['distinct_by']
    @metrics = []
    fields = {}
    catalog.each { |entry| fields.merge!(entry[:types]) if entry[:origins].include?(:server) }
    (@filters + @tiers.flatten + @score).each do |rule|
      metric = rule.fetch('metric')
      @metrics << metric
      type = fields.fetch(metric) { raise '指标不可用于服务端策略' }
      if rule.key?('weight')
        raise '评分需要数值指标和有效区间' unless type == :number && rule.fetch('max') > rule.fetch('min')
      else
        ops = rule.keys - ['metric']
        raise '每条条件必须有一个比较操作' unless ops.size == 1
        op = ops.first
        value = rule.fetch(op)
        case type
        when :boolean
          raise '布尔值只能判断相等' unless op == 'eq' && [true, false].include?(value)
        when :string
          raise '文本只能判断相等' unless op == 'eq' && value.is_a?(String)
        else
          raise '数值条件类型错误' unless value.is_a?(Numeric)
        end
      end
    end
    @metrics << @distinct if @distinct
    @metrics.uniq!
    raise '指标不可用于服务端策略' unless (@metrics - fields.keys).empty?
    raise '评分权重之和应为 100' unless @score.empty? || @score.sum { |term| term['weight'] } == 100
  end

  def apply(names, facts)
    rows = []
    names.each_with_index do |name, position|
      data = facts.fetch(name)
      next unless matches?(data, @filters)
      tier = @tiers.index { |conditions| matches?(data, conditions) } || @tiers.length
      points = score(data)
      next unless points
      distinct = data[@distinct] if @distinct
      next if @distinct && distinct.nil?
      rows << [tier, -points, position, name, distinct]
    end
    rows.sort_by! { |row| row.first(3) }
    rows.uniq! { |row| row.last } if @distinct
    rows.first(@select.fetch('limit', rows.size)).map { |row| row[3] }
  end

  private

  def matches?(data, filters)
    filters.all? do |rule|
      point = data.point(rule['metric'])
      next false unless point.status == :ok
      value = point.value
      case
      when rule.key?('eq') then value == rule['eq']
      when rule.key?('gte') then value >= rule['gte']
      when rule.key?('lte') then value <= rule['lte']
      when rule.key?('gt') then value > rule['gt']
      when rule.key?('lt') then value < rule['lt']
      else false
      end
    end
  end

  def score(data)
    @score.sum do |term|
      value = data[term['metric']]
      if value.nil?
        return nil if term.fetch('missing', 'exclude') == 'exclude'
        next 0.0
      end
      low, high = term.values_at('min', 'max')
      ratio = (value.clamp(low, high) - low).to_f / (high - low)
      term['weight'] * (term['prefer'] == 'lower' ? 1 - ratio : ratio)
    end
  end
end
