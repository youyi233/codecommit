import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

// Batch cherry-pick parks the repos that did not run yet so a conflict (or a
// closed dialog) never loses them. Pull the parking helpers out of client.js
// and exercise them against a tiny localStorage stub.
const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
const start = source.indexOf('// #region batch-pick-pending')
const end = source.indexOf('// #endregion batch-pick-pending')
const region = source.slice(start, end)

function makeStorage() {
  const values = new Map()
  return {
    getItem: key => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => { values.set(key, String(value)) },
    removeItem: key => { values.delete(key) },
  }
}

// eslint-disable-next-line no-new-func
const load = storage => new Function('localStorage', `${region}\nreturn { readBatchPickPending, writeBatchPickPending }`)(storage)

test('batch pick pending survives a roundtrip and drops empty hash lists', () => {
  const storage = makeStorage()
  const { readBatchPickPending, writeBatchPickPending } = load(storage)
  assert.equal(readBatchPickPending(), null)

  writeBatchPickPending({
    workspace: 'D:/work',
    savedAt: 123,
    remaining: [
      { path: 'D:/work/a', name: 'a', source: 'sh-main', hashes: ['aaa', 'bbb'] },
      { path: 'D:/work/b', name: 'b', source: 'sh-main', hashes: [] },
      { path: '', name: 'bad', source: '', hashes: ['ccc'] },
    ],
  })
  assert.deepEqual(readBatchPickPending(), {
    workspace: 'D:/work',
    savedAt: 123,
    remaining: [{ path: 'D:/work/a', name: 'a', source: 'sh-main', hashes: ['aaa', 'bbb'] }],
  })

  writeBatchPickPending(null)
  assert.equal(readBatchPickPending(), null)
})

test('batch pick pending rejects garbage storage', () => {
  const storage = makeStorage()
  storage.setItem('dsh-codecommit-batch-pick-pending-v1', '{not json')
  const { readBatchPickPending } = load(storage)
  assert.equal(readBatchPickPending(), null)

  storage.setItem('dsh-codecommit-batch-pick-pending-v1', JSON.stringify({ remaining: 'nope' }))
  assert.equal(readBatchPickPending(), null)
})
