# frozen_string_literal: true
require 'cgi'
module PilotSchedule
  LABEL = 'io.viawisp.sync'
  def self.plist(minutes)
    argv = [RbConfig.ruby, File.realpath($PROGRAM_NAME), 'sync', '--core', CORE, '--home', ROOT, '--state-dir', STATE]
    strings = argv.map { |arg| "<string>#{CGI.escapeHTML(arg)}</string>" }.join
    # Never persist API secrets in the LaunchAgent. They may be supplied by launchd.
    port = Integer(ENV.fetch('OFFERPILOT_API_PORT', '9090'))
    <<~XML
      <?xml version="1.0" encoding="UTF-8"?>
      <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
      <plist version="1.0"><dict>
      <key>Label</key><string>#{LABEL}</string>
      <key>ProgramArguments</key><array>#{strings}</array>
      <key>StartInterval</key><integer>#{minutes * 60}</integer>
      <key>EnvironmentVariables</key><dict><key>OFFERPILOT_API_PORT</key><string>#{port}</string></dict>
      </dict></plist>
    XML
  end

  def self.manage(args, options)
    raise '用法：schedule install|remove|status' unless args.size == 1 && %w[install remove status].include?(args.first)
    path = File.expand_path("~/Library/LaunchAgents/#{LABEL}.plist")
    domain = "gui/#{Process.uid}"
    loaded = system('/bin/launchctl', 'print', "#{domain}/#{LABEL}", out: File::NULL, err: File::NULL)
    case args.first
    when 'status'
      puts "定时同步：#{loaded ? '已加载' : '未加载'}，任务文件#{File.file?(path) ? '存在' : '不存在'}"
    when 'remove'
      raise '无法卸载定时同步' if loaded && !system('/bin/launchctl', 'bootout', "#{domain}/#{LABEL}")
      File.unlink(path) if File.file?(path)
      puts '定时同步已移除'
    when 'install'
      minutes = options.fetch(:minutes, 60)
      raise '间隔必须为正整数分钟' unless minutes.positive?
      raise '定时任务已存在，如需更改请先运行 schedule remove' if loaded || File.exist?(path)
      raise '请先配置订阅和有效的内核路径' unless File.file?(File.join(STATE, 'subscriptions.json')) && File.executable?(CORE)
      write_private(path, plist(minutes))
      unless system('/bin/launchctl', 'bootstrap', domain, path)
        File.unlink(path)
        raise 'launchd 未加载定时同步，已移除新任务文件'
      end
      puts "已安装定时同步，每 #{minutes} 分钟运行一次"
    end
  end
end
