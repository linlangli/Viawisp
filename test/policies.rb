# Run without ClashX, a terminal, or network access.
require 'minitest/autorun'
require 'json'
require 'digest'
require 'uri'
require 'tmpdir'
require 'fileutils'
require_relative '../lib/ip_reputation'
require_relative '../lib/profile'
require_relative '../lib/saved_profiles'
require_relative '../lib/run_state'
require_relative '../lib/schedule'
require_relative '../lib/measurements'
require_relative '../lib/auto_ranking'
require_relative '../lib/core/candidate_validation'
require_relative '../lib/subscription_check'
require_relative '../lib/subscription_publishing'

class CandidateValidationTest < Minitest::Test
  def config
    {'proxies' => %w[A B C].map { |name| {'name' => name} },
     'listeners' => %w[A B C].map { |name| {'proxy' => name} }}
  end

  def error(text, status = 1)
    [%Q(time="now" level=error msg="proxy #{text}"\nconfiguration file test.yaml test failed\n), status]
  end

  def test_success_is_a_single_check_and_isolation_is_opt_in
    calls = 0
    original = config
    checked, excluded = CandidateValidation.verify(original, isolate: true) { calls += 1; ['', 0] }
    assert_same original, checked
    assert_empty excluded
    assert_equal 1, calls
    assert_raises(CandidateValidation::Rejected) do
      CandidateValidation.verify(original) { calls += 1; error('1: unsupport proxy type: fake') }
    end
    assert_equal 2, calls
  end

  def test_independent_confirmation_does_not_depend_on_error_wording
    original = config
    checked_configs = []
    checked, excluded = CandidateValidation.verify(original, isolate: true) do |data|
      checked_configs << data
      invalid = data['proxies'].any? { |node| node['name'] == 'B' && node['type'] != 'direct' }
      invalid ? error('unknown protocol-specific validation message') : ['', 0]
    end
    assert_equal %w[B], excluded.map { |node| node['name'] }
    assert_equal %w[A C], checked['listeners'].map { |l| l['proxy'] }
    assert_same checked, checked_configs.last
    trials = checked_configs.select { |item| item['proxies'].map { |n| n['name'] } == ['B'] }
    assert_equal [nil, 'direct', nil], trials.map { |sample| sample['proxies'][0]['type'] }
    assert_equal config, original
  end

  def test_ambiguous_environmental_and_transient_failures_do_not_exclude
    invalid = error('0: has unset fields: server')
    ok = ['', 0]
    single = {'proxies' => [{'name' => 'X'}], 'listeners' => [{'proxy' => 'X'}]}
    [[error('1: i/o timeout')], [error('invalid port', nil)], [['kernel failed', 1]],
     [invalid, ok], [invalid, invalid, invalid], [invalid, invalid, ok, ok],
     [invalid, invalid, ok, error('different failure')]].each do |replies|
      failure = assert_raises(CandidateValidation::Rejected) do
        CandidateValidation.verify(single, isolate: true) { replies.shift || ok }
      end
      assert_empty replies
      refute_equal 'kernel_all_invalid', failure.code
    end
    assert_raises(CandidateValidation::Rejected) do
      CandidateValidation.verify(config, isolate: true) do |data|
        data['proxies'].size > 1 ? error('duplicate name') : ok
      end
    end
  end

  def test_dependencies_are_never_isolated_by_removing_their_target
    input = config
    input['proxies'].last['dialer-proxy'] = 'B'
    failure = assert_raises(CandidateValidation::Rejected) do
      CandidateValidation.verify(input, isolate: true) do |data|
        names = data['proxies'].map { |n| n['name'] }
        refute_equal ['C'], names
        if names.include?('B') && data['proxies'].none? { |n| n['type'] == 'direct' }
          error('invalid port')
        elsif names.include?('C') && !names.include?('B')
          error('dialer-proxy unavailable')
        else
          ['', 0]
        end
      end
    end
    assert_equal 'kernel_conflict', failure.code
    assert_equal 3, input['proxies'].size
  end

  def test_duplicate_names_and_missing_dependencies_have_distinct_diagnostics
    %w[kernel_name_conflict kernel_dependency].each do |code|
      data = config
      if code == 'kernel_name_conflict'
        data['proxies'].last['name'] = data['listeners'].last['proxy'] = 'B'
      else
        data['proxies'].last['dialer-proxy'] = 'absent'
      end
      calls = 0
      exception = assert_raises(CandidateValidation::Rejected) do
        CandidateValidation.verify(data, isolate: true) { calls += 1; error('unknown rejection') }
      end
      assert_equal code, exception.code
      assert_equal 1, calls
    end
  end

  def test_protocol_and_field_diagnostics_are_advisory_and_opaque
    {'unsupport proxy type: private' => 'kernel_protocol', 'invalid port: private' => 'kernel_parameter',
     'new message with private data' => 'kernel_config'}.each do |text, code|
      reasons = {}
      _, excluded = CandidateValidation.verify(config, isolate: true, reasons: reasons) do |data|
        bad = data['proxies'].any? { |n| n['name'] == 'A' && n['type'] != 'direct' }
        bad ? error(text) : ['', 0]
      end
      assert_equal 1, excluded.size
      assert_equal({'A' => code}, reasons)
    end
  end

  def test_download_counts_only_identifiable_emergency_nodes
    nodes = [{'name' => '🆘 Viawisp 应急节点', 'type' => 'vless', 'ws-opts' => {'path' => '/viawisp-emergency'}}]
    nodes << nodes.first.merge('ws-opts' => {'path' => '/other'})
    nodes << nodes.first.merge('type' => 'http')
    result = SubscriptionCheck.validate(Struct.new(:body).new({'proxies' => nodes}.to_yaml))
    assert_equal [3, 1], result.values_at('nodes', 'emergency_nodes')
  end

  def test_same_counts_cannot_certify_a_stale_download
    body = "proxies: [{name: current, type: direct}]\n"
    stale = body.sub('current', 'old')
    response = Struct.new(:code, :body).new('200', stale)
    client = Struct.new(:use_ssl, :open_timeout, :read_timeout, :response) do
      def get(_path)
        response
      end
    end.new(nil, nil, nil, response)
    Net::HTTP.stub(:new, client) do
      args = [URI('https://fixture.invalid'), 't' * 43]
      expected = Digest::SHA256.hexdigest(body)
      assert_equal 1, SubscriptionCheck.download(*args)['nodes']
      assert_raises(SubscriptionCheck::InvalidContent) { SubscriptionCheck.download(*args, expected: expected) }
      response.body = body
      result = SubscriptionCheck.download(*args, expected: expected)
      assert_equal true, result['edition_match']
      refute_includes result.to_s, expected
    end
  end
end

class AutoRankingTest < Minitest::Test
  def sample(name, delays = [100, 100, 100], secondary: 100, purity: 50, tor: false)
    net = Measurements.network(delays)
    net['secondary_ms'] = secondary unless secondary == :unknown
    {'name' => name, 'key' => name, 'reachable' => delays.first(2).compact.any?, 'network' => net,
     'reputation' => {purity: purity, flags: {'tor' => tor}}}
  end

  def rank(*rows, past: {})
    AutoRanking.rank(rows.map { |n| n['name'] }, rows, past)
  end

  def test_availability_precedes_speed_and_purity
    stable = sample('stable', [400, 400, 400], purity: 5)
    flaky = sample('flaky', [20, nil, 20], purity: 100)
    partial = sample('partial', [20, 20, 20], secondary: nil)
    assert_equal %w[stable flaky partial], rank(partial, flaky, stable)
    assert_empty rank(sample('offline', [nil, nil, 20]), sample('fluke', [30, nil, nil], secondary: nil))
    assert_equal ['budget'], rank(sample('budget', [60], secondary: :unknown))
    assert_empty AutoRanking.rank([], [stable], {})
  end

  def test_performance_history_risk_and_consistent_ties
    base = sample('base', purity: 10)
    assert_equal 'base', rank(base, sample('slow', [900, 900, 900], purity: 100)).first
    assert_equal 'base', rank(sample('spiky', [3000, 40, 40], purity: 100), base).first
    assert_equal 'base', rank(sample('unstable', purity: 100), base, past: {'unstable' => [1, 20]}).first
    assert_equal 'base', rank(sample('backup', secondary: 1400), base).first
    assert_equal %w[clean unknown base tor], rank(base, sample('clean', purity: 90),
                                                  sample('tor', purity: 95, tor: true), sample('unknown', purity: nil))
    assert_equal %w[a b], rank(sample('b'), sample('a'))
  end
end

class MeasurementsTest < Minitest::Test
  def test_quota_and_multiplier
    quota = Measurements.quota('TOTAL=1000; download=100; upload=200; expire=0; secret=private')
    assert_equal 700, quota['remaining_bytes']
    assert_equal 70, quota['remaining_percent']
    refute quota.key?('expires_at')
    refute quota.key?('secret')
    assert_empty Measurements.quota(nil)
    refute Measurements.quota('download=100; total=1000').key?('remaining_bytes')
    refute Measurements.quota('upload=0; download=0; total=0').key?('remaining_bytes')
    assert_equal 0.5, Measurements.multiplier('JP [0.5x]')
    assert_equal 2, Measurements.multiplier('日本 倍率：2')
    assert_equal 1.25, Measurements.multiplier('JP x1.25')
    assert_equal 3, Measurements.multiplier('JP ×3')
    assert_nil Measurements.multiplier('JP 1920x1080')
    assert_nil Measurements.multiplier('JP 1x 2x')
  end

  def test_missing_delay_is_not_zero
    result = Measurements.network([0, nil, 20])
    assert_equal 10, result['median_ms']
    assert_equal 20, result['jitter_ms']
    assert_equal 66.67, result['success_percent']
    assert_nil Measurements.network([nil, nil, nil])['median_ms']
    assert_nil Measurements.network([nil, nil, 1])['jitter_ms']
  end
end

class PolicyTest < Minitest::Test
  include PilotSubscriptionPublishing
  include PilotProfile
  include PilotSavedProfiles
  include PilotRunState

  def setup
    @dir = Dir.mktmpdir('pilot-policy-test-')
    constants = {STATE: @dir, CORE: RbConfig.ruby, ROOT: @dir, TARGET: File.join(@dir, 'target.yaml'),
                 REGISTRY: File.join(@dir, 'subscriptions.json'), PROXY_DOMAINS: File.join(@dir, 'domains.json'),
                 DEFAULT_BASE: File.join(@dir, 'base.yaml'), TIMEOUT: 5000, TEST_URL: 'http://example.test/204',
                 AI_TEST_URL: 'http://example.test/ai'}
    @constants = constants.keys
    constants.each { |key, value| Object.const_set(key, value) }
  end

  def teardown
    @constants.each { |key| Object.send(:remove_const, key) }
    FileUtils.remove_entry(@dir)
  end

  def proxy_domains
    ['example.org']
  end

  def active_port
    9090
  end

  def test_migration_and_explicit_empty_list
    custom = {'name' => '原分组', 'type' => 'select', 'source' => 'all', 'domains' => []}
    File.write(File.join(STATE, 'groups.json'), JSON.generate([custom]))
    assert_equal default_groups + [custom], custom_groups
    File.write(group_path, '[]')
    assert_empty custom_groups
    assert_equal 'MATCH,REJECT', configured_rules.last
  end

  def test_optional_youtube_role_and_psn_suffixes
    original = configured_rules(default_groups)
    assert_includes original, 'RULE-SET,youtube_domain,Proxies'
    common = {'type' => 'select', 'source' => 'all', 'include' => %w[自动切换 DIRECT]}
    specs = default_groups + [common.merge('name' => 'YouTube', 'roles' => ['youtube'], 'domains' => []),
                              common.merge('name' => 'PS5', 'domains' => %w[playstation.net playstation.com sonyentertainmentnetwork.com])]
    assert_equal %w[自动切换 DIRECT A], compile_groups(specs, %w[A], []).last['proxies']
    rules = configured_rules(specs)
    assert_includes rules, 'RULE-SET,youtube_domain,YouTube'
    assert_includes rules, 'DOMAIN-SUFFIX,playstation.net,PS5'
    assert_equal original, rules.reject { |r| r.end_with?(',PS5') }.map { |r| r.sub(/,YouTube$/, ',Proxies') }
    specs.last['roles'] = ['youtube']
    assert_raises(RuntimeError) { validate_groups(specs) }
  end

  def test_google_access_is_scoped_and_never_exports_local_dns
    specs = default_groups
    specs.first['name'] = '线路选择'
    specs << {'name' => 'YouTube', 'roles' => ['youtube'], 'domains' => []}
    File.write(group_path, JSON.generate(specs))
    initial = configured_rules
    build = lambda do
      published_profile('dns' => {'listen' => '0.0.0.0:5353', 'hosts' => {'private' => 'local'}},
                        'rules' => configured_rules, 'proxies' => [{'name'=>'example', 'type'=>'direct'}],
                        'proxy-groups' => [{'name'=>'线路选择', 'type'=>'select'}])
    end
    refute build.call.key?('dns')
    @policy = {'google_access' => true}
    doc = build.call
    assert_equal initial, doc['rules'] - GoogleAccess.rules('线路选择')
    assert_equal GoogleAccess.rules('线路选择').sort, (doc['rules'] - initial).sort
    assert_operator doc['rules'].index('RULE-SET,ai,Ai'), :<,
                    doc['rules'].index('DOMAIN-SUFFIX,example.org,线路选择')
    assert_includes doc['rules'], 'RULE-SET,youtube_domain,YouTube'
    refute doc['dns'].key?('listen')
    assert_equal ['system'], doc['dns']['nameserver']
    assert_equal ['system'], doc['dns']['proxy-server-nameserver']
    resolvers = doc['dns']['nameserver-policy']
    assert_equal %w[+.gmail.com +.google.com +.googleapis.com +.googleusercontent.com +.gstatic.com], resolvers.keys.sort
    assert_equal %w[https://8.8.8.8/dns-query#线路选择 https://1.1.1.1/dns-query#线路选择], resolvers['+.google.com']
    report = SubscriptionCheck.validate(Struct.new(:body).new(YAML.dump(doc)))
    assert_equal true, report['google_access']
    refute_includes report.to_json, 'dns-query'
    doc['rules'].unshift('RULE-SET,google-cn_domain,DIRECT')
    refute GoogleAccess.verified?(doc)
    doc['rules'].shift
    resolvers['+.google.com'] = ['system']
    refute GoogleAccess.verified?(doc)
    assert_raises(ArgumentError) { GoogleAccess.dns('REJECT') }
    assert_raises(ArgumentError) { GoogleAccess.dns('Proxies&skip-cert-verify') }
    @policy = {'google_access' => false}
    assert_equal initial, configured_rules
    refute build.call.key?('dns')
  end

  def test_domain_routing_and_dns_are_independent
    specs = default_groups
    specs << {'name'=>'工作', 'type'=>'select', 'source'=>'all', 'domains'=>['docs.example.com']}
    File.write(group_path, JSON.generate(specs))
    @policy = {'google_access'=>true,
               'routing'=>{'exact'=>{'accounts.google.com'=>'Ai', 'login.example.com'=>'工作'},
                           'suffix'=>{'example.com'=>'Proxies', 'docs.example.com'=>'工作'},
                           'dns'=>{'+.example.com'=>'工作'}},
               'route_templates'=>{'office'=>{'suffix'=>{'work.org'=>'工作'}}}}
    doc = published_profile('rules'=>configured_rules, 'proxy-groups'=>specs,
                            'proxies'=>[{'name'=>'example','type'=>'direct'}])
    assert_equal ['DOMAIN,accounts.google.com,Ai'], doc['rules'].grep(/,accounts\.google\.com,/)
    assert SubscriptionCheck.route_match?(doc, 'accounts.google.com', 'Ai')
    assert SubscriptionCheck.route_match?(doc, 'mail.google.com', 'Proxies')
    assert SubscriptionCheck.route_match?(doc, 'login.example.com', '工作')
    assert SubscriptionCheck.route_match?(doc, 'docs.example.com', '工作')
    assert SubscriptionCheck.route_match?(doc, 'sub.work.org', '工作')
    refute SubscriptionCheck.route_match?(doc, 'x.login.example.com', '工作')
    assert_equal GoogleAccess.dns('Proxies')['nameserver-policy']['+.google.com'],
                 doc['dns']['nameserver-policy']['+.google.com']
    assert doc['dns']['nameserver-policy']['+.example.com'].all? { |url| url.end_with?('#工作') }
    assert GoogleAccess.verified?(doc)
    result = SubscriptionCheck.validate(Struct.new(:body).new(YAML.dump(doc)),
                                        route: {'domain'=>'accounts.google.com','target'=>'Ai'})
    assert_equal true, result['route_match']
    refute_includes result.to_json, 'accounts.google.com'
    @policy = {'google_access'=>true,'google_dns'=>false}
    refute published_profile({}).key?('dns')
    assert_includes configured_rules, 'DOMAIN,accounts.google.com,Proxies'
    @policy = {'google_dns'=>true}
    assert_equal GoogleAccess.dns('Proxies'), published_profile({})['dns']
    refute_includes configured_rules, 'DOMAIN,accounts.google.com,Proxies'
    @policy = {'google_access'=>true,'routing'=>{'suffix'=>{'google.com'=>'Ai'}}}
    assert_empty configured_rules.grep(/,accounts\.google\.com,/)
    assert_includes configured_rules, 'DOMAIN-SUFFIX,google.com,Ai'
  end

  def test_dynamic_members_and_default_routes
    specs = default_groups
    ai = specs.find { |g| g['name'] == 'Ai' }
    ai.merge!('name' => '应用', 'type' => 'url-test', 'source' => 'all',
              'check' => {'url' => 'https://example.test/ping', 'interval' => 60, 'timeout' => 800, 'expected-status' => 201})
    compiled = compile_groups(specs, ['唯一可用'], [])
    group = compiled.find { |g| g['name'] == '应用' }
    assert_equal [['唯一可用'], 'url-test', 201, 60], group.values_at('proxies', 'type', 'expected-status', 'interval')
    assert_includes configured_rules(specs), 'RULE-SET,ai,应用'
    ai['source'] = 'selected'
    ai['members'] = ['坏节点']
    assert_equal ['REJECT'], compile_groups(specs, ['唯一可用'], []).find { |g| g['name'] == '应用' }.fetch('proxies')
    ai['include'] = ['应用']
    assert_raises(RuntimeError) { validate_groups(specs) }
  end

  def test_device_selection_keeps_candidates_and_validates_tolerance
    g = default_groups[1].merge('type' => 'url-test', 'check' => {'tolerance' => 50})
    group = compile_groups([g], %w[B A C], [], %w[A])[0]
    assert_equal %w[B A C], group['proxies']
    assert_equal [50, false, 300, TEST_URL], group.values_at('tolerance', 'lazy', 'interval', 'url')
    assert_equal ['REJECT'], compile_groups([g], [], [])[0]['proxies']
    assert_raises(RuntimeError) { validate_groups([g.merge('type' => 'fallback')]) }
    [-1, 65_536, '10', 2.5, nil].each do |value|
      assert_raises(RuntimeError) { validate_groups([g.merge('check' => {'tolerance' => value})]) }
    end
    assert_equal 0, compile_groups([g.merge('check' => {'tolerance' => 0})], ['A'], [])[0]['tolerance']
  end

  def test_auto_source_is_independent_of_manual_and_ai_order
    specs = default_groups
    specs[1]['source'] = 'auto'
    groups = compile_groups(specs, %w[A B C], %w[C A], %w[B A])
    assert_equal %w[自动切换 A B C], groups[0]['proxies']
    assert_equal %w[B A], groups[1]['proxies']
    assert_equal %w[C A], groups[2]['proxies']
    assert_equal %w[REJECT], compile_groups(specs, %w[A], %w[A], [])[1]['proxies']
  end

  def test_rule_precedence_and_sensitive_diff
    File.write(File.join(STATE, 'domain-overrides.json'), JSON.generate([
      {'kind' => 'DOMAIN-SUFFIX', 'value' => 'example.org', 'target' => 'DIRECT'},
      {'kind' => 'DOMAIN-SUFFIX', 'value' => 'ads.example.org', 'target' => 'REJECT'}]))
    rules = configured_rules
    assert_equal %w[DOMAIN-SUFFIX,ads.example.org,REJECT DOMAIN-SUFFIX,example.org,DIRECT], rules.first(2)
    cfg = {'proxies' => [], 'proxy-groups' => [], 'rules' => rules}
    diff, = capture_io { print_diff(profile_summary(cfg), profile_summary(cfg.merge('dns' => {'secret' => 'PRIVATE'}, 'mixed-port' => 1234, 'rule-providers' => {}))) }
    %w[dns mixed-port rule-providers].each { |key| assert_includes diff, key }
    refute_includes diff, 'PRIVATE'
  end

  def test_preview_dependency_changes
    previous = preview_inputs
    File.write(group_path, '[]')
    refute_equal previous, preview_inputs
    previous = preview_inputs
    File.write(TARGET, 'changed')
    refute_equal previous, preview_inputs
  end

  def test_schedule_command_is_explicit_and_plist_is_valid
    xml = PilotSchedule.plist(17)
    assert_includes xml, '<integer>1020</integer>'
    assert_includes xml, '<string>sync</string>'
    refute_includes xml, 'API_SECRET'
    path = File.join(@dir, 'job.plist')
    File.write(path, xml)
    assert system('/usr/bin/plutil', '-lint', path, out: File::NULL) if RUBY_PLATFORM.include?('darwin')
  end
end

class IpReputationTest < Minitest::Test
  def test_weighting_and_fallback
    pc = {'detections' => {'risk' => 0}}
    ip = {'fraudScore' => 50, 'countryCode' => 'jp'}
    assert_equal 70, IpReputation.combine(ip, pc)[:purity]
    assert_equal 100, IpReputation.combine({'fraudScore' => -1}, pc)[:purity]
    assert_equal 50, IpReputation.combine(ip, {})[:purity]
    assert_equal 'JP', IpReputation.combine(ip, {})[:country]
    assert_nil IpReputation.combine({'fraudScore' => '0'}, {'detections' => {'risk' => 101}})[:purity]
    assert_equal 0, IpReputation.combine({'fraudScore' => 100}, {})[:purity]
  end

  def test_ippure_requires_an_exit_address
    assert_nil IpReputation.parse_ippure('<html>')
    assert_nil IpReputation.parse_ippure('{"ip":"999.1.1.1","fraudScore":0}')
    assert_nil IpReputation.parse_ippure('{"ip":"192.0.2.1/24"}')
    assert_equal '2001:db8::1', IpReputation.parse_ippure('{"ip":"2001:db8:0::1"}').first
  end
end

require_relative '../lib/ai_ranking'

class AiRankingTest < Minitest::Test
  def rank(*nodes)
    reputation = nodes.map { |name, _, _, purity, country| [name, {purity: purity, country: country || 'JP'}] }.to_h
    AiRanking.rank(nodes.map { |node| node.first(3) }, reputation)
  end

  def test_japan_sample
    rows = rank(['E1', 3, 432, 72.4], ['E2', 3, 1903, 96.4],
                ['E3', 3, 596, 59.8], ['E4', 3, 1739, 46])
    assert_equal %w[E2 E1 E3 E4], rows.map { |r| r[:name] }
    assert_equal [90.11, 83.44, 73.13, 60.08], rows.map { |r| r[:score].round(2) }
    assert_equal ['首选', '备用', '备用 · 纯净度偏低', '备用 · 纯净度偏低'], rows.map { |r| r[:status] }
  end

  def test_configurable_ai_policy
    rows = [['east', 3, 900], ['west', 3, 50]]
    facts = {'east' => {country: 'JP', purity: 90}, 'west' => {country: 'US', purity: 72}}
    policy = {'countries' => %w[JP US], 'weights' => {'purity' => 10, 'connectivity' => 10, 'latency' => 80}}
    assert_equal 'west', AiRanking.rank(rows, facts, policy).first[:name]
    assert_equal 'east', AiRanking.rank(rows, facts, policy.merge('min_purity' => 80)).first[:name]
    assert_equal 'east', AiRanking.rank(rows, facts).first[:name]
  end

  def test_thresholds_override_score
    rows = rank(['partial', 2, 10, 100], ['slow', 3, 3001, 100], ['pass', 3, 3000, 60])
    assert_equal 'pass', rows.first[:name]
    assert_operator rows.first[:score], :<, rows.last[:score]
    assert_includes rows[1][:status], '延迟过高'
    assert_includes rows[2][:status], '探测未全通过'
  end

  def test_fallback_and_exclusions
    rows = rank(['unknown', 3, 0, nil], ['low', 3, 100, 45], ['failed', 0, nil, 100], ['US', 3, 1, 100, 'US'])
    assert_equal %w[unknown low], rows.map { |r| r[:name] }
    assert_equal '降级首选 · 纯净度未知', rows.first[:status]
    assert_equal 70, rows.first[:score]
    assert_empty rank(['failed', 0, nil, 100])
  end
end

require_relative '../lib/capabilities/builtins'
require_relative '../lib/core/selection'

class CapabilityContractTest < Minitest::Test
  def test_registered_collectors_restrict_execution_before_side_effects
    registry = CapabilityRegistry.new
    calls = []
    registry.register(:example, scope: :node, origins: [:device], provides: ['example.ms']) do |value:|
      calls << value
      {'ms' => value}
    end
    assert_raises(ArgumentError) { registry.call(:example, origin: :server, value: 1) }
    assert_raises(KeyError) { registry.call(:missing, origin: :device) }
    assert_raises(ArgumentError) { registry.register(:example, scope: :node, provides: ['other']) {} }
    metrics = MetricSet.new(origin: :device)
    metrics.add('example', registry.call(:example, origin: :device, value: 0))
    assert_equal 0, metrics['example.ms']
    assert_equal [0], calls
  end

  def test_unified_metrics_preserve_unknown_unmeasured_failure_and_expiry
    sample = {'samples_ms' => [nil, 0, 10], 'node_id' => 'example', 'youtube' => {'error' => 'sample_changed'},
              'download' => {'mbps' => 24}, 'reputation' => {purity: nil, flags: {'tor' => false}}}
    facts = MetricSet.from(sample, origin: :device, device: 'a', network: 'home', measured_at: 50)
    assert_equal 5, facts['network.median_ms']
    assert_equal 'ms', facts.point('network.jitter_ms').unit
    assert_equal false, facts['ip.flags.tor']
    assert_equal :unknown, facts.point('ip.purity').status
    assert_equal :unmeasured, facts.point('chatgpt.available').status
    assert_equal :failed, facts.point('youtube.stalls').status
    assert_equal 'Mbps', facts.point('download.mbps').unit
    assert_equal :expired, facts.point('download.mbps', max_age: 5, now: 56).status
    assert_equal %w[a home example], [facts.device, facts.network, facts.node_id]
    quota = MetricSet.from({'fetched_at' => 10, 'quota' => {'remaining_bytes' => 0}}, origin: :server, measured_at: 100)
    assert_equal 0, quota['provider.remaining_bytes']
    assert_equal :expired, quota.point('provider.remaining_bytes', max_age: 60, now: 101).status
  end

  def test_initial_failure_is_final_and_ai_is_opt_in
    row = {'network' => Measurements.network([nil, nil, 5]), 'reachable' => false}
    refute NodeSelection.eligible?(MetricSet.from(row, origin: :server), {})
    jp = {'name' => 'example | JP01'}
    us = {'name' => 'example | US01'}
    refute NodeSelection.ai_candidate?(jp, {}, [{'source' => 'auto'}])
    groups = [{'source' => 'ai'}]
    assert NodeSelection.ai_candidate?(jp, {}, groups)
    refute NodeSelection.ai_candidate?(us, {}, groups)
    assert NodeSelection.ai_candidate?(us, {'ranking' => {'countries' => ['US']}}, groups)
  end
end

class StrategyTest < Minitest::Test
  include PilotProfile

  def test_strategy_reuse_filtered_tiers_missing_values_and_stable_ties
    catalog = [{origins: [:server], types: {'ip.country' => :string, 'ip.purity' => :number,
                                            'network.median_ms' => :number, 'ip.exit_id' => :string}}]
    spec = {'filters' => [{'metric' => 'ip.purity', 'gte' => 50}],
            'tiers' => [[{'metric' => 'ip.country', 'eq' => 'JP'}]],
            'score' => [{'metric' => 'network.median_ms', 'prefer' => 'lower', 'weight' => 60, 'min' => 0, 'max' => 500},
                        {'metric' => 'ip.purity', 'prefer' => 'higher', 'weight' => 40, 'min' => 0, 'max' => 100}],
            'select' => {'limit' => 3, 'distinct_by' => 'ip.exit_id'}}
    strategy = GroupStrategy.new(spec, catalog)
    facts = {}
    [['US', 1, 99, 'a'], ['JP-A', 100, 70, 'b'], ['JP-B', 120, 95, 'b'],
     ['JP-C', 120, 95, 'c'], ['JP-D', nil, 100, 'd'], ['JP-E', 1, 49, 'e']].each do |name, ms, purity, ip|
      facts[name] = MetricSet.from({'network' => {'median_ms' => ms},
        'reputation' => {country: name[0, 2], purity: purity, exit_id: ip}}, origin: :server)
    end
    groups = %w[all keyword].map { |source| {'name' => source, 'source' => source, 'type' => 'select',
      'strategy' => 'fast', 'keyword' => 'JP', 'domains' => []} }
    result = compile_groups(groups, facts.keys, [], strategies: {'fast' => strategy}, facts: facts)
    assert_equal [%w[JP-B JP-C US], %w[JP-B JP-C]], result.map { |g| g['proxies'] }
    assert_equal %w[US JP-A JP-B JP-C JP-D JP-E], facts.keys
  end

  def test_scheduler_reuses_only_same_round_and_slot_including_failures
    registry = CapabilityRegistry.new
    calls = []
    registry.register(:probe, scope: :node, provides: ['test.value'], on_demand: -> { {} }) do |port:, name:|
      calls << [port, name]
      nil
    end
    scheduler = ProbeScheduler.new(registry, origin: :server)
    scheduler.each([1, 2, 3]) { scheduler.collect(:probe, port: 1, name: 'a') }
    scheduler.supplement({'test.value' => %w[a a b]}, 1) { |_, _, data| assert_nil data }
    assert_equal [[1, 'a'], [1, 'b']], calls
    scheduler.collect(:probe, port: 1, name: 'a', slot: :retry)
    ProbeScheduler.new(registry, origin: :server).collect(:probe, port: 1, name: 'a')
    assert_equal 4, calls.size
    scheduler.each([1], budget: 0) { flunk 'expired budget' }
  end
end

class MeasurementUsageTest < Minitest::Test
  def test_device_experience_requires_fresh_matching_observations
    row = {'samples_ms' => [1, 2, 3], 'measured_at' => 100, 'device' => 'a', 'network_id' => 'wifi'}
    args = {usage: :user_experience, device: 'a', network: 'wifi', now: 120}
    key = 'network.median_ms'
    data = MetricSet.from(row, origin: :device)
    assert_equal 2, data.point(key, **args).value
    assert_equal :wrong_scope, data.point(key, **args.merge(device: 'b')).status
    assert_equal :wrong_scope, data.point(key, **args.merge(network: 'office')).status
    assert_nil data.point(key, **args.merge(now: 1900)).value
    assert_equal :wrong_origin, MetricSet.from(row, origin: :server).point(key, **args).status
    assert_raises(ArgumentError) { MetricSet.from(row.merge('origin' => 'server'), origin: :device) }
    registry = CapabilityRegistry.new
    registry.register(:probe, scope: :node, provides: [key]) { flunk 'wrong origin must not run' }
    assert_raises(ArgumentError) { registry.call(:probe, origin: :server, usage: :user_experience) }
  end
end

class ExtensionCatalogTest < Minitest::Test
  def definitions
    JSON.parse(File.read(File.expand_path('../router/catalog.json', __dir__)))
  end

  def test_custom_capability_and_scene_share_one_declaration
    data = definitions
    data['capabilities'] << {'id'=>'demo', 'scope'=>'node', 'origins'=>['server'],
                             'adapter'=>'engine', 'cost'=>'standard', 'types'=>{'demo.ready'=>'boolean'}}
    data['scenes'] << {'id'=>'example', 'execution'=>'server', 'adapter'=>'auto',
                       'requires'=>['demo'], 'optional'=>[]}
    catalog = ExtensionCatalog.new(data)
    registry = CapabilityRegistry.new
    catalog.bind(registry, :demo) { |value:| value }
    assert registry.call(:demo, origin: :server, value: true)
    assert_equal :boolean, registry.fetch(:demo).types['demo.ready']
    assert_raises(ArgumentError) { catalog.bind(registry, :playback) { flunk } }
    data['capabilities'].pop
    assert_raises(ArgumentError) { ExtensionCatalog.new(data) }
  end

  def test_invalid_contracts_are_rejected
    data = definitions
    data['scenes'] << data['scenes'].first
    assert_raises(ArgumentError) { ExtensionCatalog.new(data) }
    data = definitions
    data['capabilities'].find { |c| c['id'] == 'udp_echo' }['origins'] = ['server']
    assert_raises(ArgumentError) { ExtensionCatalog.new(data) }
  end
end

class QuotaLabelTest < Minitest::Test
  include PilotProfile

  def test_first_survivors_and_references
    names = ['JP【纯净度 90/100】', 'HK', 'US', 'backup']
    nodes = names.map { |n| {'name' => n} }
    nodes.last['dialer-proxy'] = names.first
    config = {'proxies' => nodes, 'proxy-groups' => [{'name' => 'Auto', 'proxies' => names.reverse}]}
    metadata = {'JP' => {'source' => 'A'}, 'HK' => {'source' => 'A'}, 'US' => {'source' => 'B'}}
    sources = [{'name' => 'A', 'quota' => {'expires_at' => 86400 * 4, 'remaining_bytes' => 2**30}},
               {'name' => 'B', 'state' => 'cache', 'quota_hint' => {'remaining_bytes' => 2**29}}]
    QuotaLabel.apply(config, sources, metadata, {'JP' => names.first}, {}, 0)
    final = nodes.map { |n| n['name'] }
    assert_equal ['JP【纯净度 90/100】【套餐 剩余 4天 · 1.0GB】', 'HK', 'US【套餐 缓存 剩余 512.0MB】', 'backup'], final
    assert_equal final.reverse, config['proxy-groups'].first['proxies']
    assert_equal final.first, nodes.last['dialer-proxy']
    assert_equal 'JP', plain_node(final.first)
  end

  def test_prefix_and_collision
    config = {'proxies' => [{'name' => 'JP'}], 'proxy-groups' => [{'name' => '【套餐 剩余 4天】JP'}]}
    QuotaLabel.apply(config, [{'name' => 'A', 'quota' => {'expires_at' => 345600}}],
                     {'JP' => {'source' => 'A'}}, {}, {'position' => 'prefix'}, 0)
    name = config['proxies'][0]['name']
    assert_equal '【套餐 剩余 4天 · 2】JP', name
    assert_equal 'JP', plain_node(name)
  end

  def test_information_nodes_and_reset
    nodes = ['剩余流量：1.5 GB', '套餐到期：2030-01-01', '距离下次重置剩余：12天', 'JP'].map { |n| {'name' => n} }
    hint = QuotaLabel.extract(nodes)
    assert_equal 1.5 * 2**30, hint['remaining_bytes']
    assert_equal Time.new(2030, 1, 1, 23, 59, 59, '+08:00').to_i, hint['expires_at']
    assert_equal [{'name' => 'JP'}], nodes
    assert_empty QuotaLabel.extract(['剩余流量:1GB', '剩余流量:2GB', '套餐到期:2025-02-30', '下次重置:1天'].map { |n| {'name' => n} })
  end

  def test_modes_thresholds_and_precedence
    src = {'quota_hint' => {'remaining_bytes' => 1}, 'quota' => {'expires_at' => 36000, 'remaining_bytes' => 2**30, 'remaining_percent' => 10}}
    assert_nil QuotaLabel.label({}, {}, 0)
    assert_nil QuotaLabel.label(src, {'mode' => 'off'}, 0)
    assert_equal '【套餐 ⚠️ 剩余 10小时】', QuotaLabel.label(src, {'mode' => 'days'}, 0)
    assert_equal '【套餐 ⚠️ 剩余 1.0GB】', QuotaLabel.label(src, {'mode' => 'traffic'}, 0)
    assert_equal '【套餐 剩余 1.0GB】', QuotaLabel.label(src, {'mode' => 'traffic', 'warn_percent' => 5}, 0)
    assert_equal '【套餐 🔴 已过期】', QuotaLabel.label(src, {'mode' => 'days'}, 36000)
  end
end
