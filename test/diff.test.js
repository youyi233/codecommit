import test from 'node:test'
import assert from 'node:assert/strict'
import { buildLineDiff } from '../lib/diff.js'

const shape = rows => rows.map(row => `${row.kind}:${row.text}`)

test('marks the changed middle and keeps the shared head and tail as context', () => {
  const before = ['a', 'b', 'one', 'two', 'z']
  const after = ['a', 'b', 'one', 'TWO', 'extra', 'z']
  const diff = buildLineDiff(before.join('\n'), after.join('\n'))
  assert.deepEqual(shape(diff.rows), [
    'ctx:a', 'ctx:b', 'ctx:one',
    'del:two', 'add:TWO', 'add:extra',
    'ctx:z',
  ])
  assert.equal(diff.added, 2)
  assert.equal(diff.removed, 1)
})

test('numbers lines against the new file and leaves deleted lines unnumbered', () => {
  const diff = buildLineDiff('keep\ndrop\nkeep2', 'keep\nkeep2')
  const del = diff.rows.find(row => row.kind === 'del')
  assert.equal(del.text, 'drop')
  assert.equal(del.line, null)
  assert.deepEqual(diff.rows.filter(row => row.kind !== 'del').map(row => row.line), [1, 2])
})

test('treats a conflict marker block as removed rows and the answer as added rows', () => {
  const before = [
    'class A {',
    '<<<<<<< HEAD',
    '  int x = 1;',
    '=======',
    '  int x = 2;',
    '>>>>>>> feature',
    '}',
  ].join('\n')
  const after = ['class A {', '  int x = 3;', '}'].join('\n')
  const diff = buildLineDiff(before, after)
  assert.equal(diff.removed, 5)
  assert.equal(diff.added, 1)
  assert.deepEqual(diff.rows.filter(row => row.kind === 'add').map(row => row.text), ['  int x = 3;'])
})

test('ignores CRLF when both sides use it', () => {
  const diff = buildLineDiff('a\r\nb\r\n', 'a\r\nb\r\n')
  assert.equal(diff.added, 0)
  assert.equal(diff.removed, 0)
  assert.ok(diff.rows.every(row => row.kind === 'ctx'))
})

test('an identical file produces only context rows', () => {
  const text = Array.from({ length: 200 }, (_, index) => `line ${index}`).join('\n')
  const diff = buildLineDiff(text, text)
  assert.equal(diff.rows.length, 200)
  assert.equal(diff.added + diff.removed, 0)
})

test('falls back to a whole-block replace instead of building a huge table', () => {
  const before = Array.from({ length: 40 }, (_, index) => `a${index}`).join('\n')
  const after = Array.from({ length: 40 }, (_, index) => `b${index}`).join('\n')
  const diff = buildLineDiff(before, after, { maxCells: 10 })
  assert.equal(diff.removed, 40)
  assert.equal(diff.added, 40)
})
