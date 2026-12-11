import assert from 'node:assert/strict'
import test from 'node:test'
import { buildMavenPrompt, diagnoseWithAi, extractAiDiagnosis, pickErrorContext } from '../lib/maven-ai.js'

const LOG = [
  '[INFO] Scanning for projects...',
  ...Array.from({ length: 300 }, (_, index) => `[INFO] downloading ${index} from central`),
  '[INFO] BUILD FAILURE',
  '[ERROR] /repo/src/main/java/Demo.java:[7,9] 找不到符号',
  '[ERROR]   符号:   类 DemoDto',
].join('\n')

test('drops the [INFO] noise before the log reaches a model', () => {
  const picked = pickErrorContext(LOG)
  assert.match(picked, /找不到符号/)
  assert.doesNotMatch(picked, /downloading 120/)
  // 300 INFO lines must not push the error out of the window.
  assert.ok(picked.split('\n').length <= 5)
})

test('the prompt names the repo, the symbols and the source', () => {
  const prompt = buildMavenPrompt({
    repoName: 'sh-mall',
    log: LOG,
    diagnosis: {
      kind: 'compile',
      module: 'sh-mall-action',
      symbols: ['DemoDto'],
      issues: [{ file: '/repo/src/main/java/Demo.java', line: 7 }],
    },
    sources: [{ path: 'src/main/java/Demo.java', line: 7, text: '7| class Demo {}' }],
  })
  assert.match(prompt, /sh-mall/)
  assert.match(prompt, /sh-mall-action/)
  assert.match(prompt, /DemoDto/)
  assert.match(prompt, /7\| class Demo/)
  // The output contract is what makes the answer parseable.
  assert.match(prompt, /<diagnosis>/)
  assert.match(prompt, /<steps>/)
})

test('extracts the structured answer and tolerates a plain reply', () => {
  const parsed = extractAiDiagnosis([
    '<diagnosis>action 模块没有重新 install</diagnosis>',
    '<analysis>DemoDto 在 mall-api 里，本地仓库的 jar 是旧的。</analysis>',
    '<steps>',
    '1. 在 mall-api 执行 mvn clean install',
    '2. 回到 action 重新构建',
    '</steps>',
    '<files>',
    'mall-api/src/main/java/DemoDto.java:12',
    '</files>',
  ].join('\n'))
  assert.equal(parsed.cause, 'action 模块没有重新 install')
  assert.deepEqual(parsed.steps, [
    '在 mall-api 执行 mvn clean install',
    '回到 action 重新构建',
  ])
  assert.deepEqual(parsed.files, [{ path: 'mall-api/src/main/java/DemoDto.java', line: 12 }])

  const plain = extractAiDiagnosis('就是缺少依赖，先 install 上游模块。')
  assert.equal(plain.cause, '')
  assert.match(plain.analysis, /install 上游模块/)
})

test('refuses to call a model that is not there', async () => {
  await assert.rejects(
    diagnoseWithAi({ getLlm: () => null, getModel: () => null, repoName: 'x', log: LOG }),
    issue => issue.code === 'AI_UNAVAILABLE',
  )
  await assert.rejects(
    diagnoseWithAi({ getLlm: () => ({ stream() {} }), getModel: () => null, repoName: 'x', log: LOG }),
    issue => issue.code === 'AI_NO_MODEL',
  )
})

test('streams the model answer into a usable diagnosis', async () => {
  const result = await diagnoseWithAi({
    getLlm: () => ({
      async *stream() {
        yield { type: 'text-delta', text: '<diagnosis>缺少上游 jar</diagnosis>' }
        yield { type: 'text-delta', text: '<steps>1. install mall-api</steps>' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }),
    getModel: () => ({ provider: 'test', model: 'fake' }),
    repoName: 'sh-mall',
    log: LOG,
    diagnosis: { kind: 'compile', symbols: ['DemoDto'], issues: [] },
  })
  assert.equal(result.cause, '缺少上游 jar')
  assert.deepEqual(result.steps, ['install mall-api'])
  assert.equal(result.provider, 'test')
  assert.equal(result.truncated, false)
})

test('a thinking model that never writes the answer still gives the user its reasoning', async () => {
  // The reported failure: 4k completion budget, the whole of it spent on
  // reasoning, zero text-delta — the panel showed "AI 没有返回内容".
  const result = await diagnoseWithAi({
    getLlm: () => ({
      async *stream() {
        yield { type: 'reasoning-delta', text: '先看日志：符号 DemoDto 不在本模块。' }
        yield { type: 'reasoning-delta', text: '它应该在 mall-api 里，先 install 那个模块。' }
        yield { type: 'finish', reason: { kind: 'max-tokens' } }
      },
    }),
    getModel: () => ({ provider: 'test', model: 'thinking' }),
    repoName: 'sh-mall',
    log: LOG,
    diagnosis: { kind: 'compile', symbols: ['DemoDto'], issues: [] },
  })
  assert.equal(result.cause, '')
  assert.equal(result.thinkingOnly, true)
  assert.equal(result.truncated, true)
  assert.match(result.analysis, /mall-api/)
})

test('an empty answer with no reasoning names the real cause', async () => {
  const silent = () => ({
    async *stream() {
      yield { type: 'finish', reason: { kind: 'max-tokens' } }
    },
  })
  await assert.rejects(
    diagnoseWithAi({
      getLlm: silent,
      getModel: () => ({ provider: 'test', model: 'fake' }),
      repoName: 'sh-mall',
      log: LOG,
    }),
    issue => issue.code === 'AI_EMPTY' && /token/.test(issue.message),
  )
})
