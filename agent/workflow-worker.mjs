// Dedicated process, independent of the lifetime of any MCP client or transport.
// Only a previously authorized, unclaimed job can enter the execution path.
import {run} from './client.mjs'
import {registerServers} from './servers.mjs'
import {workflows} from './workflow.mjs'
import {key} from './workflow-state.mjs'

const services=new Map()
registerServers(null,run,services)
try{
  await workflows({run,services}).runJob(key.parse(process.argv[2]))
}catch{
  process.exitCode=1
}
