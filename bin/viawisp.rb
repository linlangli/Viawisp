#!/usr/bin/env ruby
require 'yaml'
require 'securerandom'
require 'json'
require 'net/http'
require 'uri'
require 'digest'
require 'fileutils'
require 'tmpdir'
require 'socket'
require 'open3'
require 'time'
require 'optparse'
require_relative '../lib/ip_reputation'
require_relative '../lib/ai_ranking'
require 'io/console'
require_relative '../lib/profile'
require_relative '../lib/mihomo_clients'
include PilotMihomoClients
require_relative '../lib/saved_profiles'
include PilotSavedProfiles
require_relative '../lib/run_state'
require_relative '../lib/subscription_publishing'
include PilotRunState
include PilotSubscriptionPublishing
include PilotProfile

HELP = <<~TEXT
  viawisp  更新订阅、查看地址、导出文件
  viawisp.rb auth login|logout operator|admin [--server HTTPS_URL]
  viawisp.rb setup [--server HTTPS_URL]  验证密钥并按权限配置 Agent
  viawisp.rb uninstall  移除本安装的 Agent 集成
  viawisp.rb auth status|migrate  查看本机接入状态或迁移旧密钥到钥匙串
  viawisp.rb mcp  启动本地 stdio MCP 服务
  viawisp.rb skill install|remove [agents|claude|all]  管理 Agent Skill
  viawisp.rb advanced  打开原有高级管理菜单
  viawisp.rb source list | apply --file FILE | remove ID
  viawisp.rb profile list | get ID | validate --file FILE | apply --file FILE | preview ID [--wait]
  viawisp.rb profile migrate LOCAL_ID [--dry-run]
  viawisp.rb subscription list | create --profile ID --name NAME | bind ID --profile PROFILE | unbind ID
  viawisp.rb subscription update ID|--all [--wait] | url ID | export ID [-o FILE]
  viawisp.rb subscription probe --file FILE | subscription measurements ID | profile metrics ID
  viawisp.rb job status ID | history list ID | rollback ID --version N | doctor
  viawisp.rb sub add|edit|remove NAME [--state-dir DIR]
  viawisp.rb sub list [--state-dir DIR]
  viawisp.rb build [-o FILE] [--core FILE] [--state-dir DIR] [--home DIR]
  viawisp.rb sync [--core FILE] [--state-dir DIR] [--home DIR] [--dry-run]

  viawisp.rb publish-refresh [--state-dir DIR] [--home DIR] [--core FILE]
  viawisp.rb status [--json] [--state-dir DIR]
  viawisp.rb schedule install|remove|status [--minutes N] [--core FILE] [--home DIR] [--state-dir DIR]

  build  生成并校验配置；默认写入当前目录的 profile.yaml。
  sync   校验后加载 ClashX Meta 配置；--dry-run 仅预览。
  --home 指定 Mihomo 工作目录；sync 的目标为其中的 offerpilot.yaml。
  --state-dir 指定 subscriptions.json、缓存和可选 base.yaml 的目录。
  --version 显示版本。
TEXT

command = ARGV.shift
if command == 'mcp' || command == 'skill'
  abort HELP if command == 'mcp' && !ARGV.empty?
  abort HELP if command == 'skill' && !%w[install remove].include?(ARGV.first)
  exec 'node', File.expand_path("../agent/#{command}.mjs", __dir__), *ARGV
end
advanced = command == 'advanced' || ENV['PILOT_MENU'] == 'advanced'
command = nil if command == 'advanced'
remote = %w[capability server setup uninstall auth source profile subscription job history rollback doctor].include?(command)
interactive = command.nil? && STDIN.tty? && STDOUT.tty?
if (command.nil? && !interactive) || %w[-h --help help].include?(command)
  puts HELP
  exit
elsif command == '--version'
  puts JSON.parse(File.read(File.expand_path('../package.json', __dir__))).fetch('version')
  exit
end
abort HELP unless remote || interactive || %w[engine build sync sub status schedule publish-refresh].include?(command)
options = {}
begin
  OptionParser.new do |parser|
    parser.on('--server URL') { |v| options[:server] = v } if %w[setup auth].include?(command)
    parser.on('--json') { options[:json] = true } if remote || command == 'status'
    parser.on('--minutes N', Integer) { |v| options[:minutes] = v } if command == 'schedule'
    parser.on('-o FILE', '--output FILE') { |v| options[:output] = v } if remote || command == 'build'
    %w[file name profile version].each do |flag|
      parser.on("--#{flag} VALUE") { |v| options[flag.to_sym] = v }
    end if remote
    parser.on('--all') { options[:all] = true } if remote
    parser.on('--wait') { options[:wait] = true } if remote
    parser.on('--dry-run') { options[:dry] = true } if remote || command == 'sync'
    parser.on('--core FILE') { |v| options[:core] = v }
    parser.on('--state-dir DIR') { |v| options[:state] = v }
    parser.on('--home DIR') { |v| options[:home] = v }
    parser.on('-h', '--help') { puts HELP; exit }
  end.parse!
  abort HELP unless remote || %w[sub schedule].include?(command) || ARGV.empty?
rescue OptionParser::ParseError => e
  abort "#{e.message}\n#{HELP}"
end

if remote || interactive || %w[status schedule publish-refresh].include?(command)
  require_relative '../lib/menu'
  options = PilotMenu.settings.merge(options)
end

ROOT = File.expand_path(options[:home] || '~/.config/clash.meta')
STATE = File.expand_path(options[:state] || PilotClientAuth.default_state)
TARGET = File.join(ROOT, 'offerpilot.yaml')
BACKUP = File.join(ROOT, '.offerpilot.previous.yaml')
DEFAULT_BASE = File.expand_path('../templates/base.yaml', __dir__)
options[:core] ||= ENV['VIAWISP_MIHOMO'] if command == 'subscription' && ARGV.first == 'probe'
CORE = File.expand_path(options[:core] || '~/Library/Application Support/com.metacubex.ClashX.meta/.private_core/com.metacubex.ClashX.ProxyConfigHelper.meta')
TEST_URL = ENV.fetch('OFFERPILOT_TEST_URL', 'https://www.gstatic.com/generate_204')
AI_TEST_URL = 'https://chatgpt.com/cdn-cgi/trace'
AI_TEST_ATTEMPTS = AiRanking::ATTEMPTS
IPPURE_URL = 'https://my.ippure.com/v1/info'
EXIT_IP_URL = 'https://www.cloudflare.com/cdn-cgi/trace'
TIMEOUT = Integer(ENV.fetch('OFFERPILOT_TIMEOUT_MS', '5000'))
PROXYCHECK_KEY = File.join(STATE, 'proxycheck.key')
PROXYCHECK_CACHE = File.join(STATE, 'cache', 'proxycheck.json')
PROXYCHECK_CACHE_AGE = 86400

def write_private(path, data)
  FileUtils.mkdir_p(File.dirname(path), mode: 0700)
  tmp = "#{path}.#{Process.pid}.tmp"
  begin
    File.open(tmp, File::WRONLY | File::CREAT | File::EXCL, 0600) { |f| f.write(data); f.flush; f.fsync }
    File.rename(tmp, path)
  ensure
    File.delete(tmp) if File.exist?(tmp)
  end
end

def subscriptions
  File.exist?(registry_path) ? JSON.parse(File.read(registry_path)) : []
end

def manage_subscriptions(args, supplied_url = nil)
  action, name = args
  unless (args == ['list']) || (%w[add edit remove].include?(action) && args.size == 2 && !name.strip.empty?)
    raise HELP
  end
  FileUtils.mkdir_p(profile_state, mode: 0700)
  File.open(File.join(profile_state, 'sync.lock'), File::RDWR | File::CREAT, 0600) do |lock|
    raise '订阅目录正被其他任务使用' unless lock.flock(File::LOCK_EX | File::LOCK_NB)
    items = subscriptions
    if action == 'list'
      puts(items.empty? ? '尚未添加订阅' : items.map { |item| item.fetch('name') })
      return
    end
    item = items.find { |sub| sub.fetch('name') == name }
    raise '订阅名称已存在' if action == 'add' && item
    raise '订阅名称不存在' if action != 'add' && !item
    if action == 'remove'
      items.delete(item)
    else
      if supplied_url
        url = supplied_url
      elsif STDIN.tty?
        warn '请输入新的 HTTP(S) 订阅地址（输入时隐藏）：'
        url = STDIN.noecho(&:gets).to_s.strip
        warn ''
      else
        url = STDIN.gets.to_s.strip
      end
      begin
        uri = URI.parse(url)
      rescue URI::InvalidURIError
        raise '请输入有效的 HTTP(S) 订阅地址'
      end
      raise '请输入有效的 HTTP(S) 订阅地址' unless uri.is_a?(URI::HTTP) && !uri.host.to_s.empty?
      if item
        item['url'] = url
      else
        items << {'name' => name, 'url' => url}
      end
    end
    write_private(registry_path, JSON.pretty_generate(items))
    puts '订阅清单已保存'
  end
end

require_relative '../lib/engine'

def active_port
  return @sync_client[:port] if @sync_client
  Integer(ENV.fetch('OFFERPILOT_API_PORT', '9090'))
end

def reload_config(path)
  controller_api(:put, '/configs?force=true', {'path' => path})
end

def run_pipeline(command, output, dry, backup_digest = nil)
  if command == 'restore'
    raise '尚无可回退配置' unless File.file?(sync_backup)
    data = File.binread(sync_backup)
    raise '备份已变化，请重新确认回退。' unless Digest::SHA256.hexdigest(data) == backup_digest
    validate(sync_backup)
    return apply_profile(data, profile_yaml(data))
  end
  if command == 'apply'
    preview = @preview
    raise '预演过期或输入已变化，请重新预演。' unless preview && Process.clock_gettime(Process::CLOCK_MONOTONIC) - preview[:time] <= 300 && preview[:inputs] == preview_inputs
    @menu_run.merge!(preview[:stats]) if @menu_run
    return apply_profile(preview[:data], profile_yaml(preview[:data]))
  end
  raise '尚未添加订阅' if subscriptions.empty? && (profile_id != PilotSavedProfiles::DEFAULT_PROFILE || !File.file?(sync_path))
  inputs = preview_inputs if dry && @menu_run
  puts "正在读取订阅…" if @menu_run
  build_stage('inputs_failed')
  candidates = synced_nodes(subscriptions)
  puts "去重后 #{candidates.length} 个候选节点，开始检测"
  server_publish = command == 'publish' && !@policy.nil?
  nodes, ai_names, reputation = healthy_nodes(candidates, isolate: server_publish)
  build_stage('render_failed')
  puts "通过检测 #{nodes.length} 个节点"
  run = @menu_run || @cli_run
  if run
    run.merge!('candidates' => candidates.size, 'passed' => nodes.size, 'ai' => ai_names.size)
    record_source_counts(nodes, 'passed') if server_publish
    if server_publish && admission_source && admission_source['passed'].zero?
      reject_admission(admission_source['filtered'].positive? ? 'source_filtered' : 'source_unreachable')
    end
    run['details'] ||= []
  end
  puts '所有候选均不可用，本次配置不包含订阅节点。' if nodes.empty?
  auto_names = []
  if custom_groups.any? { |group| group['source'] == 'auto' }
    auto_names = AutoRanking.rank(nodes.map { |n| n.fetch('name') }, @observations.fetch('nodes'),
                                  (@policy || {}).fetch('availability', {}))
    run['automatic'] = {'count' => auto_names.size, 'first' => auto_names.first} if run
  end
  display_names = reputation.each_with_object({}) do |(name, info), names|
    purity = info[:purity]
    label = purity ? "#{purity}/100" : '未知'
    names[name] = "#{name}【纯净度 #{label}】"
  end
  @group_facts = group_facts(display_names) if @strategies && !@strategies.empty?
  nodes = nodes.map do |node|
    name = node.fetch('name')
    display_name = display_names.fetch(name, name)
    updated_node = node.merge('name' => display_name)
    dialer = updated_node['dialer-proxy']
    updated_node['dialer-proxy'] = display_names[dialer] if display_names.key?(dialer)
    updated_node
  end
  ai_names = ai_names.map { |name| display_names.fetch(name, name) }
  puts "Ai 首选 #{ai_names.first}，备用 #{ai_names.size - 1} 个节点" unless ai_names.empty?
  config = build_config(nodes, ai_names, auto_names.map { |name| display_names.fetch(name, name) })
  QuotaLabel.apply(config, @observations['sources'], @node_metadata, display_names,
                   (@policy || {}).fetch('quota_label', {}))
  if @sync_client && command == 'sync'
    client_config = profile_yaml(File.read(@sync_client.fetch(:source))).merge(@sync_client.fetch(:overrides))
    %w[proxies proxy-groups rules rule-providers].each { |key| client_config[key] = config[key] if config.key?(key) }
    config = client_config
  end
  if command == 'publish'
    if config.fetch('proxies', []).empty?
      build_stage(*(@missing_source || [candidates.empty? ? 'no_candidates' : 'no_usable_nodes']))
      raise '没有可用节点，已保留服务器上的配置。'
    end
    config = published_profile(config)
    @cli_run['google_access'] = true if @cli_run && GoogleAccess.verified?(config)
  end
  data = YAML.dump(config)
  candidate = File.join(mihomo_root, ".viawisp-#{Process.pid}.yaml")
  begin
    write_private(candidate, data)
    puts "正在校验配置…" if @menu_run
    build_stage('profile_invalid')
    validate(candidate)
    return data if command == 'publish'

    if command == 'sync' && (@menu_run || dry)
      summary = profile_summary(config)
      baseline = @preview_summary || (File.file?(sync_path) && profile_summary(profile_yaml(File.read(sync_path))))
      puts @preview_summary ? '与刚才的预演比较' : '与工作目录中的已同步配置比较'
      print_diff(baseline, summary)
      Array((@menu_run || {})['missing']).each do |source|
        puts "订阅「#{source}」不可用，本次不会纳入该来源的节点。"
      end
      digest = Digest::SHA256.hexdigest(data)
      if dry && @menu_run
        raise '预演期间配置输入已变化，请重新预演。' unless inputs == preview_inputs
        @preview = {data: data, inputs: inputs, time: Process.clock_gettime(Process::CLOCK_MONOTONIC),
                    stats: @menu_run.select { |k, _| %w[sources candidates passed ai details].include?(k) }}
        @preview_digest, @preview_summary = digest, summary
      elsif @preview_digest && @preview_digest != digest
        unless menu('重新检测的配置与预演不同，是否加载本次结果？', ['取消加载', '确认加载']) == 1
          @menu_run['cancelled'] = true
          puts '已取消加载。'
          return
        end
      end
    end
    if dry
      puts '预览完成，配置已通过内核校验'
      return
    end
    if command == 'build'
      write_private(output, data)
      puts "配置已生成：#{output}"
      return
    end
    apply_profile(data, config)
  ensure
    File.delete(candidate) if File.exist?(candidate)
  end
end

def apply_profile(data, config)
  previous = File.exist?(sync_path) ? File.binread(sync_path) : nil
  raise '本机 Mihomo 控制器不可用，已取消同步。' unless mihomo_controller?
  puts "正在加载并核对策略组…" if @menu_run
  Thread.handle_interrupt(Interrupt => :never) do
    write_private(sync_path, data)
    begin
      reload_config(sync_path)
      config.fetch('proxy-groups').each do |group|
        path = '/proxies/' + URI.encode_www_form_component(group.fetch('name')).gsub('+', '%20')
        state = controller_api(:get, path)
        raise "加载后的 #{group['name']} 成员不匹配" unless state['all'] == group.fetch('proxies')
      end
      write_private(sync_backup, previous) if previous && previous != data.b
    rescue => e
      if previous
        write_private(sync_path, previous)
        begin
          reload_config(sync_path)
          warn '已恢复并重新加载上一份配置'
        rescue
          warn '已恢复文件，但重新加载旧配置失败，请在 ClashX 中手动选择配置'
        end
      else
        File.delete(sync_path) if File.exist?(sync_path)
        if @sync_client
          begin
            reload_config(@sync_client.fetch(:source))
            warn '已重新加载客户端的原配置。'
          rescue StandardError
            warn '无法恢复原配置，请在客户端中重新加载。'
          end
        else
          warn '首次加载失败，请在 ClashX 中手动选择原配置'
        end
      end
      raise e
    end
    puts "已生成并加载 #{sync_path}"
    run = @menu_run || @cli_run
    run['loaded'] = true if run
  end
end

def execute_pipeline(command, options)
  raise "找不到可执行的 Mihomo 内核，请用 --core 指定路径" unless File.file?(mihomo_core) && File.executable?(mihomo_core)
  raise "缺少订阅清单 #{registry_path}，请参阅 README" unless command == 'restore' || File.file?(registry_path)
  output = File.expand_path(options.fetch(:output, 'profile.yaml'))
  if command == 'build'
    raise '输出文件须使用 .yaml 或 .yml 扩展名' unless %w[.yaml .yml].include?(File.extname(output).downcase)
    protected_files = [sync_path, sync_backup, base_path, DEFAULT_BASE, File.join(mihomo_root, 'config.yaml'), File.join(mihomo_root, 'config.yml')]
    raise '请选择独立的输出文件，以免覆盖客户端配置或模板' if protected_files.any? do |path|
      path == output || (File.exist?(output) && File.exist?(path) && File.identical?(path, output))
    end
  end
  FileUtils.mkdir_p(mihomo_root, mode: 0700)
  File.open(File.join(profile_state, 'sync.lock'), File::RDWR | File::CREAT, 0600) do |lock|
    raise '另一个任务正在运行' unless lock.flock(File::LOCK_EX | File::LOCK_NB)
    # Different subscription directories can still target the same active profile.
    File.open(File.join(mihomo_root, '.viawisp.lock'), File::RDWR | File::CREAT, 0600) do |home_lock|
      raise '此工作目录正在同步' unless home_lock.flock(File::LOCK_EX | File::LOCK_NB)
      # Older clash_merge installations write the same target using a different lock.
      legacy_state = File.join(mihomo_root, 'scripts', 'clash-cli')
      if command != 'build' && File.directory?(legacy_state) && !File.identical?(legacy_state, profile_state)
        File.open(File.join(legacy_state, 'sync.lock'), File::RDWR | File::CREAT, 0600) do |legacy_lock|
          raise 'clash_merge 正在同步' unless legacy_lock.flock(File::LOCK_EX | File::LOCK_NB)
          run_pipeline(command, output, options[:dry], options[:backup_digest])
        end
      else
        run_pipeline(command, output, options[:dry], options[:backup_digest])
      end
    end
  end
end

begin
  if command == 'engine'
    @policy = JSON.parse(STDIN.read)
    @build_diagnostic = {'code' => 'policy_invalid'} unless @policy['validate_only'] || @policy['monitor_node']
    if @policy['monitor_node']
      name = @policy.fetch('monitor_node')
      delay = with_probe_kernel(@policy.fetch('monitor_proxies'), []) do |port, _|
        result = if @policy['monitor_kind'] == 'auto'
                   ms = collect_capability(:network, port: port, name: name, attempts: 1)['median_ms']
                   ms if ms && ms <= @policy.fetch('monitor_limit')
                 else
                   collect_capability(:chatgpt, port: port, name: name, attempts: 1)['median_ms']
                 end
        api(port, :get, '/version')
        result
      end
      write_private(File.join(STATE, 'probe.json'), JSON.generate({'ok' => !delay.nil?}))
      exit
    end
    validate_groups(custom_groups)
    @strategies = (@policy['strategies'] || {}).transform_values { |spec| GroupStrategy.new(spec, capabilities.catalog) }
    custom_groups.each { |group| @strategies.fetch(group['strategy']) if group['strategy'] }
    if @policy['validate_only']
      groups = custom_groups.map { |group| group['name'] }
      domain_overrides.each do |rule|
        raise '规则目标不存在' unless (groups + %w[DIRECT REJECT]).include?(rule.fetch('target'))
        raise '规则值无效' if rule.fetch('value').include?(',')
      end
      if @policy['validate_template']
        # Validate the actual group renderer offline. Real providers and routes
        # may fetch resources, so the fixture only uses a local direct proxy.
        label = 'viawisp-template-' + SecureRandom.hex(8)
        test_profile = published_profile(build_config([{'name' => label, 'type' => 'direct'}], [label], [label]))
        sample = test_profile.slice('proxies', 'proxy-groups', 'mode', 'dns')
        sample['rules'] = test_profile['rules'].select { |rule| rule.start_with?('MATCH,', 'DOMAIN,', 'DOMAIN-SUFFIX,', 'DOMAIN-KEYWORD,') }
        path = File.join(STATE, 'template.yaml')
        write_private(path, YAML.dump(sample))
        validate(path)
      else
        published_profile(build_config([], []))
      end
    end
    if @policy['validate_only']
      puts 'ok'
    else
      @cli_run = {}
      begin
        data = execute_pipeline('publish', {})
      ensure
        if @observations
          # Only copy the existing diagnostic code, including failed builds.
          # Do not change the probe input, node observations or selection.
          Array(@observations['sources']).zip(Array(@cli_run['sources'])).each do |sample, row|
            next unless row && row['name'] == sample['name'] && row['state'] == sample['state']
            sample['fetch_error'] = row['fetch_error'] if row['fetch_error']
          end
          write_private(File.join(STATE, 'measurements.json'), JSON.generate(@observations))
        end
      end
      if @cli_run.fetch('sources').any? { |source| source['state'] == 'missing' }
        build_stage(*(@missing_source || ['source_unavailable']))
        raise '来源缺失'
      end
      build_stage('output_failed')
      write_private(File.join(STATE, 'result.yaml'), data)
      preferred = @cli_run.fetch('details').find { |n| n['ai_status'].to_s.include?('首选') }
      summary = @cli_run.reject { |key, _| key == 'details' }
      summary['preferred'] = preferred.slice('name', 'purity') if preferred
      write_private(File.join(STATE, 'summary.json'), JSON.generate(summary))
    end
  elsif %w[setup uninstall].include?(command)
    abort HELP unless ARGV.empty?
    require_relative '../lib/setup'
    PilotSetup.run(command)
  elsif command == 'auth'
    auth_command(ARGV, options[:server])
  elsif remote
    require_relative '../lib/remote'
    PilotRemote.new.command(command, ARGV, options)
  elsif interactive
    if advanced
      PilotMenu.new.run
    else
      require_relative '../lib/remote'
      PilotRemote.new.run
    end
  elsif command == 'publish-refresh'
    refresh_publications
  elsif command == 'status'
    show_status(options[:json])
  elsif command == 'schedule'
    require_relative '../lib/schedule'
    PilotSchedule.manage(ARGV, options)
  elsif command == 'sub'
    manage_subscriptions(ARGV)
  else
    @cli_run = {'action' => options[:dry] ? '预演' : command}
    begin
      execute_pipeline(command, options)
      @cli_run['status'] = '成功'
    rescue StandardError => error
      @cli_run['status'] = '失败'
      @cli_run['reason'] = safe_run_error(error)
      raise
    rescue Interrupt
      @cli_run['status'] = '已取消'
      raise
    ensure
      record(@cli_run.merge('time' => Time.now.strftime('%F %T')))
    end
  end
rescue => e
  if command == 'engine'
    begin
      write_private(File.join(STATE, 'build-error.json'), JSON.generate(@build_diagnostic)) if @build_diagnostic
      if @build_diagnostic && @cli_run && @cli_run['sources']
        rows = @cli_run['sources'].map { |row| row.reject { |k, _| k == 'name' } }
        write_private(File.join(STATE, 'source-report.json'), JSON.generate(rows))
      end
    rescue StandardError
      # Failure to record a hint must not replace the original failure.
    end
    warn '订阅引擎执行失败'
  elsif %w[setup uninstall].include?(command) && STDOUT.tty? && !options[:json]
    warn "  #{e.message}"
  elsif remote
    puts JSON.generate(error: e.instance_of?(RuntimeError) ? e.message : e.class.name)
  else
    warn "错误：#{e.message}"
  end
  exit 1
end
