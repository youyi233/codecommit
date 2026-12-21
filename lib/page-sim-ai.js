import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { ScmError } from './util.js'
import { autoMockForPage, detectPageMeta, parsePageSimMock } from './page-sim.js'

const MAX_HTML_BYTES = 400_000
const MAX_PROMPT_ROWS = 18
const MAX_ROWS_PER_DATASET = 120
const MAX_TOKENS = 8_000

function plainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

function attrOf(attrs, name) {
  const match = new RegExp(`\\b${name}\\s*=\\s*(["'])([\\s\\S]*?)\\1`, 'i').exec(String(attrs || ''))
  return match ? match[2] : ''
}

function stripTags(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Pull the datagrid definition out of an Epoint/FUI page: datagrid id / idField,
 * each column's field name, title, type and value hints, plus search fields and
 * a short body text excerpt. The model only needs this shape (not the JS) to
 * produce rows whose keys actually bind to the grid.
 */
export function extractPageSchema(html) {
  const text = String(html || '')
  const head = text.slice(0, MAX_HTML_BYTES)
  const grids = []
  const gridTagRegex = /<div\b([^>]*\bclass\s*=\s*["'][^"']*\bmini-datagrid\b[^"']*["'][^>]*)>/gi
  let gridMatch
  let guard = 0
  while ((gridMatch = gridTagRegex.exec(head)) && guard < 6) {
    guard += 1
    const attrs = gridMatch[1]
    const id = attrOf(attrs, 'id') || 'datagrid'
    const action = attrOf(attrs, 'action') || ''
    const idField = attrOf(attrs, 'idField') || attrOf(attrs, 'idfield') || 'rowguid'
    const segment = head.slice(gridTagRegex.lastIndex, gridTagRegex.lastIndex + 25_000)
    const columnsBlock = /property\s*=\s*["']columns["'][^>]*>/i.exec(segment)
    const block = columnsBlock ? segment.slice(columnsBlock.index, columnsBlock.index + 18_000) : segment.slice(0, 18_000)
    // Close the block at the first `</div>` that sits at the same nesting level:
    // column `<div>` tags are counted so the action column's nested divs are kept.
    let depth = 1
    let end = block.length
    const tagRe = /<\/?div\b[^>]*>/gi
    let tag
    const bodyStart = block.indexOf('>') + 1
    if (bodyStart <= 0) continue
    tagRe.lastIndex = bodyStart
    while ((tag = tagRe.exec(block))) {
      if (/^<\//.test(tag[0])) {
        depth -= 1
        if (depth === 0) { end = tag.index; break }
      } else {
        depth += 1
      }
    }
    const columnRegion = block.slice(bodyStart, end)
    const columns = []
    const seen = new Set()
    const colRe = /<div\b([^>]*\bfield\s*=\s*["']([^"']+)["'][^>]*)>([\s\S]*?)<\/div>/gi
    let col
    while ((col = colRe.exec(columnRegion))) {
      const field = col[2].trim()
      if (!field || seen.has(field)) continue
      seen.add(field)
      const colAttrs = col[1]
      const label = stripTags(col[3]).slice(0, 40)
      const type = attrOf(colAttrs, 'type')
      const options = attrOf(colAttrs, 'data-options')
      const formatMatch = /format\s*:\s*['"]([^'"]+)['"]/.exec(options)
      const column = { field, label, type }
      if (formatMatch) column.format = formatMatch[1]
      if (type === 'checkboxcolumn') {
        column.trueValue = attrOf(colAttrs, 'trueValue') || '1'
        column.falseValue = attrOf(colAttrs, 'falseValue') || '0'
      }
      columns.push(column)
      if (columns.length >= 40) break
    }
    grids.push({ id, action, idField, columns })
  }

  const searchFields = []
  const seenSearch = new Set()
  const searchRe = /<div\b([^>]*\brole\s*=\s*["']control["'][^>]*)>([\s\S]{0,500}?)<\/div>/gi
  let searchMatch
  while ((searchMatch = searchRe.exec(head))) {
    const label = attrOf(searchMatch[1], 'label') || ''
    const bind = /\bbind\s*=\s*["']([^"']+)["']/i.exec(searchMatch[2])
    const field = bind ? bind[1] : ''
    if (!label && !field) continue
    const key = `${field}|${label}`
    if (seenSearch.has(key)) continue
    seenSearch.add(key)
    searchFields.push({ field, label })
  }

  const textMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(head)
  const bodyText = stripTags(textMatch ? textMatch[1] : head).slice(0, 600)
  return { grids, searchFields, bodyText }
}

function columnTypeHint(column) {
  if (column.type === 'checkboxcolumn') return `开关/勾选列，只能填 ${column.trueValue} 或 ${column.falseValue}`
  if (column.type === 'comboboxcolumn') return '下拉列'
  if (column.format) return `格式 ${column.format}`
  return ''
}

/** Which existing datasets in the mock should be filled with rows. */
export function collectMockTargets(mock, schema) {
  const datasets = plainObject(mock?.datasets) ? mock.datasets : {}
  const actions = plainObject(mock?.actions) ? mock.actions : {}
  const byDataset = new Map()
  for (const [actionName, action] of Object.entries(actions)) {
    const spec = plainObject(action) ? action.list : null
    const datasetName = typeof spec === 'string' ? spec : spec?.dataset
    if (!datasetName || !Array.isArray(datasets[datasetName])) continue
    const entry = byDataset.get(datasetName) || { dataset: datasetName, actions: [] }
    entry.actions.push(actionName)
    byDataset.set(datasetName, entry)
  }
  return [...byDataset.values()].map(entry => {
    const grid = schema.grids[0] || { id: 'datagrid', idField: 'rowguid', columns: [] }
    return { ...entry, idField: grid.idField || 'rowguid', columns: grid.columns || [] }
  })
}

export function buildMockPrompt({ title, fileName, schema, targets, bodyText }) {
  const grid = schema.grids[0] || { id: 'datagrid', idField: 'rowguid', columns: [] }
  const columns = grid.columns || []
  const columnLines = columns.map(column => {
    const hint = columnTypeHint(column)
    return `- ${column.field}：${column.label || column.field}${hint ? `（${hint}）` : ''}`
  })
  const searchLines = (schema.searchFields || [])
    .filter(item => item.label || item.field)
    .slice(0, 12)
    .map(item => `${item.label || item.field}${item.field ? `(${item.field})` : ''}`)
  const datasetLines = targets.map(target => {
    const actionText = target.actions.length > 0 ? `，由接口动作 ${target.actions.join(' / ')} 的列表返回` : ''
    return `- ${target.dataset}${actionText}`
  })
  const example = `{"datasets":{${targets.map(target => `"${target.dataset}":[{"${grid.idField || 'rowguid'}":"SIM-001","${columns[0]?.field || 'field1'}":"示例"} ]`).join(',')}}}`
  return [
    `你是测试数据生成助手。请为一个本地页面模拟器生成逼真的业务数据，让预览页面上的表格不是空表。`,
    '',
    `页面：${title || fileName}（${fileName}）`,
    bodyText ? `页面可见文字（理解业务域用）：${bodyText}` : '',
    searchLines.length > 0 ? `搜索条件：${searchLines.join('、')}` : '',
    '',
    `表格 #${grid.id} 的列（字段名：列标题 类型提示）：`,
    columnLines.length > 0 ? columnLines.join('\n') : '- 未识别到列定义，请按页面标题生成通用业务字段',
    '',
    '需要填充的数据集（JSON key 必须是这些数据集名）：',
    datasetLines.join('\n'),
    '',
    '要求：',
    `- 每个数据集生成 ${Math.min(MAX_PROMPT_ROWS, 14)} 条数据，内容要像真实的中国业务系统数据（中文名称、编码、人名、时间、金额等），彼此不重复、不敷衍。`,
    '- 每行对象的 key 必须严格使用上面的列字段名，不要自造别的列名；每行还要带唯一主键字段（如上表的 idField），值用 "SIM-0001" 这种形式递增。',
    '- 列标题是“编码”的给字母数字编码，是“名称”的给中文名称；日期时间用 "yyyy-MM-dd HH:mm:ss" 格式；开关/勾选列用约定的 trueValue/falseValue；数值列用数字。',
    '- 值类型只用字符串、数字、布尔、null，不要把对象或数组塞进单元格。',
    '- 数据要符合列之间的业务常识（如“创建时间”早于“更新时间”，“69码必填”大多是 0 偶尔是 1）。',
    '- 只返回一个 JSON 对象，形如 {"datasets":{"数据集名":[{...}, ...]}}；不要解释、不要 Markdown 代码围栏。',
    `示例结构（只示意格式，不要照抄内容）：${example}`,
  ].filter(Boolean).join('\n')
}

/**
 * Normalize the model answer into `{ datasetName: rows }`. Accepts fenced JSON,
 * prose around the JSON, a bare array when a single dataset is requested, or
 * `{ rows: [...] }` shorthands models fall back to.
 */
export function parseAiMockResponse(raw, { datasetNames = [], idField = 'rowguid' } = {}) {
  const text = String(raw ?? '').trim()
  if (!text) throw new ScmError('AI 没有返回内容，请重试。', 'PAGESIM_AI_EMPTY', 502)
  let body = text
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)
  if (fenced) body = fenced[1].trim()
  let parsed
  try {
    parsed = JSON.parse(body)
  } catch {
    const open = body.indexOf('{')
    const close = body.lastIndexOf('}')
    const candidate = open >= 0 && close > open ? body.slice(open, close + 1) : ''
    try {
      parsed = JSON.parse(candidate)
    } catch (error) {
      throw new ScmError(`AI 返回的模拟数据不是有效 JSON（${error.message}），请重试。`, 'PAGESIM_AI_INVALID', 502)
    }
  }
  let source = null
  if (Array.isArray(parsed)) {
    source = datasetNames.length === 1 ? { [datasetNames[0]]: parsed } : null
  } else if (plainObject(parsed)) {
    source = plainObject(parsed.datasets) ? parsed.datasets : parsed
  }
  if (!plainObject(source)) {
    throw new ScmError('AI 返回的模拟数据格式不对，缺少 datasets 对象。请重试。', 'PAGESIM_AI_INVALID', 502)
  }
  const out = {}
  for (const name of datasetNames) {
    let rows = source[name]
    if (!Array.isArray(rows) && datasetNames.length === 1 && Array.isArray(source.rows)) {
      // A single dataset answer wrapped as `{ "rows": [...] }` is unambiguous.
      rows = source.rows
    }
    if (!Array.isArray(rows)) continue
    const cleaned = rows
      .filter(plainObject)
      .slice(0, MAX_ROWS_PER_DATASET)
      .map(row => {
        const item = {}
        for (const [key, value] of Object.entries(row)) {
          const safeKey = String(key || '').trim()
          if (!safeKey) continue
          if (value === null || value === undefined) item[safeKey] = ''
          else if (typeof value === 'object') item[safeKey] = JSON.stringify(value)
          else item[safeKey] = value
        }
        return item
      })
    if (cleaned.length === 0) continue
    // The grid needs a stable unique key or rows silently fail to render.
    const keyName = idField || 'rowguid'
    const used = new Set()
    cleaned.forEach((row, index) => {
      let key = row[keyName] === undefined || row[keyName] === null ? '' : String(row[keyName]).trim()
      if (!key || used.has(key)) {
        key = `SIM-${String(index + 1).padStart(4, '0')}`
        while (used.has(key)) key = `${key}X`
        row[keyName] = key
      }
      used.add(key)
    })
    out[name] = cleaned
  }
  return out
}

function modelsText(provider, model) {
  return `${provider || '未知'}/${model || '未知'}`
}

/**
 * Ask the current DSH model for realistic rows matching the page's datagrid
 * columns, then merge them into the config's existing mock rules (action specs
 * are preserved; only dataset contents change).
 */
export async function generatePageSimMock({ getLlm, getModel, config, absPath, signal }) {
  const llm = getLlm?.()
  if (!llm?.stream) {
    throw new ScmError('当前 DSH 没有可用的模型服务，无法用 AI 生成模拟数据。', 'AI_UNAVAILABLE', 503)
  }
  const selection = getModel?.()
  if (!selection?.provider || !selection?.model) {
    throw new ScmError('没有读取到当前选择的模型，请先在 DSH 中选择模型。', 'AI_NO_MODEL', 503)
  }
  const fileName = basename(String(absPath || ''))
  const html = await readFile(absPath, 'utf8').catch(error => {
    throw new ScmError(`读取页面失败：${error.message}`, 'PAGESIM_PAGE_MISSING', 400)
  })
  const meta = detectPageMeta(html)
  const schema = extractPageSchema(html)
  let mock = plainObject(config?.mock) ? cloneJson(config.mock) : { datasets: {}, actions: {} }

  // A mock from a sibling page in the same directory may have actions that do
  // not belong to this page at all; rebuild auto rules when nothing overlaps.
  const detectedActions = new Set(meta.actions || [])
  const mockActionNames = Object.keys(mock.actions || {})
  const hasOverlap = mockActionNames.some(name => detectedActions.has(name))
  if (detectedActions.size > 0 && !hasOverlap) {
    mock = autoMockForPage(meta)
  }
  const targets = collectMockTargets(mock, schema)
  if (targets.length === 0) {
    throw new ScmError('当前页面没有可填充的列表数据集（未检测到表格接口），请先确认页面里有表格或 action 接口。', 'PAGESIM_AI_NO_TARGET', 400)
  }

  const title = meta.title || fileName.replace(/\.html?$/i, '')
  const prompt = buildMockPrompt({ title, fileName, schema, targets, bodyText: schema.bodyText })
  const system = '你是一名测试数据生成专家，熟悉中国政企/电商业务系统与 FUI 表格字段。你只输出合法 JSON，不输出任何解释或 Markdown。'

  let raw = ''
  let finish = null
  try {
    for await (const chunk of llm.stream({
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      temperature: 0.5,
      maxTokens: MAX_TOKENS,
      signal,
    })) {
      if (chunk?.type === 'text-delta') raw += chunk.text || ''
      if (chunk?.type === 'finish') finish = chunk.reason
    }
  } catch (error) {
    if (error?.name === 'AbortError') throw error
    throw new ScmError(`AI 请求失败：${error.message}`, 'AI_REQUEST_FAILED', 502, error.stack || '')
  }
  if (finish?.kind === 'error') {
    throw new ScmError(`AI 请求失败：${finish.failure?.message || finish.failure?.code || '未知错误'}`, 'AI_REQUEST_FAILED', 502)
  }
  if (finish?.kind === 'aborted') {
    throw new ScmError('AI 请求已取消。', 'AI_ABORTED', 499)
  }

  const idField = schema.grids[0]?.idField || 'rowguid'
  const datasetNames = targets.map(target => target.dataset)
  const parsedDatasets = parseAiMockResponse(raw, { datasetNames, idField })
  const generated = []
  const warnings = []
  for (const target of targets) {
    const rows = parsedDatasets[target.dataset]
    if (!rows || rows.length === 0) {
      warnings.push(`AI 没有为数据集 ${target.dataset} 生成数据，保留原内容。`)
      continue
    }
    mock.datasets[target.dataset] = rows
    generated.push({ dataset: target.dataset, rows: rows.length, actions: target.actions })
  }
  if (generated.length === 0) {
    throw new ScmError(
      finish?.kind === 'max-tokens'
        ? 'AI 输出被截断，没有拿到完整的模拟数据，请重试。'
        : `AI 返回的模拟数据里没有可用的数据集（需要：${datasetNames.join('、')}），请重试。`,
      'PAGESIM_AI_EMPTY',
      502,
    )
  }
  const normalized = parsePageSimMock(mock)
  const rowCount = generated.reduce((sum, item) => sum + item.rows, 0)
  return {
    mock: normalized,
    generated,
    rowCount,
    columns: schema.grids[0]?.columns || [],
    warnings,
    truncated: finish?.kind === 'max-tokens',
    provider: selection.provider,
    model: selection.model,
    rawLength: raw.length,
    label: modelsText(selection.provider, selection.model),
  }
}
