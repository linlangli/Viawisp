# frozen_string_literal: true
require 'minitest/autorun'
require_relative '../lib/source_request'

class SourceRequestTest < Minitest::Test
  class Fixture < SourceDiagnosis
    def initialize(*replies)
      @replies = replies
    end

    def subscription_user_agent
      'mihomo/1.2.3'
    end

    def source_get(_http, _uri, _headers)
      status, body = @replies.shift
      raise status if status.is_a?(Exception)
      res = Net::HTTPResponse::CODE_TO_OBJ.fetch(status.to_s).new('1.1', status.to_s, 'private')
      res.instance_variable_set(:@read, true)
      res.body = body
      res['Content-Type'] = 'text/html; token=private'
      res['Location'] = '/private' if status == 302
      res
    end
  end

  def inspect_fetch(*replies)
    result = Fixture.new(*replies).diagnose(URI('https://example.org/private'))
    refute_includes JSON.generate(result), 'private'
    result
  end

  def test_http_errors_stop_without_retry
    [401, 403, 404, 410, 429, 500, 503].each do |status|
      data = inspect_fetch([status, 'private'])
      assert_equal status, data['http_status']
      assert_equal 'http', data['stage']
      assert_equal 'html', data['response']
      assert_equal 1, data['attempts']
      assert_equal [401,403].include?(status) ? 'source_access' : 'source_http', data['error']
    end
  end

  def test_redirect_and_fallback
    data = inspect_fetch([302, ''], [403, 'private'])
    assert_equal [302,403,1], data.values_at('first_status','http_status','redirects')
    data = inspect_fetch([200, 'html'], [200, 'proxies: [{name: private, type: direct}]'])
    assert_equal [true,'clash.meta',2], data.values_at('usable_format','client','attempts')
    data = inspect_fetch([200, 'proxies: [private'])
    assert_equal ['source_format','parse'], data.values_at('error','stage')
    data = inspect_fetch([302,''], [Timeout::Error.new('private')])
    assert_nil data['http_status']
    assert_equal 'source_timeout', data['error']
  end

  def test_request_stage_and_errors_are_separate
    {SocketError => 'dns', OpenSSL::SSL::SSLError => 'tls', Net::OpenTimeout => 'connect',
     Net::ReadTimeout => 'read'}.each do |error, stage|
      result = inspect_fetch([error.new('private')])
      assert_equal stage, result['stage']
      assert_nil result['http_status']
    end
  end

  def test_private_targets_are_blocked_before_transport
    client = SourceDiagnosis.new
    def client.subscription_user_agent
      'mihomo/1'
    end
    %w[https://127.0.0.1 https://[::1] http://example.org].each do |value|
      assert_equal 'source_unavailable', client.diagnose(URI(value))['error']
    end
  end
end
