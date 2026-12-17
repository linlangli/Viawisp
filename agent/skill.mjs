import { mkdirSync, readlinkSync, symlinkSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const [action, target = 'agents', ...extra] = process.argv.slice(2)
const source = fileURLToPath(new URL('../skills/mihomo-pilot', import.meta.url))
const roots = {
  agents: join(homedir(), '.agents'),
  claude: resolve(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'))
}
if (!['install', 'remove', 'status'].includes(action) ||
    !['agents', 'claude', 'all'].includes(target) || extra.length) {
  console.error('mihomo-pilot skill install|remove|status [agents|claude|all]')
  process.exit(1)
}

function update(root) {
  const parent = join(root, 'skills')
  const dest = join(parent, 'mihomo-pilot')
  let link
  try {
    link = readlinkSync(dest)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  if (link && resolve(parent, link) !== source) throw new Error('已存在其他链接')
  if (action === 'status') {
    console.log(link ? 'installed' : 'missing')
    return
  }
  if (action === 'remove') {
    if (link) unlinkSync(dest)
  } else if (!link) {
    mkdirSync(parent, { recursive: true })
    symlinkSync(source, dest, 'dir')
  }
  console.error(action === 'remove' ? '已解除链接' : 'Skill 已就绪', dest)
}

for (const [name, root] of Object.entries(roots)) {
  if (target !== 'all' && target !== name) continue
  try {
    update(root)
  } catch (error) {
    console.error('未改动 Skill', root, error.message)
    process.exitCode = 1
  }
}
