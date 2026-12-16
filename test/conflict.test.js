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

const TWO_BLOCKS = [
  'class Service {',
  '  void a() {',
  '<<<<<<< HEAD',
  '    int port = 8080;',
  '=======',
  '    int port = 9090;',
  '>>>>>>> origin/sh-main',
  '    start(port);',
  '  }',
  '',
  '  void b() {',
  '<<<<<<< HEAD',
  '    log.info("a");',
  '=======',
  '    log.warn("b");',
  '>>>>>>> origin/sh-main',
  '  }',
  '}',
  '',
].join('\n')

/** A stream that yields exactly the given chunks, recording the request. */
function fakeLlm(chunks, seen = {}) {
  return {
    stream: async function* stream(options) {
      seen.options = options
      for (const chunk of chunks) yield chunk
    },
  }
}

test('extracts per-block resolutions and keeps the summary', async () => {
  const { extractBlockResolutions } = await import('../lib/ai.js')
  const raw = [
    '<resolution index="1">',
    '    int port = 8080;',
    '</resolution>',
    '<resolution index="2">',
    '    log.info("b");',
    '</resolution>',
    '<summary>端口取当前分支，日志取传入分支</summary>',
  ].join('\n')
  const hunks = extractBlockResolutions(raw)
  assert.equal(hunks.size, 2)
  assert.equal(hunks.get(1), '    int port = 8080;')
  assert.equal(hunks.get(2), '    log.info("b");')
  // Without the attribute, document order decides.
  const ordered = extractBlockResolutions('<resolution>one</resolution><resolution>two</resolution>')
  assert.equal(ordered.get(1), 'one')
  assert.equal(ordered.get(2), 'two')
})

test('asks for one answer per conflict block instead of the whole file', async () => {
  const { buildConflictPrompt } = await import('../lib/ai.js')
  const parsed = parseConflicts(TWO_BLOCKS)
  const prompt = buildConflictPrompt({
    path: 'src/Service.java',
    kind: 'git',
    content: TWO_BLOCKS,
    blocks: parsed.blocks,
    base: null,
    ours: TWO_BLOCKS,
    theirs: TWO_BLOCKS,
  })
  assert.match(prompt, /只输出每个冲突块的合并结果，不要重写整个文件/)
  assert.match(prompt, /<resolution index="1">/)
  assert.match(prompt, /冲突块 #2（文件第 12-16 行，回答时写 index="2"）/)
  // The full side dumps are only attached for small files.
  const big = buildConflictPrompt({
    path: 'src/Big.java',
    kind: 'git',
    content: 'x'.repeat(40_000),
    blocks: parsed.blocks,
    base: 'base',
    ours: 'ours',
    theirs: 'theirs',
  })
  assert.doesNotMatch(big, /=== 当前分支完整版本 ===/)
})

test('splices AI hunks into the file and never touches unconflicted lines', async () => {
  const { resolveWithAi } = await import('../lib/ai.js')
  const parsed = parseConflicts(TWO_BLOCKS)
  const seen = {}
  const llm = fakeLlm([
    { type: 'text-delta', text: '<resolution index="1">\n    int port = 8080;\n</resolution>\n' },
    { type: 'text-delta', text: '<resolution index="2">\n    log.info("b");\n</resolution>\n' },
    { type: 'text-delta', text: '<summary>端口取当前，日志取传入</summary>' },
    { type: 'finish', reason: { kind: 'stop' } },
  ], seen)

  const result = await resolveWithAi({
    getLlm: () => llm,
    getModel: () => ({ provider: 'p', model: 'm' }),
    path: 'src/Service.java',
    kind: 'git',
    content: TWO_BLOCKS,
    blocks: parsed.blocks,
    base: null,
    ours: TWO_BLOCKS,
    theirs: TWO_BLOCKS,
  })
  assert.equal(result.content, [
    'class Service {',
    '  void a() {',
    '    int port = 8080;',
    '    start(port);',
    '  }',
    '',
    '  void b() {',
    '    log.info("b");',
    '  }',
    '}',
    '',
  ].join('\n'))
  assert.equal(hasConflictMarkers(result.content), false)
  assert.equal(result.summary, '端口取当前，日志取传入')
  assert.equal(seen.options.maxTokens, 16_000)
})

test('refuses a truncated answer that skipped a conflict block', async () => {
  const { resolveWithAi } = await import('../lib/ai.js')
  const parsed = parseConflicts(TWO_BLOCKS)
  const llm = fakeLlm([
    { type: 'text-delta', text: '<resolution index="1">\n    int port = 8080;\n</resolution>\n' },
    { type: 'finish', reason: { kind: 'max-tokens' } },
  ])
  await assert.rejects(
    () => resolveWithAi({
      getLlm: () => llm,
      getModel: () => ({ provider: 'p', model: 'm' }),
      path: 'src/Service.java',
      kind: 'git',
      content: TWO_BLOCKS,
      blocks: parsed.blocks,
      base: null,
      ours: TWO_BLOCKS,
      theirs: TWO_BLOCKS,
    }),
    error => {
      assert.equal(error.code, 'AI_TRUNCATED')
      assert.match(error.message, /只解决了 1 \/ 2 处冲突/)
      assert.match(error.message, /输出被截断/)
      return true
    },
  )
})

test('rejects an empty answer instead of deleting the block', async () => {
  const { resolveWithAi } = await import('../lib/ai.js')
  const parsed = parseConflicts(SAMPLE)
  const llm = fakeLlm([
    { type: 'text-delta', text: '<resolution index="1">\n\n</resolution>' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  await assert.rejects(
    () => resolveWithAi({
      getLlm: () => llm,
      getModel: () => ({ provider: 'p', model: 'm' }),
      path: 'src/answer.js',
      kind: 'git',
      content: SAMPLE,
      blocks: parsed.blocks,
      base: null,
      ours: SAMPLE,
      theirs: SAMPLE,
    }),
    error => error.code === 'AI_EMPTY' || error.code === 'AI_TRUNCATED',
  )
})

test('extracts resolutions even when a closing tag is missing', async () => {
  const { extractBlockResolutions } = await import('../lib/ai.js')
  const raw = [
    '<resolution index="1">',
    '    int port = 8080;',
    '<resolution index="2">',
    '    log.info("b");',
    '</resolution>',
    '<summary>补上缺失结束标签也要能解析</summary>',
  ].join('\n')
  const hunks = extractBlockResolutions(raw)
  assert.equal(hunks.size, 2)
  assert.equal(hunks.get(1), '    int port = 8080;')
  assert.equal(hunks.get(2), '    log.info("b");')
})

test('asks once more for the conflict blocks the first answer skipped', async () => {
  const { resolveWithAi } = await import('../lib/ai.js')
  const parsed = parseConflicts(TWO_BLOCKS)
  const prompts = []
  const llm = {
    stream: async function* stream(options) {
      const prompt = options.messages[0].content[0].text
      prompts.push(prompt)
      if (prompts.length === 1) {
        yield { type: 'text-delta', text: '<resolution index="1">\n    int port = 8080;\n</resolution>\n' }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      yield { type: 'text-delta', text: '<resolution index="2">\n    log.info("b");\n</resolution>' }
      yield { type: 'text-delta', text: '\n<summary>补上第 2 处</summary>' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const result = await resolveWithAi({
    getLlm: () => llm,
    getModel: () => ({ provider: 'p', model: 'm' }),
    path: 'src/Service.java',
    kind: 'git',
    content: TWO_BLOCKS,
    blocks: parsed.blocks,
    base: null,
    ours: TWO_BLOCKS,
    theirs: TWO_BLOCKS,
  })
  assert.equal(prompts.length, 2)
  assert.match(prompts[1], /请只补上这个文件中第 2 处冲突块/)
  assert.doesNotMatch(prompts[1], /冲突块 #1（/)
  assert.equal(hasConflictMarkers(result.content), false)
  assert.match(result.content, /int port = 8080;/)
  assert.match(result.content, /log\.info\("b"\);/)
})

test('resolves a two-block answer that dropped an intermediate closing tag', async () => {
  const { resolveWithAi } = await import('../lib/ai.js')
  const parsed = parseConflicts(TWO_BLOCKS)
  const llm = fakeLlm([
    { type: 'text-delta', text: '<resolution index="1">\n    int port = 8080;\n<resolution index="2">\n    log.info("b");\n</resolution>\n<summary>模型漏写了一个结束标签</summary>' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  const result = await resolveWithAi({
    getLlm: () => llm,
    getModel: () => ({ provider: 'p', model: 'm' }),
    path: 'src/Service.java',
    kind: 'git',
    content: TWO_BLOCKS,
    blocks: parsed.blocks,
    base: null,
    ours: TWO_BLOCKS,
    theirs: TWO_BLOCKS,
  })
  assert.equal(hasConflictMarkers(result.content), false)
  assert.match(result.content, /int port = 8080;/)
  assert.match(result.content, /log\.info\("b"\);/)
  assert.equal(result.summary, '模型漏写了一个结束标签')
})
