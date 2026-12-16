# frozen_string_literal: true

module PilotNavigation
  SETTINGS_ITEMS = ['检测内核与控制器', '更换内核路径', '更换工作目录', '更换数据目录', '恢复默认路径'].freeze
  HISTORY_ITEMS = ['查看运行摘要与订阅缓存', '查看最近节点详情', '回退到上一份配置'].freeze
  DIRECT_ITEMS = {add: '输入订阅名称和地址', sync: '开始检测并同步', preview: '开始预演', build: '选择导出路径'}.freeze

  ITEM_HELP = {
    PilotProfile::STRATEGIES.fetch('fallback') => '从成员列表顶部向下选第一个可用节点。手动挑选成员时，先选的优先；使用日本 Ai 候选时，排名靠前的优先。',
    PilotProfile::STRATEGIES.fetch('url-test') => '定期比较可用成员的探测延迟，优先使用延迟较低的线路。',
    PilotProfile::STRATEGIES.fetch('select') => '在 ClashX 中打开这个策略组，选中哪个成员，匹配此组的连接就使用哪条线路。',
    '所有普通可用节点' => '每次生成配置时，把通过普通连通性检测的节点加入本组。',
    '已通过 ChatGPT 检测的日本 Ai 节点' => '使用已确认日本出口且探测成功的节点，按本轮 Ai 评分从高到低排列。',
    '名称包含指定关键字的可用节点' => '输入订阅名或节点名中的文字，例如「东京」，自动纳入匹配的普通可用节点。',
    '从最近一次检测中指定成员和顺序' => '从最近的检测结果逐个挑选节点。第一个选中的排在组首。',
    '完成选择' => '保留当前挑选顺序，继续绑定域名。',
    '＋ 新建策略组' => '依次选择策略、成员和域名，预演后同步到 ClashX。',
    '重新配置策略、成员和域名' => '重新选择该组的策略、成员和域名，最后确认保存。',
    '删除分组与绑定规则' => '打开删除确认，删除后在下次同步时移除这个组和它的域名规则。',
    '保存分组' => '保存到本机设置，下次生成配置时使用；同步后在 ClashX 生效。',
    '输入订阅名称和地址' => '先给订阅起名，再粘贴服务商提供的地址。地址输入时隐藏。',
    '＋ 添加订阅' => '输入名称和订阅地址，下次预演或同步时读取该来源。',
    '修改订阅地址' => '保留订阅名称，更换用于拉取节点的地址。',
    '删除订阅' => '打开确认提示，移除该来源后，下次生成配置时会排除它。',
    '＋ 添加域名' => '让这个域名及其子域名使用当前接管海外规则的分组，下次同步后生效。',
    '查询域名会走哪一组' => '输入域名，比较待生成规则和已同步配置的匹配结果。',
    '检测内核与控制器' => '读取内核版本，并尝试连接控制器来检查本机服务状态。',
    '更换内核路径' => '查看当前路径，并选择用于检测节点和校验配置的 Mihomo 可执行文件。',
    '更换工作目录' => '设置规则文件和同步目标 offerpilot.yaml 所在的目录。',
    '更换数据目录' => '切换菜单使用的订阅、缓存和分组设置目录。',
    '恢复默认路径' => '确认后恢复内核、工作目录和数据目录的默认路径。',
    '查看运行摘要与订阅缓存' => '查看最近同步时间，以及各订阅的缓存节点数和更新时间。',
    '查看最近节点详情' => '查看上次检测的连通性、延迟、出口地区和 Ai 入选原因。',
    '回退到上一份配置' => '确认后校验并重新加载上一版配置，保留当前订阅和分组设置。',
    '开始检测并同步' => '检测本机 Mihomo 应用，重新读取订阅并校验配置后加载到所选应用。',
    '开始预演' => '检测节点并预览配置变化，当前运行的配置保持不变。',
    '选择导出路径' => '将经过校验的配置写入你选择的 YAML 文件。',
    '应用这份预演配置' => '五分钟内加载刚刚校验的配置，不重复拉取订阅或探测节点。',
    '重新检测并同步' => '重新检测后加载配置；如果与预演不同，会再次请求确认。',
    '查看节点结果' => '筛选本次检测结果，并查看单个节点的探测详情。',
    '全部节点' => '列出本轮所有候选节点，可继续选择一项查看详情。',
    '普通可用节点' => '只看通过普通连通性检测的节点。',
    '普通检测未通过' => '只看普通连通性检测失败的节点。',
    '已入选 Ai' => '只看已被选入本轮 Ai 策略组的节点。',
    '按订阅名或节点名搜索' => '输入部分名称，在本次检测结果中筛选节点。',
    '返回首页' => '结束当前查看，回到主菜单。',
    '重试本次操作' => '使用当前设置重新运行刚才失败的操作。',
    '导出配置' => '选择输出路径，重新检测、校验并生成 YAML 文件。',
    '生成新订阅地址' => '按当前订阅来源和策略重新检测、生成配置，再发布到订阅服务器。',
    '更新订阅地址' => '重新生成配置并替换服务器上的版本，已导入的地址保持有效。',
    '删除订阅地址' => '撤销所选地址。客户端已经下载的配置仍保留在设备上。',
    '查看或复制订阅地址' => '打开已发布的地址，可复制到剪贴板或显示二维码。',
    '暂停或恢复订阅地址' => '暂停期间，所有使用此链接的客户端都无法刷新；恢复后可继续使用原链接。',
    '更换订阅链接（旧链接失效）' => '生成新链接后，所有使用旧链接的客户端都需要重新导入。',
    '开启或关闭订阅自动更新' => '让这台 Mac 定时更新所选地址提供的配置；客户端下载时间由客户端决定。',
    '立即更新所有已开启自动更新的订阅' => '立即发布一次配置到所有由本机自动更新的订阅地址，跳过已暂停的地址。',
    '配置订阅服务器' => '回车使用当前服务器，验证管理密钥后存入 macOS 钥匙串。',
    '管理订阅' => '查看订阅来源，添加、编辑或移除订阅。',
    '设置与诊断' => '检查本机内核和控制器，查看或更改使用的路径。',
    '确认回退并加载' => '用上一版替换当前配置，重载后核对策略组。',
    '确认覆盖' => '生成成功后，替换所选路径原有的文件。',
    '确认加载' => '接受刚才显示的变化，加载重新检测得到的配置。',
    '恢复默认' => '清除自定义路径并重新打开菜单。',
    '确认删除' => '删除上方列出的项目；下次同步后更新运行配置。',
    '保留' => '保留当前设置并返回。',
    '取消加载' => '结束本次同步，继续使用当前运行配置。',
    '取消' => '放弃本次操作并返回。'
  }.freeze

  def section_items(action, entries = nil)
    case action
    when :settings then SETTINGS_ITEMS
    when :history then HISTORY_ITEMS
    when :profiles then ['新建空白配置', '复制当前配置', '切换编辑配置', '重命名当前配置']
    when :addresses then PilotSubscriptionAddressMenu::ADDRESS_ITEMS
    when :subs then ['＋ 添加订阅'] + (entries || subscriptions.map { |s| s.fetch('name') })
    when :domains then ['＋ 添加域名', '查询域名会走哪一组', '管理直连与拒绝规则'] + (entries || proxy_domains)
    when :groups
      ['＋ 新建策略组'] + (entries || custom_groups).map { |g| "#{g['name']} · #{PilotProfile::STRATEGIES[g['type']]} · #{g['domains'].size} 个域名" }
    else [DIRECT_ITEMS.fetch(action)]
    end
  end

  def split_screen?
    rows, cols = STDOUT.winsize
    @rich && cols >= 64 && rows >= 12
  end

  def clipped(text, width)
    clean = text.gsub(/[[:cntrl:]]/, ' ')
    return clean if TerminalTable.width(clean) <= width
    TerminalTable.wrap(clean, width - 1).first + '…'
  end

  def nav_item(labels, index, selected, width, active)
    return ['', 0] unless labels[index]
    marker = index == selected ? ' ❯ ' : '   '
    item = clipped("#{marker}#{index + 1}. #{labels[index]}", width)
    color = index == selected ? (active ? "\e[1;36m" : "\e[36m") : ''
    [color + item + "\e[0m", TerminalTable.width(item)]
  end

  def draw_navigation(title, labels, selected, home, help_lines)
    rows, cols = STDOUT.winsize
    left_width = (cols / 3).clamp(24, 36)
    right_width = cols - left_width - 4
    left = @sections.map { |s| PilotMenu::LABELS.fetch(s) }
    index = home ? selected : @sections.index(@home_action)
    action = @sections.fetch(index)
    if home
      right = @section_previews[action] ||= section_items(action)
      heading = left[index]
      notes = []
    else
      right = labels
      heading, *notes = title.split("\n")
    end
    header = ["\e[1;36mMihomo Pilot\e[0m", clipped(@home_status, cols - 1), '─' * (cols - 1)]
    notes = notes.flat_map { |n| TerminalTable.wrap(n.gsub(/[[:cntrl:]]/, ' '), right_width) }
    room = rows - header.size - 3 - help_lines.size
    notes = notes.first([room - 3, 0].max)
    right_room = room - notes.size - 2
    right_index = home ? 0 : selected
    start = [right_index - right_room + 1, 0].max
    left_start = [index - room + 1, 0].max
    lines = header
    [room, [left.size, right.size + 2 + notes.size].max].min.times do |row|
      item, used = nav_item(left, left_start + row, index, left_width, home)
      offset = row - notes.size - 2
      body = if row.zero?
               "\e[1m#{clipped(heading, right_width)}\e[0m"
             elsif row <= notes.size
               notes[row - 1]
             elsif offset >= 0
               nav_item(right, start + offset, home ? nil : selected, right_width, !home).first
             else
               ''
             end
      lines << "#{item}#{' ' * (left_width - used)} │ #{body}"
    end
    footer = home ? '↑↓ 选择   → 展开   Enter 打开   q 退出' : '↑↓ 选择   Enter 确定   ← / Esc 返回'
    lines << ''
    lines.concat(help_lines)
    lines << footer
    print "\e[2J\e[H", lines.join("\r\n")
  end
end
