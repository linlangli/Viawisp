# frozen_string_literal: true

module WorkspaceMenu
  def inspect_nodes(details)
    return puts('尚无检测结果，请先预演。') if details.empty?
    loop do
      filter = menu("节点详情 · 共 #{details.size} 个\n普通可用节点通过 204 检测；Ai 还要求日本出口和 ChatGPT 可达。",
                    ['全部节点', '普通可用节点', '普通检测未通过', '已入选 Ai', '按订阅名或节点名搜索'])
      return unless filter
      rows = case filter
             when 1 then details.select { |d| d['passed'] }
             when 2 then details.reject { |d| d['passed'] }
             when 3 then details.select { |d| d['ai'] }
             when 4
               key = ask('输入订阅名或节点名的一部分').downcase
               details.select { |d| d['name'].downcase.include?(key) }
             else details
             end
      if rows.empty?
        puts '没有符合条件的节点。'
        pause
        next
      end
      i = menu('选择要查看的节点', rows.map { |d| d['name'] }) { '查看此节点的连通性、延迟与 Ai 入选原因。' }
      next unless i
      d = rows[i]
      reason = if d['ai_score'] then "#{d['ai_status']} · Ai 推荐分 #{d['ai_score']}"
               elsif d['ai'] then '已入选'
               elsif d['hits'].nil? then '未进行 ChatGPT 探测（普通检测未通过、未启用 Ai 候选或名称不匹配）'
               elsif d['hits'].zero? then 'ChatGPT 探测均失败'
               else '出口未确认为 JP'
               end
      labels = {true => '是', false => '否'}
      # Older history only recorded the inverse proxycheck score.
      pc = d.fetch('proxycheck_risk') { 100 - d['purity'] if d['purity'] }
      puts d['name'], "普通连通性：#{d['passed'] ? '通过' : '未通过'}",
           "ChatGPT：#{d['hits'].nil? ? '未探测' : "#{d['hits']}/#{AI_TEST_ATTEMPTS} 次成功"}",
           "探测延迟中位数：#{d['delay'] ? "#{d['delay']} ms" : '无数据'}",
           "出口国家：#{d['country'] || '未知'} · IP 纯净度：#{d['purity'] || '未知'}",
           "IPPure 风险：#{d['ippure_risk'] || '未知'} · proxycheck 风险：#{pc || '未知'}",
           "住宅 IP：#{labels.fetch(d['residential'], '未知')} · 广播 IP：#{labels.fetch(d['broadcast'], '未知')}",
           "Ai 结果：#{reason}"
      pause
    end
  end

  def query_domain
    domain = normalize_proxy_domain(ask('要查询的域名，例如 chat.example.org'))
    puts '按当前设置，下次生成的配置'
    explain_route(domain, configured_rules)
    if File.file?(TARGET)
      puts '工作目录中已同步的配置'
      explain_route(domain, profile_yaml(File.read(TARGET)).fetch('rules'))
    end
    pause
  end

  def restore_profile
    unless File.file?(BACKUP)
      puts '尚无上一版。首次同步后，再成功加载一份不同的配置，就可以回退。'
      return pause
    end
    digest = Digest::SHA256.file(BACKUP).hexdigest
    return unless menu("回退会替换当前配置并重新加载 ClashX。\n将恢复上一次替换前的配置，订阅及分组设置仍保留。",
                       ['取消', '确认回退并加载']) == 1
    execute_pipeline('restore', {backup_digest: digest})
    now = Time.now.strftime('%F %T')
    record({'action' => '回退配置', 'status' => '成功', 'time' => now, 'loaded' => true})
    pause
  end

  def group_menu
    initial = custom_groups
    i = menu("管理全部策略组\n分组决定用哪条线路；绑定域名决定哪些网站使用它。\n例如「我的 AI」可用日本 Ai 候选，专门处理你指定的网站。", section_items(:groups, initial)) { |idx| '打开此组，可修改策略、成员和域名或删除分组。' if idx.positive? }
    return unless i
    old = initial[i - 1] if i.positive?
    if old
      action = menu("#{old['name']} · #{old['domains'].join('、')}", ['编辑策略、节点来源和域名', '删除分组', '重命名', '编辑引用成员及顺序', '接管默认规则', '编辑组内健康检查'])
      return unless action
      case action
      when 1
        return unless menu("删除「#{old['name']}」及绑定域名？其他组对它的引用会移除，尚未转交的默认规则将拒绝连接。", ['保留', '确认删除']) == 1
        updated = (initial - [old]).map { |g| g.merge('include' => Array(g['include']) - [old['name']]) }
        return save_group_change(initial, updated)
      when 2
        name = ask('新的组名')
        updated = initial.map do |g|
          g.merge('name' => g == old ? name : g['name'], 'include' => Array(g['include']).map { |ref| ref == old['name'] ? name : ref })
        end
        return save_group_change(initial, updated)
      when 3
        refs = []
        loop do
          available = (%w[DIRECT REJECT] + (initial - [old]).map { |g| g['name'] }) - refs
          idx = menu("按顺序选择引用成员，排在动态节点之前。原成员：#{Array(old['include']).join('、')}；本次：#{refs.join('、')}", ['完成选择'] + available)
          return unless idx
          break if idx.zero?
          refs << available[idx - 1]
        end
        return save_group_change(initial, initial.map { |g| g == old ? g.merge('include' => refs) : g })
      when 5
        if old['type'] == 'select'
          puts '手动选择组不执行组内健康检查。'
          return pause
        end
        choice = menu('组内健康检查（不改变订阅节点的入选检测）', ['自定义', '恢复默认'])
        return unless choice
        spec = old.dup
        if choice.zero?
          fallback = old['source'] == 'ai'
          current = {'url' => fallback ? AI_TEST_URL : TEST_URL, 'interval' => 300,
                     'timeout' => TIMEOUT, 'expected-status' => fallback ? 200 : 204}.merge(old.fetch('check', {}))
          labels = {'url' => '探测 URL', 'interval' => '间隔（秒）', 'timeout' => '超时（毫秒）', 'expected-status' => '期望 HTTP 状态码'}
          if old['type'] == 'url-test'
            current['tolerance'] ||= 0
            labels['tolerance'] = '切换容差（毫秒）'
          end
          spec['check'] = labels.to_h do |k, label|
            print "#{label}（回车保留 #{current[k]}）："
            value = read_line
            [k, value.empty? ? current[k] : (k == 'url' ? value : Integer(value, 10))]
          end
        else
          spec.delete('check')
        end
        return save_group_change(initial, initial.map { |g| g == old ? spec : g })
      when 4
        role_idx = menu('选择交给此组的默认规则', ['海外及额外代理域名', '通用 Ai 规则集', '最终匹配 MATCH', 'YouTube 规则集'])
        return unless role_idx
        role = %w[proxy ai final youtube].fetch(role_idx)
        updated = initial.map do |g|
          roles = Array(g['roles']) - [role]
          roles << role if g == old
          g.merge('roles' => roles)
        end
        return save_group_change(initial, updated)
      end
    end
    name = old ? old['name'] : ask('第 1 步 · 给分组起名，例如「我的 AI」')
    strategies = PilotProfile::STRATEGIES
    type = menu("第 2 步 · 为「#{name}」选择策略", strategies.values, old ? strategies.keys.index(old['type']) : 0)
    return unless type
    sources = %w[all ai keyword selected none auto]
    choice = menu('第 3 步 · 哪些节点可以加入？', ['所有普通可用节点', '已通过 ChatGPT 检测的日本 Ai 节点', '名称包含指定关键字的可用节点', '从最近一次检测中指定成员和顺序', '仅使用引用成员', '普通节点按可用性与速度优选'], old ? sources.index(old['source']) : 0)
    return unless choice
    spec = (old || {}).merge('name' => name, 'type' => strategies.keys[type], 'source' => sources[choice])
    if spec['type'] != 'url-test' && spec['check']
      spec['check'] = spec['check'].reject { |k, _| k == 'tolerance' }
    end
    if choice == 2
      spec['keyword'] = ask('输入关键字，例如 东京')
    elsif choice == 3
      candidates = Array(history.dig('detection', 'details')).select { |d| d['passed'] }.map { |d| d['name'] }
      raise '请先完成一次预演，再回来挑选成员。' if candidates.empty?
      members = []
      loop do
        available = candidates - members
        idx = menu("依次选择成员（已选 #{members.size} 个）", ['完成选择'] + available) { |i| '将此节点追加到当前成员列表末尾。' if i.positive? }
        return unless idx
        break if idx.zero?
        members << available[idx - 1]
      end
      spec['members'] = members
    end
    puts "原域名：#{old['domains'].join('、')}" if old
    print '第 4 步 · 输入要交给这个组的域名（多个用空格或逗号分隔，回车保留，输入 - 清空）：'
    input = read_line
    spec['domains'] = (input == '-' ? '' : input).split(/[\s,，]+/).reject(&:empty?).map { |v| normalize_proxy_domain(v) }.uniq
    spec['domains'] = Array(old && old['domains']) if input.empty?
    spec['domains'] = [] if input == '-'
    updated = initial.dup
    old ? updated[i - 1] = spec : updated << spec
    validate_groups(updated)
    spec['domains'].each { |d| show_rule_conflicts(d, initial - [old]) }
    puts "策略：#{strategies[spec['type']]}\n成员范围：#{['普通可用节点','日本 Ai 候选',spec['keyword'],Array(spec['members']).join('、'),'仅引用成员'][choice]}"
    return unless menu("#{spec['domains'].join('、')}（含子域名） → #{name}\n保存后可先预演，正式同步后生效。", ['保存分组', '取消']) == 0
    save_group_change(initial, updated)
  end

  def save_group_change(initial, updated)
    validate_groups(updated)
    FileUtils.mkdir_p(profile_state, mode: 0700)
    File.open(File.join(profile_state, 'sync.lock'), File::RDWR | File::CREAT, 0600) do |lock|
      raise '另一个任务正在运行' unless lock.flock(File::LOCK_EX | File::LOCK_NB)
      raise '分组已在其他窗口修改，请重新打开。' unless custom_groups == initial
      write_private(group_path, JSON.pretty_generate(updated))
    end
    puts '分组设置已保存。下一步：返回首页，选择「预演并检查配置」。'
    pause
  end
end
