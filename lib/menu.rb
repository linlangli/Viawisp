# frozen_string_literal: true

require_relative 'terminal_table'
require_relative 'workspace_menu'
require_relative 'navigation'
require_relative 'subscription_address_menu'

class PilotMenu
  include WorkspaceMenu
  include PilotSubscriptionAddressMenu
  include PilotNavigation
  SETTINGS = File.join(PilotClientAuth.default_state, 'menu-settings.json')
  LABELS = {sync: '立即同步到 Mihomo 应用', preview: '预演并检查配置', build: '导出配置文件',
            subs: '管理订阅', domains: '管理域名分流', history: '查看最近结果与缓存',
            settings: '设置与诊断', groups: '管理策略组', addresses: '订阅地址管理', profiles: '管理配置', add: '添加第一个订阅'}.freeze

  def self.settings
    return {} unless File.file?(SETTINGS)
    JSON.parse(File.read(SETTINGS), symbolize_names: true).select { |k, v| [:core, :state, :home].include?(k) && v.is_a?(String) }
  rescue JSON::ParserError
    warn '菜单设置无法读取，使用默认路径'
    {}
  end

  def run
    @rich = ENV.fetch('TERM', '') != 'dumb' && STDOUT.winsize.last >= 44
    loop do
      begin
        catch(:back) { home }
      rescue Interrupt
        puts "\n已取消，返回首页。"
      rescue StandardError => e
        puts "操作失败：#{message(e)}"
        pause
      end
    end
  rescue EOFError
    nil
  end

  def message(error)
    return error.message if error.instance_of?(RuntimeError)
    return '数据文件格式异常，请检查当前数据目录。' if error.is_a?(JSON::ParserError)
    return '无法连接，请检查控制器端口和服务状态。' if error.is_a?(Errno::ECONNREFUSED)
    "操作未完成（#{error.class}）"
  end

  def home
    items = subscriptions
    recent = history
    actions = LABELS.keys - [:add]
    actions.unshift(:add) if items.empty?
    default = items.any? && !recent['sync'] ? actions.index(:preview) : 0
    heading = "Viawisp\n\n配置 #{saved_profiles.fetch(profile_id)}   订阅 #{items.size} 个   最近成功同步：#{recent['sync'] || '尚未同步'}"
    last = recent['last']
    if last && last.key?('passed')
      heading += "\n最近检测 #{last['time']}   可用 #{last['passed']} / #{last['candidates']}   日本 Ai 候选 #{last['ai']}"
    end
    @sections = actions
    @section_previews = {}
    @home_status = heading.lines.drop(1).map(&:strip).reject(&:empty?).join('   ')
    @expand_direct = false
    choice = menu(heading, actions.map { |a| LABELS[a] }, actions.index(@home_action) || default, home: true)
    exit unless choice
    @home_action = actions[choice]
    if @expand_direct && DIRECT_ITEMS.key?(@home_action)
      return unless menu(LABELS.fetch(@home_action), section_items(@home_action))
    end
    case @home_action
    when :add then add_subscription
    when :subs then subscription_menu
    when :domains then domain_menu
    when :history then show_history
    when :settings then settings_menu
    when :groups then group_menu
    when :profiles then manage_saved_profiles
    when :sync
      id = choose_profile('选择要立即同步到 Mihomo 应用 的配置')
      return unless id
      client = choose_sync_client
      return unless client
      puts "同步目标：#{client.fetch(:name)}"
      with_sync_client(client[:source] && client) { with_profile(id) { pipeline_menu(:sync) } }
    when :addresses then subscription_address_menu
    else pipeline_menu(actions[choice])
    end
  end

  def menu(title, labels, selected = 0, home: false, &item_help)
    help_for = ->(i) { !home && ((item_help && item_help.call(i)) || ITEM_HELP[labels[i]]) }
    if @rich
      STDIN.raw do
        loop do
          help = help_for.call(selected)
          help_lines = help ? TerminalTable.wrap(help, [STDOUT.winsize.last - 1, 2].max) : []
          if split_screen?
            draw_navigation(title, labels, selected, home, help_lines)
          else
            lines = [STDOUT.winsize.first - title.lines.size - help_lines.size - 4, 1].max
            first = [selected - lines + 1, 0].max
            print "\e[2J\e[H", title.gsub("\n", "\r\n"), "\r\n\r\n"
            labels[first, lines].each_with_index do |label, offset|
              i = first + offset
              print(i == selected ? "\e[1;36m ❯ " : '   ', "#{i + 1}. #{label}", "\e[0m\r\n")
            end
            help_lines.each { |line| print line, "\r\n" }
            print "\r\n↑↓ 选择   Enter 确定   ", home ? 'q 退出' : 'Esc 返回'
          end
          STDOUT.flush
          key = STDIN.getc
          case key
          when "\r", "\n" then return selected
          when "\u0003", "\u0004", 'q' then return nil
          when "\e"
            return nil unless IO.select([STDIN], nil, nil, 0.08)
            next unless ['[', 'O'].include?(STDIN.getc)
            case STDIN.getc
            when 'C'
              if home && split_screen?
                @expand_direct = true
                return selected
              end
            when 'D' then throw :back if !home && split_screen?
            when 'A' then selected = (selected - 1) % labels.size
            when 'B' then selected = (selected + 1) % labels.size
            end
          when /[1-9]/ then return key.to_i - 1 if key.to_i <= labels.size
          end
        end
      end
    else
      puts "\n#{title}"
      labels.each_with_index do |label, i|
        puts "#{i + 1}. #{label}"
        explanation = help_for.call(i)
        puts "   #{explanation}" if explanation
      end
      loop do
        print "输入编号（回车选 #{selected + 1}，0 #{home ? '退出' : '返回'}）："
        line = read_line
        return selected if line.empty?
        return nil if %w[0 q].include?(line)
        return line.to_i - 1 if line.match?(/\A\d+\z/) && line.to_i.between?(1, labels.size)
      end
    end
  ensure
    puts
  end

  def read_line(secret = false)
    value = secret ? STDIN.noecho(&:gets) : STDIN.gets
    exit unless value
    value.strip
  ensure
    puts if secret
  end

  def ask(prompt, secret: false)
    print "#{prompt}（留空返回）："
    STDOUT.flush
    value = read_line(secret)
    throw :back if value.empty?
    value
  end

  def pause
    print '按回车继续…'
    read_line
  end

  def add_subscription
    loop do
      name = ask('订阅名称')
      if subscriptions.any? { |s| s['name'] == name }
        puts '名称已存在，请换一个名称。'
      elsif name.match?(/[[:cntrl:]]/)
        puts '名称不能包含控制字符。'
      else
        save_subscription('add', name)
        return
      end
    end
  end

  def save_subscription(action, name)
    loop do
      url = ask('粘贴 HTTP(S) 订阅地址，输入时隐藏', secret: true)
      uri = URI.parse(url) rescue nil
      if uri.is_a?(URI::HTTP) && !uri.host.to_s.empty?
        manage_subscriptions([action, name], url)
        puts "来源 #{uri.host} · 下次构建或同步时生效"
        pause
        return
      end
      puts '地址格式有误，请重新粘贴。'
    end
  end

  def subscription_menu
    names = subscriptions.map { |s| s.fetch('name') }
    i = menu('订阅管理', section_items(:subs, names)) { |idx| '打开此订阅，可修改地址或删除来源。' if idx.positive? }
    return unless i
    return add_subscription if i.zero?
    name = names[i - 1]
    case menu(name, ['修改订阅地址', '删除订阅'])
    when 0 then save_subscription('edit', name)
    when 1
      manage_subscriptions(['remove', name]) if menu("删除订阅「#{name}」？", ['保留', '确认删除']) == 1
    end
  end

  def domain_menu
    entries = proxy_domains
    i = menu("代理域名 · 下次同步后生效\n额外代理域名及其子域名交给 #{rule_target(custom_groups, 'proxy')}。", section_items(:domains, entries)) { |idx| '查看并确认是否移除此域名的代理规则。' if idx >= 3 }
    return unless i
    return query_domain if i == 1
    return override_menu if i == 2
    domain = i.zero? ? normalize_proxy_domain(ask('输入完整域名，例如 example.org')) : entries[i - 3]
    if i.zero? && show_rule_conflicts(domain, custom_groups)
      return unless menu('仍要保存代理域名？', ['取消', '确认保存']) == 1
    end
    return if i.positive? && menu("删除代理域名 #{domain}？", ['保留', '确认删除']) != 1
    FileUtils.mkdir_p(profile_state, mode: 0700)
    File.open(File.join(profile_state, 'sync.lock'), File::RDWR | File::CREAT, 0600) do |lock|
      raise '另一个任务正在运行' unless lock.flock(File::LOCK_EX | File::LOCK_NB)
      current = proxy_domains
      updated = i.zero? ? current | [domain] : current - [domain]
      write_private(proxy_domains_path, JSON.pretty_generate(updated))
    end
    puts '代理域名清单已保存。'
    pause
  end

  def show_rule_conflicts(domain, specs, overrides = domain_overrides, keyword = false)
    entries = overrides.map { |r| [r['value'], r['kind'], r['target']] } +
              specs.flat_map { |g| g.fetch('domains').map { |d| [d, 'DOMAIN-SUFFIX', g['name']] } } +
              proxy_domains.map { |d| [d, 'DOMAIN-SUFFIX', '代理'] }
    matches = entries.select do |value, kind, _|
      next true if keyword && value.include?(domain)
      kind == 'DOMAIN-KEYWORD' ? domain.include?(value) : domain == value || domain.end_with?(".#{value}") || value.end_with?(".#{domain}")
    end
    matches.each { |v, _, target| puts "规则有重叠：#{v} → #{target}。直连/拒绝清单优先，同类后缀取更具体的域名。" }
    matches.any?
  end

  def override_menu
    initial = domain_overrides
    i = menu('直连与拒绝规则 · 优先于分组绑定', ['新增规则'] + initial.map { |r| "#{r['kind']} · #{r['value']} → #{r['target']}" })
    return unless i
    current = initial[i - 1] unless i.zero?
    if current
      action = menu(current['value'], ['编辑规则', '删除规则'])
      return unless action
    end
    updated = initial.dup
    if current && action == 1
      return unless menu("删除 #{current['value']}？", ['取消', '确认删除']) == 1
      updated.delete_at(i - 1)
    else
      k = menu('匹配方式', ['域名及其子域名', '域名包含关键字'], current && current['kind'] == 'DOMAIN-KEYWORD' ? 1 : 0)
      return unless k
      value = ask('输入匹配值').downcase
      if k.zero?
        value = normalize_proxy_domain(value)
      else
        raise '关键字限字母、数字、点和连字符' unless value.match?(/\A[a-z0-9.-]+\z/)
      end
      t = menu('匹配后的动作', ['直连 DIRECT', '拒绝 REJECT'], current && current['target'] == 'REJECT' ? 1 : 0)
      return unless t
      rule = {'kind' => %w[DOMAIN-SUFFIX DOMAIN-KEYWORD][k], 'value' => value, 'target' => %w[DIRECT REJECT][t]}
      others = initial - [current]
      raise '已有相同匹配条件，请编辑原规则' if others.any? { |r| r.values_at('kind','value') == rule.values_at('kind','value') }
      show_rule_conflicts(value, custom_groups, others, k == 1)
      return unless menu("#{value} → #{rule['target']}，保存规则？", ['确认保存', '取消']) == 0
      current ? updated[i - 1] = rule : updated << rule
    end
    FileUtils.mkdir_p(profile_state, mode: 0700)
    File.open(File.join(profile_state, 'sync.lock'), File::RDWR | File::CREAT, 0600) do |lock|
      raise '另一个任务正在运行' unless lock.flock(File::LOCK_EX | File::LOCK_NB)
      raise '规则已变化，请重新打开。' unless initial == domain_overrides
      write_private(File.join(profile_state, 'domain-overrides.json'), JSON.pretty_generate(updated))
    end
    puts '规则已保存。'
    pause
  end

  def show_history
    data = history
    if split_screen?
      case menu('最近结果与缓存', section_items(:history))
      when 0 then nil
      when 1 then return inspect_nodes(Array(data.dig('detection', 'details')))
      when 2 then return restore_profile
      else return
      end
    end
    puts "最近成功同步：#{data['sync'] || '暂无'}"
    last = data['last']
    print_source_status(last) if last
    puts(last ? "最近操作：#{last['time']}  #{last['action']} · #{last['status']}" : '暂无运行记录')
    subscriptions.each do |sub|
      path = File.join(profile_state, 'cache', Digest::SHA256.hexdigest(sub.fetch('url')) + '.json')
      cache = File.file?(path) && JSON.parse(File.read(path))
      puts "#{sub['name']}：#{cache ? "#{cache.fetch('nodes').size} 个缓存节点 · #{Time.at(cache.fetch('time')).strftime('%F %R')}" : '尚无缓存'}"
    end
    pause
    return if split_screen?
    case menu('最近结果与缓存', ['返回首页', '查看最近节点详情', '回退到上一份配置'])
    when 1 then inspect_nodes(Array(data.dig('detection', 'details')))
    when 2 then restore_profile
    end
  end

  def pipeline_menu(action)
    @preview = @preview_summary = @preview_digest = nil
    loop do
      options = {dry: action == :preview}
      if action == :build
        print '保存到（回车使用 profile.yaml，输入 0 返回）：'
        path = read_line
        return if path == '0'
        options[:output] = File.expand_path(path.empty? ? 'profile.yaml' : path)
        return if File.exist?(options[:output]) && menu("覆盖 #{options[:output]}？", ['取消', '确认覆盖']) != 1
      end
      @menu_run = {'action' => (action == :apply ? '应用预演' : LABELS.fetch(action))}
      begin
        execute_pipeline({build: 'build', apply: 'apply'}.fetch(action, 'sync'), options)
        @menu_run['status'] = @menu_run['cancelled'] ? '已取消' : '成功'
      rescue Interrupt
        @menu_run['status'] = @menu_run['loaded'] ? '成功' : '已取消'
        puts @menu_run['loaded'] ? '配置已加载。' : '操作已取消。'
      rescue StandardError => e
        @menu_run['status'] = '失败'
        @menu_run['reason'] = safe_run_error(e)
        puts "操作失败：#{message(e)}"
      ensure
        result = @menu_run
        @menu_run = nil
        record(result.merge('time' => Time.now.strftime('%F %T')))
      end
      pause
      if result['status'] == '失败'
        case menu('下一步', ['返回首页', action == :apply ? '重新预演' : '重试本次操作', '导出配置', '设置与诊断', '管理订阅'])
        when 1
          action = :preview if action == :apply
          next
        when 2 then action = :build; next
        when 3 then settings_menu
        when 4 then subscription_menu
        end
      elsif action == :preview && result['status'] == '成功'
        loop do
          choice = menu('预演已通过', ['应用这份预演配置', '查看节点结果', '重新检测并同步', '返回首页'])
          if choice == 1
            inspect_nodes(result.fetch('details'))
          elsif [0, 2].include?(choice)
            action = choice.zero? ? :apply : :sync
            break
          else
            return
          end
        end
        next
      end
      return
    end
  end

  def settings_menu
    labels = section_items(:settings)
    paths = [CORE, ROOT, STATE]
    loop do
      title = "设置与诊断\n内核 #{CORE}\n工作目录 #{ROOT}\n数据目录 #{STATE}\n控制器 127.0.0.1:#{active_port}"
      i = menu(title, labels, @settings_choice || 0)
      return unless i
      @settings_choice = i
      if i.zero?
        puts File.executable?(CORE) ? "内核：#{subscription_user_agent}" : '内核：未找到可执行文件'
        api(active_port, :get, '/version', nil, controller_secret)
        puts "控制器：已连接 127.0.0.1:#{active_port}"
        pause
        next
      end
      settings = self.class.settings
      if i == 4
        next unless menu("#{title}\n恢复以上路径为默认值？", ['保留', '恢复默认']) == 1
        settings.clear
      else
        key = [:core, :home, :state].fetch(i - 1)
        source = settings.key?(key) ? '自定义' : '默认'
        puts "\n#{labels[i]}\n当前路径（#{source}）：#{paths.fetch(i - 1)}"
        input = edit_path
        next unless input
        path = File.expand_path(input)
        if i == 1 && !(File.file?(path) && File.executable?(path))
          puts '请选择可执行的内核文件'
          pause
          next
        elsif i != 1 && File.exist?(path) && !File.directory?(path)
          puts '请选择目录'
          pause
          next
        end
        settings[key] = path
      end
      write_private(SETTINGS, JSON.pretty_generate(settings))
      exec(RbConfig.ruby, File.realpath($PROGRAM_NAME))
    end
  end

  def edit_path
    unless @rich
      print '新路径（留空返回）：'
      value = read_line
      return value unless value.empty?
      return nil
    end
    value = +''
    STDIN.raw do
      print '新路径（Esc 或留空返回）：'
      STDOUT.flush
      loop do
        key = STDIN.getc
        case key
        when "\e", "\u0003", "\u0004" then return nil
        when "\r", "\n" then return value.empty? ? nil : value
        when "\u007f", "\b" then value.chop!
        when /[[:cntrl:]]/ then next
        else value << key
        end
        print "\r\e[2K新路径（Esc 或留空返回）：#{value}"
        STDOUT.flush
      end
    end
  ensure
    puts
  end
end
