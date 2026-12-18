# frozen_string_literal: true

module ProbeOutput
  private

  def show_exits(exits, addresses, reputation)
    puts "节点出口检测：#{exits.size} 个节点，#{addresses.size} 个不同出口 IP"
    rows = []
    exits.each do |name, ip, _|
      info = reputation.fetch(name)
      detection = info[:flags]
      fields = %w[proxy vpn tor anonymous]
      flags = fields.map { |field| {true => '是', false => '否'}.fetch(detection[field], '未知') }
      a, b, purity = info.values_at(:ippure_risk, :proxycheck_risk, :purity).map { |v| v || '未知' }
      if @menu_run
        rows << [name, ip || '未获取', a, b, purity, *flags]
      else
        details = fields.zip(flags).map { |field, value| "#{field}=#{value}" }
        puts "出口 #{name}：#{ip || '未获取'}，IPPure 风险 #{a}，proxycheck 风险 #{b}，纯净度 #{purity}，#{details.join('，')}"
      end
    end
    TerminalTable.print_rows('出口信誉', %w[节点 出口IP IPPure风险 PC风险 纯净度 代理 VPN Tor 匿名], rows) if @menu_run
  end

  def show_ai_rank(results, reputation, ranked, policy)
    results.each do |name, hits, _|
      country = reputation.fetch(name, {})[:country] || '未知'
      puts "Ai 跳过 #{name}，出口地区 #{country}" if hits.positive? && !policy.fetch('countries', ['JP']).include?(country)
    end
    return [] if ranked.empty?

    weights = policy.fetch('weights', {})
    puts "Ai 排名 · IP 纯净度 #{weights.fetch('purity', 60)}% · 连通性 #{weights.fetch('connectivity', 30)}% · 延迟 #{weights.fetch('latency', 10)}%"
    puts "优先条件：#{AI_TEST_ATTEMPTS} 次全通过、纯净度 ≥ #{policy['min_purity'] || AiRanking::MIN_PURITY}、延迟 ≤ #{policy['max_delay'] || AiRanking::MAX_DELAY} ms。无达标节点时按推荐分降级选择。"
    rows = ranked.map do |row|
      name = row[:name]
      score = format('%.2f', row[:score])
      [name, row[:purity] || '未知', "#{row[:hits]}/#{AI_TEST_ATTEMPTS}", row[:delay], score, row[:status]]
    end
    if @menu_run
      TerminalTable.print_rows('Ai 节点优先顺序', %w[节点 IP纯净度 连通性 延迟(ms) Ai推荐分 状态], rows)
    else
      rows.each do |name, purity, hits, delay, score, status|
        puts "#{name}  IP纯净度 #{purity}  连通性 #{hits}  延迟 #{delay} ms  Ai推荐分 #{score}  #{status}"
      end
    end
  end

  def show_ai_probes(results, reputation)
    if @menu_run
      rows = results.map { |name, successes, median| [name, "#{successes}/#{AI_TEST_ATTEMPTS}", median || '—'] }
      hits = results.select { |_, count, _| count.positive? }
      japan = hits.count { |name, _, _| reputation.fetch(name, {})[:country] == 'JP' }
      puts "候选 #{results.size} · ChatGPT 探测成功 #{hits.size} · 成功且确认为 JP #{japan}"
      TerminalTable.print_rows('Ai 检测', %w[节点 成功次数 延迟中位数(ms)], rows)
    else
      results.each do |name, successes, median|
        timing = median ? "，延迟中位数 #{median} ms" : ''
        puts "Ai 检测 #{name}：#{successes}/#{AI_TEST_ATTEMPTS} 成功#{timing}"
      end
    end
  end

  def show_probe_progress(completed, total)
    print "\r普通检测 #{completed} / #{total}"
    STDOUT.flush
  end

  def record_probe_details(nodes, names, ai_names, results, reputation)
    if (run = @menu_run || @cli_run)
      probes = results.map { |name, successes, median| [name, [successes, median]] }.to_h
      run['details'] = nodes.map do |node|
        name = node.fetch('name')
        hits, delay = probes[name]
        info = reputation.fetch(name, {})
        {'name' => name, 'passed' => names.include?(name), 'ai' => ai_names.include?(name),
         'hits' => hits, 'delay' => delay}.merge(info.transform_keys(&:to_s))
      end
    end
  end
end
