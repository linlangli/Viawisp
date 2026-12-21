import { readFileSync } from 'node:fs'

// Only compiled adapters can accept operational inputs. Do not derive permission
// to run a probe or change routes from a server's discovery response.
const catalog = JSON.parse(readFileSync(new URL('../router/catalog.json', import.meta.url), 'utf8'))
if (catalog.version !== 1) throw Error('Unsupported extension catalog')
export const business = new Map()
for (const scene of catalog.scenes) {
  if (scene.execution !== 'router') continue
  if (business.has(scene.id) || !scene.group || !scene.preferred) throw Error('Invalid scene')
  business.set(scene.id, scene)
}
export const sceneKinds = Object.freeze([...business.keys()])

export function bindScenes(handlers) {
  return Object.fromEntries(sceneKinds.map(id => {
    const { adapter } = business.get(id)
    if (!Object.hasOwn(handlers, adapter)) throw Error('Unbound scene adapter')
    return [id, handlers[adapter]]
  }))
}
