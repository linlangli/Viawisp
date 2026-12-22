# Stand-ins for the local MCP subprocess. Never access the system clipboard or network.
require 'net/http'
require 'open3'
require_relative '../lib/client_auth'

module TestAdmin
  def keychain_access(_origin, role, action, _value = nil)
    raise unless role == 'admin' && action == :read
    'a' * 43
  end
end
PilotClientAuth.prepend(TestAdmin)

def Open3.capture3(command, stdin_data:)
  raise unless ['/usr/bin/pbcopy', 'wl-copy'].include?(command)
  raise Errno::ENOENT if File.exist?(File.expand_path('~/no-clipboard'))
  File.write(File.expand_path('~/clipboard'), stdin_data, perm: 0600)
  ['', '', Struct.new(:success?).new(true)]
end

class Net::HTTP
  def request(req)
    raise unless address == 'service.test' && use_ssl? && req.path == '/api/v2/remote-access'
    raise unless req['Authorization'] == 'Bearer ' + 'a' * 43
    file = File.expand_path('~/access')
    if req.method == 'PUT'
      payload = JSON.parse(req.body)
      raise unless payload.keys.sort == %w[confirm token_hash] && payload['confirm'] == true
      File.write(file, payload['token_hash'].to_s)
    end
    response = Net::HTTPOK.new('1.1', '200', 'OK')
    response.instance_variable_set(:@read, true)
    response.body = JSON.generate(enabled: !!File.size?(file))
    response
  end
end
