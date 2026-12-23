import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { ScmError } from './util.js'
import { MysqlClient, PgClient } from './db-proto.js'
import { normalizeColumn, normalizeTableEntry } from './common-tables.js'

export const DB_TYPES = ['kingbase', 'postgres', 'mysql']
export const DEFAULT_DB_PORTS = Object.freeze({ kingbase: 54321, postgres: 5432, mysql: 3306 })
const DB_TYPE_LABELS = { kingbase: 'Kingbase', postgres: 'PostgreSQL', mysql: 'MySQL' }
export const MAX_DB_TABLES = 100
const SYSTEM_SCHEMAS_MYSQL = ['mysql', 'information_schema', 'performance_schema', 'sys']

function text(value, max = 255) {
  if (value === null || value === undefined) return ''
  return String(value).trim().slice(0, max)
}

export function emptyDbConfig() {
  return { type: 'kingbase', host: '127.0.0.1', port: 54321, database: '', user: '', password: '', schema: '' }
}

export function normalizeDbConfig(input = {}, options = {}) {
  const previous = options.previous || {}
  const raw = input && typeof input === 'object' ? input : {}
  const type = DB_TYPES.includes(raw.type) ? raw.type : (DB_TYPES.includes(previous.type) ? previous.type : 'kingbase')
  const host = text(raw.host ?? previous.host, 255) || '127.0.0.1'
  const portInput = raw.port !== undefined && raw.port !== null && String(raw.port).trim() !== ''
    ? raw.port
    : (previous.type === type && previous.port ? previous.port : '')
  let port
  if (String(portInput).trim() !== '') {
    port = Number(portInput)
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new ScmError('数据库端口必须是 1~65535 的整数。', 'DB_CONFIG_INVALID', 400)
    }
  } else {
    port = DEFAULT_DB_PORTS[type]
  }
  const database = text(raw.database ?? previous.database, 255)
  const user = text(raw.user ?? previous.user, 255)
  const schema = text(raw.schema ?? previous.schema, 120)
  let password = previous.password ? String(previous.password) : ''
  if (raw.clearPassword === true) password = ''
  else if (typeof raw.password === 'string' && raw.password !== '') password = raw.password.slice(0, 2_000)
  return { type, host, port, database, user, password, schema }
}

export function isDatabaseConfigured(config) {
  return Boolean(config && DB_TYPES.includes(config.type) && config.host && config.port && config.database && config.user)
}

export function describeDbConfig(config) {
  if (!config) return '未配置'
  const label = DB_TYPE_LABELS[config.type] || config.type || '数据库'
  return `${label} · ${config.host}:${config.port || DEFAULT_DB_PORTS[config.type] || ''}/${config.database || ''}`
}

export function publicDbConfig(config) {
  const normalized = normalizeDbConfig(config || {})
  return {
    type: normalized.type,
    typeLabel: DB_TYPE_LABELS[normalized.type] || normalized.type,
    host: normalized.host,
    port: normalized.port,
    database: normalized.database,
    user: normalized.user,
    schema: normalized.schema,
    hasPassword: Boolean(normalized.password),
    configured: isDatabaseConfigured(normalized),
    label: describeDbConfig(normalized),
  }
}

/** Local-only store for per-project database connections (never committed to Git). */
export function createDatabaseConfigStore(options = {}) {
  const filePath = options.filePath
    || process.env.DSH_CODECOMMIT_DATABASES
    || ''
  if (!filePath) throw new ScmError('数据库配置文件路径未设置。', 'DB_CONFIG_STORE_PATH', 500)
  let queue = Promise.resolve()

  async function readDocument() {
    let raw
    try {
      raw = await readFile(filePath, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return { version: 1, workspaces: {} }
      throw new ScmError(`无法读取数据库连接配置：${error.message}`, 'DB_CONFIG_READ_FAILED', 500)
    }
    if (!raw.trim()) return { version: 1, workspaces: {} }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new ScmError(`数据库连接配置文件不是有效的 JSON：${filePath}`, 'DB_CONFIG_INVALID_JSON', 500)
    }
    const workspaces = {}
    for (const [workspace, value] of Object.entries(parsed?.workspaces || {})) {
      if (!workspace || !value || typeof value !== 'object') continue
      try {
        workspaces[workspace] = normalizeDbConfig(value)
      } catch {}
    }
    return { version: 1, workspaces }
  }

  async function writeDocument(document) {
    await mkdir(dirname(filePath), { recursive: true })
    const temp = `${filePath}.${process.pid}.tmp`
    await writeFile(temp, `${JSON.stringify({ version: 1, workspaces: document.workspaces || {} }, null, 2)}\n`, 'utf8')
    await rename(temp, filePath)
  }

  function exclusive(task) {
    const run = queue.then(task, task)
    queue = run.then(() => undefined, () => undefined)
    return run
  }

  return {
    filePath,
    async get(workspace) {
      const doc = await readDocument()
      return doc.workspaces[workspace] || emptyDbConfig()
    },
    async save(workspace, input) {
      return exclusive(async () => {
        const doc = await readDocument()
        const previous = doc.workspaces[workspace] || {}
        const next = normalizeDbConfig(input, { previous })
        if (!next.host || !next.database || !next.user) {
          throw new ScmError('请填写数据库地址、数据库名和用户名。', 'DB_CONFIG_INCOMPLETE', 400)
        }
        doc.workspaces[workspace] = next
        await writeDocument(doc)
        return next
      })
    },
  }
}

function sqlLiteral(value) {
  return `'${String(value ?? '').replace(/'/g, "''")}'`
}

function friendlyDatabaseError(error, config) {
  const raw = String(error?.message || error || '数据库连接失败')
  const code = String(error?.code || '')
  const host = config?.host || ''
  const port = config?.port || DEFAULT_DB_PORTS[config?.type] || ''
  if (code === 'ECONNREFUSED' || /ECONNREFUSED/.test(raw)) {
    return new ScmError(`连接数据库被拒绝（${host}:${port}）：确认数据库已启动、地址端口正确且允许本机访问。`, 'DB_CONNECT_FAILED', 502, raw)
  }
  if (code === 'ENOTFOUND' || /ENOTFOUND/.test(raw)) {
    return new ScmError(`找不到数据库主机「${host}」，检查主机名或网络。`, 'DB_CONNECT_FAILED', 502, raw)
  }
  if (code === 'ETIMEDOUT' || code === 'DB_TIMEOUT' || /超时/.test(raw)) {
    return new ScmError(`连接数据库超时（${host}:${port}），检查网络、防火墙或端口。`, 'DB_TIMEOUT', 504, raw)
  }
  if (code === 'EHOSTUNREACH' || /EHOSTUNREACH/.test(raw)) {
    return new ScmError(`无法访问数据库主机 ${host}，检查网络是否连通。`, 'DB_CONNECT_FAILED', 502, raw)
  }
  if (/28P01|28000|1045|Access denied|password authentication failed|authentication failed/i.test(`${code} ${raw}`)) {
    return new ScmError('数据库用户名或密码错误，或该用户不被允许从本机登录。', 'DB_AUTH_FAILED', 502, raw)
  }
  if (/3D000|1049|does not exist/i.test(`${code} ${raw}`) && /database/i.test(raw)) {
    return new ScmError(`数据库「${config?.database || ''}」不存在。`, 'DB_NOT_FOUND', 502, raw)
  }
  if (error instanceof ScmError) return error
  return new ScmError(`数据库操作失败：${raw}`, 'DB_ERROR', 502, raw)
}

function createClient(config) {
  return config.type === 'mysql' ? new MysqlClient(config) : new PgClient(config)
}

async function withClient(config, fn) {
  if (!isDatabaseConfigured(config)) {
    throw new ScmError('还没有配置当前项目的数据库，请先填写并保存数据库连接。', 'DB_NOT_CONFIGURED', 400)
  }
  const client = createClient(config)
  try {
    await client.connect()
    return await fn(client)
  } catch (error) {
    throw friendlyDatabaseError(error, config)
  } finally {
    await client.close().catch(() => {})
  }
}

async function queryVersion(client, config) {
  try {
    const result = config.type === 'mysql'
      ? await client.query('SELECT VERSION() AS v')
      : await client.query('SHOW server_version')
    const value = result.rows?.[0]?.[0]
    return value ? String(value).slice(0, 120) : ''
  } catch {
    return ''
  }
}

export async function testDatabaseConnection(configInput) {
  const config = normalizeDbConfig(configInput || {})
  return withClient(config, async client => {
    await client.query('SELECT 1')
    const version = await queryVersion(client, config)
    return {
      ok: true,
      type: config.type,
      label: describeDbConfig(config),
      version,
      message: `连接成功${version ? ` · ${version}` : ''}`,
    }
  })
}

async function pgTables(client, config) {
  const schemaFilter = config.schema ? ` AND n.nspname = ${sqlLiteral(config.schema)}` : ''
  const statsSql = `
    SELECT n.nspname AS table_schema, c.relname AS table_name,
           COALESCE(obj_description(c.oid, 'pg_class'), '') AS table_comment,
           COALESCE(s.n_live_tup, 0) AS row_estimate,
           COALESCE(s.seq_scan, 0) + COALESCE(s.idx_scan, 0) AS use_count
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
    WHERE c.relkind IN ('r', 'p')
      AND n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND n.nspname NOT LIKE 'pg_toast%'
      AND n.nspname NOT LIKE 'pg_temp%'${schemaFilter}
    ORDER BY use_count DESC, row_estimate DESC, c.relname
    LIMIT ${MAX_DB_TABLES}`
  let warning = ''
  let rows = []
  try {
    const result = await client.query(statsSql)
    rows = result.rows || []
  } catch {
    warning = '读取表使用统计失败，已退回按表名取前 100 张表。'
    const fallbackSchema = config.schema ? ` AND table_schema = ${sqlLiteral(config.schema)}` : ''
    const fallback = await client.query(`
      SELECT table_schema, table_name, '' AS table_comment, 0 AS row_estimate, 0 AS use_count
      FROM information_schema.tables
      WHERE table_type = 'BASE TABLE'
        AND table_schema NOT IN ('pg_catalog', 'information_schema')${fallbackSchema}
      ORDER BY table_schema, table_name
      LIMIT ${MAX_DB_TABLES}`)
    rows = fallback.rows || []
  }
  return {
    warning,
    tables: rows.map(row => ({
      schema: String(row[0] || ''),
      name: String(row[1] || ''),
      comment: String(row[2] || ''),
      rowEstimate: Number(row[3]) || 0,
      useCount: Number(row[4]) || 0,
    })).filter(table => table.name),
  }
}

async function pgColumns(client, config, tables) {
  const conditions = tables.map(table => `(n.nspname = ${sqlLiteral(table.schema)} AND c.relname = ${sqlLiteral(table.name)})`).join(' OR ')
  if (!conditions) return []
  try {
    const result = await client.query(`
      SELECT n.nspname AS table_schema, c.relname AS table_name, a.attname AS column_name,
             format_type(a.atttypid, a.atttypmod) AS data_type,
             CASE WHEN a.attnotnull THEN 'NO' ELSE 'YES' END AS is_nullable,
             COALESCE(col_description(c.oid, a.attnum), '') AS column_comment
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE a.attnum > 0 AND NOT a.attisdropped
        AND c.relkind IN ('r', 'p')
        AND (${conditions})
      ORDER BY n.nspname, c.relname, a.attnum`)
    return (result.rows || []).map(row => ({
      schema: String(row[0] || ''),
      table: String(row[1] || ''),
      column: String(row[2] || ''),
      type: String(row[3] || ''),
      nullable: String(row[4] || 'YES') !== 'NO',
      comment: String(row[5] || ''),
    }))
  } catch {
    const fallbackConditions = tables.map(table => `(table_schema = ${sqlLiteral(table.schema)} AND table_name = ${sqlLiteral(table.name)})`).join(' OR ')
    const result = await client.query(`
      SELECT table_schema, table_name, column_name, data_type, is_nullable, '' AS column_comment
      FROM information_schema.columns
      WHERE ${fallbackConditions}
      ORDER BY table_schema, table_name, ordinal_position`)
    return (result.rows || []).map(row => ({
      schema: String(row[0] || ''),
      table: String(row[1] || ''),
      column: String(row[2] || ''),
      type: String(row[3] || ''),
      nullable: String(row[4] || 'YES') !== 'NO',
      comment: String(row[5] || ''),
    }))
  }
}

async function mysqlTables(client, config) {
  const databaseFilter = config.database
    ? ` AND TABLE_SCHEMA = ${sqlLiteral(config.database)}`
    : ` AND TABLE_SCHEMA NOT IN (${SYSTEM_SCHEMAS_MYSQL.map(sqlLiteral).join(', ')})`
  const result = await client.query(`
    SELECT TABLE_SCHEMA, TABLE_NAME, COALESCE(TABLE_COMMENT, ''), COALESCE(TABLE_ROWS, 0), COALESCE(TABLE_ROWS, 0)
    FROM information_schema.TABLES
    WHERE TABLE_TYPE = 'BASE TABLE'${databaseFilter}
    ORDER BY TABLE_ROWS DESC, TABLE_NAME
    LIMIT ${MAX_DB_TABLES}`)
  return {
    warning: '',
    tables: (result.rows || []).map(row => ({
      schema: String(row[0] || ''),
      name: String(row[1] || ''),
      comment: String(row[2] || ''),
      rowEstimate: Number(row[3]) || 0,
      useCount: Number(row[4]) || 0,
    })).filter(table => table.name),
  }
}

async function mysqlColumns(client, config, tables) {
  const conditions = tables.map(table => `(TABLE_SCHEMA = ${sqlLiteral(table.schema)} AND TABLE_NAME = ${sqlLiteral(table.name)})`).join(' OR ')
  if (!conditions) return []
  const result = await client.query(`
    SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COALESCE(COLUMN_COMMENT, '')
    FROM information_schema.COLUMNS
    WHERE ${conditions}
    ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION`)
  return (result.rows || []).map(row => ({
    schema: String(row[0] || ''),
    table: String(row[1] || ''),
    column: String(row[2] || ''),
    type: String(row[3] || ''),
    nullable: String(row[4] || 'YES') !== 'NO',
    comment: String(row[5] || ''),
  }))
}

/** Connect and read the 100 most-used tables (or first 100 by name fallback) with columns. */
export async function introspectTopTables(configInput) {
  const config = normalizeDbConfig(configInput || {})
  return withClient(config, async client => {
    const found = config.type === 'mysql' ? await mysqlTables(client, config) : await pgTables(client, config)
    const tables = found.tables.slice(0, MAX_DB_TABLES)
    const columnRows = config.type === 'mysql'
      ? await mysqlColumns(client, config, tables)
      : await pgColumns(client, config, tables)
    const byKey = new Map()
    const entries = tables.map(table => {
      const entry = normalizeTableEntry({
        name: table.name,
        schema: table.schema,
        comment: table.comment,
        columns: [],
        source: 'database',
      })
      if (entry) byKey.set(`${table.schema.toLowerCase()}.${table.name.toLowerCase()}`, entry)
      return entry
    }).filter(Boolean)
    for (const row of columnRows) {
      const key = `${row.schema.toLowerCase()}.${row.table.toLowerCase()}`
      const entry = byKey.get(key)
      const column = normalizeColumn({
        name: row.column,
        type: row.type,
        comment: row.comment,
        nullable: row.nullable,
      })
      if (entry && column && entry.columns.length < 300) entry.columns.push(column)
    }
    return {
      tables: entries,
      warning: found.warning,
      dbLabel: describeDbConfig(config),
    }
  })
}

async function pgTableComments(client, tables) {
  const map = new Map()
  const conditions = tables.map(table => `(n.nspname = ${sqlLiteral(table.schema)} AND c.relname = ${sqlLiteral(table.name)})`).join(' OR ')
  if (!conditions) return map
  try {
    const result = await client.query(`
      SELECT n.nspname, c.relname, COALESCE(obj_description(c.oid, 'pg_class'), '')
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p') AND (${conditions})`)
    for (const row of result.rows || []) {
      map.set(`${String(row[0] || '').toLowerCase()}.${String(row[1] || '').toLowerCase()}`, String(row[2] || ''))
    }
  } catch {
    // Comments are optional; column structure is what matters for a refresh.
  }
  return map
}

async function mysqlTableComments(client, tables) {
  const map = new Map()
  const conditions = tables.map(table => `(TABLE_SCHEMA = ${sqlLiteral(table.schema)} AND TABLE_NAME = ${sqlLiteral(table.name)})`).join(' OR ')
  if (!conditions) return map
  try {
    const result = await client.query(`
      SELECT TABLE_SCHEMA, TABLE_NAME, COALESCE(TABLE_COMMENT, '')
      FROM information_schema.TABLES
      WHERE ${conditions}`)
    for (const row of result.rows || []) {
      map.set(`${String(row[0] || '').toLowerCase()}.${String(row[1] || '').toLowerCase()}`, String(row[2] || ''))
    }
  } catch {
    // Ignore: comment lookup is best-effort.
  }
  return map
}

/**
 * Connect and read the live structure of specific tables (selected by the user).
 * Returns entries for tables that exist, plus names that were not found.
 */
export async function introspectSelectedTables(configInput, targetsInput) {
  const config = normalizeDbConfig(configInput || {})
  const fallbackSchema = config.type === 'mysql' ? (config.database || '') : (config.schema || 'public')
  const seen = new Set()
  const targets = []
  for (const raw of Array.isArray(targetsInput) ? targetsInput : []) {
    const name = String(raw?.name ?? raw ?? '').trim()
    if (!name) continue
    const schema = String(raw?.schema || '').trim() || fallbackSchema
    const key = `${schema.toLowerCase()}.${name.toLowerCase()}`
    if (seen.has(key)) continue
    seen.add(key)
    targets.push({ schema, name })
    if (targets.length >= 300) break
  }
  if (targets.length === 0) {
    return { tables: [], missing: [], dbLabel: describeDbConfig(config), warning: '' }
  }
  return withClient(config, async client => {
    const columnRows = config.type === 'mysql'
      ? await mysqlColumns(client, config, targets)
      : await pgColumns(client, config, targets)
    const comments = config.type === 'mysql'
      ? await mysqlTableComments(client, targets)
      : await pgTableComments(client, targets)
    const buckets = new Map()
    for (const target of targets) {
      buckets.set(`${target.schema.toLowerCase()}.${target.name.toLowerCase()}`, {
        target,
        comment: comments.get(`${target.schema.toLowerCase()}.${target.name.toLowerCase()}`) || '',
        columns: [],
      })
    }
    for (const row of columnRows) {
      const key = `${row.schema.toLowerCase()}.${row.table.toLowerCase()}`
      const bucket = buckets.get(key)
      if (!bucket || bucket.columns.length >= 300) continue
      const column = normalizeColumn({
        name: row.column,
        type: row.type,
        comment: row.comment,
        nullable: row.nullable,
      })
      if (column) bucket.columns.push(column)
    }
    const tables = []
    const missing = []
    for (const bucket of buckets.values()) {
      if (bucket.columns.length === 0) {
        missing.push(bucket.target.name)
        continue
      }
      const entry = normalizeTableEntry({
        name: bucket.target.name,
        schema: bucket.target.schema,
        comment: bucket.comment,
        columns: bucket.columns,
        source: 'database',
      })
      if (entry) tables.push(entry)
    }
    return { tables, missing, dbLabel: describeDbConfig(config), warning: '' }
  })
}
