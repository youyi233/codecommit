import { readFile, stat } from 'node:fs/promises'
import { basename, dirname, posix, resolve } from 'node:path'
import { ScmError } from './util.js'
import { autoMockForPage, detectPageMeta, parsePageSimMock, resolvePageAssetLayers } from './page-sim.js'

const MAX_HTML_BYTES = 400_000
const MAX_PROMPT_ROWS = 18
const MAX_ROWS_PER_DATASET = 120
const MAX_TOKENS = 10_000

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
 * Extract fields from a Mustache template (`<script type="text/template">`).
 * Many Epoint list pages render cards with Mustache instead of mini-datagrid:
 * `<div class="order-item">…{{orderNum}}…{{#list}}…{{materialName}}…{{/list}}</div>`.
 * The AI needs the same field list the datagrid path gets, including nested
 * array sections (`{{#list}}`, `{{#piclist}}`).
 */
function pushField(list, field, label) {
  if (!field || list.some(item => item.field === field)) return
  list.push({ field, ...(label ? { label } : {}) })
}

function parseTemplateFields(source) {
  const root = { fields: [], lists: [] }
  const stack = [{ node: root, kind: 'root' }]
  const tokenRe = /\{\{\{\s*([^{}]+?)\s*\}\}\}|\{\{\s*([#\/^!>]?)\s*([^{}]+?)\s*\}\}/g
  let lastEnd = 0
  let match
  while ((match = tokenRe.exec(source))) {
    const sigil = match[2] || ''
    const rawName = String(match[1] || match[3] || '').trim()
    const current = stack[stack.length - 1].node
    const before = source.slice(Math.max(lastEnd, match.index - 150), match.index)
    const context = stripTags(before).slice(-48).trim()
    const labelMatch = /([\u4e00-\u9fa5A-Za-z0-9()（）\/]{1,16})\s*[:：]\s*$/.exec(context)
    const label = sigil || rawName.startsWith('.') ? '' : (labelMatch ? labelMatch[1] : '')
    lastEnd = match.index + match[0].length
    if (!rawName) continue
    if (sigil === '/') {
      for (let index = stack.length - 1; index > 0; index -= 1) {
        if (stack[index].name === rawName || rawName === '.') {
          stack.length = index
          break
        }
      }
      continue
    }
    if (sigil === '!' || sigil === '>' || sigil === '=') continue
    if (rawName === '.') {
      // `{{#.}}` simply switches into the current item's root context.
      if (sigil === '#' || sigil === '^') stack.push({ node: current, name: '.', kind: 'root' })
      continue
    }
    if (sigil === '#' || sigil === '^') {
      if (sigil === '^') {
        // Inverted sections are conditionals; keep a placeholder scope so their
        // closing tag pops correctly without treating fields as list columns.
        stack.push({ node: { fields: [], lists: [] }, name: rawName, kind: 'inverted' })
        continue
      }
      if (!/'/.test(rawName) && !/\s/.test(rawName)) {
        const list = current.lists.find(item => item.field === rawName)
        if (list) {
          stack.push({ node: list, name: rawName, kind: 'list' })
        } else {
          const next = { field: rawName, fields: [], lists: [] }
          current.lists.push(next)
          stack.push({ node: next, name: rawName, kind: 'list' })
        }
      }
      continue
    }
    // Plain variable, including attribute values like style="{{view-order}}".
    if (!/\s/.test(rawName) && !rawName.startsWith('&')) {
      const labelHint = label && !/[<>=]/.test(label) ? label : ''
      pushField(current.fields, rawName, labelHint)
    }
  }
  return root
}

/** All Mustache templates in a page plus their field trees. */
export function extractTemplateSchemas(html) {
  const text = String(html || '')
  const templates = []
  const re = /<script\b([^>]*\btype\s*=\s*["']text\/template["'][^>]*)>([\s\S]*?)<\/script>/gi
  let match
  while ((match = re.exec(text)) && templates.length < 6) {
    const attrs = match[1] || ''
    const idMatch = /\bid\s*=\s*["']([^"']+)["']/i.exec(attrs)
    const id = idMatch ? idMatch[1].trim() : ''
    if (!id) continue
    const parsed = parseTemplateFields(match[2] || '')
    if (parsed.fields.length === 0 && parsed.lists.length === 0) continue
    templates.push({ id, ...parsed })
  }
  return templates
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Link each template to the action/method that fills it: find
 * `Util.render('#order-temp', data.goods, ...)` in the page's JS and trace
 * back to the nearest `window.pageConfig.getOrder` + its
 * `epoint.dealRestfulUrl('...action/getOrder')` mapping in the HTML.
 */
export function detectTemplateBinding(html, jsText, actions = []) {
  const text = String(html || '')
  const js = String(jsText || '')
  const templates = extractTemplateSchemas(text)
  if (templates.length === 0) return null
  const endpoints = {}
  const endpointRe = /([A-Za-z_$][\w$]*)\s*:\s*(?:epoint\.)?dealRestfulUrl\(\s*['"]([^'"]+)['"]/g
  let endpoint
  while ((endpoint = endpointRe.exec(text))) endpoints[endpoint[1]] = endpoint[2]
  const knownActions = new Set(actions || [])
  for (const template of templates) {
    const renderRe = new RegExp(
      `(?:Util\\.render|Mustache\\.render)\\(\\s*['"]#?${escapeRegExp(template.id)}['"]\\s*,\\s*([A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*)*)`,
      'g',
    )
    let render
    while ((render = renderRe.exec(js))) {
      const expr = render[1]
      const parts = expr.split('.')
      const root = parts.length > 1 ? parts[parts.length - 1] : ''
      const before = js.slice(Math.max(0, render.index - 6000), render.index)
      const keyRe = /pageConfig(?:\.([A-Za-z_$][\w$]*)|\[\s*['"]([A-Za-z_$][\w$]*)['"]\s*\])/g
      let pageKey = ''
      let keyMatch
      while ((keyMatch = keyRe.exec(before))) pageKey = keyMatch[1] || keyMatch[2]
      const rawEndpoint = pageKey ? endpoints[pageKey] : ''
      if (!rawEndpoint) continue
      const cleaned = rawEndpoint.replace(/^[./]+/, '').replace(/^rest\//, '')
      const segments = cleaned.split('/').filter(Boolean)
      if (segments.length < 2) continue
      const action = segments[segments.length - 2]
      const method = segments[segments.length - 1].split('?')[0]
      if (!action || !method) continue
      if (knownActions.size > 0 && !knownActions.has(action)) continue
      return {
        id: template.id,
        fields: template.fields,
        lists: template.lists,
        expr,
        root,
        action,
        method,
        pageKey,
      }
    }
  }
  return null
}

/** Read the page's own JS files (script tags + SrcBoot.output) so template bindings can be found. */
async function readLinkedScripts(absPath, html, config = {}) {
  const dir = dirname(absPath)
  const refs = []
  const addRef = raw => {
    const ref = String(raw || '').trim()
    if (!ref || /^(?:https?:)?\/\//i.test(ref) || /^(?:data|blob):/i.test(ref)) return
    if (!/\.js(?:[?#].*)?$/i.test(ref) || /\.min\.js/i.test(ref)) return
    if (/(?:^|\/)(?:frame\/fui|libs?|vendor|node_modules)\//i.test(ref)) return
    if (!refs.includes(ref)) refs.push(ref)
  }
  for (const match of String(html || '').matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)) addRef(match[1])
  for (const block of String(html || '').matchAll(/SrcBoot\.output\(\s*\[([\s\S]*?)\]\s*\)/g)) {
    for (const item of block[1].matchAll(/['"]([^'"]+)['"]/g)) addRef(item[1])
  }
  // HTML pages are route-replaced into the project layer (e.g. sh), but JS
  // does NOT follow that route chain: relative scripts resolve in the page's
  // own layer and then in its original base product layer (`sh-mall` -> `mall`),
  // never in an unrelated middle product module.
  const posixAbs = String(absPath || '').replace(/\\/g, '/')
  const marker = '/meta-inf/resources/'
  const markerIndex = posixAbs.toLowerCase().lastIndexOf(marker)
  const prefixes = Array.isArray(config.routePrefixes) ? config.routePrefixes : []
  let moduleDir = ''
  if (markerIndex >= 0) {
    moduleDir = posixAbs.slice(markerIndex + marker.length)
    moduleDir = moduleDir.slice(0, moduleDir.lastIndexOf('/'))
    const segments = moduleDir.split('/')
    if (segments.length > 1 && prefixes.includes(segments[0])) moduleDir = segments.slice(1).join('/')
  }
  const roots = [...new Set([config.assetsDir, ...(config.resourcesDirs || [])].filter(Boolean))]
  const { layers } = resolvePageAssetLayers(config.pagesDir || dir, prefixes)
  const readIfFile = async file => {
    try {
      const info = await stat(file)
      if (!info.isFile() || info.size > 500_000) return ''
      return await readFile(file, 'utf8')
    } catch {
      return ''
    }
  }
  const chunks = []
  for (const ref of refs.slice(0, 8)) {
    const cleanRef = ref.split(/[?#]/)[0]
    let content = await readIfFile(resolve(dir, cleanRef))
    if (!content && moduleDir && roots.length > 0) {
      const relativeFile = posix.normalize(posix.join(moduleDir, cleanRef))
      if (!relativeFile.startsWith('..')) {
        const layerList = layers.length > 0 ? layers : ['']
        for (const layer of layerList) {
          for (const root of roots) {
            const file = posix.join(String(root).replace(/\\/g, '/'), layer, relativeFile)
            content = await readIfFile(file)
            if (content) break
          }
          if (content) break
        }
      }
    }
    if (content) chunks.push(content)
  }
  return chunks.join('\n')
}

/**
 * Pull the datagrid definition out of an Epoint/FUI page: datagrid id / idField,
 * each column's field name, title, type and value hints, plus search fields and
 * a short body text excerpt. The model only needs this shape (not the JS) to
 * produce rows whose keys actually bind to the grid.
 */
/**
 * Top-of-page classification tabs, e.g.
 *   <li data-type="3">待确认（<span id="public-types-tobeconfirm"></span>）</li>
 * The span id suffix is the key returned by the counter endpoint, the li text
 * is the status label the list rows use.
 */
export function extractPageTabs(html) {
  const text = String(html || '')
  const groups = new Map()
  const liRe = /<li\b([^>]*)>([\s\S]*?)<\/li>/gi
  let match
  let guard = 0
  while ((match = liRe.exec(text)) && guard < 80) {
    guard += 1
    const attrs = match[1] || ''
    const inner = match[2] || ''
    const span = /<span\b[^>]*\bid\s*=\s*["']([A-Za-z0-9_$-]+)["'][^>]*>/i.exec(inner)
    if (!span) continue
    const fullId = span[1]
    const cut = inner.indexOf(span[0])
    const rawTitle = stripTags(cut > 0 ? inner.slice(0, cut) : '').replace(/[（(【\[\s]+$/g, '').trim()
    if (!rawTitle || rawTitle.length > 14) continue
    const dash = fullId.lastIndexOf('-')
    const namespace = dash > 0 ? fullId.slice(0, dash) : ''
    // Epoint report tabs often carry `data-tab="onsale"` (the first tab may be
    // `data-tab=""` meaning "all"); prefer that over the span id suffix
    // (`cnt_onsale` uses an underscore).
    const dataTab = /\bdata-tab\s*=\s*(["'])([\s\S]*?)\1/i.exec(attrs)
    const key = dataTab ? (dataTab[2].trim() || 'all') : (dash > 0 ? fullId.slice(dash + 1) : fullId)
    const type = attrOf(attrs, 'data-type') || ''
    if (!key) continue
    const list = groups.get(namespace) || []
    if (!list.some(item => item.key === key)) list.push({ key, type, title: rawTitle })
    groups.set(namespace, list)
  }
  let best = []
  let bestNamespace = ''
  for (const [namespace, list] of groups) {
    if (list.length < 2) continue
    if (namespace && !new RegExp(`(?:id|class)\\s*=\\s*["'][^"']*\\b${escapeRegExp(namespace)}\\b`, 'i').test(text)) continue
    if (list.length > best.length) {
      best = list
      bestNamespace = namespace
    }
  }
  return { namespace: bestNamespace, tabs: best }
}

/**
 * Mini-datagrid pages decorate cells with renderers that read row fields not
 * declared as columns (`salestatus` renders `row.salestatuskey`,
 * `onProductRenderer` reads `row.overthree` / `row.shelfgyscount`). Collect
 * those row fields plus the string literals they compare against, so the AI
 * writes rows the page logic actually understands.
 */
export function extractRendererFields(html, tabKeys = []) {
  const scripts = collectInlineScripts(html)
  if (!scripts) return []
  const aliases = new Set()
  for (const match of scripts.matchAll(/\b(?:var|let|const)\s+([A-Za-z_$][\w$]*)\s*=\s*[A-Za-z_$][\w$]*\.record\b/g)) {
    aliases.add(match[1])
  }
  const aliasGroup = [...aliases].map(escapeRegExp).join('|')
  const refRe = new RegExp(`(?:${aliasGroup ? `\\b(?:${aliasGroup})\\b|` : ''}\\b[A-Za-z_$][\\w$]*\\.record)\\.([A-Za-z_$][\\w$]*)`, 'g')
  const fields = new Map()
  let match
  while ((match = refRe.exec(scripts))) {
    const field = match[1]
    if (!field || field === 'length' || field === 'forEach' || field === 'map') continue
    if (!fields.has(field)) fields.set(field, { field, enum: [], numeric: false })
    const entry = fields.get(field)
    const after = scripts.slice(match.index + match[0].length, match.index + match[0].length + 70)
    const before = scripts.slice(Math.max(0, match.index - 70), match.index)
    const eqAfter = /^\s*\)?\s*(?:===?|!==?)\s*['"]([^'"]{1,24})['"]/.exec(after)
    const eqBefore = /['"]([^'"]{1,24})['"]\s*(?:===?|!==?)\s*\(?\s*$/.exec(before)
    const value = eqAfter?.[1] || eqBefore?.[1] || ''
    if (value && !/[<>=]/.test(value) && !entry.enum.includes(value)) entry.enum.push(value)
    if (/\b(?:Number|parseFloat|parseInt)\s*\(\s*$/.test(before)) entry.numeric = true
  }
  const keys = (Array.isArray(tabKeys) ? tabKeys : []).map(key => String(key)).filter(key => key && key !== 'all')
  for (const entry of fields.values()) {
    if (entry.enum.some(value => keys.includes(value))) {
      for (const key of keys) if (!entry.enum.includes(key)) entry.enum.push(key)
    }
  }
  return [...fields.values()]
}

/**
 * Find an auxiliary stats endpoint such as `epoint.execute('getStatMeta', ...)`
 * whose callback reads `.tabs` and `.summary` (top tab counts + summary bar).
 */
export function detectMetaEndpoint(html) {
  const js = collectInlineScripts(html)
  if (!js) return { method: '', summaryKeys: [] }
  const re = /epoint\.execute\(\s*['"]([A-Za-z_$][\w$]*)['"]/g
  let match
  while ((match = re.exec(js))) {
    const method = match[1]
    const nextExec = js.indexOf('epoint.execute(', match.index + 10)
    const end = nextExec > 0 ? Math.min(nextExec, match.index + 4000) : Math.min(js.length, match.index + 4000)
    const snippet = js.slice(match.index, end)
    if (!/\.tabs\b/.test(snippet) || !/\.summary\b/.test(snippet)) continue
    const summaryKeys = []
    for (const item of snippet.matchAll(/\bsummary\s*\.\s*([A-Za-z_$][\w$]*)/g)) {
      if (!summaryKeys.includes(item[1])) summaryKeys.push(item[1])
    }
    return { method, summaryKeys }
  }
  return { method: '', summaryKeys: [] }
}

/** Headers of the first plain HTML `<table>` with a `<thead>` row. */
export function extractPlainTableHeaders(html) {
  const text = String(html || '')
  const tableRe = /<table\b[^>]*>([\s\S]*?)<\/table>/gi
  let match
  while ((match = tableRe.exec(text))) {
    const headers = []
    const thRe = /<th\b[^>]*>([\s\S]*?)<\/th>/gi
    let th
    while ((th = thRe.exec(match[1]))) {
      const label = stripTags(th[1]).slice(0, 40)
      if (label) headers.push(label)
      if (headers.length >= 30) break
    }
    if (headers.length >= 2) return headers
  }
  return []
}

function collectInlineScripts(html) {
  const parts = []
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi
  let match
  while ((match = re.exec(String(html || '')))) {
    const attrs = match[1] || ''
    if (/\bsrc\s*=/i.test(attrs)) continue
    if (/\btype\s*=\s*["']text\/(?:template|x-template)["']/i.test(attrs)) continue
    parts.push(match[2] || '')
    if (parts.length >= 30) break
  }
  return parts.join('\n')
}

/**
 * Report pages in this project are often plain HTML tables whose rows are
 * built by hand (`renderTable` reads `r.productname`, `r.materialcode`…) from
 * an `epoint.execute('loadStat', …)` response, instead of mini-datagrid or
 * Mustache templates. Discover the table columns from the page JS so the AI
 * can generate rows that actually bind.
 */
export function detectTableBinding(html, jsText, actions = []) {
  const js = [jsText, collectInlineScripts(html)].filter(Boolean).join('\n')
  const headers = extractPlainTableHeaders(html)
  if (!js || headers.length === 0) return null

  const execRe = /epoint\.execute\(\s*['"]([A-Za-z_$][\w$]*)['"]/g
  let method = ''
  let callIndex = -1
  let exec
  while ((exec = execRe.exec(js)) && callIndex < 0) {
    const snippet = js.slice(exec.index, exec.index + 8000)
    if (!/\brows\b/.test(snippet)) continue
    method = exec[1]
    callIndex = exec.index
  }
  if (!method) return null
  const callSnippet = js.slice(callIndex, callIndex + 12_000)
  const callbackParam = /function\s*\(\s*([A-Za-z_$][\w$]*)\s*\)/.exec(callSnippet)?.[1] || ''
  const responseKeys = []
  const addResponseKey = key => {
    if (key && !responseKeys.includes(key) && responseKeys.length < 24) responseKeys.push(key)
  }
  if (callbackParam) {
    const keyRe = new RegExp(`\\b${escapeRegExp(callbackParam)}\\.([A-Za-z_$][\\w$]*)`, 'g')
    for (const match of callSnippet.matchAll(keyRe)) addResponseKey(match[1])
  }
  const root = responseKeys.find(key => /^(rows?|list|data|records|items)$/i.test(key)) || 'rows'

  const aliases = new Set()
  const rowRoot = root === 'rows' ? 'rows' : `(?:${escapeRegExp(root)}|rows)`
  for (const match of js.matchAll(new RegExp(`\\b(?:var|let|const)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*(?:state\\s*\\.\\s*)?${rowRoot}\\s*\\[`, 'g'))) {
    aliases.add(match[1])
  }
  for (const match of js.matchAll(/(?:rows|list)\s*\.\s*(?:forEach|map)\s*\(\s*function\s*\(\s*([A-Za-z_$][\w$]*)/g)) {
    aliases.add(match[1])
  }
  for (const match of js.matchAll(/(?:rows|list)\s*\.\s*(?:forEach|map)\s*\(\s*\(?\s*([A-Za-z_$][\w$]*)\s*\)?\s*=>/g)) {
    aliases.add(match[1])
  }

  const fields = []
  const seen = new Set()
  const enums = {}
  const addField = field => {
    if (!field || seen.has(field) || fields.length >= 40) return
    seen.add(field)
    fields.push({ field })
  }
  const addEnum = (field, value) => {
    if (!field || typeof value !== 'string' || !value || value.length > 24) return
    const values = enums[field] || []
    if (!values.includes(value) && values.length < 8) values.push(value)
    enums[field] = values
  }
  for (const alias of aliases) {
    const fieldRe = new RegExp(`\\b${escapeRegExp(alias)}\\.([A-Za-z_$][\\w$]*)`, 'g')
    let match
    while ((match = fieldRe.exec(js))) {
      const field = match[1]
      addField(field)
      const after = js.slice(match.index + match[0].length, match.index + match[0].length + 70)
      const before = js.slice(Math.max(0, match.index - 60), match.index)
      const afterEq = /^\s*\)?\s*(?:===?|!==?)\s*['"]([^'"]{1,24})['"]/.exec(after)
      const beforeEq = /['"]([^'"]{1,24})['"]\s*(?:===?|!==?)\s*\(?\s*$/.exec(before)
      const value = afterEq?.[1] || beforeEq?.[1] || ''
      if (value && !/[<>=]/.test(value)) addEnum(field, value)
    }
  }
  if (fields.length === 0) return null
  const idField = fields.map(item => item.field).find(name => /^(rowguid|guid|id)$/i.test(name)) || 'rowguid'
  if (!seen.has(idField)) addField(idField)

  const summaryKeys = []
  if (responseKeys.includes('summary') && callbackParam) {
    const addSummaryKey = key => {
      if (key && !summaryKeys.includes(key) && summaryKeys.length < 16) summaryKeys.push(key)
    }
    const varMatch = new RegExp(`([A-Za-z_$][\\w$]*)\\s*=\\s*safeParse\\(\\s*${escapeRegExp(callbackParam)}\\.summary`).exec(js)
    const summaryVar = varMatch?.[1] || ''
    if (summaryVar) {
      for (const match of js.matchAll(new RegExp(`\\b${escapeRegExp(summaryVar)}\\.([A-Za-z_$][\\w$]*)`, 'g'))) addSummaryKey(match[1])
      const passRe = new RegExp(`\\b([A-Za-z_$][\\w$]*)\\(\\s*${escapeRegExp(summaryVar)}\\s*\\)`, 'g')
      let pass
      while ((pass = passRe.exec(js))) {
        const fnName = pass[1]
        const defRe = new RegExp(`function\\s+${escapeRegExp(fnName)}\\s*\\(\\s*([A-Za-z_$][\\w$]*)\\s*\\)\\s*\\{([\\s\\S]*?)\\n\\s*\\}`, 'g')
        let def
        while ((def = defRe.exec(js))) {
          for (const match of def[2].matchAll(new RegExp(`\\b${escapeRegExp(def[1])}\\.([A-Za-z_$][\\w$]*)`, 'g'))) addSummaryKey(match[1])
        }
      }
    }
  }

  const knownActions = Array.isArray(actions) ? actions.filter(Boolean) : []
  return {
    headers,
    fields,
    enums,
    idField,
    method,
    action: knownActions[0] || '',
    root,
    responseKeys,
    summaryKeys,
    hasSuccess: responseKeys.includes('success'),
  }
}

function extractFunctionBodies(scripts) {
  const bodies = new Map()
  const text = String(scripts || '')
  const re = /\bfunction\s+([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/g
  let match
  while ((match = re.exec(text))) {
    if (bodies.has(match[1])) continue
    let depth = 1
    let index = re.lastIndex
    let quote = ''
    for (; index < text.length && depth > 0; index += 1) {
      const ch = text[index]
      if (quote) {
        if (ch === '\\') { index += 1; continue }
        if (ch === quote) quote = ''
        continue
      }
      if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue }
      if (ch === '{') depth += 1
      else if (ch === '}') depth -= 1
    }
    bodies.set(match[1], text.slice(re.lastIndex, index - 1))
    if (bodies.size >= 120) break
  }
  return bodies
}

function comparedStringLiterals(body, subjectPattern) {
  const values = []
  const add = value => {
    if (value && value.length <= 24 && !/[<>=]/.test(value) && !values.includes(value)) values.push(value)
  }
  const direct = new RegExp(`(?:${subjectPattern})\\s*(?:===?|!==?)\\s*['"]([^'"]{1,24})['"]`, 'g')
  for (const match of String(body || '').matchAll(direct)) add(match[1])
  const reverse = new RegExp(`['"]([^'"]{1,24})['"]\\s*(?:===?|!==?)\\s*\\(?\\s*(?:${subjectPattern})`, 'g')
  for (const match of String(body || '').matchAll(reverse)) add(match[1])
  const switchRe = new RegExp(`switch\\s*\\(\\s*(?:${subjectPattern})\\s*\\)\\s*\\{([\\s\\S]{0,1500}?)\\n\\s*\\}`, 'g')
  for (const match of String(body || '').matchAll(switchRe)) {
    for (const item of match[1].matchAll(/case\s+['"]([^'"]{1,24})['"]\s*:/g)) add(item[1])
  }
  return values
}

/** Literal values a column renderer compares against `e.value` (`'1'` / `'0'`). */
function rendererValueLiterals(body) {
  const subjects = ['e\\.value']
  for (const match of String(body || '').matchAll(/\b(?:var|let|const)\s+([A-Za-z_$][\w$]*)\s*=\s*e\.value\b/g)) {
    subjects.push(escapeRegExp(match[1]))
  }
  return comparedStringLiterals(body, subjects.join('|'))
}

/** Values offered by a search control's `data='[{id,text},...]'` combobox. */
function parseControlOptions(innerHtml) {
  const text = String(innerHtml || '')
  const dataMatch = /\bdata\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(text)
  const raw = dataMatch ? (dataMatch[1] || dataMatch[2] || '') : ''
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const values = []
    for (const item of parsed) {
      const value = String(item?.id ?? item?.value ?? '').trim()
      if (value && !values.includes(value)) values.push(value)
    }
    return values
  } catch {
    return []
  }
}

/**
 * Auxiliary `epoint.execute('getPoolStats', ..., function (res) { ... })`
 * endpoints that answer a plain `key=value|key=value` string (top summary
 * chips, counters). They are computed from the mocked dataset instead of
 * showing 0.
 */
export function detectComputedEndpoints(html) {
  const text = String(html || '')
  const js = collectInlineScripts(text)
  if (!js) return []
  const endpoints = []
  const seen = new Set()
  const execRe = /epoint\.execute\(\s*['"]([A-Za-z_$][\w$]*)['"]/g
  let match
  while ((match = execRe.exec(js)) && endpoints.length < 4) {
    const method = match[1]
    if (seen.has(method)) continue
    const snippet = js.slice(match.index, match.index + 2500)
    const callback = /function\s*\(\s*([A-Za-z_$][\w$]*)\s*\)\s*\{/.exec(snippet)
    if (!callback) continue
    const resVar = escapeRegExp(callback[1])
    if (!new RegExp(`String\\s*\\(\\s*${resVar}\\s*\\)\\s*\\.split\\(\\s*['"]\\|['"]\\s*\\)`).test(snippet)) continue
    if (!/\.split\(\s*['"]=['"]\s*\)/.test(snippet)) continue
    const mapVar = /([A-Za-z_$][\w$]*)\s*\[\s*[A-Za-z_$][\w$]*\s*\[\s*0\s*\]\s*\]\s*=\s*[A-Za-z_$][\w$]*\s*\[\s*1\s*\]/.exec(snippet)?.[1] || ''
    if (!mapVar) continue
    const keys = []
    const keyUse = new RegExp(`\\b${escapeRegExp(mapVar)}\\.([A-Za-z_$][\\w$]*)`, 'g')
    for (const item of snippet.matchAll(keyUse)) {
      if (item[1] && !keys.includes(item[1])) keys.push(item[1])
    }
    if (keys.length === 0) continue
    const labels = {}
    const idUse = new RegExp(`\\(\\s*['"]([^'"]+)['"]\\s*,\\s*${escapeRegExp(mapVar)}\\.([A-Za-z_$][\\w$]*)`, 'g')
    for (const item of snippet.matchAll(idUse)) {
      const id = item[1]
      const idIndex = text.indexOf(`id="${id}"`) >= 0 ? text.indexOf(`id="${id}"`) : text.indexOf(`id='${id}'`)
      if (idIndex < 0) continue
      const before = stripTags(text.slice(Math.max(0, idIndex - 400), idIndex).replace(/<[^>]*$/, '')).trim()
      const label = /([\u4e00-\u9fa5A-Za-z0-9（）()]{2,12})\s*$/.exec(before)?.[1]
      if (label) labels[item[2]] = label
    }
    seen.add(method)
    endpoints.push({
      method,
      keys,
      labels,
      template: keys.map(key => `${key}=$${key}`).join('|'),
    })
  }
  return endpoints
}

/** Find the counter endpoint (`getTabNum`) among `dealRestfulUrl` mappings. */
export function detectTabEndpoint(html) {
  const text = String(html || '')
  const endpointRe = /([A-Za-z_$][\w$]*)\s*:\s*(?:epoint\.)?dealRestfulUrl\(\s*['"]([^'"]+)['"]/g
  let match
  while ((match = endpointRe.exec(text))) {
    const key = match[1]
    const raw = match[2]
    if (!/tabnum|tabcount|typecount|tabcnt/i.test(key) && !/tabnum|tabcount|typecount|tabcnt/i.test(raw)) continue
    const cleaned = raw.replace(/^[./]+/, '').replace(/^rest\//, '')
    const segments = cleaned.split('/').filter(Boolean)
    if (segments.length < 2) continue
    return {
      action: segments[segments.length - 2],
      method: segments[segments.length - 1].split('?')[0],
    }
  }
  return { action: '', method: '' }
}

export function extractPageSchema(html) {
  const text = String(html || '')
  const head = text.slice(0, MAX_HTML_BYTES)
  const grids = []
  const { tabs } = extractPageTabs(head)
  const tabKeys = tabs.map(tab => String(tab.key || '')).filter(Boolean)
  const inlineScripts = collectInlineScripts(head)
  const functionBodies = extractFunctionBodies(inlineScripts)
  const searchFields = []
  const fieldOptions = new Map()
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
    const options = parseControlOptions(searchMatch[2])
    if (field && options.length > 0) fieldOptions.set(field, options)
    searchFields.push({ field, label })
  }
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
      const rendererName = attrOf(colAttrs, 'renderer')
      if (rendererName) column.renderer = rendererName
      if (formatMatch) column.format = formatMatch[1]
      if (type === 'checkboxcolumn') {
        column.trueValue = attrOf(colAttrs, 'trueValue') || '1'
        column.falseValue = attrOf(colAttrs, 'falseValue') || '0'
      }
      columns.push(column)
      if (columns.length >= 40) break
    }
    // Combobox choices from the search bar (`poolstatus` 1/0, `manualmode` 0/1/2)
    // are authoritative option lists; column renderers add values compared via
    // `e.value` (`onAutoRenderer` checks '1'/'0' but is not a declared enum).
    for (const column of columns) {
      const options = fieldOptions.get(column.field)
      if (options && options.length > 0) column.enum = [...options]
      const rendererName = column.renderer || ''
      const body = rendererName ? functionBodies.get(rendererName) : ''
      if (body) {
        const values = rendererValueLiterals(body)
        if (values.length > 0) {
          const merged = []
          for (const value of [...(column.enum || []), ...values]) {
            const text = String(value)
            if (text && !merged.includes(text)) merged.push(text)
          }
          column.enum = merged
        }
      }
    }
    // Row fields only read by cell renderers (`row.salestatuskey`,
    // `row.overthree`, `row.shelfgyscount`, ...) are not declared as columns
    // but decide status tags, the "N suppliers" badge and summary counters.
    for (const item of extractRendererFields(head, tabKeys)) {
      const existing = columns.find(column => column.field === item.field)
      if (existing) {
        const options = fieldOptions.get(item.field)
        const merged = []
        for (const value of [...(options || []), ...(existing.enum || []), ...(item.enum || [])]) {
          const text = String(value)
          if (text && !merged.includes(text)) merged.push(text)
        }
        if (merged.length > 0) existing.enum = merged
        if (item.numeric) existing.numeric = true
      } else {
        const options = fieldOptions.get(item.field) || []
        const merged = []
        for (const value of [...options, ...(item.enum || [])]) {
          const text = String(value)
          if (text && !merged.includes(text)) merged.push(text)
        }
        columns.push({
          field: item.field,
          label: item.field,
          type: 'renderer',
          hidden: true,
          ...(merged.length > 0 ? { enum: merged } : {}),
          ...(item.numeric ? { numeric: true } : {}),
        })
      }
      if (columns.length >= 48) break
    }
    grids.push({ id, action, idField, columns })
  }

  const textMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(head)
  const bodyText = stripTags(textMatch ? textMatch[1] : head).slice(0, 600)
  const tabEndpoint = detectTabEndpoint(head)
  const metaEndpoint = detectMetaEndpoint(head)
  return {
    grids,
    searchFields,
    bodyText,
    templates: extractTemplateSchemas(head),
    tabs,
    tabAction: tabEndpoint.action,
    tabMethod: tabEndpoint.method,
    metaMethod: metaEndpoint.method,
    metaSummaryKeys: metaEndpoint.summaryKeys,
    computedEndpoints: detectComputedEndpoints(head),
  }
}

function columnTypeHint(column) {
  if (Array.isArray(column.enum) && column.enum.length > 0) {
    const values = column.enum.map(String)
    if (values.length === 1 && (values[0] === '1' || values[0] === '0')) return '取值 1 或 0'
    return `只能取这些值：${values.join(' / ')}`
  }
  if (column.type === 'checkboxcolumn') return `开关/勾选列，只能填 ${column.trueValue} 或 ${column.falseValue}`
  if (column.type === 'comboboxcolumn') return '下拉列'
  if (column.numeric) return '数值（数字类型）'
  if (column.format) return `格式 ${column.format}`
  return ''
}

/** Human hint for renderer-only fields whose name does not say what to put in them. */
function fieldRoleHint(field) {
  const name = String(field || '').toLowerCase()
  if (/manualreason|reason|remark|memo/.test(name)) return '操作原因/说明'
  if (/operatorname|operator|handler|creator/.test(name)) return '操作人姓名'
  if (/datetxt|operatetime|handletime|manualdate/.test(name)) return '操作时间'
  return ''
}

/** Coerce enum values the model returned as numbers/booleans back to strings. */
function normalizeEnumColumns(rows, columns) {
  const enumColumns = (columns || []).filter(column => Array.isArray(column.enum) && column.enum.length > 0)
  if (enumColumns.length === 0) return
  for (const row of rows) {
    if (!plainObject(row)) continue
    for (const column of enumColumns) {
      const raw = row[column.field]
      if (typeof raw !== 'string' && typeof raw !== 'number' && typeof raw !== 'boolean') continue
      const text = String(raw)
      const allowed = column.enum.map(String)
      if (allowed.includes(text)) {
        if (typeof raw !== 'string') row[column.field] = text
      } else if (typeof raw === 'boolean') {
        const flag = raw ? '1' : '0'
        if (allowed.includes(flag)) row[column.field] = flag
      }
    }
  }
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
    const template = schema.template || null
    const table = schema.tableBinding || null
    const grid = schema.grids[0] || null
    const keyField = template
      ? (template.fields.find(item => /^(guid|rowguid|id)$/i.test(item.field)) || template.fields[0] || { field: 'guid' }).field
      : (table?.idField || grid?.idField || 'rowguid')
    return {
      ...entry,
      idField: keyField,
      columns: grid?.columns || [],
      ...(template && !grid ? { template } : {}),
      ...(table && !grid && !template ? { table } : {}),
    }
  })
}

function templateFieldLines(fields, lists, indent = '') {
  const lines = []
  for (const field of fields) {
    lines.push(`${indent}- ${field.field}${field.label ? `（${field.label}）` : ''}`)
  }
  for (const list of lists) {
    lines.push(`${indent}- ${list.field}：数组，每个元素包含：`)
    lines.push(...templateFieldLines(list.fields, list.lists, `${indent}  `))
  }
  return lines
}

function sampleTemplateRow(fields, lists, depth = 0) {
  const sample = {}
  for (const field of fields.slice(0, depth === 0 ? 10 : 6)) {
    sample[field.field] = field.field === 'guid' ? 'SIM-0001' : '示例'
  }
  for (const list of lists.slice(0, 2)) {
    sample[list.field] = [sampleTemplateRow(list.fields, list.lists, depth + 1)]
  }
  return sample
}

function tabPromptLines(schema) {
  const tabs = Array.isArray(schema?.tabs) ? schema.tabs : []
  if (tabs.length === 0) return []
  const statusTabs = tabs.filter(tab => !(tab.type === '0' || tab.key === 'all' || tab.title === '全部'))
  const labels = statusTabs.map(tab => tab.title).filter(Boolean)
  if (labels.length === 0) return []
  const endpoint = schema.tabAction
    ? `${schema.tabAction}${schema.tabMethod ? `.${schema.tabMethod}` : ''}`
    : '分类计数接口'
  return [
    `页面顶部的分类标签（由 ${endpoint} 返回各分类数量）：全部、${labels.join('、')}。`,
    `列表里的状态字段（优先 status / state / orderstatus；没有则用语义最接近的状态字段）必须严格从这些值里取：${labels.join('、')}，并且让多种状态都出现，方便分类计数有数据。`,
  ]
}

function buildTemplateMockPrompt({ title, fileName, schema, targets, bodyText }) {
  const template = (targets.find(target => target.template) || {}).template || schema.template
  const searchLines = (schema.searchFields || [])
    .filter(item => item.label || item.field)
    .slice(0, 12)
    .map(item => `${item.label || item.field}${item.field ? `(${item.field})` : ''}`)
  const datasetLines = targets.map(target => {
    const actionText = target.actions.length > 0 ? `，由接口动作 ${target.actions.join(' / ')} 的 ${template?.method || '列表'} 方法返回` : ''
    return `- ${target.dataset}${actionText}`
  })
  const sampleDataset = targets[0]?.dataset || 'rows'
  const example = JSON.stringify({ datasets: { [sampleDataset]: [sampleTemplateRow(template.fields, template.lists)] } })
  return [
    '你是测试数据生成助手。请为一个本地页面模拟器生成逼真的业务数据，让预览页面上的列表不是空的。',
    '',
    `页面：${title || fileName}（${fileName}）`,
    bodyText ? `页面可见文字（理解业务域用）：${bodyText}` : '',
    searchLines.length > 0 ? `搜索条件：${searchLines.join('、')}` : '',
    '',
    `该页面不是 mini-datagrid，而是用 Mustache 模板 ${template.id} 渲染的卡片/列表；每行数据对应模板里的一个订单对象。`,
    `模板 ${template.id} 的字段（字段名：模板中的文字提示）：`,
    ...templateFieldLines(template.fields, template.lists),
    '',
    '需要填充的数据集（JSON key 必须是这些数据集名）：',
    datasetLines.join('\n'),
    '',
    ...tabPromptLines(schema),
    ...(tabPromptLines(schema).length > 0 ? [''] : []),
    '要求：',
    `- 生成 ${Math.min(MAX_PROMPT_ROWS, 5)} 条数据，内容要像真实的中国电商/采购业务数据（中文名称、订单号、供应商、时间、金额等），彼此不重复、不敷衍。`,
    '- 每行对象的 key 必须严格使用上面的模板字段名；数组字段（如 list、piclist）必须返回 JSON 数组而不是字符串，list 每条 1~2 个子项，piclist 给 2 个键值对；文字尽量简短，避免回复过长被截断。',
    '- 图片字段（字段名为 img、image、pic、imageUrl 等）留空字符串即可，模拟器会自动替换成像素占位图；普通链接字段（如 productdetailurl）给 / 开头的路径；样式类字段（stateclass、view-xxx）给约定的短值（如 state1/state2、空字符串）；以 is 开头的数据标记给 0 或 1；日期时间用 "yyyy-MM-dd HH:mm:ss"。',
    '- 字段之间的业务含义要一致（如订单编号、状态、金额与明细合计大致吻合，金额用数字字符串或数字）。',
    '- 只返回一个 JSON 对象，形如 {"datasets":{"数据集名":[{...}, ...]}}；不要解释、不要 Markdown 代码围栏。',
    `示例结构（只示意格式，不要照抄内容）：${example}`,
  ].filter(Boolean).join('\n')
}

function tableFieldValues(table, item, tabKeys) {
  const values = [...(table.enums?.[item.field] || [])]
  // A single `x === '1'` check is a 0/1 flag; let the model use both values.
  if (values.length === 1 && (values[0] === '1' || values[0] === '0')) return ['1', '0']
  if (values.length > 0 && tabKeys.some(key => values.includes(key))) {
    for (const key of tabKeys) {
      if (key && key !== 'all' && !values.includes(key)) values.push(key)
    }
  }
  return values
}

function buildPlainTableMockPrompt({ title, fileName, schema, targets, bodyText }) {
  const table = (targets.find(target => target.table) || {}).table || schema.tableBinding || {}
  const tabs = Array.isArray(schema.tabs) ? schema.tabs : []
  const tabKeys = tabs.map(tab => String(tab.key || '')).filter(Boolean)
  const tabTitles = tabs.map(tab => tab.title).filter(Boolean)
  const fieldLines = (table.fields || []).map(item => {
    const values = tableFieldValues(table, item, tabKeys)
    return `- ${item.field}${values.length > 0 ? `（取值只能是：${values.join(' / ')}）` : ''}`
  })
  const headers = (table.headers || []).slice(0, 20)
  const searchLines = (schema.searchFields || [])
    .filter(item => item.label || item.field)
    .slice(0, 12)
    .map(item => `${item.label || item.field}${item.field ? `(${item.field})` : ''}`)
  const datasetLines = targets.map(target => {
    const actionText = target.actions.length > 0
      ? `，由接口动作 ${target.actions.join(' / ')} 的 ${table.method || '查询'} 方法返回`
      : ''
    return `- ${target.dataset}${actionText}`
  })
  const sampleDataset = targets[0]?.dataset || 'rows'
  const sampleRow = {}
  for (const item of (table.fields || []).slice(0, 12)) {
    const values = tableFieldValues(table, item, tabKeys)
    sampleRow[item.field] = values.length > 0
      ? values[0]
      : (/price|amount|money|count|num/i.test(item.field) ? 1 : (/date|time/i.test(item.field) ? '2026-12-01 10:00:00' : '示例'))
  }
  return [
    '你是测试数据生成助手。请为一个本地页面模拟器生成逼真的业务数据，让预览页面上的表格不是空的。',
    '',
    `页面：${title || fileName}（${fileName}）`,
    bodyText ? `页面可见文字（理解业务域用）：${bodyText}` : '',
    headers.length > 0 ? `表格表头列（按页面显示顺序）：${headers.join(' | ')}` : '',
    searchLines.length > 0 ? `搜索条件：${searchLines.join('、')}` : '',
    '',
    '该页面不是 mini-datagrid，而是普通 HTML 表格 + 页面脚本手工渲染：脚本拿到接口返回的行数组后逐行读取字段拼出表格。',
    '行对象的字段（key 必须严格使用这些字段名，不要自造）：',
    ...fieldLines,
    '',
    '需要填充的数据集（JSON key 必须是这些数据集名）：',
    datasetLines.join('\n'),
    '',
    ...(tabTitles.length > 0
      ? [`页面顶部分类标签：${tabTitles.join('、')}，分类计数会按生成的行自动统计，请让各分类都有数据。`, '']
      : []),
    '要求：',
    `- 生成 ${Math.min(MAX_PROMPT_ROWS, 12)} 条数据，内容要像真实的中国电商/采购业务数据（中文名称、编码、供应商、时间、金额等），彼此不重复、不敷衍。`,
    '- 每行对象的 key 必须严格使用上面的字段名；每行还要带唯一主键字段（如上表字段里的主键），值用 "SIM-0001" 这种形式递增。',
    '- 字段后面标注了取值只能是英文枚举的，必须严格使用那些值（例如状态字段），不要写成中文；标记/开关字段用 1 或 0；数值字段用数字；日期时间用 "yyyy-MM-dd HH:mm:ss"。',
    '- 字段之间的业务含义要一致（如上下架状态分布合理、价格与名称相符、数量非负）。',
    '- 只返回一个 JSON 对象，形如 {"datasets":{"数据集名":[{...}, ...]}}；不要解释、不要 Markdown 代码围栏。',
    `示例结构（只示意格式，不要照抄内容）：${JSON.stringify({ datasets: { [sampleDataset]: [sampleRow] } })}`,
  ].filter(Boolean).join('\n')
}

export function buildMockPrompt({ title, fileName, schema, targets, bodyText }) {
  if (schema.template && (!schema.grids || schema.grids.length === 0)) {
    return buildTemplateMockPrompt({ title, fileName, schema, targets, bodyText })
  }
  if ((!schema.grids || schema.grids.length === 0) && targets.some(target => target.table)) {
    return buildPlainTableMockPrompt({ title, fileName, schema, targets, bodyText })
  }
  const grid = schema.grids[0] || { id: 'datagrid', idField: 'rowguid', columns: [] }
  const columns = grid.columns || []
  const hasHiddenColumns = columns.some(column => column.hidden)
  const columnLines = columns.map(column => {
    const hint = columnTypeHint(column)
    const label = column.label && column.label !== column.field ? `：${column.label}` : ''
    const role = fieldRoleHint(column.field)
    const hidden = column.hidden ? `（渲染器用字段${role ? `，${role}` : ''}）` : ''
    return `- ${column.field}${label}${hidden}${hint ? `（${hint}）` : ''}`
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
    ...tabPromptLines(schema),
    ...(tabPromptLines(schema).length > 0 ? [''] : []),
    '要求：',
    `- 每个数据集生成 ${Math.min(MAX_PROMPT_ROWS, 14)} 条数据，内容要像真实的中国业务系统数据（中文名称、编码、人名、时间、金额等），彼此不重复、不敷衍。`,
    '- 图片列（字段名或列标题含图片/照片/缩略图）留空字符串即可，模拟器会自动替换成像素占位图。',
    '- 每行对象的 key 必须严格使用上面的列字段名，不要自造别的列名；每行还要带唯一主键字段（如上表的 idField），值用 "SIM-0001" 这种形式递增。',
    ...(hasHiddenColumns
      ? ['- 标注「渲染器用字段」的字段不在表格列里，但页面状态标签、角标和页签/汇总统计会读取它们，每行必须返回并严格遵守取值限制。']
      : []),
    '- 有枚举提示的列要混合分布：每个候选值都要出现若干条，不要整列都是同一个值；有从属关系的字段要一致（如控制方式为强制入池/强制出池的行要填操作原因、操作人和操作时间，自动判定的行这些字段留空）。',
    '- 标注了取值只能是某些值（含“取值 1 或 0”）的字段，请输出字符串（如 "1" / "0"），不要输出数字或中文描述。',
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
function sanitizeNested(value, depth = 0) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
  if (depth >= 4) return String(value)
  if (Array.isArray(value)) return value.slice(0, 40).map(item => sanitizeNested(item, depth + 1))
  if (plainObject(value)) {
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      const safeKey = String(key || '').trim()
      if (safeKey) out[safeKey] = sanitizeNested(item, depth + 1)
    }
    return out
  }
  return String(value)
}

/**
 * Models sometimes hit the token limit in the middle of a nested JSON reply.
 * Keep the last complete array element and close the still-open brackets so the
 * rows generated before the cut are still usable instead of failing outright.
 */
export function repairTruncatedJson(text) {
  const sourceText = String(text || '')
  const start = sourceText.indexOf('{')
  if (start < 0) return ''
  const source = sourceText.slice(start)
  const stack = []
  let stackAtRow = null
  let lastRowEnd = -1
  let inString = false
  let escaped = false
  for (let index = 0; index < source.length; index += 1) {
    const ch = source[index]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '{' || ch === '[') {
      stack.push(ch)
      continue
    }
    if (ch === '}' || ch === ']') {
      const open = stack.pop()
      if ((ch === '}' && open !== '{') || (ch === ']' && open !== '[')) return ''
      // A closed object directly inside an array is a complete row/candidate.
      if (ch === '}' && stack.length > 0 && stack[stack.length - 1] === '[') {
        lastRowEnd = index
        stackAtRow = [...stack]
      }
      continue
    }
  }
  if (lastRowEnd < 0 || !stackAtRow) return ''
  let cut = source.slice(0, lastRowEnd + 1)
  for (let index = stackAtRow.length - 1; index >= 0; index -= 1) {
    cut += stackAtRow[index] === '{' ? '}' : ']'
  }
  return cut
}

export function parseAiMockResponse(raw, { datasetNames = [], idField = 'rowguid', nested = false } = {}) {
  const text = String(raw ?? '').trim()
  if (!text) throw new ScmError('AI 没有返回内容，请重试。', 'PAGESIM_AI_EMPTY', 502)
  let body = text
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)
  if (fenced) body = fenced[1].trim()
  let parsed
  let parseError = null
  try {
    parsed = JSON.parse(body)
  } catch (error) {
    parseError = error
    const open = body.indexOf('{')
    const close = body.lastIndexOf('}')
    const candidate = open >= 0 && close > open ? body.slice(open, close + 1) : ''
    try {
      parsed = JSON.parse(candidate)
    } catch {
      // Likely cut off by the token limit: salvage complete rows and close brackets.
      const repaired = repairTruncatedJson(body)
      if (repaired) {
        try {
          parsed = JSON.parse(repaired)
        } catch {
          parsed = undefined
        }
      }
      if (parsed === undefined) {
        throw new ScmError(`AI 返回的模拟数据不是有效 JSON（${parseError.message}），请重试。`, 'PAGESIM_AI_INVALID', 502)
      }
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
          if (nested) item[safeKey] = sanitizeNested(value)
          else if (value === null || value === undefined) item[safeKey] = ''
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
/**
 * Derive the counter rule for `getTabNum`-style endpoints from generated rows:
 * pick the dataset field whose values match the most tab labels so the page's
 * top tabs get real numbers instead of (0).
 */
function buildTabsRule(schema, mock) {
  const tabs = Array.isArray(schema?.tabs) ? schema.tabs : []
  if (tabs.length === 0) return null
  const totalTab = tabs.find(tab => tab.type === '0' || tab.key === 'all' || /^全部/.test(tab.title)) || null
  const items = tabs.filter(tab => tab !== totalTab)
  const titles = {}
  for (const tab of items) {
    if (tab.key && tab.title) titles[tab.key] = tab.title
  }
  if (Object.keys(titles).length === 0) return null
  const wanted = Object.values(titles)
  const targets = collectMockTargets(mock, { grids: [], ...schema })
  let best = null
  for (const target of targets) {
    const rows = Array.isArray(mock.datasets?.[target.dataset]) ? mock.datasets[target.dataset] : []
    if (rows.length === 0) continue
    const fields = new Set()
    for (const row of rows.slice(0, 30)) {
      if (plainObject(row)) for (const key of Object.keys(row)) fields.add(key)
    }
    for (const field of fields) {
      const hits = rows.reduce((sum, row) => {
        const value = plainObject(row) ? row[field] : undefined
        if (typeof value !== 'string' && typeof value !== 'number') return sum
        const text = String(value).trim()
        return text && wanted.some(title => text === title || text.includes(title)) ? sum + 1 : sum
      }, 0)
      if (hits > 0 && (!best || hits > best.hits)) best = { dataset: target.dataset, field, hits }
    }
  }
  if (!best) return null
  return {
    method: schema.tabMethod || 'getTabNum',
    dataset: best.dataset,
    field: best.field,
    ...(totalTab?.key ? { totalKey: totalTab.key } : {}),
    titles,
  }
}

function pickTableStatusField(table, rows, tabKeys) {
  const fields = (table.fields || []).map(item => item.field)
  const wanted = tabKeys.map(key => String(key).toLowerCase()).filter(key => key && key !== 'all')
  if (wanted.length === 0) return ''
  for (const field of fields) {
    const values = (table.enums?.[field] || []).map(value => String(value).toLowerCase())
    if (values.some(value => wanted.includes(value))) return field
  }
  for (const field of fields) {
    if (!/status|state/i.test(field)) continue
    const values = new Set(rows.map(row => String(row?.[field] ?? '').toLowerCase()))
    if ([...values].some(value => wanted.includes(value))) return field
  }
  return fields.find(field => /status|state/i.test(field)) || ''
}

function computeTableTabCounts(tabs, table, rows) {
  const counts = {}
  const statusField = pickTableStatusField(table, rows, tabs.map(tab => tab.key))
  for (const tab of tabs) {
    const key = String(tab.key || '')
    if (!key) continue
    if (key === 'all' || tab.type === '0' || /^全部/.test(tab.title || '')) {
      counts[key] = rows.length
      continue
    }
    counts[key] = statusField
      ? rows.filter(row => String(row?.[statusField] ?? '').toLowerCase() === key.toLowerCase()).length
      : 0
  }
  return counts
}

function computeSummaryValue(key, rows, table, tabCounts) {
  const lower = String(key || '').toLowerCase()
  if (!lower) return 0
  if (lower === 'total' || lower === 'totalcount') return rows.length
  const match = /^(.*?)count$/.exec(lower)
  if (!match) return 0
  const prefix = match[1]
  const tabKey = Object.keys(tabCounts).find(name => name.toLowerCase() === prefix)
  if (tabKey !== undefined) return tabCounts[tabKey]
  const fields = (table.fields || []).map(item => item.field)
  if (/gys|supplier|vendor/.test(prefix)) {
    const field = fields.find(name => /gys|supplier|vendor/i.test(name)) || ''
    if (!field) return 0
    return new Set(rows
      .map(row => row?.[field])
      .filter(value => value !== undefined && value !== null && String(value).trim() !== '')).size
  }
  if (/overthree/.test(prefix) || /overthree/.test(lower)) {
    const field = fields.find(name => /overthree/i.test(name)) || 'overthree'
    return rows.filter(row => {
      const value = row?.[field]
      return value === 1 || value === '1' || value === true
    }).length
  }
  return 0
}

/** Bake `success` / `tabs` / `summary` counters for hand-rendered report tables into the list rule's `extra`. */
function applyTableResponseExtras(mock, target, rows, tabs) {
  const table = target.table
  if (!table || rows.length === 0) return
  const responseKeys = Array.isArray(table.responseKeys) ? table.responseKeys : []
  const tabCounts = Array.isArray(tabs) && tabs.length > 0 ? computeTableTabCounts(tabs, table, rows) : {}
  for (const actionName of target.actions) {
    const action = plainObject(mock.actions?.[actionName]) ? mock.actions[actionName] : null
    const listSpec = plainObject(action?.list) ? action.list : null
    if (!listSpec) continue
    const extra = { ...(plainObject(listSpec.extra) ? listSpec.extra : {}) }
    if (table.hasSuccess || responseKeys.includes('success')) extra.success = true
    if (responseKeys.includes('tabs') && Object.keys(tabCounts).length > 0) extra.tabs = tabCounts
    if (responseKeys.includes('summary')) {
      const summary = {}
      const keys = Array.isArray(table.summaryKeys) && table.summaryKeys.length > 0 ? table.summaryKeys : ['total']
      for (const key of keys) summary[key] = computeSummaryValue(key, rows, table, tabCounts)
      extra.summary = summary
    }
    if (responseKeys.includes('pageIndex')) extra.pageIndex = 1
    if (responseKeys.includes('pageSize')) extra.pageSize = rows.length || 10
    listSpec.extra = extra
  }
}

/**
 * Build the `meta` rule for report pages whose top tab counts / summary bar
 * come from a separate endpoint (`getStatMeta`) rather than from the list
 * response. Counts are derived live from the mocked dataset so they always
 * match the generated rows.
 */
function buildMetaRule(schema, targets) {
  if (!schema.metaMethod || !Array.isArray(targets) || targets.length === 0) return null
  const grid = Array.isArray(schema.grids) ? schema.grids[0] : null
  if (!grid || !Array.isArray(grid.columns)) return null
  const columns = grid.columns
  const fields = columns.map(column => column.field)
  const tabs = Array.isArray(schema.tabs) ? schema.tabs : []
  const tabKeys = tabs.map(tab => String(tab.key || '')).filter(key => key && key !== 'all')
  const tabSet = new Set(tabKeys)
  const statusColumn = columns.find(column => Array.isArray(column.enum)
    && column.enum.map(String).filter(value => tabSet.has(value)).length >= Math.min(2, tabKeys.length))
    || columns.find(column => Array.isArray(column.enum) && column.enum.some(value => tabSet.has(String(value))))
  const tabsSpec = { all: { all: true } }
  if (statusColumn) {
    for (const key of tabKeys) tabsSpec[key] = { field: statusColumn.field, equals: key }
  }
  const summarySpec = {}
  for (const key of Array.isArray(schema.metaSummaryKeys) ? schema.metaSummaryKeys : []) {
    const lower = String(key || '').toLowerCase()
    if (!lower) continue
    if (lower === 'total' || lower === 'totalcount') {
      summarySpec[key] = { all: true }
      continue
    }
    const base = lower.replace(/count$/, '')
    const matchedTab = [...tabSet].find(tabKey => tabKey.toLowerCase() === base)
    if (matchedTab && statusColumn) {
      summarySpec[key] = { field: statusColumn.field, equals: matchedTab }
      continue
    }
    if (/^(?:gys|supplier|vendor)/.test(base)) {
      const field = fields.find(name => /gys/i.test(name)) || fields.find(name => /supplier|vendor/i.test(name))
      if (field) summarySpec[key] = { distinct: field }
      continue
    }
    if (/overthree|over3|superthree/.test(base)) {
      const field = fields.find(name => /overthree/i.test(name))
      if (field) summarySpec[key] = { field, equals: '1' }
    }
  }
  return {
    method: schema.metaMethod,
    dataset: targets[0].dataset,
    tabs: tabsSpec,
    summary: summarySpec,
  }
}

/**
 * Build the `computed` rule for plain `key=value|key=value` summary endpoints
 * such as `getPoolStats`: counts are derived live from the generated rows so
 * the top chips show real numbers instead of 0.
 */
function buildComputedRule(endpoint, target, schema, rows) {
  if (!endpoint || !target || !Array.isArray(rows) || rows.length === 0) return null
  const grid = Array.isArray(schema?.grids) ? schema.grids[0] : null
  const fields = (grid?.columns || []).map(column => column.field)
  const sample = rows.filter(plainObject)
  const metrics = {}
  for (const key of Array.isArray(endpoint.keys) ? endpoint.keys : []) {
    const label = String(endpoint.labels?.[key] || '')
    const text = `${key} ${label}`.toLowerCase()
    if (/inpool|in_pool|poolcount|在池|入池/.test(text)) {
      const field = fields.find(name => /^(?:poolstatus|inpool|ispool|in_pool)$/i.test(name))
        || fields.find(name => /poolstatus/i.test(name) && !/auto/i.test(name))
        || 'poolstatus'
      metrics[key] = { field, equals: '1' }
      continue
    }
    if (/onsale|on_sale|salecount|在售/.test(text)) {
      const raw = fields.find(name => /^(?:salestatusraw|saleStatusRaw|onsaleraw)$/i.test(name))
      const status = fields.find(name => /^(?:salestatus|saleStatus|sale_status|onsalestatus)$/i.test(name))
        || fields.find(name => /salestatus|onsalestatus/i.test(name))
      if (raw && sample.some(row => /^(?:1|0)$/.test(String(row[raw] ?? '')))) {
        metrics[key] = { field: raw, equals: '1' }
      } else if (status) {
        metrics[key] = { field: status, in: ['在售', '在售中', '部分上架', '上架中', '1'] }
      } else {
        metrics[key] = { all: true }
      }
      continue
    }
    if (/supplier|gys|vendor|供应商/.test(text)) {
      const field = fields.find(name => /gysname|suppliername|vendorname/i.test(name))
        || fields.find(name => /gys|supplier|vendor/i.test(name))
      if (!field) metrics[key] = { all: true }
      else if (/count$/i.test(field)) metrics[key] = { sum: field }
      else metrics[key] = { distinct: field }
      continue
    }
    metrics[key] = { all: true }
  }
  if (Object.keys(metrics).length === 0) return null
  return {
    method: endpoint.method,
    dataset: target.dataset,
    template: endpoint.template,
    metrics,
  }
}

export async function generatePageSimMock({ getLlm, getModel, config, absPath, sessionId, signal }) {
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
  const jsText = await readLinkedScripts(absPath, html, config)
  const binding = detectTemplateBinding(html, jsText, meta.actions)
  if (binding) schema.template = binding
  let mock = plainObject(config?.mock) ? cloneJson(config.mock) : { datasets: {}, actions: {} }

  // A mock from a sibling page in the same directory may have actions that do
  // not belong to this page at all; rebuild auto rules when nothing overlaps.
  const detectedActions = new Set(meta.actions || [])
  const mockActionNames = Object.keys(mock.actions || {})
  const hasOverlap = mockActionNames.some(name => detectedActions.has(name))
  if (detectedActions.size > 0 && !hasOverlap) {
    mock = autoMockForPage(meta)
  }
  // Standard mini-datagrid pages (including report pages that also call a
  // getStatMeta style stats endpoint) must not keep hand-rendered-table rules
  // from older versions: a custom `list.method` / `root` never answers
  // getDataGridModel, so the grid and counters stay empty even after AI
  // generation. Drop those fields and restore a datagrid-compatible list rule.
  const isGridPage = Array.isArray(schema.grids) && schema.grids.length > 0 && !schema.template && !schema.tableBinding
  if (isGridPage) {
    if (!plainObject(mock.actions)) mock.actions = {}
    if (!plainObject(mock.datasets)) mock.datasets = {}
    const nextDatasetName = prefix => {
      let index = Object.keys(mock.datasets).length + 1
      let name = `${prefix}${index}`
      while (mock.datasets[name] !== undefined) {
        index += 1
        name = `${prefix}${index}`
      }
      return name
    }
    for (const actionName of meta.actions || []) {
      const current = plainObject(mock.actions[actionName]) ? mock.actions[actionName] : {}
      let listSpec = plainObject(current.list) ? { ...current.list } : null
      if (!listSpec) {
        const dataset = nextDatasetName('autoRows')
        mock.datasets[dataset] = []
        listSpec = { dataset }
      }
      const staleMethod = Boolean(listSpec.method && listSpec.method !== 'getDataGridModel' && listSpec.method !== 'page_load')
      if (staleMethod || listSpec.root) {
        delete listSpec.method
        delete listSpec.root
        delete listSpec.extra
      }
      if (!Array.isArray(mock.datasets[listSpec.dataset])) {
        const dataset = nextDatasetName('autoRows')
        mock.datasets[dataset] = []
        listSpec = { ...listSpec, dataset }
      }
      mock.actions[actionName] = { ...current, list: listSpec }
    }
  }
  if (binding && binding.action && binding.method) {
    if (!plainObject(mock.actions)) mock.actions = {}
    if (!plainObject(mock.datasets)) mock.datasets = {}
    const current = plainObject(mock.actions[binding.action]) ? mock.actions[binding.action] : {}
    const listSpec = plainObject(current.list) ? current.list : null
    let dataset = listSpec?.dataset
    if (!dataset || !Array.isArray(mock.datasets[dataset])) {
      let index = 1
      dataset = 'templateRows1'
      while (mock.datasets[dataset] !== undefined) {
        index += 1
        dataset = `templateRows${index}`
      }
      mock.datasets[dataset] = []
    }
    const sum = {}
    const typeFields = new Set(binding.fields.map(item => item.field))
    if (typeFields.has('orderprice') && /\borderamount\b/.test(jsText)) sum.orderamount = 'orderprice'
    mock.actions[binding.action] = {
      ...current,
      list: {
        ...(listSpec || {}),
        dataset,
        method: binding.method,
        root: binding.root,
        ...(Object.keys(sum).length > 0 ? { sum } : {}),
      },
    }
  }
  if (!binding && (!schema.grids || schema.grids.length === 0)) {
    const tableBinding = detectTableBinding(html, jsText, meta.actions)
    if (tableBinding && tableBinding.action) {
      schema.tableBinding = tableBinding
      if (!plainObject(mock.actions)) mock.actions = {}
      if (!plainObject(mock.datasets)) mock.datasets = {}
      const current = plainObject(mock.actions[tableBinding.action]) ? mock.actions[tableBinding.action] : {}
      const listSpec = plainObject(current.list) ? current.list : {}
      let dataset = listSpec.dataset
      if (!dataset || !Array.isArray(mock.datasets[dataset])) {
        let index = 1
        dataset = 'tableRows1'
        while (mock.datasets[dataset] !== undefined) {
          index += 1
          dataset = `tableRows${index}`
        }
        mock.datasets[dataset] = []
      }
      mock.actions[tableBinding.action] = {
        ...current,
        list: {
          ...listSpec,
          dataset,
          method: tableBinding.method,
          root: tableBinding.root,
          extra: {
            ...(plainObject(listSpec.extra) ? listSpec.extra : {}),
            ...(tableBinding.hasSuccess ? { success: true } : {}),
          },
        },
      }
    }
  }
  const targets = collectMockTargets(mock, schema)
  if (targets.length === 0) {
    throw new ScmError('当前页面没有可填充的列表数据集（未检测到表格接口或模板列表绑定），请先确认页面里有表格或 action 接口。', 'PAGESIM_AI_NO_TARGET', 400)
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
      ...(sessionId ? { sessionId } : {}),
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

  const idField = targets[0]?.idField || schema.grids[0]?.idField || 'rowguid'
  const nested = targets.some(target => Boolean(target.template))
  const datasetNames = targets.map(target => target.dataset)
  const parsedDatasets = parseAiMockResponse(raw, { datasetNames, idField, nested })
  const generated = []
  const warnings = []
  for (const target of targets) {
    const rows = parsedDatasets[target.dataset]
    if (!rows || rows.length === 0) {
      warnings.push(`AI 没有为数据集 ${target.dataset} 生成数据，保留原内容。`)
      continue
    }
    if (Array.isArray(target.columns) && target.columns.length > 0) normalizeEnumColumns(rows, target.columns)
    mock.datasets[target.dataset] = rows
    if (target.table) applyTableResponseExtras(mock, target, rows, schema.tabs || [])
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
  // Stats endpoint (`getStatMeta`): tab counts + summary bar computed from the
  // generated dataset. Attach to the primary list action.
  const metaRule = buildMetaRule(schema, targets)
  if (metaRule && targets[0]?.actions?.length) {
    const actionName = targets[0].actions[0]
    const current = plainObject(mock.actions[actionName]) ? mock.actions[actionName] : {}
    mock.actions[actionName] = { ...current, meta: metaRule }
  }
  // Summary string endpoints (`getPoolStats`): compute key=value|... from rows.
  const computedEndpoints = Array.isArray(schema.computedEndpoints) ? schema.computedEndpoints : []
  if (computedEndpoints.length > 0) {
    for (const target of targets) {
      const actionName = Array.isArray(target.actions) ? target.actions[0] : ''
      if (!actionName) continue
      const rows = Array.isArray(mock.datasets[target.dataset]) ? mock.datasets[target.dataset] : []
      const current = plainObject(mock.actions?.[actionName]) ? mock.actions[actionName] : {}
      const existing = Array.isArray(current.computed) ? current.computed : []
      const next = [...existing]
      for (const endpoint of computedEndpoints) {
        const rule = buildComputedRule(endpoint, target, schema, rows)
        if (!rule) continue
        if (!next.some(item => item.method === rule.method && item.dataset === rule.dataset)) next.push(rule)
      }
      if (next.length > 0) {
        if (!plainObject(mock.actions)) mock.actions = {}
        mock.actions[actionName] = { ...current, computed: next }
      }
    }
  }
  // Attach top-tab counters (getTabNum) so the tab strip shows real counts.
  const tabsRule = buildTabsRule(schema, mock)
  if (tabsRule) {
    const tabActionName = schema.tabAction || (binding ? binding.action : '')
    if (tabActionName) {
      if (!plainObject(mock.actions)) mock.actions = {}
      const currentTabAction = plainObject(mock.actions[tabActionName]) ? mock.actions[tabActionName] : {}
      mock.actions[tabActionName] = { ...currentTabAction, tabs: tabsRule }
    }
  }
  const truncated = finish?.kind === 'max-tokens'
  if (truncated) {
    warnings.push('AI 输出被截断，已保留前面完整的模拟数据；需要更多数据可再点一次生成。')
  }
  const normalized = parsePageSimMock(mock)
  const rowCount = generated.reduce((sum, item) => sum + item.rows, 0)
  return {
    mock: normalized,
    generated,
    rowCount,
    columns: schema.grids[0]?.columns
      || (schema.tableBinding ? schema.tableBinding.fields.map(item => ({ field: item.field, label: item.field })) : []),
    warnings,
    truncated,
    provider: selection.provider,
    model: selection.model,
    rawLength: raw.length,
    label: modelsText(selection.provider, selection.model),
  }
}
