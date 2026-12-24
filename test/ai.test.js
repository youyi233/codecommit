import test from 'node:test'
import assert from 'node:assert/strict'
import { buildBatchCommitPrompt, buildCommitPrompt, extractCommitSuggestion, suggestBatchCommit, suggestCommit } from '../lib/ai.js'

test('extracts the commit message and risk list from tagged output', () => {
  const parsed = extractCommitSuggestion(`<message>修复登录页在窄屏下的布局溢出</message>
<risks>
- config/application.properties 里写入了明文密码
- 新增了 target/classes 下的构建产物
- 无
</risks>`)
  assert.equal(parsed.message, '修复登录页在窄屏下的布局溢出')
  assert.deepEqual(parsed.risks, [
    'config/application.properties 里写入了明文密码',
    '新增了 target/classes 下的构建产物',
  ])
})

test('tolerates quotes, missing tags and empty risk sections', () => {
  assert.deepEqual(extractCommitSuggestion('  "调整订单推送重试逻辑"  '), { message: '调整订单推送重试逻辑', risks: [] })
  assert.deepEqual(extractCommitSuggestion('<risks>\nNone\n</risks>'), { message: '', risks: [] })
  const numbered = extractCommitSuggestion('<message>\n1. 修改\n细节说明\n</message>')
  assert.equal(numbered.message, '修改')
})

test('commit prompt carries files, history, new file previews and truncation hint', () => {
  const prompt = buildCommitPrompt({
    diff: 'diff --git a/a.txt b/a.txt\n+hello',
    paths: ['a.txt', 'b.txt'],
    history: ['initial', 'second'],
    untracked: [{ path: 'new.txt', preview: 'line one' }],
    truncated: true,
  })
  assert.match(prompt, /a\.txt/)
  assert.match(prompt, /- initial/)
  assert.match(prompt, /new\.txt/)
  assert.match(prompt, /已截断/)
  assert.match(prompt, /<message>/)
})

test('suggestCommit streams the answer and reports the chosen model', async () => {
  let seen = ''
  const llm = {
    async *stream(options) {
      seen = options.messages[0].content[0].text
      yield { type: 'text-delta', text: '<message>补充分支切换时的暂存选项</message>\n<risks>\n- 暂存冲突需手动处理\n</risks>' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const result = await suggestCommit({
    getLlm: () => llm,
    getModel: () => ({ provider: 'p', model: 'm' }),
    diff: '+x',
    paths: ['x.txt'],
    history: [],
    untracked: [],
  })
  assert.equal(result.message, '补充分支切换时的暂存选项')
  assert.deepEqual(result.risks, ['暂存冲突需手动处理'])
  assert.equal(result.provider, 'p')
  assert.match(seen, /x\.txt/)
})

test('suggestCommit refuses to run without a model service', async () => {
  await assert.rejects(
    () => suggestCommit({ getLlm: () => null, getModel: () => null, diff: '' }),
    error => error.code === 'AI_UNAVAILABLE',
  )
})

test('buildBatchCommitPrompt lists every repo and suggestBatchCommit returns one shared message', async () => {
  const prompt = buildBatchCommitPrompt({
    repos: [
      { name: 'ztb-mall-bizlogic', paths: ['src/A.java', 'src/B.java'], history: ['修复订单金额'], diff: '+amount' },
      { name: 'nc-mall-commerce', paths: ['src/C.java'], diff: '', truncated: true },
    ],
    truncated: true,
  })
  assert.match(prompt, /仓库 ztb-mall-bizlogic/)
  assert.match(prompt, /仓库 nc-mall-commerce/)
  assert.match(prompt, /共涉及 2 个仓库、3 个文件/)
  assert.match(prompt, /src\/A\.java/)
  assert.match(prompt, /修复订单金额/)
  assert.match(prompt, /已截断/)

  let seen = ''
  const llm = {
    async *stream(options) {
      seen = options.messages[0].content[0].text
      yield { type: 'text-delta', text: '<message>修复多个模块的订单金额计算问题</message>' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const result = await suggestBatchCommit({
    getLlm: () => llm,
    getModel: () => ({ provider: 'p', model: 'm' }),
    repos: [{ name: 'a', paths: ['x.txt'], diff: '+x' }],
  })
  assert.equal(result.message, '修复多个模块的订单金额计算问题')
  assert.equal(result.provider, 'p')
  assert.match(seen, /x\.txt/)

  await assert.rejects(
    () => suggestBatchCommit({ getLlm: () => null, getModel: () => null, repos: [] }),
    error => error.code === 'AI_UNAVAILABLE',
  )
})

test('AI stream calls forward sessionId so the gateway accepts the request', async () => {
  const seen = []
  const llm = {
    async *stream(options) {
      seen.push(options.sessionId)
      yield { type: 'text-delta', text: '<message>更新订单推送逻辑</message>' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const getLlm = () => llm
  const getModel = () => ({ provider: 'p', model: 'm' })
  await suggestCommit({ getLlm, getModel, diff: '+x', paths: ['x.txt'], history: [], untracked: [], sessionId: 'sess-1' })
  await suggestBatchCommit({ getLlm, getModel, repos: [{ name: 'r', paths: ['a.js'], diff: '+a' }], sessionId: 'sess-2' })
  await suggestCommit({ getLlm, getModel, diff: '+x', paths: ['x.txt'], history: [], untracked: [] })
  assert.deepEqual(seen, ['sess-1', 'sess-2', undefined])
})
