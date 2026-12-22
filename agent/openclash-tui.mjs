// Private bridge for the terminal menu. All decisions go through the same MCP tools.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const client = new Client({ name:'viawisp-terminal', version:'1' })
try {
  const {name, args} = JSON.parse(readFileSync(0,'utf8'))
  if (!['viawisp_discover','viawisp_status','viawisp_recover','viawisp_execute',
    'openclash_plan','openclash_router_status'].includes(name)) {
    throw Error()
  }
  await client.connect(new StdioClientTransport({
    command:process.execPath, args:[fileURLToPath(new URL('../bin/viawisp',import.meta.url)),'mcp','--full'], stderr:'ignore',
    env:process.env.SSH_AUTH_SOCK ? { SSH_AUTH_SOCK:process.env.SSH_AUTH_SOCK } : {}
  }))
  const reply = await client.callTool({ name, arguments:args }, undefined, {
    timeout:480000,
    onprogress:({message}) => console.log(JSON.stringify({stage:message}))
  })
  if (!reply.structuredContent?.result) throw Error()
  console.log(JSON.stringify(reply.structuredContent.result))
} catch {
  process.exitCode = 1
} finally { await client.close() }
