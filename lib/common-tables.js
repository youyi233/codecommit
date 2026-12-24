import { readdir, readFile, stat } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { ScmError, clampText, mapLimit } from './util.js'

export const COMMON_TABLES_FILE = 'common-tables.json'
export const COMMON_TABLES_VERSION = 1
export const MAX_TABLES_PER_WORKSPACE = 3_000
const MAX_COLUMNS_PER_TABLE = 300
const MAX_JAVA_FILES = 25_000
const MAX_JAVA_FILE_BYTES = 1_000_000

const SKIP_DIRS = new Set([
  '.git', '.svn', '.hg', 'node_modules', 'target', 'build', 'out', 'dist', '.idea', '.vscode',
  '.gradle', '.settings', '.mvn', 'logs', 'log', 'tmp', 'temp', 'coverage', '.next', '.nuxt',
])

function text(value, max) {
  if (value === null || value === undefined) return ''
  return String(value).trim().slice(0, max)
}

export function normalizeTableName(value) {
  return text(value, 200)
}

function normalizeSource(value) {
  return value === 'database' || value === 'code' ? value : 'manual'
}

export function normalizeColumn(raw) {
  if (!raw || typeof raw !== 'object') return null
  const name = text(raw.name, 200)
  if (!name) return null
  return {
    name,
    type: text(raw.type, 120),
    comment: text(raw.comment, 500),
    nullable: raw.nullable !== false,
  }
}

function normalizeColumnList(value) {
  const seen = new Set()
  const columns = []
  for (const raw of Array.isArray(value) ? value : []) {
    const column = normalizeColumn(raw)
    if (!column) continue
    const key = column.name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    columns.push(column)
    if (columns.length >= MAX_COLUMNS_PER_TABLE) break
  }
  return columns
}

export function normalizeTableEntry(raw) {
  if (!raw || typeof raw !== 'object') return null
  const name = normalizeTableName(raw.name)
  if (!name || /[\0\r\n]/.test(name)) return null
  const entry = {
    name,
    schema: text(raw.schema, 120),
    comment: text(raw.comment, 1_500),
    aiDescription: text(raw.aiDescription ?? raw.description, 2_000),
    columns: normalizeColumnList(raw.columns),
    source: normalizeSource(raw.source),
  }
  if (raw.file) entry.file = text(raw.file, 1_000)
  if (raw.className) entry.className = text(raw.className, 200)
  if (raw.updatedAt) entry.updatedAt = text(raw.updatedAt, 80)
  return entry
}

export function normalizeTableList(value, limit = MAX_TABLES_PER_WORKSPACE) {
  const seen = new Set()
  const tables = []
  for (const raw of Array.isArray(value) ? value : []) {
    const entry = normalizeTableEntry(raw)
    if (!entry) continue
    const key = tableKey(entry)
    if (seen.has(key)) continue
    seen.add(key)
    tables.push(entry)
    if (tables.length >= limit) break
  }
  return tables
}

export function emptyCommonTablesDocument() {
  return { version: COMMON_TABLES_VERSION, updatedAt: '', workspaces: {} }
}

export function normalizeCommonTablesDocument(raw) {
  const doc = emptyCommonTablesDocument()
  if (!raw || typeof raw !== 'object') return doc
  doc.updatedAt = text(raw.updatedAt, 80)
  const workspaces = raw.workspaces && typeof raw.workspaces === 'object' && !Array.isArray(raw.workspaces)
    ? raw.workspaces
    : {}
  for (const [workspace, value] of Object.entries(workspaces)) {
    const key = String(workspace || '').trim()
    if (!key) continue
    const list = Array.isArray(value) ? value : value?.tables
    doc.workspaces[key] = { tables: normalizeTableList(list) }
  }
  return doc
}

/** Workspace → tables map used by the config store. */
export function tablesForWorkspace(doc, workspace) {
  return doc?.workspaces?.[workspace]?.tables || []
}

/** Stable comparison key: schema-qualified except for the default public schema. */
export function tableKey(entry) {
  const schema = String(entry?.schema || '').trim().toLowerCase()
  const name = String(entry?.name || '').trim().toLowerCase()
  if (!name) return ''
  return schema && schema !== 'public' && schema !== 'dbo' ? `${schema}.${name}` : name
}

function stamp(entry) {
  return { ...entry, updatedAt: new Date().toISOString() }
}

export function serializeCommonTablesDocument(doc) {
  const normalized = normalizeCommonTablesDocument(doc)
  return `${JSON.stringify(normalized, null, 2)}\n`
}

/**
 * Merge freshly scanned tables into the workspace list.
 *
 * - database: same-named entry is replaced (the database schema is the source
 *   of truth); other existing entries stay.
 * - code: same-named database entry is kept untouched; other entries are
 *   replaced by the simulated structure.
 */
export function mergeIncomingTables(existingInput, incomingInput, source) {
  const kind = source === 'database' ? 'database' : 'code'
  const tables = normalizeTableList(existingInput)
  const byKey = new Map(tables.map((entry, index) => [tableKey(entry), index]))
  let added = 0
  let replaced = 0
  let keptDatabase = 0
  let skipped = 0
  const now = new Date().toISOString()
  for (const raw of Array.isArray(incomingInput) ? incomingInput : []) {
    const entry = normalizeTableEntry({ ...raw, source: kind, updatedAt: now })
    if (!entry) {
      skipped += 1
      continue
    }
    const key = tableKey(entry)
    const index = byKey.get(key)
    if (index === undefined) {
      byKey.set(key, tables.length)
      tables.push(entry)
      added += 1
      continue
    }
    if (kind === 'code' && tables[index].source === 'database') {
      keptDatabase += 1
      continue
    }
    tables[index] = entry
    replaced += 1
  }
  return {
    tables,
    summary: {
      source: kind,
      incoming: Array.isArray(incomingInput) ? incomingInput.length : 0,
      added,
      replaced,
      keptDatabase,
      skipped,
      total: tables.length,
    },
  }
}

export function normalizeWorkspaceTablesForSave(value) {
  const now = new Date().toISOString()
  const tables = normalizeTableList(value).map(entry => ({ ...entry, updatedAt: entry.updatedAt || now }))
  if (tables.length > MAX_TABLES_PER_WORKSPACE) {
    throw new ScmError(`单个项目的常用表最多 ${MAX_TABLES_PER_WORKSPACE} 张。`, 'TABLES_TOO_MANY', 400)
  }
  return tables
}

// ---------------------------------------------------------------------------
// Java entity scanning: approximate table structures from entity classes.
// ---------------------------------------------------------------------------

function cleanJavadoc(raw) {
  const withoutMarkers = String(raw || '').replace(/^\s*\/\*\*?/, '').replace(/\*\/\s*$/, '')
  const parts = []
  for (const rawLine of withoutMarkers.split(/\r?\n/)) {
    const line = rawLine.replace(/^\s*\*\s?/, '').trim()
    if (!line) continue
    if (/^@[\w.-]+/.test(line)) break
    const cleaned = line.replace(/<[^>]+>/g, '').replace(/&nbsp;/gi, ' ').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').trim()
    if (cleaned) parts.push(cleaned)
  }
  return clampText(parts.join(' ').replace(/\s+/g, ' ').trim(), 500).text
}

function extractLastJavadoc(before) {
  const source = String(before || '')
  const end = source.lastIndexOf('*/')
  if (end < 0) return ''
  const start = source.lastIndexOf('/**', end)
  if (start < 0) return ''
  return cleanJavadoc(source.slice(start, end + 2))
}

function annotationAttr(body, names) {
  for (const name of names) {
    const match = new RegExp(`\\b${name}\\s*=\\s*["']([^"']+)["']`).exec(body)
    if (match?.[1]) return match[1].trim()
  }
  return ''
}

function camelToSnake(value) {
  return String(value || '')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[-\s]+/g, '_')
    .toLowerCase()
}

function javaTypeToSql(type) {
  const raw = String(type || '').trim()
  const base = raw.replace(/<[^>]*>/g, '').replace(/\[\]$/, '').replace(/^java\.util\./, '')
  switch (base) {
    case 'String':
    case 'CharSequence':
      return 'varchar(255)'
    case 'Integer':
    case 'int':
    case 'Short':
    case 'short':
    case 'Byte':
    case 'byte':
      return 'integer'
    case 'Long':
    case 'long':
    case 'BigInteger':
      return 'bigint'
    case 'Double':
    case 'double':
    case 'Float':
    case 'float':
    case 'BigDecimal':
      return 'numeric'
    case 'Boolean':
    case 'boolean':
      return 'boolean'
    case 'Date':
    case 'Timestamp':
    case 'LocalDate':
    case 'LocalDateTime':
    case 'OffsetDateTime':
    case 'ZonedDateTime':
      return 'timestamp'
    case 'byte[]':
      return 'bytea'
    default:
      return raw ? 'varchar(255)' : ''
  }
}

function accessorType(accessor) {
  switch (String(accessor || '').toLowerCase()) {
    case 'getstr':
    case 'getstring':
      return 'varchar(255)'
    case 'getint':
    case 'getinteger':
      return 'integer'
    case 'getlong':
      return 'bigint'
    case 'getdouble':
    case 'getfloat':
    case 'getbigdecimal':
    case 'getnumber':
      return 'numeric'
    case 'getboolean':
      return 'boolean'
    case 'getdate':
    case 'gettimestamp':
    case 'getdatetime':
      return 'timestamp'
    default:
      return ''
  }
}

function extractTableName(source, lines) {
  // Epoint: @Entity(table = "mall_contractagreement", id = "RowGuid")
  let match = /@Entity\s*\(([^)]*)\)/.exec(source)
  if (match) {
    const table = annotationAttr(match[1], ['table', 'name', 'value'])
    if (table) return { table, index: match.index, body: match[1], kind: 'entity' }
  }
  // MyBatis-Plus / JPA 风格
  match = /@TableName\s*\(([^)]*)\)/.exec(source)
  if (match) {
    const table = annotationAttr(match[1], ['value', 'name'])
      || /^\s*["']([^"']+)["']/.exec(match[1])?.[1]?.trim()
      || ''
    if (table) return { table, index: match.index, body: match[1], kind: 'tablename' }
  }
  match = /@Table\s*\(([^)]*)\)/.exec(source)
  if (match) {
    const table = annotationAttr(match[1], ['name', 'value'])
      || /^\s*["']([^"']+)["']/.exec(match[1])?.[1]?.trim()
      || ''
    if (table) return { table, index: match.index, body: match[1], kind: 'table' }
  }
  const classMatch = /\b(?:public\s+)?(?:final\s+|abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(source)
  if (classMatch && /@Entity\b/.test(source)) {
    // @Entity without table attr: assume snake case of class name.
    return { table: camelToSnake(classMatch[1]), index: source.indexOf('@Entity'), body: '', kind: 'entity' }
  }
  return null
}

export function parseEntitySource(source, filePath = '') {
  const content = String(source || '')
  if (!/@(?:Entity|Table|TableName)\b/.test(content)) return null
  const lines = content.split(/\r?\n/)
  const resolved = extractTableName(content, lines)
  if (!resolved) return null
  const tableName = normalizeTableName(resolved.table)
  if (!tableName) return null
  const classMatch = /\bclass\s+([A-Za-z_$][\w$]*)/.exec(content)
  const className = classMatch?.[1] || ''
  if (classMatch) {
    const classAt = content.indexOf(classMatch[0])
    if (resolved.index > classAt && !resolved.body) return null
  }
  const comment = extractLastJavadoc(content.slice(0, Math.max(0, resolved.index)))
  const idColumn = annotationAttr(resolved.body, ['id', 'primaryKey'])

  const columns = []
  const seenColumns = new Set()
  let pendingDoc = ''
  let pendingColumn = ''
  let pendingSkip = false
  let inDoc = false
  let docLines = []
  let sawClass = false

  function addColumn(name, type, colComment, nullable = true) {
    const colName = String(name || '').trim()
    if (!colName) return
    const key = colName.toLowerCase()
    if (seenColumns.has(key)) return
    seenColumns.add(key)
    columns.push({
      name: colName,
      type: type || 'varchar(255)',
      comment: colComment || '',
      nullable,
    })
  }

  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index]
    const trimmed = rawLine.trim()
    if (inDoc) {
      docLines.push(rawLine)
      if (rawLine.includes('*/')) {
        inDoc = false
        pendingDoc = cleanJavadoc(docLines.join('\n'))
        docLines = []
      }
      continue
    }
    if (!trimmed) continue
    if (trimmed.startsWith('/*')) {
      if (trimmed.startsWith('/**') && trimmed.includes('*/') && trimmed.length > 4) {
        pendingDoc = cleanJavadoc(trimmed)
      } else {
        inDoc = true
        docLines = [rawLine]
      }
      continue
    }
    if (trimmed.startsWith('//')) continue
    if (/^(package|import)\b/.test(trimmed)) continue

    let work = trimmed
    while (true) {
      const annotation = /^@([\w.]+)(?:\s*\(([^)]*)\))?\s*/.exec(work)
      if (!annotation) break
      const name = annotation[1].split('.').pop()
      const body = annotation[2] || ''
      if (name === 'Column' || name === 'TableField') {
        pendingColumn = annotationAttr(body, ['name', 'value'])
          || /^\s*["']([^"']+)["']/.exec(body)?.[1]?.trim()
          || pendingColumn
        if (/\bexist\s*=\s*false\b/.test(body)) pendingSkip = true
      } else if (name === 'Transient' || name === 'JsonIgnore') {
        pendingSkip = true
      }
      // A line can hold `@Override public String getX()`; keep parsing the rest.
      work = work.slice(annotation[0].length).trim()
    }
    if (!work) continue
    if (!sawClass && /\bclass\s+[A-Za-z_$]/.test(work)) {
      sawClass = true
      pendingDoc = ''
      pendingColumn = ''
      pendingSkip = false
      continue
    }
    if (!sawClass) continue

    const getter = /^(?:public|protected)\s+(?:final\s+)?(?:synchronized\s+)?([A-Za-z_$][\w$.<>\[\],?\s]*?)\s+(get|is)([A-Z][\w$]*)\s*\(\s*\)\s*(?:\{|throws\b)/.exec(work)
    if (getter) {
      const property = getter[3]
      let endIndex = index
      let body = lines[index]
      // Method bodies are normally a couple of lines; cap the lookahead.
      const closedInline = trimmed.includes('}') && trimmed.slice(trimmed.lastIndexOf('}') + 1).trim() === ''
      if (!closedInline) {
        for (let probe = index + 1; probe < Math.min(lines.length, index + 25); probe += 1) {
          const probeLine = lines[probe]
          body += `\n${probeLine}`
          endIndex = probe
          if (/^\s*}\s*$/.test(probeLine)) break
        }
      }
      let columnName = pendingColumn
      let type = ''
      if (!columnName) {
        const accessor = /super\.(get[A-Za-z0-9]+)\s*\(\s*["']([^"']+)["']\s*\)/.exec(body)
        if (accessor) {
          columnName = accessor[2]
          type = accessorType(accessor[1])
        }
      }
      if (columnName) {
        if (!pendingSkip) addColumn(columnName, type || javaTypeToSql(getter[1]), pendingDoc, columnName.toLowerCase() !== String(idColumn).toLowerCase())
        pendingDoc = ''
        pendingColumn = ''
        pendingSkip = false
        index = endIndex
        continue
      }
      pendingDoc = ''
      pendingColumn = ''
      pendingSkip = false
      continue
    }

    const field = /^(?:private|protected|public)\s+(?!static\b)([A-Za-z_$][\w$.<>\[\],?\s]*?)\s+([A-Za-z_$][\w$]*)\s*(?:=[^;]*)?;\s*$/.exec(work)
    if (field && !/^(?:class|interface|enum|return|new|throw)\b/.test(work)) {
      const fieldName = field[2]
      if (!pendingSkip && fieldName !== 'serialVersionUID') {
        const columnName = pendingColumn || camelToSnake(fieldName)
        addColumn(columnName, javaTypeToSql(field[1]), pendingDoc, columnName.toLowerCase() !== String(idColumn).toLowerCase())
      }
      pendingDoc = ''
      pendingColumn = ''
      pendingSkip = false
    }
  }

  return normalizeTableEntry({
    name: tableName,
    schema: '',
    comment,
    aiDescription: '',
    columns,
    source: 'code',
    file: String(filePath || '').trim(),
    className,
  })
}

async function collectJavaFiles(root) {
  const files = []
  const queue = [root]
  let visitedDirs = 0
  let truncated = false
  while (queue.length > 0) {
    const dir = queue.shift()
    visitedDirs += 1
    if (visitedDirs > 80_000) {
      truncated = true
      break
    }
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    entries.sort((left, right) => left.name.localeCompare(right.name, 'en'))
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        queue.push(full)
        continue
      }
      if (!entry.isFile() || !/\.java$/i.test(entry.name)) continue
      files.push(full)
      if (files.length >= MAX_JAVA_FILES) {
        truncated = true
        break
      }
    }
    if (truncated) break
  }
  return { files, truncated }
}

export async function scanWorkspaceEntities(workspaceDir) {
  const { files, truncated } = await collectJavaFiles(workspaceDir)
  const tables = []
  const seen = new Set()
  let entityFiles = 0
  let failed = 0
  await mapLimit(files, 8, async file => {
    let info
    try {
      info = await stat(file)
    } catch {
      return
    }
    if (!info.isFile() || info.size > MAX_JAVA_FILE_BYTES) return
    let source
    try {
      source = await readFile(file, 'utf8')
    } catch {
      failed += 1
      return
    }
    // Cheap pre-filter before running the full parser.
    if (!/@(?:Entity|Table|TableName)\b/.test(source)) return
    const rel = relative(workspaceDir, file).replace(/\\/g, '/')
    const entry = parseEntitySource(source, rel)
    if (!entry) return
    entityFiles += 1
    const key = tableKey(entry)
    if (seen.has(key)) return
    seen.add(key)
    tables.push(entry)
  })
  tables.sort((left, right) => String(left.name).localeCompare(String(right.name), 'zh-CN'))
  return {
    tables,
    stats: {
      javaFiles: files.length,
      entityFiles,
      tables: tables.length,
      failed,
      truncated,
    },
  }
}

// ---------------------------------------------------------------------------
// AI analysis for database table metadata.
// ---------------------------------------------------------------------------

export function buildTableAnalysisPrompt({ workspaceName = '', tables = [] } = {}) {
  const compact = (Array.isArray(tables) ? tables : []).slice(0, 120).map(table => ({
    name: table.name,
    ...(table.schema && table.schema !== 'public' ? { schema: table.schema } : {}),
    ...(table.comment ? { comment: clampText(table.comment, 160).text } : {}),
    columns: (Array.isArray(table.columns) ? table.columns : []).slice(0, 60).map(column => ({
      name: column.name,
      type: column.type || '',
      ...(column.comment ? { comment: clampText(column.comment, 120).text } : {}),
    })),
  }))
  return [
    '你熟悉中国政企、采购与电商业务系统的数据库设计。',
    workspaceName ? `项目：${workspaceName}` : '',
    `下面是数据库按使用频率取出的前 ${compact.length} 张表及字段（JSON 概要，表注释/字段注释可能为空）。`,
    '',
    '请逐表分析并给出简洁的中文业务说明：这张表存什么数据、在哪些业务流程里使用；说明控制在 20~70 个字，看不出用途时根据表名和字段给出谨慎推测，不要编造不存在的表或字段。',
    '',
    '表结构：',
    JSON.stringify(compact),
    '',
    '只返回合法 JSON，不要解释、不要 Markdown 代码围栏，格式：',
    '{"tables":[{"name":"表名","description":"中文业务说明"}]}',
  ].filter(Boolean).join('\n')
}

export function parseTableAnalysisResponse(raw) {
  const response = String(raw || '')
  const descriptions = new Map()
  const remember = (name, description) => {
    const key = String(name || '').trim().toLowerCase()
    const value = clampText(description, 1_000).text.trim()
    if (!key || !value) return
    descriptions.set(key, value)
  }
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(response)
  const candidates = []
  const source = fenced ? fenced[1] : response
  candidates.push(source)
  const firstBrace = source.indexOf('{')
  const firstBracket = source.indexOf('[')
  const start = firstBrace >= 0 && (firstBracket < 0 || firstBrace < firstBracket) ? firstBrace : firstBracket
  if (start >= 0) {
    const lastBrace = source.lastIndexOf('}')
    const lastBracket = source.lastIndexOf(']')
    const end = Math.max(lastBrace, lastBracket)
    if (end > start) candidates.push(source.slice(start, end + 1))
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate)
      const list = Array.isArray(parsed)
        ? parsed
        : (Array.isArray(parsed?.tables) ? parsed.tables : (Array.isArray(parsed?.items) ? parsed.items : []))
      for (const item of list) {
        if (!item || typeof item !== 'object') continue
        remember(item.name || item.table || item.tableName, item.description || item.desc || item.comment || item.meaning || '')
      }
      if (descriptions.size > 0) return descriptions
    } catch {}
  }
  // Truncated answers still contain complete {name, description} pairs.
  const pairRe = /\{\s*"(?:name|table|tableName)"\s*:\s*"((?:[^"\\]|\\.)*)"\s*,\s*"(?:description|desc|comment|meaning)"\s*:\s*"((?:[^"\\]|\\.)*)"/g
  let match
  while ((match = pairRe.exec(response))) {
    const unescape = value => {
      try { return JSON.parse(`"${value}"`) } catch { return value }
    }
    remember(unescape(match[1]), unescape(match[2]))
  }
  return descriptions
}

export async function analyzeTableDescriptions({ getLlm, getModel, workspaceName = '', tables = [], sessionId, signal } = {}) {
  const llm = getLlm?.()
  if (!llm?.stream) {
    throw new ScmError('当前 DSH 没有可用的模型服务，无法用 AI 分析表结构。', 'AI_UNAVAILABLE', 503)
  }
  const selection = getModel?.()
  if (!selection?.provider || !selection?.model) {
    throw new ScmError('没有读取到当前选择的模型，请先在 DSH 或插件设置里选择模型。', 'AI_NO_MODEL', 503)
  }
  if (!Array.isArray(tables) || tables.length === 0) return new Map()
  const prompt = buildTableAnalysisPrompt({ workspaceName, tables })
  const system = '你是数据库设计分析专家，只输出合法 JSON，不输出任何解释或 Markdown。'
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
      temperature: 0.2,
      maxTokens: 12_000,
      signal,
    })) {
      if (chunk?.type === 'text-delta') raw += chunk.text || ''
      if (chunk?.type === 'finish') finish = chunk.reason
    }
  } catch (error) {
    if (error?.name === 'AbortError') throw error
    throw new ScmError(`AI 分析失败：${error.message}`, 'AI_REQUEST_FAILED', 502, error.stack || '')
  }
  if (finish?.kind === 'error') {
    throw new ScmError(`AI 分析失败：${finish.failure?.message || finish.failure?.code || '未知错误'}`, 'AI_REQUEST_FAILED', 502)
  }
  if (finish?.kind === 'aborted') {
    throw new ScmError('AI 分析已取消。', 'AI_ABORTED', 499)
  }
  return parseTableAnalysisResponse(raw)
}
