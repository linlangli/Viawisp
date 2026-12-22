# frozen_string_literal: true

require 'json'
require 'tmpdir'
require 'uri'
require 'minitest/autorun'
require_relative '../lib/setup'

class SetupSyncTest < Minitest::Test
  define_method(:sync_service, PilotSetup.instance_method(:sync_service))

  def setup
    @dir = Dir.mktmpdir
    @path = File.join(@dir, 'target.json')
    @origin = URI('https://sub.example.org')
    @instance = '1' * 32
    @local = 'a' * 64
    @current = nil
    @actions = []
    @env = ENV.to_h.select { |k, _| k.start_with?('VIAWISP_SETUP_') }
    @env.each_key { |k| ENV.delete(k) }
    ENV['VIAWISP_SETUP_SSH'] = 'root@host'
  end

  def teardown
    ENV.keys.grep(/^VIAWISP_SETUP_/).each { |k| ENV.delete(k) }
    ENV.update(@env)
    FileUtils.remove_entry(@dir)
  end

  def deployment_path(_origin)
    @path
  end

  def write_private(path, content)
    File.write(path, content)
  end

  def server_request(*args, route:)
    return @rows if route == 'subscriptions' && @rows
    return {'id'=>'demo', 'token'=>'s' * 43} if route == 'subscriptions/demo'
    route == 'health' ? {'api'=>2, 'server_version'=>JSON.parse(File.read(File.expand_path('../package.json', __dir__)))['version'],
                         'server_digest' => @current, 'pending' => @pending} : []
  end

  def pick(choices)
    @actions << 'menu'
    assert_includes choices, @choice
    @choice
  end

  def sync_command(action, params = {})
    @actions << action
    release = {'instance' => @instance, 'digest' => @current}
    case action
    when 'digest' then {'digest' => @local}
    when 'verify' then release
    when 'sync'
      assert_equal release, params[:expected]
      @current = params.fetch(:digest)
      {'backup' => 'b' * 24, 'verified' => true}
    end
  end

  def wizard(choice = nil, pending: 0, &confirm)
    @actions.clear
    @pending = pending
    @choice = choice
    @output, = capture_io { sync_service(@origin, 'key', {'server_digest' => @current, 'pending' => pending}, &confirm) }
    @actions
  end

  def test_tui_uses_pinned_target_and_requires_confirmation_even_when_auto_is_on
    wizard(:auto)
    ENV['VIAWISP_SETUP_SSH'] = 'unrelated'
    assert_equal %w[digest], wizard { flunk 'matching packages should skip confirmation' }
    assert_includes @output, '无需更新'
    @local = 'b' * 64
    before = File.read(@path)
    actions = wizard do |summary|
      assert_includes summary, '发现版本差异'
      assert_includes summary, @origin.host
      assert_includes summary, '备份数据库'
      refute_includes summary, 'unrelated'
      false
    end
    assert_equal %w[digest verify], actions
    assert_includes @output, '已取消'
    assert_equal before, File.read(@path)
    assert_raises(PilotSetup::SyncError) { wizard(pending: 1) { true } }
    assert_equal %w[digest verify sync], wizard { true }
    assert_includes @output, '组件和 HTTPS 验证通过'
    assert_equal @local, JSON.parse(File.read(@path))['auto_from']
  end

  def test_verify_download_checks_yaml_and_skips_paused_during_sync
    @rows = [{'id'=>'demo','pid'=>'base','paused'=>0}, {'id'=>'off','pid'=>'base','paused'=>1}]
    client = Struct.new(:use_ssl, :open_timeout, :read_timeout, :body) do
      def get(_path)
        Struct.new(:code,:body).new('200',body)
      end
    end.new
    Net::HTTP.stub(:new, client) do
      client.body = "proxies:\n- {name: test, type: ss}\n"
      wizard(:once)
      assert_includes @output, '1 条下载及 YAML 检查通过，跳过暂停 1 条'
      @local = 'd' * 64
      client.body = 'proxies: [private-text]'
      error = assert_raises(PilotSetup::SyncError) { wizard { true } }
      assert_includes error.message, '订阅验收未通过'
      refute_includes error.message, 'private-text'
    end
  end

  def test_tui_does_not_create_a_binding_or_enable_auto_sync
    assert_equal %w[digest], wizard { flunk 'no saved SSH binding' }
    refute File.exist?(@path)
    wizard(:skip)
    assert_equal %w[digest verify sync], wizard { true }
    refute JSON.parse(File.read(@path)).key?('auto_from')
  end

  def test_skip_remembers_only_verified_target_and_once_does_not_opt_in
    assert_equal %w[digest verify menu], wizard(:skip)
    ENV.delete('VIAWISP_SETUP_SSH')
    assert_equal %w[digest verify menu sync], wizard(:once)
    assert_equal %w[digest], wizard
    @local = 'b' * 64
    assert_equal %w[digest verify menu], wizard(:skip)
  end

  def test_auto_only_follows_last_known_release_and_instance
    assert_equal %w[digest verify menu sync], wizard(:auto)
    ENV.delete('VIAWISP_SETUP_SSH')
    @local = 'b' * 64
    assert_equal %w[digest verify sync], wizard
    @current = 'c' * 64
    assert_equal %w[digest verify menu], wizard(:skip)
    @instance = '2' * 32
    assert_raises(PilotSetup::SyncError) { wizard }
    refute_includes @actions, 'sync'
  end

  def test_busy_service_and_local_only_and_revoke
    wizard(:auto)
    ENV.delete('VIAWISP_SETUP_SSH')
    @local = 'b' * 64
    assert_raises(PilotSetup::SyncError) { wizard(pending: 1) }
    refute_includes @actions, 'sync'
    ENV['VIAWISP_SETUP_LOCAL'] = '1'
    assert_empty wizard
    ENV.delete('VIAWISP_SETUP_LOCAL')
    ENV['VIAWISP_SETUP_ASK'] = '1'
    assert_equal %w[digest verify menu], wizard(:skip)
    refute JSON.parse(File.read(@path)).key?('auto_from')
  end
end
