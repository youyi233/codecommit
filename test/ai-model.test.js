import test from 'node:test'
import assert from 'node:assert/strict'
import { createCodeCommitService } from '../lib/service.js'

function fakeCtx({ selection, providers, modelsByProvider, canSave = true } = {}) {
  let current = { ...(selection || { provider: 'deepseek', model: 'deepseek-chat' }) }
  const saved = []
  const llm = {
    stream() {},
    listProviders: () => providers || [
      { id: 'deepseek', name: 'DeepSeek' },
      { id: 'local', displayName: '本地模型' },
    ],
    listModels: id => {
      const map = modelsByProvider || {
        deepseek: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }, { id: 'deepseek-reasoner' }],
        local: [],
      }
      if (map[id] instanceof Error) return Promise.reject(map[id])
      return Promise.resolve(map[id] || [])
    },
  }
  const modelService = canSave
    ? {
      currentSelection: () => ({ ...current }),
      saveSelection: async next => {
        saved.push(next)
        current = { ...next }
      },
    }
    : { currentSelection: () => ({ ...current }) }
  return {
    ctx: {
      get(key) {
        if (key === 'llm') return llm
        if (key === 'agentDefaultModel') return modelService
        return undefined
      },
    },
    saved,
  }
}

test('aiModelCatalog lists providers, models and the current default selection', async () => {
  const { ctx } = fakeCtx({ selection: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' } })
  const service = createCodeCommitService({ ctx })
  const catalog = await service.aiModelCatalog()
  assert.equal(catalog.ai, true)
  assert.deepEqual(catalog.current, { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' })
  assert.deepEqual(catalog.providers.map(item => item.id), ['deepseek', 'local'])
  assert.equal(catalog.providers[0].label, 'DeepSeek')
  assert.deepEqual(catalog.providers[0].models, [
    { id: 'deepseek-chat', label: 'DeepSeek Chat' },
    { id: 'deepseek-reasoner', label: 'deepseek-reasoner' },
  ])
  assert.deepEqual(catalog.providers[1].models, [])
})

test('aiModelCatalog keeps a provider whose model list fails and marks AI unavailable without a selection', async () => {
  const { ctx } = fakeCtx({
    providers: [{ id: 'broken', name: 'Broken' }],
    selection: { provider: '', model: '' },
    modelsByProvider: { broken: new Error('network down') },
  })
  const catalog = await createCodeCommitService({ ctx }).aiModelCatalog()
  assert.equal(catalog.ai, false)
  assert.equal(catalog.current, null)
  assert.equal(catalog.providers[0].error, 'network down')
  assert.deepEqual(catalog.providers[0].models, [])
})

test('setAiModel validates the selection, persists it and returns the refreshed catalog', async () => {
  const { ctx, saved } = fakeCtx()
  const service = createCodeCommitService({ ctx })
  const result = await service.setAiModel({ provider: 'deepseek', model: 'deepseek-reasoner' })
  assert.equal(result.ok, true)
  assert.deepEqual(saved, [{ provider: 'deepseek', model: 'deepseek-reasoner' }])
  // Switching model drops the previous reasoning effort instead of carrying it over.
  assert.deepEqual(result.current, { provider: 'deepseek', model: 'deepseek-reasoner' })

  await assert.rejects(() => service.setAiModel({ provider: 'deepseek', model: '' }), /请选择模型提供方和模型/)
  await assert.rejects(() => service.setAiModel({ provider: 'nope', model: 'x' }), /未找到模型提供方/)
  await assert.rejects(() => service.setAiModel({ provider: 'deepseek', model: 'missing' }), /下没有模型/)
  assert.equal(saved.length, 1)
})

test('setAiModel reports environments that cannot persist a default model', async () => {
  const { ctx } = fakeCtx({ canSave: false })
  const service = createCodeCommitService({ ctx })
  await assert.rejects(
    () => service.setAiModel({ provider: 'deepseek', model: 'deepseek-chat' }),
    /当前 DSH 环境不支持在插件里切换默认模型/,
  )

  const fakeCtxStuck = fakeCtx()
  fakeCtxStuck.ctx.get = key => {
    if (key === 'agentDefaultModel') {
      return {
        currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
        saveSelection: async () => {},
      }
    }
    return fakeCtx().ctx.get(key)
  }
  await assert.rejects(
    () => createCodeCommitService({ ctx: fakeCtxStuck.ctx }).setAiModel({ provider: 'deepseek', model: 'deepseek-reasoner' }),
    /保存后没有变化/,
  )
})
