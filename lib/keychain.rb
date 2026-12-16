# frozen_string_literal: true

# Use Security.framework directly so credentials never appear in argv or shell history.
module PilotKeychain
  extend self
  NOT_FOUND = -25_300

  def api
    return @api if @api
    require 'fiddle/import'
    @api = Module.new do
      extend Fiddle::Importer
      dlload '/System/Library/Frameworks/Security.framework/Security',
             '/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation'
      extern 'int SecKeychainFindGenericPassword(void*, unsigned int, void*, unsigned int, void*, void*, void*, void*)'
      extern 'int SecKeychainAddGenericPassword(void*, unsigned int, void*, unsigned int, void*, unsigned int, void*, void*)'
      extern 'int SecKeychainItemModifyAttributesAndData(void*, void*, unsigned int, void*)'
      extern 'int SecKeychainItemDelete(void*)'
      extern 'int SecKeychainItemFreeContent(void*, void*)'
      extern 'void CFRelease(void*)'
      extern 'int SecKeychainSetUserInteractionAllowed(unsigned char)'
      # MCP and scheduled jobs must fail promptly if the keychain needs user interaction.
      PilotKeychain.check(SecKeychainSetUserInteractionAllowed(0)) unless STDIN.tty?
    end
  rescue LoadError, Fiddle::DLError
    raise '无法加载 macOS 钥匙串。'
  end

  def check(status)
    raise "无法访问 macOS 钥匙串（#{status}），请检查登录钥匙串是否已解锁。" unless status.zero?
  end

  def access(service, account, action, value = nil)
    security = api
    lookup = [nil, service.bytesize, service, account.bytesize, account]
    length = [0].pack('L')
    bytes = [0].pack('J')
    ref = [0].pack('J')
    read = action == :read
    status = security.SecKeychainFindGenericPassword(*lookup, read ? length : nil, read ? bytes : nil, ref)
    if status == NOT_FOUND
      return nil unless action == :write
      return check(security.SecKeychainAddGenericPassword(*lookup, value.bytesize, value, nil))
    end
    check(status)
    item = ref.unpack1('J')
    case action
    when :read
      data = bytes.unpack1('J')
      Fiddle::Pointer.new(data).to_s(length.unpack1('L'))
    when :write
      check(security.SecKeychainItemModifyAttributesAndData(item, nil, value.bytesize, value))
    when :delete
      check(security.SecKeychainItemDelete(item))
    when :exists
      true
    end
  ensure
    security.SecKeychainItemFreeContent(nil, data) if data && !data.zero?
    security.CFRelease(item) if item && !item.zero?
  end
end
