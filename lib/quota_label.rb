# frozen_string_literal: true
require 'date'

module QuotaLabel
  module_function

  FLOW = /\A剩余流量\s*[:：]\s*(\d{1,10}(?:\.\d{1,6})?)\s*([KMGT]I?B)\z/i
  EXPIRY = /\A(?:套餐到期(?:时间)?|到期时间|过期时间)\s*[:：]\s*(\d{4}-\d\d-\d\d)(?: (\d\d:\d\d(?::\d\d)?))?\z/
  RESET = /\A(?:距离)?下次(?:流量)?重置(?:剩余)?\s*[:：]?\s*\d+\s*天\z/
  # Only remove our own bounded label, including on dialer references.
  DECORATION = /\A【套餐 [^【】]{1,96}】|【套餐 [^【】]{1,96}】\z/

  def extract(nodes)
    hints = Hash.new { |h, k| h[k] = [] }
    nodes.reject! do |node|
      text = node['name'].strip
      if (m = FLOW.match(text))
        hints['remaining_bytes'] << (m[1].to_r * 1024**('KMGT'.index(m[2].upcase[0]) + 1)).to_i
      elsif (m = EXPIRY.match(text))
        begin
          date = Date.iso8601(m[1])
          h, min, sec = (m[2] || '23:59:59').split(':').map(&:to_i)
          if h < 24 && min < 60 && sec.to_i < 60
            hints['expires_at'] << Time.new(date.year, date.month, date.day, h, min, sec.to_i, '+08:00').to_i
          end
        rescue ArgumentError
          # Ignore invalid calendar dates.
        end
        true
      else
        RESET.match?(text)
      end
    end
    hints.select { |_, list| list.uniq.size == 1 }.transform_values(&:first)
  end

  def label(source, options, now)
    mode = options.fetch('mode', 'both')
    return if mode == 'off'
    quota = source.fetch('quota_hint', {}).merge(source.fetch('quota', {}))
    seconds = quota['expires_at'] - now if mode != 'traffic' && quota['expires_at']
    bytes = quota['remaining_bytes'] unless mode == 'days'
    return unless seconds || bytes
    parts = []
    if seconds
      parts << if seconds <= 0
                 '已过期'
               elsif seconds < 3600
                 '不足1小时'
               elsif seconds < 86400
                 "#{seconds / 3600}小时"
               else
                 "#{seconds / 86400}天"
               end
    end
    if bytes
      parts << if bytes.zero?
                 '流量已耗尽'
               elsif bytes < 1024**2
                 '不足1MB'
               elsif bytes < 1024**3
                 format('%.1fMB', bytes.fdiv(1024**2))
               else
                 format('%.1fGB', bytes.fdiv(1024**3))
               end
    end
    exhausted = (seconds && seconds <= 0) || bytes == 0
    low = (seconds && seconds <= options.fetch('warn_days', 3) * 86400) ||
          (bytes && quota['remaining_percent'] && quota['remaining_percent'] <= options.fetch('warn_percent', 10))
    warning = exhausted ? '🔴 ' : (low ? '⚠️ ' : '')
    cached = source['state'] == 'cache' ? '缓存 ' : ''
    "【套餐 #{cached}#{warning}#{'剩余 ' unless exhausted}#{parts.join(' · ')}】"
  end

  # Apply once after ranking, before validation. Keep all internal keys unchanged.
  def apply(config, sources, metadata, display, options, now = Time.now.to_i)
    labels = sources.to_h { |s| [s['name'], label(s, options, now)] }
    return unless labels.values.any?
    original = display.invert
    groups = config.fetch('proxy-groups')
    nodes = config.fetch('proxies')
    used = (nodes + groups).to_h { |row| [row['name'], true] }
    changes = {}
    nodes.each do |node|
      name = node['name']
      source = metadata.dig(original.fetch(name, name), 'source')
      tag = labels.delete(source)
      next unless tag
      index = 1
      candidate = nil
      loop do
        candidate_tag = index == 1 ? tag : tag.sub(/】\z/, " · #{index}】")
        candidate = options['position'] == 'prefix' ? candidate_tag + name : name + candidate_tag
        break unless used[candidate]
        index += 1
      end
      used[candidate] = true
      changes[name] = candidate
      node['name'] = candidate
    end
    groups.each { |g| g['proxies'] = g['proxies'].map { |n| changes.fetch(n, n) } if g['proxies'] }
    nodes.each do |node|
      ref = node['dialer-proxy']
      node['dialer-proxy'] = changes[ref] if changes.key?(ref)
    end
  end
end
