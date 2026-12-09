import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applyConflictChoices,
  hasConflictMarkers,
  parseConflicts,
} from '../lib/conflict.js'
import { extractResolution } from '../lib/ai.js'

const SAMPLE = [
  'function answer() {',
  '<<<<<<< HEAD',
  '  return 42',
  '=======',
  '  return 43',
  '>>>>>>> feature/answer',
  '}',
  '',
].join('\n')

test('parses one conflict block with real line numbers', () => {
  const parsed = parseConflicts(SAMPLE)
  assert.equal(parsed.blocks.length, 1)
  const [block] = parsed.blocks
  assert.equal(block.startLine, 2)
  assert.equal(block.endLine, 6)
  assert.deepEqual(block.ours, ['  return 42'])
  assert.deepEqual(block.theirs, ['  return 43'])
  assert.equal(block.labels.ours, 'HEAD')
  assert.equal(block.labels.theirs, 'feature/answer')
})

test('applies ours, theirs, both, and custom per block', () => {
  const ours = applyConflictChoices(SAMPLE, [{ index: 0, choice: 'ours' }])
  assert.equal(ours.content, 'function answer() {\n  return 42\n}\n')
  assert.equal(ours.remainingMarkers, false)

  const theirs = applyConflictChoices(SAMPLE, [{ index: 0, choice: 'theirs' }])
  assert.equal(theirs.content, 'function answer() {\n  return 43\n}\n')

  const both = applyConflictChoices(SAMPLE, [{ index: 0, choice: 'both' }])
  assert.equal(both.content, 'function answer() {\n  return 42\n  return 43\n}\n')

  const custom = applyConflictChoices(SAMPLE, [{ index: 0, choice: 'custom', text: '  return 44' }])
  assert.equal(custom.content, 'function answer() {\n  return 44\n}\n')
})

test('supports a base section and CRLF files', () => {
  const crlf = [
    'a',
    '<<<<<<< HEAD',
    'ours',
    '||||||| base',
    'base',
    '=======',
    'theirs',
    '>>>>>>> other',
    'b',
    '',
  ].join('\r\n')
  const parsed = parseConflicts(crlf)
  assert.equal(parsed.blocks.length, 1)
  assert.deepEqual(parsed.blocks[0].base, ['base'])
  const result = applyConflictChoices(crlf, [{ index: 0, choice: 'theirs' }])
  assert.equal(result.content, 'a\r\ntheirs\r\nb\r\n')
})

test('rejects incomplete choices and leaves no markers after applying', () => {
  assert.throws(() => applyConflictChoices(SAMPLE, []), /没有选择/)
  const result = applyConflictChoices(SAMPLE, [{ index: 0, choice: 'ours' }])
  assert.equal(hasConflictMarkers(result.content), false)
})

test('a Markdown underline is not treated as a conflict marker', () => {
  const markdown = 'Title\n=======\n\nBody\n'
  assert.equal(parseConflicts(markdown).blocks.length, 0)
  assert.equal(hasConflictMarkers(markdown), false)
})

test('extracts a resolved file and summary from the AI XML envelope', () => {
  const raw = 'noise\n<resolved_file>\nconst a = 1\n</resolved_file>\n<summary>保留了两边</summary>'
  assert.deepEqual(extractResolution(raw), {
    content: 'const a = 1',
    summary: '保留了两边',
  })
  const fenced = extractResolution('```js\nconst b = 2\n```')
  assert.equal(fenced.content, 'const b = 2')
})
