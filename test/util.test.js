import test from 'node:test'
import assert from 'node:assert/strict'
import { run } from '../lib/util.js'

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
