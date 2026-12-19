import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { relative, isAbsolute } from 'node:path'
import { runInNewContext } from 'node:vm'

const root = new URL('../', import.meta.url)
const read = (path) => readFileSync(new URL(path, root), 'utf8')
const pkg = JSON.parse(read('package.json'))

test('a linked alias exposes the manifest and an icon owned by its directory', () => {
  assert.equal(pkg.exports['./package.json'], './package.json')
  assert.ok(pkg.icon)
  assert.equal(pkg.exports['./icon'], pkg.icon)
  const file = realpathSync(new URL(pkg.icon, root))
  const local = relative(realpathSync(root), file)
  assert.ok(!isAbsolute(local) && !local.startsWith('..'))
  assert.ok(readFileSync(file).length <= 256 * 1024)
  assert.equal(
    fileURLToPath(import.meta.resolve(pkg.name + '/package.json')),
    realpathSync(new URL('package.json', root)),
  )
})

test('DSH row, package and built client agree on the module name while the settings ID stays stable', () => {
  const patch = read(pkg.dsh.bundle.patch)
  assert.match(patch, /^\s*- id: dsh-local-models\s*$/m)
  assert.equal(patch.match(/^\s*name:\s*['"]?([^'"\s]+)/m)?.[1], pkg.name)
  let face
  const window = {
    __ModuleLoader__: {
      load: (value) => {
        face = value
      },
    },
  }
  runInNewContext(read(pkg.exports['./client']), { window })
  assert.equal(face.id, pkg.name)
  const slots = []
  const scope = {
    slots: { inject: (_, cb) => cb(), register: (opts) => slots.push(opts.name) },
    inject: (_, cb) => cb(scope),
  }
  face.factory(() => ({})).apply(scope)
  assert.deepEqual(slots, ['sidebar.panellist', 'main'])
  const style = face.meta().stylesheets['ui/model-menu.css'].text()
  assert.equal(style, read('ui/model-menu.css'))
  assert.match(style, /data-menu-group-heading/)
  assert.match(style, /local-m-/)
  assert.ok(style.includes("button[aria-label*='本地模型 (local-m-']"))
})
