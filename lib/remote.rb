# frozen_string_literal: true

class PilotRemote < PilotMenu
  def split_screen?
    false
  end

  def identifier(value)
    raise '需要有效的 ID' unless value.to_s.match?(/\A[a-zA-Z0-9_-]{1,64}\z/)
    value
  end

  def v2(method, route, data = nil)
    key = ENV['PILOT_REQUEST_ID'] if method == 'POST'
    publishing_request(method, route: route, payload: data, key: key && identifier(key))
  end

  def entries
    return publishing_request('GET') if @interactive && access_settings['v1']
    v2('GET', 'subscriptions')
  rescue RuntimeError => error
    raise unless error.message.start_with?('API v2 HTTP 404 ')
    publishing_request('GET')
  end

  def entry_info(entry)
    id = identifier(entry.fetch('id'))
    entry.key?('pid') ? v2('GET', "subscriptions/#{id}") : publishing_request('GET', id: id)
  end

  def export(entry, file)
    path = File.expand_path(file)
    raise '请指定新的 .yaml 或 .yml 文件' unless path.match?(/\.ya?ml\z/i) && !File.exist?(path)
    uri = URI(published_url(entry_info(entry)))
    http = Net::HTTP.new(uri.host, uri.port, nil)
    http.use_ssl = uri.scheme == 'https'
    http.open_timeout = 6
    http.read_timeout = 25
    response = http.get(uri.path)
    raise '下载失败，订阅可能已暂停。' unless response.code == '200' && response.body.to_s.bytesize.positive?
    raise '下载内容不含有效节点' unless profile_yaml(response.body).fetch('proxies', []).any?
    File.open(path, File::WRONLY | File::CREAT | File::EXCL, 0600) { |f| f.write(response.body) }
    {'file' => path}
  end

  def wait_for(job)
    return job unless job['job']
    last = nil
    puts "任务编号 #{job['job']}" if @interactive
    deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + 1200
    loop do
      if Process.clock_gettime(Process::CLOCK_MONOTONIC) > deadline
        raise "等待超时，任务未取消。请查询 job status #{job['job']}"
      end
      result = v2('GET', "jobs/#{identifier(job['job'])}")
      return result unless %w[queued running].include?(result['state'])
      if @interactive && result['state'] != last
        last = result['state']
        puts last == 'queued' ? '已加入服务器队列…' : '服务器正在检测并校验配置…'
      end
      sleep 2
    end
  end

  def refresh(entry)
    id = entry.fetch('id')
    raise '已暂停，无法更新' if entry['paused'] == 1
    return v2('POST', "subscriptions/#{identifier(id)}/refresh") if entry['pid']
    if entry.key?('pid')
      # Until explicitly bound, keep the verified v1 publisher working.
      entry = publishing_request('GET').find { |item| item['id'] == id }
      raise '未找到旧订阅或订阅已暂停。' unless entry && entry['paused'] == 0
    end
    # Never guess the default profile for an unbound link.
    origin = publishing_origin(publishing_settings.fetch('url')).to_s
    local = publication_bindings.dig(origin, id)
    local ||= saved_profiles.keys.find { |pid| publisher_id(pid) == entry['publisher'] }
    raise '尚未绑定配置，请由 Agent 绑定已有订阅。' unless local
    raise '发布来源与本机不匹配' if entry['publisher'] && entry['publisher'] != publisher_id(local)
    original = $stdout
    begin
      $stdout = STDERR unless @interactive
      body = with_profile(local) { execute_pipeline('publish', {}) }
    ensure
      $stdout = original
    end
    publishing_request('PUT', id: id, payload: {'yaml' => body})
    {'id' => id, 'state' => 'done'}
  end

  def run
    @interactive = true
    @rich = ENV.fetch('TERM', '') != 'dumb' && STDOUT.winsize.last >= 44
    loop do
      begin
        catch(:back) { dashboard }
      rescue Interrupt
        puts '已停止等待，已提交的服务器任务会继续运行。'
      rescue StandardError => error
        puts "操作失败：#{message(error)}"
        pause
      end
    end
  end

  def dashboard
    title = "Mihomo Pilot · 我的订阅\n#{publishing_origin(publishing_settings.fetch('url'))}"
    title += "\n#{@summary}" if @summary
    action = menu(title,
                  ['更新订阅', '查看订阅地址', '导出订阅文件'], 0, home: true)
    exit unless action
    settings = access_settings
    origin = publishing_origin(settings.fetch('url'))
    role = menu_role(settings)
    login_access(origin, role) unless keychain_access(origin, role, :exists)
    list = entries
    raise '暂无订阅，请由 Agent 创建。' if list.empty?
    labels = list.map do |row|
      stats = row['summary'] || {}
      [row['name'], row['paused'] == 1 ? '暂停' : row['updated_at'],
       stats['passed'] && "可用 #{stats['passed']}", stats.dig('preferred', 'name')].compact.join(' · ')
    end
    all = action.zero? && list.length > 1
    labels << '全部更新（跳过暂停项）' if all
    index = list.length == 1 ? 0 : menu('选择订阅', labels)
    return unless index
    entry = list[index]
    case action
    when 0
      chosen = entry ? [entry] : list.reject { |r| r['paused'] == 1 }
      chosen.each do |row|
        result = wait_for(refresh(row))
        stats = result.fetch('result', {})
        if result['state'] == 'done'
          @summary = [row['name'], stats['passed'] && "可用节点 #{stats['passed']}/#{stats['candidates']}",
                      stats.dig('preferred', 'name') && "Ai 首选 #{stats.dig('preferred', 'name')}",
                      stats.dig('preferred', 'purity') && "IP 纯净度 #{stats.dig('preferred', 'purity')}"].compact.join(' · ')
          puts @summary, '更新成功，原链接不变。设备刷新后生效。'
        else
          puts "#{row['name']} · 未发布 #{stats['error'] || result['state']}"
        end
      rescue StandardError => error
        puts "#{row['name']} · #{message(error)}"
      end
      pause
    when 1 then show_subscription_address(entry_info(entry))
    when 2
      result = export(entry, ask("导出「#{entry['name']}」到新 YAML 文件，输入路径"))
      puts "已导出 #{result['file']}"
      pause
    end
  end

  def migrate(local, dry)
    with_profile(identifier(local)) do
      sources = subscriptions.map do |source|
        raise '迁移需要 HTTPS 机场来源' unless URI(source.fetch('url')).is_a?(URI::HTTPS)
        source.slice('name', 'url').merge('id' => 'src-' + Digest::SHA256.hexdigest(source.fetch('name'))[0, 20])
      end
      raise '配置没有机场来源' if sources.empty?
      validate_groups(custom_groups)
      configured_rules(custom_groups)
      providers = published_profile(profile_yaml(File.read(base_path))).fetch('rule-providers')
      spec = {'id' => local, 'name' => saved_profiles.fetch(local), 'sources' => sources.map { |s| s['id'] },
              'groups' => custom_groups, 'proxy_domains' => proxy_domains, 'rule_providers' => providers,
              'overrides' => domain_overrides, 'interval_hours' => 0}
      return {'profile' => local, 'sources' => sources.size, 'groups' => custom_groups.size,
              'providers' => providers.size, 'dry_run' => true} if dry
      v2('POST', 'import', {'profile' => spec, 'sources' => sources})
    end
  end

  def command(resource, args, opts)
    action, id = args
    raise '此操作不支持预演' if opts[:dry] && [resource, action] != ['profile', 'migrate']
    raise '参数过多' if args.size > 2
    file = opts[:file]
    data = if file == '-'
             JSON.parse(STDIN.read)
           elsif file
             YAML.safe_load(File.read(file), permitted_classes: [], permitted_symbols: [], aliases: false)
           end
    result = case [resource, action]
             when ['source', 'list'], ['profile', 'list']
               v2('GET', "#{resource}s")
             when ['source', 'apply'], ['profile', 'apply']
               v2('PUT', "#{resource}s/#{identifier(data.fetch('id'))}", data)
             when ['source', 'remove'] then v2('DELETE', "sources/#{identifier(id)}")
             when ['profile', 'migrate'] then migrate(id, opts[:dry])
             when ['profile', 'validate'] then v2('POST', 'profiles/validate', data)
             when ['profile', 'get'] then v2('GET', "profiles/#{identifier(id)}")
             when ['profile', 'preview'] then v2('POST', "profiles/#{identifier(id)}/preview")
             when ['subscription', 'list'] then entries
             when ['subscription', 'create']
               v2('POST', 'subscriptions', {'name' => opts.fetch(:name), 'profile' => identifier(opts[:profile])})
             when ['subscription', 'unbind'] then v2('DELETE', "subscriptions/#{identifier(id)}/binding")
             when ['subscription', 'bind']
               v2('PUT', "subscriptions/#{identifier(id)}/binding", {'profile' => identifier(opts[:profile])})
             when ['subscription', 'update'], ['subscription', 'export'], ['subscription', 'url']
               list = entries
               if opts[:all] && action == 'update' && !id
                 raise '批量更新不能共用一个请求 ID' if ENV['PILOT_REQUEST_ID']
                 list.reject { |r| r['paused'] == 1 }.map do |row|
                   refresh(row)
                 rescue RuntimeError => error
                   {'id' => row['id'], 'state' => 'failed', 'error' => error.message}
                 end
               else
                 entry = list.find { |row| row['id'] == id }
                 raise '未知订阅 ID' unless entry
                 case action
                 when 'update' then refresh(entry)
                 when 'export' then export(entry, opts.fetch(:output))
                 when 'url' then {'url' => published_url(entry_info(entry))}
                 end
               end
             when ['history', 'list'] then v2('GET', "subscriptions/#{identifier(id)}/versions")
             when ['job', 'status'] then v2('GET', "jobs/#{identifier(id)}")
             else
               case resource
               when 'doctor' then v2('GET', 'health')
               when 'rollback'
                 v2('POST', "subscriptions/#{identifier(action)}/rollback", {'version' => Integer(opts.fetch(:version))})
               else raise '未知操作，请查看 --help'
               end
             end
    result = {'job' => identifier(id)} if opts[:wait] && resource == 'job' && action == 'status'
    if opts[:wait]
      result = result.is_a?(Array) ? result.map { |r| wait_for(r) } : wait_for(result)
    end
    puts JSON.generate(result)
    exit 1 if [result].flatten.any? { |r| %w[failed cancelled].include?(r['state']) }
  end
end
