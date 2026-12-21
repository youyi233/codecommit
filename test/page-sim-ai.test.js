import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildMockPrompt,
  collectMockTargets,
  extractPageSchema,
  generatePageSimMock,
  parseAiMockResponse,
} from '../lib/page-sim-ai.js'

const SAMPLE_PAGE = `<!DOCTYPE html>
<html><head><title>物料类别</title></head>
<body>
<div class="fui-search"><div role="control" label="物料类别编码"><input bind="categorycode" id="categorycode"/></div>
<div role="control" label="69码必填"><input bind="barcodeRequiredFilter"/></div></div>
<div id="datagrid" action="defaultModel" class="mini-datagrid" idField="rowguid">
  <div property="columns">
    <div type="checkcolumn"></div>
    <div type="indexcolumn">序</div>
    <div field="categorycode" width="150">物料类别编码</div>
    <div field="categoryname">物料类别名称</div>
    <div field="barcode_required">69码必填</div>
    <div type="checkboxcolumn" field="categorystatus" falseValue="0" trueValue="1">启用</div>
    <div field="importdate" data-options="{format:'yyyy-MM-dd HH:mm:ss'}">创建时间</div>
    <div type="actioncolumn">操作<div type="action" icon="icon-edit">修改</div></div>
  </div>
</div>
<script>epoint.initPage("shmallcategorylistaction", null, function () {});</script>
</body></html>`

function fakeLlm(reply, captures = []) {
  return {
    stream(options) {
      captures.push(options)
      return (async function* () {
        yield { type: 'text-delta', text: reply }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
}

test('extracts datagrid columns, idField and search controls from an FUI page', () => {
  const schema = extractPageSchema(SAMPLE_PAGE)
  assert.equal(schema.grids.length, 1)
  const grid = schema.grids[0]
  assert.equal(grid.id, 'datagrid')
  assert.equal(grid.idField, 'rowguid')
  assert.deepEqual(grid.columns.map(column => column.field), [
    'categorycode', 'categoryname', 'barcode_required', 'categorystatus', 'importdate',
  ])
  const status = grid.columns.find(column => column.field === 'categorystatus')
  assert.equal(status.type, 'checkboxcolumn')
  assert.equal(status.label, '启用')
  assert.equal(status.trueValue, '1')
  assert.equal(status.falseValue, '0')
  const dateCol = grid.columns.find(column => column.field === 'importdate')
  assert.equal(dateCol.format, 'yyyy-MM-dd HH:mm:ss')
  assert.deepEqual(schema.searchFields.map(item => item.field), ['categorycode', 'barcodeRequiredFilter'])
  assert.match(schema.bodyText, /物料类别名称/)
})

test('prompt lists column fields, type hints and datasets', () => {
  const schema = extractPageSchema(SAMPLE_PAGE)
  const mock = { datasets: { autoRows1: [] }, actions: { shmallcategorylistaction: { list: { dataset: 'autoRows1' } } } }
  const targets = collectMockTargets(mock, schema)
  assert.equal(targets.length, 1)
  assert.equal(targets[0].dataset, 'autoRows1')
  const prompt = buildMockPrompt({ title: '物料类别', fileName: 'sh_category_list.html', schema, targets, bodyText: schema.bodyText })
  assert.match(prompt, /categorycode：物料类别编码/)
  assert.match(prompt, /开关\/勾选列，只能填 1 或 0/)
  assert.match(prompt, /autoRows1/)
  assert.match(prompt, /shmallcategorylistaction/)
})

test('parses fenced JSON and fills missing grid keys', () => {
  const raw = '好的：\n```json\n{"datasets":{"autoRows1":[{"categorycode":"FL001","categoryname":"钢材"},{"rowguid":"X1","categorycode":"FL002"}]}}\n```'
  const out = parseAiMockResponse(raw, { datasetNames: ['autoRows1'], idField: 'rowguid' })
  assert.equal(out.autoRows1.length, 2)
  assert.equal(out.autoRows1[0].rowguid, 'SIM-0001')
  assert.equal(out.autoRows1[1].rowguid, 'X1')
})

test('accepts bare array for a single dataset and rejects invalid JSON', () => {
  const single = parseAiMockResponse('[{"categorycode":"A"}]', { datasetNames: ['autoRows1'] })
  assert.equal(single.autoRows1.length, 1)
  assert.throws(
    () => parseAiMockResponse('抱歉，我无法生成', { datasetNames: ['autoRows1'] }),
    error => error.code === 'PAGESIM_AI_INVALID',
  )
})

test('generatePageSimMock asks the model and merges rows into existing actions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pagesim-ai-'))
  try {
    const page = join(dir, 'sh_category_list.html')
    await writeFile(page, SAMPLE_PAGE, 'utf8')
    const config = {
      mock: { datasets: { autoRows1: [] }, actions: { shmallcategorylistaction: { list: { dataset: 'autoRows1' } } } },
    }
    const captures = []
    const rows = [
      { rowguid: 'R1', categorycode: 'FL001', categoryname: '钢材', barcode_required: '1', categorystatus: 1, importdate: '2026-11-01 09:00:00' },
      { rowguid: 'R2', categorycode: 'FL002', categoryname: '水泥', barcode_required: '0', categorystatus: 0, importdate: '2026-11-02 10:30:00' },
    ]
    const llm = fakeLlm(JSON.stringify({ datasets: { autoRows1: rows } }), captures)
    const result = await generatePageSimMock({
      getLlm: () => llm,
      getModel: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
      config,
      absPath: page,
    })
    assert.equal(captures.length, 1)
    assert.match(captures[0].messages[0].content[0].text, /categoryname/)
    assert.equal(result.rowCount, 2)
    assert.equal(result.columns.length, 5)
    assert.deepEqual(result.mock.actions, config.mock.actions)
    assert.equal(result.mock.datasets.autoRows1.length, 2)
    assert.equal(result.mock.datasets.autoRows1[0].categoryname, '钢材')
    assert.equal(result.label, 'deepseek/deepseek-chat')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('generatePageSimMock reports missing model and empty answers clearly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pagesim-ai-'))
  try {
    const page = join(dir, 'sh_category_list.html')
    await writeFile(page, SAMPLE_PAGE, 'utf8')
    const config = {
      mock: { datasets: { autoRows1: [] }, actions: { shmallcategorylistaction: { list: { dataset: 'autoRows1' } } } },
    }
    await assert.rejects(
      () => generatePageSimMock({ getLlm: () => null, getModel: () => null, config, absPath: page }),
      error => error.code === 'AI_UNAVAILABLE' && error.status === 503,
    )
    const emptyLlm = fakeLlm('{"datasets":{"autoRows1":[]}}')
    await assert.rejects(
      () => generatePageSimMock({
        getLlm: () => emptyLlm,
        getModel: () => ({ provider: 'p', model: 'm' }),
        config,
        absPath: page,
      }),
      error => error.code === 'PAGESIM_AI_EMPTY',
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
