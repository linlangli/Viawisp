# frozen_string_literal: true

module PilotSubscriptionAddressMenu
  ADDRESS_ITEMS = ['生成新订阅地址', '更新订阅地址', '删除订阅地址', '查看或复制订阅地址', '配置订阅服务器', '暂停或恢复订阅地址', '更换订阅链接（旧链接失效）', '开启或关闭订阅自动更新', '立即更新所有已开启自动更新的订阅'].freeze

  def subscription_address_menu
    origin = publishing_settings['url'] && publishing_origin(publishing_settings['url'])
    title = "订阅地址管理\n服务器 #{origin || '未连接'}"
    case menu(title, ADDRESS_ITEMS)
    when 0
      entries = publishing_request('GET')
      name = ask('输入新订阅地址的名称')
      raise '名称须在 1 到 80 个字符内，且不能包含控制字符。' unless name.length.between?(1, 80) && !name.match?(/[[:cntrl:]]/)
      raise '已有同名订阅地址，请使用其他名称。' if entries.any? { |entry| entry['name'] == name }
      id = choose_profile('选择要发布到此订阅地址的配置')
      return unless id
      data = with_profile(id) { execute_pipeline('publish', {}) }
      show_subscription_address(create_publication(name, data, id))
    when 1
      entry = pick_subscription_address('选择要更新的订阅地址')
      return unless entry

      data = with_profile(publication_profile(entry)) { execute_pipeline('publish', {}) }
      publishing_request('PUT', id: entry.fetch('id'), payload: {'yaml' => data})
      puts '已更新配置，原订阅地址继续有效。'
      pause
    when 2
      entry = pick_subscription_address('选择要删除的订阅地址')
      return unless entry && menu("删除「#{entry.fetch('name')}」后，原订阅地址将无法刷新。", ['取消', '确认删除']) == 1

      publishing_request('DELETE', id: entry.fetch('id'))
      puts '订阅地址已删除。'
      pause
    when 3
      entry = pick_subscription_address('选择要查看的订阅地址')
      show_subscription_address(publishing_request('GET', id: entry.fetch('id'))) if entry
    when 4
      configure_subscription_server(origin)
    when 5
      entry = pick_subscription_address('选择要暂停或恢复的订阅地址（影响所有使用此链接的客户端）')
      return unless entry
      action = entry['paused'] == 1 ? 'resume' : 'pause'
      publishing_request('PATCH', id: entry.fetch('id'), payload: {'action' => action})
      puts action == 'pause' ? '已暂停，原链接暂时无法下载。' : '已恢复原链接。'
      pause
    when 6
      entry = pick_subscription_address('选择要更换链接的订阅地址')
      return unless entry && menu("重置「#{entry['name']}」后，所有使用旧链接的客户端都需要重新导入。", ['取消', '确认重置']) == 1
      publishing_request('PATCH', id: entry.fetch('id'), payload: {'action' => 'rotate'})
      show_subscription_address(publishing_request('GET', id: entry.fetch('id')))
    when 7
      entry = pick_subscription_address('选择要开启或关闭自动更新的订阅地址')
      return unless entry
      owner = publisher_id(publication_profile(entry))
      action = entry['publisher'] == owner ? 'unsubscribe' : 'subscribe'
      publishing_request('PATCH', id: entry.fetch('id'), payload: {'action' => action, 'publisher' => owner})
      puts action == 'subscribe' ? '已开启此订阅的自动更新。' : '已关闭此订阅的自动更新，可随时手动更新。'
      pause
    when 8
      refresh_publications
      pause
    end
  end

  def pick_subscription_address(title)
    entries = publishing_request('GET')
    if entries.empty?
      puts '暂无已发布的订阅地址。'
      pause
      return
    end
    profiles = saved_profiles
    labels = entries.map do |entry|
      id = publication_profile(entry)
      state = entry['paused'] == 1 ? '暂停' : '可下载'
      refresh = entry['publisher'] == publisher_id(id) ? '自动更新' : '手动更新'
      "#{entry.fetch('name')} · #{profiles.fetch(id, '配置已丢失')} · #{state} · #{refresh} · #{entry.fetch('updated_at')}"
    end
    choice = menu(title, labels)
    entries[choice] if choice
  end

  def show_subscription_address(entry)
    url = published_url(entry)
    case menu("订阅地址已就绪 · #{entry.fetch('name')}\n链接可下载含节点凭据的配置，请妥善保管。", ['显示订阅地址', '复制订阅地址', '显示二维码'])
    when 0
      puts "\n#{url}"
      pause
    when 1
      clipboard = RUBY_PLATFORM.include?('darwin') ? '/usr/bin/pbcopy' : 'wl-copy'
      begin
        _, status = Open3.capture2(clipboard, stdin_data: url)
        puts status.success? ? '已复制订阅地址。' : '复制失败，可以重新打开并显示订阅地址。'
      rescue Errno::ENOENT
        puts '未找到剪贴板工具。Linux 可安装 wl-clipboard，或选择显示订阅地址。'
      end
      pause
    when 2
      begin
        qr, status = Open3.capture2('qrencode', '-t', 'ANSIUTF8', stdin_data: url)
        puts status.success? ? qr : '无法生成二维码。'
      rescue Errno::ENOENT
        puts '显示二维码需要安装 qrencode。也可以使用复制订阅地址。'
      end
      pause
    end
  end

  def configure_subscription_server(origin)
    print "输入订阅服务器地址（回车使用 #{origin}）："
    STDOUT.flush
    address = read_line
    raise '请输入服务器地址' if address.empty? && !origin
    login_access(address.empty? ? origin : publishing_origin(address), 'admin')
    puts '订阅服务器设置已保存。'
    pause
  end
end
