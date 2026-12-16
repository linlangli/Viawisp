# frozen_string_literal: true
require 'ipaddr'
require 'json'

module IpReputation
  module_function

  def address(value)
    return unless value.is_a?(String) && value.match?(/\A[0-9a-fA-F:.]+\z/)

    IPAddr.new(value).to_s
  rescue IPAddr::Error
    nil
  end

  def parse_ippure(body)
    data = JSON.parse(body)
    return unless data.is_a?(Hash)
    ip = address(data['ip'])
    [ip, data] if ip
  rescue JSON::ParserError
    nil
  end

  def risk(value)
    value if value.is_a?(Numeric) && value.between?(0, 100)
  end

  def country(value)
    value.upcase if value.is_a?(String) && value.match?(/\A[A-Za-z]{2}\z/)
  end

  def combine(ippure, proxycheck)
    detection = proxycheck['detections']
    location = proxycheck['location']
    a = risk(ippure['fraudScore'])
    b = risk(detection['risk']) if detection.is_a?(Hash)
    score = a && b ? (a * 6 + b * 4) / 10.0 : a || b
    purity = (100 - score).round(1) if score
    purity = purity.to_i if purity && purity == purity.to_i
    region = country(location['country_code']) if location.is_a?(Hash)
    {country: region || country(ippure['countryCode']), purity: purity,
     ippure_risk: a, proxycheck_risk: b,
     residential: ippure['isResidential'], broadcast: ippure['isBroadcast']}
  end
end
