# frozen_string_literal: true

# Account for existing decisions without reimplementing selection or probing.
# A missing counter means the corresponding stage was never completed.
module SourceReport
  def reject_admission(code)
    build_stage(code, @policy.fetch('admission_index'))
    raise '新增来源未通过预检'
  end

  def admission_source
    index = @policy['admission_index']
    @cli_run.fetch('sources').fetch(index - 1) if index
  end

  def report_candidates(unique)
    counts = Hash.new(0)
    unique.each { |_, source, _| counts[source] += 1 }
    @cli_run.fetch('sources').each do |row|
      next if row['state'] == 'missing'
      row['unique'] = counts[row.fetch('name')]
      row['duplicates'] = row['candidates'] - row['excluded'] - row['unique']
    end
    row = admission_source
    return unless row
    reject_admission(row.fetch('fetch_error', 'source_unavailable')) if row['state'] == 'missing'
    reject_admission('source_cached') if row['state'] == 'cache'
    reject_admission('source_empty') if row['candidates'].zero?
    reject_admission(row['duplicates'].positive? ? 'source_duplicate' : 'source_filtered') if row['unique'].zero?
  end

  def report_isolation(reasons)
    counters = Hash.new { |h, k| h[k] = Hash.new(0) }
    reasons.each { |name, code| counters[@node_metadata.fetch(name).fetch('source')][code] += 1 }
    @cli_run.fetch('sources').each do |row|
      next if row['state'] == 'missing'
      issues = counters[row['name']]
      row['isolated'] = issues.values.sum
      row['isolation_reasons'] = issues unless issues.empty?
    end
  end

  def report_probes(metrics, selected)
    rows = @cli_run.fetch('sources').to_h { |row| [row.fetch('name'), row] }
    rows.each_value do |row|
      row.merge!('tested' => 0, 'unreachable' => 0, 'filtered' => 0) unless row['state'] == 'missing'
    end
    accepted = selected.to_h { |name| [name, true] }
    metrics.each do |name, sample|
      row = rows.fetch(@node_metadata.fetch(name).fetch('source'))
      row['tested'] += 1
      next if accepted[name]
      row[sample['network.available'] ? 'filtered' : 'unreachable'] += 1
    end
  end
end
