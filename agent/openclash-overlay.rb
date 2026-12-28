# frozen_string_literal: true
require 'yaml'

# Only the active generated file is patched. Never edit the signed source.
module ViawispOverlay
  module_function
  GROUP = 'Viawisp service'
  BASE = '/etc/viawisp-network'
  def google_system?(dns)
    return false unless defined?(GoogleAccess) && dns['proxy-server-nameserver']==['system'] && dns['nameserver']==['system']
    policy = dns['nameserver-policy']
    proxy = Array(policy && policy['+.google.com']).first.to_s.split('#',2).last
    proxy && GoogleAccess.dns(proxy)['nameserver-policy']==policy
  end

  def transform(config, state, remove = false)
    host, resolvers = state.values_at('host', 'resolvers')
    raise unless /\A[a-z0-9][a-z0-9.-]+\.[a-z]{2,63}\z/.match?(host)
    raise unless resolvers.size == 2 && resolvers.uniq.size == 2 &&
                 resolvers.all? { |v| /\A[0-9.]+\z/.match?(v) }
    group = {'name'=>GROUP, 'type'=>'fallback', 'proxies'=>%w[DIRECT Final],
             'url'=>"https://#{host}/.well-known/viawisp", 'interval'=>180, 'lazy'=>false,
             'timeout'=>5000, 'hidden'=>true}
    rule = "DOMAIN,#{host},#{GROUP}"
    dns = config.fetch('dns')
    rules = config.fetch('rules')
    groups = config.fetch('proxy-groups')
    policy = dns.fetch('nameserver-policy', {})
    raise unless groups.count { |g| g['name']=='Final' } == 1 &&
                 !config.fetch('proxies', []).any? { |n| n['name']==GROUP }
    matches = groups.select { |g| g['name']==GROUP }
    installed = matches == [group] && rules.first == rule && rules.count(rule) == 1 &&
                policy[host] == resolvers && dns['proxy-server-nameserver'] == resolvers
    return config if installed && !remove
    if remove
      raise unless installed
      rules.shift
      groups.delete(group)
      policy.delete(host)
      dns.delete('nameserver-policy') if policy.empty? && !state['had_policy']
      if state['system_proxy']
        dns['proxy-server-nameserver'] = ['system']
      elsif state['had_proxy']
        dns['proxy-server-nameserver'] = []
      else
        dns.delete('proxy-server-nameserver')
      end
    else
      raise unless matches.empty? && !policy.key?(host) && (Array(dns['proxy-server-nameserver']).empty? || google_system?(dns)) &&
                   Array(dns['direct-nameserver']).empty? && dns['enable'] && !rules.include?(rule) &&
                   !rules.any? { |r| r.to_s.split(',').map(&:strip).any? { |v| v.casecmp(host).zero? || v==GROUP } }
      dns['proxy-server-nameserver'] = resolvers.dup
      dns['nameserver-policy'] = policy.merge(host=>resolvers.map(&:dup))
      groups << group
      rules.unshift(rule)
    end
    config
  end

  def atomic(path, bytes)
    prior = File.lstat(path)
    raise unless prior.file? && prior.nlink==1
    tmp = "#{path}.viawisp.#{$$}"
    created = false
    begin
      File.open(tmp, 'wx', 0o600) do |f|
        created = true
        f.write(bytes)
        f.chown(prior.uid, prior.gid)
        f.chmod(prior.mode & 0o777)
      end
      raise unless File.lstat(path).ino == prior.ino
      File.rename(tmp,path)
      created = false
    ensure
      File.unlink(tmp) if created && File.exist?(tmp)
    end
  end

  def render(bytes,state,remove=false)
    config = YAML.safe_load(bytes, aliases:true)
    output = YAML.dump(transform(config,state,remove))
    raise unless YAML.safe_load(output, aliases:true)==config
    output
  end

  def hook(path)
    state = YAML.safe_load(File.read("#{BASE}/state",4096))
    name = state.fetch('name')
    return unless /\A[[:alnum:]_.-]{1,96}\.yaml\z/.match?(name)
    return unless ["/tmp/#{name}", "/tmp/yaml_config_tmp_#{name}"].include?(path)
    active = IO.popen(['uci','-q','get','openclash.config.config_path'], &:read).strip
    return unless active=="/etc/openclash/config/#{name}"
    stat = File.lstat(path)
    return unless stat.file? && stat.uid.zero? && stat.nlink==1 && stat.size.between?(1,4*1024*1024)
    atomic(path,render(File.read(path),state))
  end
end

if $PROGRAM_NAME == '/etc/viawisp-network/overlay.rb'
  begin
    ViawispOverlay.hook(ARGV.fetch(0))
  rescue StandardError
    # Fail open on incompatible future profiles. Never print private YAML.
    exit 1
  end
end
