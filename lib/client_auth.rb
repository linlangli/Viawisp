# frozen_string_literal: true

require_relative 'keychain'

module PilotClientAuth
  ROLES = %w[operator admin].freeze

  def keychain_access(origin, role, action, value = nil)
    raise '角色必须为 operator 或 admin。' unless ROLES.include?(role)
    account = "#{role}:#{Digest::SHA256.hexdigest(STATE)}"
    PilotKeychain.access("io.mihomo-pilot:#{origin}", account, action, value)
  end

  def auth_status
    settings = publishing_settings
    origin = publishing_origin(settings.fetch('url'))
    result = {'url' => origin.to_s, 'migration_pending' => settings.key?('key'), 'v1' => !!settings['v1']}
    ROLES.each { |role| result[role] = !!keychain_access(origin, role, :exists) }
    result
  end

  # Probe privileges without creating a job or changing any server state.
  def detect_access(origin, token)
    raise '密钥应为 43 位 URL 安全令牌。' unless publishing_key?(token)
    raise '请填写实际服务器地址。' if origin.host.end_with?('.invalid')
    begin
      health = server_request(origin, token, 'GET', route: 'health')
    rescue RuntimeError => error
      raise unless error.message.start_with?('API v2 HTTP 404 ')
      entries = server_request(origin, token, 'GET')
      raise '无法确认 v1 服务器。' unless entries.is_a?(Array)
      return ['admin', true]
    end
    raise '无法确认 v2 服务器。' unless health.is_a?(Hash) && health['api'] == 2
    begin
      sources = server_request(origin, token, 'GET', route: 'sources')
      raise '无法确认管理权限。' unless sources.is_a?(Array)
      ['admin', false]
    rescue RuntimeError => error
      raise unless error.message == 'API v2 HTTP 403 (admin_required)'
      ['operator', false]
    end
  end

  def with_auth_lock
    FileUtils.mkdir_p(STATE, mode: 0700)
    File.open("#{publishing_settings_path}.lock", File::RDWR | File::CREAT, 0600) do |file|
      file.flock(File::LOCK_EX)
      yield
    end
  end

  def save_access(origin, token, expected = nil, setup: false)
    role, legacy = detect_access(origin, token)
    if expected && role != expected
      raise "密钥权限不匹配，需要 #{expected}，实际为 #{role}。未保存。"
    end
    previous = keychain_access(origin, role, :read)
    raise '钥匙串已有不同密钥，请先检查旧配置，未覆盖。' if !setup && !expected && previous && previous != token
    settings = {'url' => origin.to_s}
    settings['v1'] = true if legacy
    if !legacy && role == 'admin' && (setup || (publishing_settings['url'] == origin.to_s && publishing_settings['menu_role'] == 'admin'))
      settings['menu_role'] = 'admin'
    end
    changed = false
    begin
      if previous != token
        keychain_access(origin, role, :write, token)
        changed = true
      end
      raise '钥匙串写入验证失败。' unless keychain_access(origin, role, :read) == token
      write_private(publishing_settings_path, JSON.pretty_generate(settings))
    rescue StandardError
      if changed
        previous ? keychain_access(origin, role, :write, previous) : keychain_access(origin, role, :delete)
      end
      raise
    end
    role
  end

  def migrate_access
    with_auth_lock do
      settings = publishing_settings
      next settings unless settings.key?('key')
      save_access(publishing_origin(settings.fetch('url')), settings.fetch('key'))
      publishing_settings
    end
  end

  def setup_access(origin)
    settings = access_settings
    return login_access(origin, nil) unless publishing_origin(settings.fetch('url')) == origin

    role = menu_role(settings)
    unless keychain_access(origin, role, :exists)
      role = 'admin'
      return login_access(origin, nil) unless keychain_access(origin, role, :exists)
    end
    warn "#{origin} · 已有#{role == 'admin' ? '管理' : '操作'}密钥。回车沿用，1 输入新密钥，0 取消。"
    choice = STDIN.gets&.strip
    return login_access(origin, nil) if choice == '1'
    raise '已取消，未保存。' unless choice == ''
    with_auth_lock do
      raise '配置已变化，请重新运行安装向导。' unless publishing_settings == settings
      save_access(origin, keychain_access(origin, role, :read), role, setup: true)
    end
  end

  def login_access(origin, role)
    raise '角色必须为 operator 或 admin。' if role && !ROLES.include?(role)
    raise '请在终端中输入密钥。' unless STDIN.tty?
    label = {'admin' => '管理', 'operator' => '操作'}.fetch(role, ' API ')
    raise '请先运行 mihomo-pilot auth migrate 迁移旧密钥。' if publishing_settings.key?('key')
    token = STDIN.noecho do
      warn "#{origin} · 输入服务器#{label}密钥，输入时隐藏，回车取消"
      STDIN.gets.to_s.strip
    end
    raise '已取消，未保存。' if token.empty?
    with_auth_lock do
      raise '请先运行 mihomo-pilot auth migrate 迁移旧密钥。' if publishing_settings.key?('key')
      save_access(origin, token, role, setup: role.nil?)
    end
  end

  def auth_command(args, server)
    action, role = args
    raise '参数无效，请查看 --help。' if args.size > 2 || (server && !%w[login logout].include?(action))
    case action
    when 'login', 'logout'
      origin = publishing_origin(server || publishing_settings.fetch('url'))
      if action == 'login'
        login_access(origin, role)
      else
        with_auth_lock do
          raise '请先运行 mihomo-pilot auth migrate。' if publishing_settings.key?('key')
          raise '角色必须为 operator 或 admin。' unless ROLES.include?(role)
          keychain_access(origin, role, :delete)
        end
        return puts JSON.generate(url: origin.to_s, removed: role)
      end
    when 'migrate', 'status'
      raise '参数无效。' if role
      migrate_access if action == 'migrate'
    else raise '请使用 auth login、status、migrate 或 logout。'
    end
    puts JSON.generate(auth_status)
  end

  def menu_role(settings)
    settings['v1'] || settings['menu_role'] == 'admin' ? 'admin' : 'operator'
  end

  def access_settings
    settings = publishing_settings
    settings.key?('key') ? migrate_access : settings
  end

  def client_token(origin, settings, route)
    role = @interactive ? menu_role(settings) : 'admin'
    raise '未绑定的旧订阅须由管理员更新。' if role == 'operator' && !route
    token = keychain_access(origin, role, :read)
    raise "尚未配置 #{role} 密钥，请在终端执行 mihomo-pilot auth login #{role}。" unless publishing_key?(token)
    token
  end
end
