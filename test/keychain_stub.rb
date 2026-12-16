# Cross-process fixture for test clients with an isolated HOME. Never load in production.
require 'digest'
module PilotKeychain
  def self.access(service, account, action, value = nil)
    home = ENV.fetch('HOME')
    raise 'test fixture requires a temporary HOME' unless File.realpath(home).start_with?('/private/var/folders/', '/private/tmp/', '/tmp/', '/Users/runner/work/_temp/')
    path = File.join(home, '.fake-' + Digest::SHA256.hexdigest(service + account))
    case action
    when :exists then File.file?(path)
    when :read then File.read(path) if File.file?(path)
    when :write then File.write(path, value, perm: 0600)
    when :delete then File.delete(path) if File.file?(path)
    end
  end
end
