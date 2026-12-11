import test from 'node:test'
import assert from 'node:assert/strict'
import { deepestWorkspace, run } from '../lib/util.js'

test('turns an oversized command line into a readable failure', { skip: process.platform !== 'win32' }, async () => {
  // 40 KB in a single argument is past the Windows limit, so the process never
  // starts. The caller must get a failed run, not a thrown "spawn ENAMETOOLONG".
  const result = await run(process.execPath, ['-e', 'process.exit(0)', 'x'.repeat(40_000)], { timeout: 20_000 })
  assert.equal(result.ok, false)
  assert.doesNotMatch(result.stderr, /ENAMETOOLONG/)
  assert.match(result.stderr, /命令行长度上限/)
})

test('keeps the real output of a successful run', async () => {
  const result = await run(process.execPath, ['-e', 'process.stdout.write("ok")'], { timeout: 20_000 })
  assert.equal(result.ok, true)
  assert.equal(result.stdout, 'ok')
  assert.equal(result.stderr, '')
})

test('the deepest registered workspace owns a nested repo', () => {
  const workspaces = [
    { id: 'outer', title: 'work', path: '/data/work' },
    { id: 'inner', title: 'shop', path: '/data/work/shop' },
    { id: 'other', title: 'other', path: '/data/other' },
  ]
  // A repo four levels down belongs to `shop`, not to the workspace that just
  // happens to be registered first.
  assert.equal(deepestWorkspace(workspaces, '/data/work/shop/app/module').id, 'inner')
  // Outside every workspace there is no answer at all: falling back to the
  // first entry is what opened the conversation in an unrelated project.
  assert.equal(deepestWorkspace(workspaces, '/tmp/elsewhere'), null)
  assert.equal(deepestWorkspace(null, '/data/work'), null)
})
