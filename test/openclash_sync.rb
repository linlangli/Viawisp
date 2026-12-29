# frozen_string_literal: true
require 'minitest/autorun'
require 'tmpdir'
require 'digest'
require 'fileutils'
require_relative '../agent/openclash-sync'

class NativeUpdateTest < Minitest::Test
  class Router < OpenClashSync
    attr_reader :config, :requested
    attr_accessor :table
    def initialize(src, url)
      super
      @config = {'config.config_path' => '/etc/openclash/config/home.yaml', 'config.enable' => '1',
                 'config.auto_update' => '0', 'config.config_update_interval' => '120'}
    end
    def read(action, *)
      raise unless action == 'changes'
      ''
    end
    def get(k)
      config[k.sub('@config_subscribe[0]', SECTION)]
    end
    def running?
      true
    end
    def compatible?
      true
    end
    def scoped_supported?
      !table.nil?
    end
    def check_guards
      0
    end
    def crontab
      table
    end
    def update_crontab(text)
      self.table = text
    end
    def checksum(path)
      return Digest::SHA256.hexdigest(config.to_s) if path == SETTINGS
      return @source if path == get('config.config_path')
      return @source if path == UPDATER
      super
    end
    def batch(lines)
      lines.each do |line|
        op, rest = line.split(' ')
        key, value = rest.sub('openclash.', '').split('=')
        key = key.sub('@config_subscribe[0]', SECTION)
        if op == 'set'
          config[key] = value.delete("'")
        else
          config.delete_if { |k, _| k == key || k.start_with?(key + '.') }
        end
      end
    end
    def system(cmd, arg, **)
      raise unless cmd == UPDATER
      @requested = arg
      true
    end
  end

  def setup
    @dir = Dir.mktmpdir
    @prior = OpenClashSync.send(:remove_const, :ROOT)
    OpenClashSync.const_set(:ROOT, File.join(@dir, 'private'))
    @url = 'https://service.test/subscriptions/' + 't' * 43 + '.yaml'
    @expected = Digest::SHA256.hexdigest(@url)
    @router = Router.new(Digest::SHA256.hexdigest('config'), @url)
    @data = @router.config
    @backup = 'c' * 24
  end

  def teardown
    OpenClashSync.send(:remove_const, :ROOT)
    OpenClashSync.const_set(:ROOT, @prior)
    FileUtils.remove_entry_secure(@dir)
  end

  def plan
    @router.perform('plan', @expected, nil, nil)
  end

  def test_alignment_is_pinned_scoped_and_reversible
    local = "dns: {}\nproxies: []\n"
    fresh = "dns: {enhanced-mode: redir-host}\nproxies: []\n"
    file = File.join(@dir,'home.yaml')
    File.binwrite(file,local)
    @data['config.config_path'] = file
    @router.instance_variable_set(:@path,file)
    @router.instance_variable_set(:@source,Digest::SHA256.hexdigest(local))
    @router.instance_variable_set(:@expected,@expected)
    @router.instance_variable_set(:@scoped,true)
    @router.instance_variable_set(:@guard,0)
    @router.instance_variable_set(:@name,'home')
    @router.instance_variable_set(:@download,fresh)
    meta={'record'=>'missing','backup'=>@backup,'path'=>file}
    @router.instance_variable_set(:@meta,meta)
    Dir.mkdir(OpenClashSync::ROOT,0o700)
    File.write(OpenClashSync::ROOT+'/state',meta.to_yaml)
    File.write(OpenClashSync::ROOT+'/refresh',@router.runner(meta))
    def @router.system(*cmd,**opts)
      Kernel.system(*cmd,**opts)
    end
    def @router.run_installed(value)
      replace_checked(@path,@source,@download)
      true
    end
    def @router.download_digest; Digest::SHA256.hexdigest(@download); end
    def @router.checksum(file)
      return 'a'*64 if file==OpenClashSync::UPDATER
      Digest::SHA256.file(file).hexdigest
    end
    def @router.inspect_state
      @meta=YAML.safe_load(File.read(OpenClashSync::ROOT+'/state'))
      {'enabled'=>true,'guard'=>0,'record'=>'matching'}
    end
    state=@router.inspect_state
    helper=File.binread(File.expand_path('../agent/openclash-sync.rb',__dir__))
    assert_raises(RuntimeError) { @router.align_source(state,'f'*64,helper) }
    @router.instance_variable_set(:@download,fresh+"rules: []\n")
    refute @router.mode_gap?
    @router.instance_variable_set(:@download,fresh)
    assert @router.mode_gap?
    result=@router.align_source(state,Digest::SHA256.hexdigest(fresh),helper)
    assert_equal fresh,File.read(file)
    assert_equal local,File.read(OpenClashSync::ROOT+'.align-'+result.fetch('alignment_backup')+'/source.yaml')
    assert_includes File.read(OpenClashSync::ROOT+'/refresh'),'exec ruby'
    assert_includes File.read(OpenClashSync::ROOT+'/refresh'),'sleep 20'
    # Upgrade a pinned earlier installation without losing the rollback copy.
    File.write(file,local)
    @router.instance_variable_set(:@source,Digest::SHA256.hexdigest(local))
    upgraded = @router.align_source(state,Digest::SHA256.hexdigest(fresh),helper+"\n")
    assert_equal helper,File.binread(OpenClashSync::ROOT+'.align-'+upgraded.fetch('alignment_backup')+'/align.rb')
    assert_equal helper+"\n",File.binread(OpenClashSync::ROOT+'/align.rb')
    assert_equal fresh,File.read(file)
    assert system('/bin/sh','-n',OpenClashSync::ROOT+'/refresh')
    File.write(file,local)
    @router.instance_variable_set(:@source,Digest::SHA256.hexdigest(local))
    @router.align_source(state,nil)
    assert_equal fresh,File.read(file)
    groups="proxy-groups: [{name: YouTube, type: fallback, proxies: [a, b]}]\n"
    changed=local+groups
    File.binwrite(file,changed)
    @router.instance_variable_set(:@source,Digest::SHA256.hexdigest(changed))
    next_body=fresh+groups.sub('[a, b]','[b, a]')
    @router.instance_variable_set(:@download,next_body)
    assert @router.timer_only_gap?
    refute @router.mode_gap?
    @router.align_source(state,Digest::SHA256.hexdigest(next_body),helper,nil,true)
    assert_equal changed,File.binread(file)
    assert_equal helper,File.binread(OpenClashSync::ROOT+'/align.rb')
    @router.instance_variable_set(:@download,next_body.sub('fallback','select'))
    refute @router.timer_only_gap?

  end

  def test_read_only_download_uses_only_the_saved_url
    @data['viawisp_sync'] = 'config_subscribe'
    @data['viawisp_sync.name'] = 'home'
    @data['viawisp_sync.address'] = @url
    bin = File.join(@dir, 'curl')
    File.write(bin, <<~'SH')
      #!/bin/sh
      case "$*" in *subscriptions*) exit 1;; esac
      read -r line
      case "$line" in *service.test/subscriptions/*.yaml*) printf 'config200';; *) exit 1;; esac
    SH
    File.chmod(0o700, bin)
    prior = ENV['PATH']
    ENV['PATH'] = @dir + ':' + prior
    result = @router.perform('verify_download', @expected, nil, nil)
    assert_equal Digest::SHA256.hexdigest('config'), result['download_digest']
    assert_equal Time.now.utc_offset, result['utc_offset']
    refute_includes result.to_s, @url
    assert_nil @router.requested
    File.write(bin, "#!/bin/sh\nread -r line\nexit 1\n")
    assert_equal({'reason'=>'download_failed'}, @router.perform('verify_download', @expected, nil, nil))
    @data['viawisp_sync.address'] = @url + 'other'
    assert_equal 'different', @router.perform('verify_download', @expected, nil, nil)['reason']
  ensure
    ENV['PATH'] = prior if prior
  end

  def test_refuse_conflicts_and_stale_plans
    old = plan['stamp']
    @data['@config_subscribe[1]'] = 'config_subscribe'
    @data['@config_subscribe[1].address'] = 'other'
    @data['viawisp_sync'] = 'config_subscribe'
    @data['viawisp_sync.name'] = 'home'
    assert_equal 'different', plan['reason']
    assert_equal 1, plan['others']
    @data.delete('@config_subscribe[1]')
    assert_equal 'different', plan['reason']
    @data['viawisp_sync.address'] = @url
    @data['viawisp_sync.keyword'] = 'filter'
    assert_equal 'transformed', plan['reason']
    @data.delete('viawisp_sync.keyword')
    assert_equal 'matching', plan['record']
    assert_equal 'changed', @router.perform('sync', @expected, old, @backup)['reason']
    refute File.exist?(OpenClashSync::ROOT)
    assert_nil @router.requested
  end

  def test_scoped_keeps_other_record_and_restores_only_own_timer
    @router.table = "5 2 * * * existing\n"
    @data['@config_subscribe[1]'] = 'config_subscribe'
    @data['@config_subscribe[1].address'] = 'other'
    @data['@config_subscribe[1].name'] = 'old'
    @data['viawisp_sync'] = 'config_subscribe'
    @data['viawisp_sync.name'] = 'home'
    @data['viawisp_sync.address'] = @url
    snapshot = plan
    assert snapshot['scoped']
    assert_equal 1, snapshot['others']
    assert_nil snapshot['reason']
    before = @data.dup
    original = File.method(:binread)
    fake = lambda { |path, *args| path == @data['config.config_path'] ? 'config' : original.call(path, *args) }
    File.stub(:binread, fake) do
      result = @router.perform('sync', @expected, snapshot['stamp'], @backup)
      assert_nil result['reason']
      assert result['enabled']
      refute result['global']
      assert_equal 60, result['minutes']
      assert_equal before, @data
      assert_nil @router.requested
      assert_match(/existing\n\d+ \* \* \* \* .*refresh/, @router.table)
      path = File.join(OpenClashSync::ROOT, 'refresh')
      refute_includes File.read(path), @url
      assert system('sh', '-n', path)
      reset = @router.perform('reschedule', @expected, result['stamp'], @backup)
      assert_nil reset['reason']
      assert_equal @backup, reset['backup']
      assert_equal 1, @router.table.scan('/refresh').size
      assert_match(/logger -t viawisp-sync rc=/, @router.table)
      @router.table += "10 4 * * * user\n"
      assert_nil @router.perform('unsync', @expected, result['stamp'], @backup)['reason']
      assert_equal "5 2 * * * existing\n10 4 * * * user\n", @router.table
      assert_equal before, @data
    end
  end

  def test_roundtrip
    before = @data.dup
    snapshot = plan
    assert_equal 'missing', snapshot['record']
    assert_nil snapshot['reason']
    original = File.method(:binread)
    fake = lambda { |path, *args| path == @data['config.config_path'] ? 'config' : original.call(path, *args) }
    File.stub(:binread, fake) do
      result = @router.perform('sync', @expected, snapshot['stamp'], @backup)
      assert_nil result['reason']
      assert_equal @backup, result['backup']
      assert_equal 60, result['minutes']
      assert_equal @data['config.config_path'], @router.requested
      assert_equal 'matching', result['record']
      assert_equal true, result['enabled']
      refute_includes result.to_s, @url
      assert_equal 0o600, File.stat(File.join(OpenClashSync::ROOT, 'previous.yaml')).mode & 0o777
      assert_nil @router.perform('unsync', @expected, result['stamp'], @backup)['reason']
      assert_equal before, @data
      refute File.exist?(OpenClashSync::ROOT)
    end
  end
end
