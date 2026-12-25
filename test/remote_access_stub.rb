# Stand-ins for the local MCP subprocess. Never access the system clipboard or network.
require 'net/http'
require 'open3'
require_relative '../lib/client_auth'

module TestAdmin
  def keychain_access(_origin, role, action, _value = nil)
    return role == 'admin' if action == :exists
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
    raise unless address == 'service.test' && use_ssl?
    raise unless req['Authorization'] == 'Bearer ' + 'a' * 43
    response = Net::HTTPOK.new('1.1', '200', 'OK')
    response.instance_variable_set(:@read, true)
    case req.path
    when '/api/v2/subscriptions'
      response.body = '[]'
      return response
    when '/api/v2/emergency/export'
      node = {'name'=>'🆘 Viawisp 应急节点', 'type'=>'vless', 'tls'=>true, 'skip-cert-verify'=>false,
              'server'=>'service.test', 'uuid'=>'0465d74a-4106-42fa-8b97-b4b63b369c51'}
      response.body = JSON.generate('proxies'=>[node], 'rules'=>['MATCH,Proxies'])
      return response
    when '/api/v2/health'
      response.body = JSON.generate(task_protocol: 1, remote_clients: 1)
      return response
    when '/api/v2/tasks/import'
      raise unless JSON.parse(req.body)['url'] == 'https://source.test/private-input'
      response.body = JSON.generate(handle: 'b' * 32)
      return response
    when '/api/v2/remote-clients', '/api/v2/remote-clients/phone'
      file = File.expand_path('~/clients')
      if req.method == 'PUT'
        payload = JSON.parse(req.body)
        raise unless payload['role'] == 'read' && payload['days'] == 30
        raise unless payload['token_hash'] == Digest::SHA256.hexdigest(File.read(File.expand_path('~/clipboard')))
        row = {id: 'phone', role: 'read', revision: 'e' * 64, expires: 9999999999}
        File.write(file, JSON.generate([row]))
        response.body = JSON.generate(row)
      else
        response.body = File.file?(file) ? File.read(file) : '[]'
      end
      return response
    end
    raise unless req.path == '/api/v2/remote-access'
    file = File.expand_path('~/access')
    if req.method == 'PUT'
      payload = JSON.parse(req.body)
      raise unless payload.keys.sort == %w[confirm token_hash] && payload['confirm'] == true
      File.write(file, payload['token_hash'].to_s)
    end
    response.body = JSON.generate(enabled: !!File.size?(file))
    response
  end
end
