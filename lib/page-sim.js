import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { homedir } from 'node:os'
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { ScmError, run, toPosix } from './util.js'

/**
 * Local page simulator ("页面模拟" tab):
 *
 *   - serves real HTML pages straight from a local directory under a URL prefix
 *     (edit the HTML, refresh the iframe, and it is live),
 *   - answers `/rest/<action>/<method>` from declarative mock rules
 *     (datasets + list/detail/commands),
 *   - proxies everything else (typically `/qytpframe_cs/frame/...` FUI assets)
 *     to an upstream server, caching to disk so the first run works offline.
 *
 * The layout deliberately mirrors the “不依赖后台” workflow so a page can be
 * exercised without starting Java/Tomcat/DB.
 */

const SIM_ROOT = join(homedir(), '.dsh-codecommit')
const DEFAULT_CONFIG_FILE = join(SIM_ROOT, 'page-sim.json')
const DEFAULT_CACHE_DIR = join(SIM_ROOT, 'page-sim-cache')
const DEFAULT_LOG_FILE = join(SIM_ROOT, 'page-sim.log')

const MAX_CACHE_BYTES = 20 * 1024 * 1024
const MAX_LOG_LINES = 300
const MAX_PAGES = 200
const MAX_PAGE_DEPTH = 2
const MAX_ACTION_BODY = 1024 * 1024
const PROXY_TIMEOUT = 20_000
const PAGE_EXTENSIONS = new Set(['.html', '.htm'])

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.eot': 'application/vnd.ms-fontobject',
}

function plainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

function cleanText(value, max = 4000) {
  const text = String(value ?? '').trim()
  return text.length > max ? text.slice(0, max) : text
}

function normalizeBasePath(value) {
  let basePath = cleanText(value, 400)
  if (!basePath) return ''
  if (!basePath.startsWith('/')) basePath = `/${basePath}`
  basePath = basePath.replace(/\/+$/, '')
  if (basePath === '/') return ''
  if (/\s/.test(basePath) || basePath.includes('..')) {
    throw new ScmError('URL 前缀格式不正确，例如 /qytpframe_cs/qdcqjysdscpt/appraise。', 'PAGESIM_CONFIG_INVALID', 400)
  }
  return basePath
}

/**
 * Parse + validate the mock rules JSON (object or raw string). Datasets are
 * plain JSON values; actions reference them by name.
 */
export function parsePageSimMock(raw) {
  let value = raw
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (!text) value = {}
    else {
      try {
        value = JSON.parse(text)
      } catch (error) {
        throw new ScmError(`模拟规则不是有效的 JSON：${error.message}`, 'PAGESIM_MOCK_INVALID', 400)
      }
    }
  }
  if (value === undefined || value === null) value = {}
  if (!plainObject(value)) {
    throw new ScmError('模拟规则必须是 JSON 对象，包含 datasets 和 actions。', 'PAGESIM_MOCK_INVALID', 400)
  }
  const datasets = plainObject(value.datasets) ? cloneJson(value.datasets) : {}
  for (const [name, dataset] of Object.entries(datasets)) {
    if (!dataset || typeof dataset !== 'object') {
      throw new ScmError(`数据集 ${name} 必须是数组或对象。`, 'PAGESIM_MOCK_INVALID', 400)
    }
  }
  const actionsRaw = plainObject(value.actions) ? value.actions : {}
  const actions = {}
  for (const [name, action] of Object.entries(actionsRaw)) {
    if (!plainObject(action)) {
      throw new ScmError(`动作 ${name} 必须是对象。`, 'PAGESIM_MOCK_INVALID', 400)
    }
    const cleaned = {}
    if (action.list !== undefined && action.list !== null) {
      const spec = typeof action.list === 'string' ? { dataset: action.list } : action.list
      if (!plainObject(spec) || typeof spec.dataset !== 'string' || !spec.dataset) {
        throw new ScmError(`动作 ${name} 的 list 必须是数据集名，或 { "dataset": "..." }。`, 'PAGESIM_MOCK_INVALID', 400)
      }
      if (!Array.isArray(datasets[spec.dataset])) {
        throw new ScmError(`动作 ${name} 的 list 引用了不存在或不是数组的数据集：${spec.dataset}`, 'PAGESIM_MOCK_INVALID', 400)
      }
      cleaned.list = {
        dataset: spec.dataset,
        ...(spec.gridId ? { gridId: cleanText(spec.gridId, 80) } : {}),
      }
    }
    if (action.detail !== undefined && action.detail !== null) {
      const spec = typeof action.detail === 'string' ? { dataset: action.detail } : action.detail
      if (!plainObject(spec) || typeof spec.dataset !== 'string' || !spec.dataset) {
        throw new ScmError(`动作 ${name} 的 detail 必须是数据集名，或 { "dataset": "..." }。`, 'PAGESIM_MOCK_INVALID', 400)
      }
      if (!datasets[spec.dataset] || typeof datasets[spec.dataset] !== 'object') {
        throw new ScmError(`动作 ${name} 的 detail 引用了不存在的数据集：${spec.dataset}`, 'PAGESIM_MOCK_INVALID', 400)
      }
      cleaned.detail = {
        dataset: spec.dataset,
        ...(spec.param ? { param: cleanText(spec.param, 80) } : {}),
        ...(spec.key ? { key: cleanText(spec.key, 80) } : {}),
        ...(spec.fallback !== undefined && spec.fallback !== null ? { fallback: String(spec.fallback) } : {}),
      }
    }
    if (action.commands !== undefined && action.commands !== null) {
      if (!plainObject(action.commands)) {
        throw new ScmError(`动作 ${name} 的 commands 必须是对象（方法名 → 命令配置）。`, 'PAGESIM_MOCK_INVALID', 400)
      }
      cleaned.commands = {}
      for (const [method, command] of Object.entries(action.commands)) {
        if (!plainObject(command)) {
          throw new ScmError(`动作 ${name}.${method} 的命令配置必须是对象。`, 'PAGESIM_MOCK_INVALID', 400)
        }
        const cmd = {}
        if (Array.isArray(command.args)) {
          cmd.args = command.args.map(arg => cleanText(arg, 80)).filter(Boolean)
        }
        if (plainObject(command.require)) {
          cmd.require = {}
          for (const [argName, message] of Object.entries(command.require)) {
            cmd.require[argName] = String(message ?? '')
          }
        }
        if (Array.isArray(command.targets)) {
          cmd.targets = []
          for (const target of command.targets) {
            if (!plainObject(target) || typeof target.dataset !== 'string' || !target.dataset) {
              throw new ScmError(`动作 ${name}.${method} 的 targets 每项都需要 dataset。`, 'PAGESIM_MOCK_INVALID', 400)
            }
            if (!datasets[target.dataset] || typeof datasets[target.dataset] !== 'object') {
              throw new ScmError(`动作 ${name}.${method} 引用了不存在的数据集：${target.dataset}`, 'PAGESIM_MOCK_INVALID', 400)
            }
            const cleanTarget = {
              dataset: target.dataset,
              ...(target.key ? { key: cleanText(target.key, 80) } : {}),
              ...(target.arg ? { arg: cleanText(target.arg, 80) } : {}),
              ...(target.defaultKey !== undefined ? { defaultKey: String(target.defaultKey) } : {}),
              ...(target.create === true ? { create: true } : {}),
              ...(plainObject(target.set) ? { set: cloneJson(target.set) } : {}),
            }
            if (target.value !== undefined && target.value !== null) cleanTarget.value = String(target.value)
            cmd.targets.push(cleanTarget)
          }
        }
        if (command.ok !== undefined) cmd.ok = String(command.ok)
        if (command.missing !== undefined) cmd.missing = String(command.missing)
        cleaned.commands[method] = cmd
      }
    }
    if (action.fallback !== undefined && action.fallback !== null) {
      cleaned.fallback = cloneJson(action.fallback)
    }
    actions[name] = cleaned
  }
  return { datasets, actions }
}

export function defaultPageSimConfig(overrides = {}) {
  return normalizePageSimConfig({
    name: '',
    port: 9099,
    basePath: '/qytpframe_cs/qdcqjysdscpt/appraise',
    pagesDir: '',
    upstream: '',
    cacheDir: '',
    gridId: 'datagrid',
    mock: { datasets: {}, actions: {} },
    ...(plainObject(overrides) ? overrides : {}),
  })
}

export function normalizePageSimConfig(input = {}) {
  const raw = plainObject(input) ? input : {}
  const rawPort = raw.port === undefined || raw.port === null || raw.port === '' ? 9099 : Number(raw.port)
  if (!Number.isInteger(rawPort) || rawPort < 0 || rawPort > 65535) {
    throw new ScmError('端口必须是 0–65535 的整数（0 表示自动分配，界面一般用 9099）。', 'PAGESIM_CONFIG_INVALID', 400)
  }
  let upstream = cleanText(raw.upstream, 500).replace(/\/+$/, '')
  if (upstream) {
    try {
      const parsed = new URL(upstream)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('协议不支持')
      upstream = parsed.toString().replace(/\/+$/, '')
    } catch {
      throw new ScmError(`上游地址格式不正确：${upstream}（需要 http:// 或 https:// 开头）。`, 'PAGESIM_CONFIG_INVALID', 400)
    }
  }
  const proxyPrefixes = Array.isArray(raw.proxyPrefixes) && raw.proxyPrefixes.length > 0
    ? raw.proxyPrefixes
      .map(prefix => cleanText(prefix, 200))
      .filter(Boolean)
      .map(prefix => {
        const clean = prefix.startsWith('/') ? prefix : `/${prefix}`
        return clean.endsWith('/') ? clean : `${clean}/`
      })
    : ['/qytpframe_cs/']
  return {
    name: cleanText(raw.name, 120),
    port: rawPort,
    basePath: normalizeBasePath(raw.basePath),
    pagesDir: cleanText(raw.pagesDir, 1000),
    upstream,
    cacheDir: cleanText(raw.cacheDir, 1000),
    gridId: cleanText(raw.gridId, 80) || 'datagrid',
    proxyPrefixes,
    mock: parsePageSimMock(raw.mock),
  }
}

export function validatePageSimConfig(config) {
  if (!config.pagesDir) {
    throw new ScmError('请先填写页面目录（包含 .html 的文件夹）。', 'PAGESIM_CONFIG_INVALID', 400)
  }
  if (!config.basePath) {
    throw new ScmError('请填写 URL 前缀，例如 /qytpframe_cs/qdcqjysdscpt/appraise。', 'PAGESIM_CONFIG_INVALID', 400)
  }
  return config
}

export function pageSimConfigPath() {
  return process.env.DSH_CODECOMMIT_PAGE_SIM_CONFIG || DEFAULT_CONFIG_FILE
}

export async function readPageSimConfig(filePath = pageSimConfigPath()) {
  let text
  try {
    text = await readFile(filePath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return defaultPageSimConfig()
    throw new ScmError(`页面模拟配置读取失败：${error.message}`, 'PAGESIM_CONFIG_INVALID', 400)
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new ScmError(`页面模拟配置不是有效的 JSON：${error.message}`, 'PAGESIM_CONFIG_INVALID', 400)
  }
  return normalizePageSimConfig(parsed)
}

export async function savePageSimConfig(input, filePath = pageSimConfigPath()) {
  const config = normalizePageSimConfig(input)
  await mkdir(dirname(filePath), { recursive: true })
  const temp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  try {
    await writeFile(temp, `${JSON.stringify(config, null, 2)}\n`, 'utf8')
    await rename(temp, filePath)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
  return config
}

function decodeHtmlTitle(html) {
  return html
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim()
}

/** List `.html` pages inside the pages directory (recursive up to 2 levels). */
export async function listMockPages(pagesDir) {
  const dirText = cleanText(pagesDir, 1000)
  if (!dirText) throw new ScmError('还没有填写页面目录。', 'PAGESIM_PAGES_DIR_MISSING', 400)
  const root = resolve(dirText)
  let rootStat
  try {
    rootStat = await stat(root)
  } catch (error) {
    throw new ScmError(
      `页面目录不存在或无法访问：${root}${error?.code === 'ENOENT' ? '' : `（${error.message}）`}`,
      'PAGESIM_PAGES_DIR_INVALID',
      400,
    )
  }
  if (!rootStat.isDirectory()) {
    throw new ScmError(`页面目录不是文件夹：${root}`, 'PAGESIM_PAGES_DIR_INVALID', 400)
  }
  const pages = []
  let truncated = false
  async function walk(absDir, relDir, depth) {
    if (pages.length >= MAX_PAGES) {
      truncated = true
      return
    }
    let entries
    try {
      entries = await readdir(absDir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((left, right) => left.name.localeCompare(right.name, 'zh-CN'))
    for (const entry of entries) {
      if (pages.length >= MAX_PAGES) {
        truncated = true
        return
      }
      if (entry.name.startsWith('.') || entry.name.startsWith('~') || entry.name === 'node_modules') continue
      const abs = join(absDir, entry.name)
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (depth < MAX_PAGE_DEPTH) await walk(abs, rel, depth + 1)
        continue
      }
      if (!entry.isFile() || !PAGE_EXTENSIONS.has(extname(entry.name).toLowerCase())) continue
      let title = ''
      let size = 0
      try {
        const [info, text] = await Promise.all([stat(abs), readFile(abs, 'utf8')])
        size = info.size
        const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(text.slice(0, 8000))
        if (match) title = decodeHtmlTitle(match[1])
      } catch {
        // Unreadable page still listed so the user sees it exists.
      }
      pages.push({ file: toPosix(rel), title: title.slice(0, 160), size })
    }
  }
  await walk(root, '', 0)
  return { dir: root, pages, truncated }
}

// ---- declarative mock actions ------------------------------------------------

function formatNow(date = new Date()) {
  const pad = (value, width = 2) => String(value).padStart(width, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function wrapOk(custom, controls) {
  return {
    status: { code: 1, text: '' },
    controls: controls || [],
    custom: custom === undefined ? {} : custom,
  }
}

function createMockState(config) {
  const datasets = {}
  for (const [name, value] of Object.entries(config.mock?.datasets || {})) datasets[name] = cloneJson(value)
  return { datasets, actions: config.mock?.actions || {} }
}

function fillTemplate(template, args, now) {
  return template.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (match, name) => {
    if (name === 'now') return now
    if (Object.prototype.hasOwnProperty.call(args, name)) return String(args[name] ?? '')
    return match
  })
}

function lookupRequestValue(url, params, bodyRaw, name) {
  const wanted = String(name || '').toLowerCase()
  if (!wanted) return ''
  for (const [key, value] of url.searchParams) {
    if (key.toLowerCase() === wanted && value) return value
  }
  for (const [key, value] of params) {
    if (key.toLowerCase() === wanted && value) return value
  }
  const source = (() => {
    try {
      return `${bodyRaw || ''}\n${decodeURIComponent(bodyRaw || '')}`
    } catch {
      return bodyRaw || ''
    }
  })()
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`${escaped}(?:%3D|=)([^&"'\\\\\\s]+)`, 'i').exec(source)
  return match ? decodeURIComponent(match[1]) : ''
}

function lookupKeyFromRequest(url, params, bodyRaw, keys) {
  for (const name of keys) {
    if (!name) continue
    const value = lookupRequestValue(url, params, bodyRaw, name)
    if (value) return value
  }
  return ''
}

function applyCommandTarget(state, target, args, now) {
  const dataset = state.datasets[target.dataset]
  if (!dataset || typeof dataset !== 'object') return false
  const setSpec = plainObject(target.set) ? target.set : {}
  const patch = {}
  for (const [field, template] of Object.entries(setSpec)) {
    patch[field] = typeof template === 'string' ? fillTemplate(template, args, now) : cloneJson(template)
  }
  const rawKey = target.arg != null ? args[target.arg] : target.value
  if (Array.isArray(dataset)) {
    const keyField = target.key || 'id'
    const row = dataset.find(item => plainObject(item) && String(item[keyField]) === String(rawKey ?? ''))
    if (!row) return false
    Object.assign(row, patch)
    return true
  }
  const key = rawKey !== undefined && rawKey !== null && rawKey !== ''
    ? String(rawKey)
    : String(target.defaultKey ?? '')
  const entry = dataset[key]
  if (!plainObject(entry)) {
    if (target.create !== true) return false
    dataset[key] = { ...patch }
    return true
  }
  Object.assign(entry, patch)
  return true
}

function runCommand(state, actionName, method, command, url, params, log) {
  const rawCmd = params.get('cmdParams')
  let cmdArgs = []
  if (rawCmd) {
    try {
      const parsed = JSON.parse(rawCmd)
      if (Array.isArray(parsed)) cmdArgs = parsed
    } catch {
      return wrapOk('命令参数（cmdParams）不是有效的 JSON 数组。')
    }
  }
  const args = {}
  const names = Array.isArray(command.args) ? command.args : []
  names.forEach((name, index) => {
    const fromCmd = cmdArgs[index]
    args[name] = fromCmd !== undefined && fromCmd !== null ? fromCmd : (params.get(name) ?? '')
  })
  for (const [name, message] of Object.entries(command.require || {})) {
    if (!String(args[name] ?? '').trim()) return wrapOk(String(message || ''))
  }
  const now = formatNow()
  const targets = Array.isArray(command.targets) ? command.targets : []
  let updated = 0
  for (const target of targets) {
    if (applyCommandTarget(state, target, args, now)) updated += 1
  }
  if (targets.length > 0 && updated === 0) {
    return wrapOk(String(command.missing || '没有找到要更新的记录。'))
  }
  log(`SAVED ${actionName}.${method} | ${JSON.stringify(args).slice(0, 400)}`)
  return wrapOk(command.ok ?? '')
}

function handleMock(state, config, url, bodyRaw, log) {
  const match = /(?:^|\/)rest\/([^/]+)\/([^/]+)$/.exec(url.pathname)
  if (!match) return null
  const actionName = match[1]
  const method = match[2].split('.')[0]
  const params = new URLSearchParams(bodyRaw || '')
  const action = state.actions[actionName]
  if (!action) return wrapOk({})

  const command = action.commands && Object.prototype.hasOwnProperty.call(action.commands, method)
    ? action.commands[method]
    : null
  if (command) return runCommand(state, actionName, method, command, url, params, log)

  if (action.list) {
    const rows = Array.isArray(state.datasets[action.list.dataset]) ? state.datasets[action.list.dataset] : []
    if (method === 'getDataGridModel') {
      const total = rows.length
      const pageSizeRaw = params.get('pageSize')
      const pageIndexRaw = params.get('pageIndex')
      const pageSize = pageSizeRaw === null || pageSizeRaw === '' ? NaN : Number(pageSizeRaw)
      if (Number.isFinite(pageSize) && pageSize > 0) {
        const start = Number.isFinite(Number(pageIndexRaw)) && Number(pageIndexRaw) > 0
          ? Number(pageIndexRaw) * pageSize
          : 0
        return { total, data: rows.slice(start, start + pageSize) }
      }
      return { total, data: rows }
    }
    if (method === 'page_load') {
      const gridId = action.list.gridId || config.gridId || 'datagrid'
      return wrapOk({}, [{ id: gridId, type: 'datagrid', pageIndex: 0, total: rows.length, data: rows }])
    }
  }

  if (action.detail && method === 'page_load') {
    const spec = action.detail
    const dataset = state.datasets[spec.dataset]
    const keys = [spec.param, 'RowGuid', 'rowguid', 'id', 'guid'].filter(Boolean)
    const key = lookupKeyFromRequest(url, params, bodyRaw, keys)
    if (Array.isArray(dataset)) {
      const keyField = spec.key || 'rowguid'
      let entry = dataset.find(item => plainObject(item) && String(item[keyField]) === String(key))
      if (!entry && spec.fallback !== undefined) {
        entry = dataset.find(item => plainObject(item) && String(item[keyField]) === String(spec.fallback))
      }
      return wrapOk(entry ? { ...entry } : {})
    }
    if (plainObject(dataset)) {
      let entry = key ? dataset[key] : undefined
      if (!plainObject(entry) && spec.fallback !== undefined) entry = dataset[String(spec.fallback)]
      if (!plainObject(entry)) entry = Object.values(dataset).find(plainObject)
      return wrapOk(entry ? { ...entry } : {})
    }
    return wrapOk({})
  }

  if (action.fallback !== undefined) return wrapOk(cloneJson(action.fallback))
  return wrapOk({})
}

// ---- local runtime -----------------------------------------------------------

async function readRequestBody(req, limit) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > limit) {
      throw new ScmError('请求体过大。', 'PAGESIM_BODY_TOO_LARGE', 413)
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function localPageTarget(config, pathname) {
  if (!config.pagesDir) return null
  const base = config.basePath
  if (pathname !== base && !pathname.startsWith(`${base}/`)) return null
  let rel = pathname === base ? '' : pathname.slice(base.length + 1)
  try {
    rel = decodeURIComponent(rel)
  } catch {
    return { error: 400, rel: '' }
  }
  if (!rel) rel = 'index.html'
  const root = resolve(config.pagesDir)
  const abs = resolve(root, rel)
  const check = relative(root, abs)
  if (!check || check.startsWith('..') || isAbsolute(check)) return { error: 403, rel }
  return { abs, rel: toPosix(check), root }
}

export function createPageSimServer(inputConfig, options = {}) {
  const config = validatePageSimConfig(normalizePageSimConfig(inputConfig))
  const cacheDir = config.cacheDir ? resolve(config.cacheDir) : DEFAULT_CACHE_DIR
  const logFile = options.logFile || DEFAULT_LOG_FILE
  const runtime = {
    config,
    server: null,
    state: null,
    running: false,
    port: config.port,
    origin: '',
    startedAt: '',
    pages: [],
    logs: [],
    requestCount: 0,
    cacheHits: 0,
    proxyCount: 0,
  }

  let logDirReady = false
  function log(line) {
    const stamp = formatNow().slice(11)
    const text = `${stamp} ${line}`
    runtime.logs.push(text)
    if (runtime.logs.length > MAX_LOG_LINES) runtime.logs.splice(0, runtime.logs.length - MAX_LOG_LINES)
    try {
      if (!logDirReady) {
        mkdirSync(dirname(logFile), { recursive: true })
        logDirReady = true
      }
      writeFile(logFile, `${new Date().toISOString()} ${line}\n`, { flag: 'a' }).catch(() => {})
    } catch {
      // Logging must never break a request.
    }
  }

  function sendBuffer(res, status, body, type, method) {
    const buffer = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''), 'utf8')
    res.writeHead(status, {
      'Content-Type': type || 'text/plain; charset=utf-8',
      'Content-Length': buffer.length,
      'Cache-Control': 'no-store',
    })
    if (method === 'HEAD') res.end()
    else res.end(buffer)
  }

  function sendJson(res, data, method) {
    sendBuffer(res, 200, JSON.stringify(data), 'application/json; charset=utf-8', method)
  }

  async function serveLocal(req, res, url, target) {
    if (target.error) {
      log(`PAGE ${target.error} ${url.pathname}`)
      sendBuffer(res, target.error, target.error === 403 ? 'forbidden' : 'bad path', 'text/plain; charset=utf-8', req.method)
      return true
    }
    if (!target.abs) return false
    let info
    try {
      info = await stat(target.abs)
    } catch {
      log(`PAGE 404 ${url.pathname}`)
      sendBuffer(res, 404, `not found: ${url.pathname}`, 'text/plain; charset=utf-8', req.method)
      return true
    }
    if (!info.isFile()) {
      log(`PAGE 404 ${url.pathname}`)
      sendBuffer(res, 404, `not found: ${url.pathname}`, 'text/plain; charset=utf-8', req.method)
      return true
    }
    const type = MIME_TYPES[extname(target.abs).toLowerCase()] || 'application/octet-stream'
    try {
      const buffer = await readFile(target.abs)
      log(`PAGE 200 ${url.pathname} ${buffer.length}`)
      sendBuffer(res, 200, buffer, type, req.method)
    } catch (error) {
      log(`PAGE ERR ${url.pathname} ${error.message}`)
      sendBuffer(res, 500, 'read error', 'text/plain; charset=utf-8', req.method)
    }
    return true
  }

  function shouldProxy(pathname) {
    return config.proxyPrefixes.some(prefix => pathname.startsWith(prefix))
  }

  async function proxyStatic(req, res, url) {
    if (!config.upstream) {
      log(`PROXY SKIP ${url.pathname} | 未配置上游地址`)
      sendBuffer(res, 502, `未配置上游地址，无法代理 ${url.pathname}`, 'text/plain; charset=utf-8', req.method)
      return
    }
    const key = createHash('md5').update(url.pathname + url.search).digest('hex')
    const cacheFile = join(cacheDir, key)
    const metaFile = `${cacheFile}.meta`
    try {
      const [buffer, metaText] = await Promise.all([readFile(cacheFile), readFile(metaFile, 'utf8')])
      const meta = JSON.parse(metaText)
      runtime.cacheHits += 1
      log(`CACHE ${req.method} ${url.pathname} ${buffer.length}`)
      res.writeHead(meta.status || 200, {
        'Content-Type': meta.type || 'application/octet-stream',
        'Content-Length': buffer.length,
      })
      if (req.method === 'HEAD') res.end()
      else res.end(buffer)
      return
    } catch {
      // cache miss — fetch from upstream below
    }
    let upstreamUrl
    try {
      upstreamUrl = new URL(url.pathname + url.search, `${config.upstream}/`)
    } catch {
      log(`PROXY ERR ${url.pathname} | 上游地址无效`)
      sendBuffer(res, 502, 'proxy error', 'text/plain; charset=utf-8', req.method)
      return
    }
    const requestFn = upstreamUrl.protocol === 'https:' ? httpsRequest : httpRequest
    const result = await new Promise(resolvePromise => {
      let settled = false
      const done = value => {
        if (settled) return
        settled = true
        resolvePromise(value)
      }
      let upstreamReq
      try {
        upstreamReq = requestFn({
          protocol: upstreamUrl.protocol,
          hostname: upstreamUrl.hostname,
          port: upstreamUrl.port || (upstreamUrl.protocol === 'https:' ? 443 : 80),
          path: `${upstreamUrl.pathname}${upstreamUrl.search}`,
          method: req.method === 'HEAD' ? 'HEAD' : 'GET',
          headers: {
            'User-Agent': req.headers['user-agent'] || 'dsh-codecommit page-sim',
            Accept: req.headers.accept || '*/*',
          },
          timeout: PROXY_TIMEOUT,
        }, upstreamRes => {
          const chunks = []
          let size = 0
          upstreamRes.on('data', chunk => {
            size += chunk.length
            if (size <= MAX_CACHE_BYTES || upstreamRes.statusCode !== 200) chunks.push(chunk)
          })
          upstreamRes.on('end', () => {
            done({
              status: upstreamRes.statusCode || 502,
              type: upstreamRes.headers['content-type'] || 'application/octet-stream',
              buffer: Buffer.concat(chunks),
            })
          })
          upstreamRes.on('error', error => done({ error }))
        })
      } catch (error) {
        done({ error })
        return
      }
      upstreamReq.on('timeout', () => upstreamReq.destroy(new Error('请求上游超时')))
      upstreamReq.on('error', error => done({ error }))
      upstreamReq.end()
    })
    if (result.error || result.buffer === undefined) {
      log(`PROXY ERR ${url.pathname} ${result.error?.message || '未知错误'}`)
      sendBuffer(res, 502, 'proxy error', 'text/plain; charset=utf-8', req.method)
      return
    }
    runtime.proxyCount += 1
    log(`PROXY ${result.status} ${url.pathname} ${result.buffer.length} ${result.type}`)
    if (result.status === 200 && result.buffer.length > 0 && result.buffer.length <= MAX_CACHE_BYTES) {
      try {
        await mkdir(cacheDir, { recursive: true })
        await writeFile(cacheFile, result.buffer)
        await writeFile(metaFile, JSON.stringify({ status: result.status, type: result.type, cachedAt: Date.now() }), 'utf8')
      } catch {
        // Cache write failures only slow the next request down.
      }
    }
    res.writeHead(result.status, {
      'Content-Type': result.type,
      'Content-Length': result.buffer.length,
    })
    if (req.method === 'HEAD') res.end()
    else res.end(result.buffer)
  }

  async function handleRequest(req, res) {
    runtime.requestCount += 1
    let url
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1')
    } catch {
      sendBuffer(res, 400, 'bad request', 'text/plain; charset=utf-8', req.method)
      return
    }
    const pathname = url.pathname
    try {
      if ((req.method === 'POST' || req.method === 'GET')
        && /(?:^|\/)rest\/([^/]+)\/([^/]+)$/.test(pathname)
        && !/\/rest\/resource(?:\/|$)/.test(pathname)) {
        const bodyRaw = req.method === 'POST' ? await readRequestBody(req, MAX_ACTION_BODY) : ''
        log(`ACTION ${pathname} | ${bodyRaw.slice(0, 600)}`)
        const data = handleMock(runtime.state, config, url, bodyRaw, log)
        sendJson(res, data || wrapOk({}), req.method)
        return
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        const local = localPageTarget(config, pathname)
        if (local && await serveLocal(req, res, url, local)) return
        if (shouldProxy(pathname)) {
          await proxyStatic(req, res, url)
          return
        }
      }
      log(`OTHER ${req.method} ${req.url}`)
      sendBuffer(res, 404, `not found: ${pathname}`, 'text/plain; charset=utf-8', req.method)
    } catch (error) {
      log(`ERR ${req.method} ${pathname} | ${error.message}`)
      if (!res.headersSent) {
        if (error instanceof ScmError) {
          sendBuffer(res, error.status || 500, error.message, 'text/plain; charset=utf-8', req.method)
        } else {
          sendBuffer(res, 500, 'sim server error', 'text/plain; charset=utf-8', req.method)
        }
      } else {
        res.end()
      }
    }
  }

  function status() {
    return {
      running: runtime.running,
      origin: runtime.origin,
      port: runtime.port,
      basePath: config.basePath,
      startedAt: runtime.startedAt,
      pages: runtime.pages,
      logs: runtime.logs.slice(-160),
      requestCount: runtime.requestCount,
      cacheHits: runtime.cacheHits,
      proxyCount: runtime.proxyCount,
      cacheDir,
      logFile,
      gridId: config.gridId,
    }
  }

  async function start() {
    if (runtime.running) return status()
    const listing = await listMockPages(config.pagesDir)
    runtime.pages = listing.pages
    runtime.state = createMockState(config)
    runtime.logs = []
    runtime.requestCount = 0
    runtime.cacheHits = 0
    runtime.proxyCount = 0
    const server = createServer((req, res) => { void handleRequest(req, res) })
    await new Promise((resolvePromise, rejectPromise) => {
      const onError = error => {
        server.removeListener('listening', onListening)
        if (error?.code === 'EADDRINUSE') {
          rejectPromise(new ScmError(`端口 ${config.port} 已被占用，请换一个端口后重试。`, 'PAGESIM_PORT_IN_USE', 409))
        } else if (error?.code === 'EACCES') {
          rejectPromise(new ScmError(`没有权限监听端口 ${config.port}。`, 'PAGESIM_PORT_DENIED', 409))
        } else {
          rejectPromise(new ScmError(`模拟服务启动失败：${error?.message || error}`, 'PAGESIM_START_FAILED', 409))
        }
      }
      const onListening = () => {
        server.removeListener('error', onError)
        resolvePromise()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(config.port, '127.0.0.1')
    })
    server.on('error', () => {})
    runtime.server = server
    runtime.running = true
    runtime.port = server.address().port
    runtime.origin = `http://127.0.0.1:${runtime.port}`
    runtime.startedAt = new Date().toISOString()
    log(`--- server start ${runtime.origin}${config.basePath}/`)
    return status()
  }

  async function stop() {
    const server = runtime.server
    runtime.server = null
    runtime.running = false
    runtime.origin = ''
    if (!server) return status()
    await new Promise(resolvePromise => {
      let finished = false
      const done = () => {
        if (finished) return
        finished = true
        resolvePromise()
      }
      try {
        server.close(done)
        server.closeAllConnections?.()
      } catch {
        done()
      }
      setTimeout(done, 1500).unref?.()
    })
    log('--- server stop')
    return status()
  }

  return { config, start, stop, status, logs: () => runtime.logs.slice(-160) }
}

/** Open a preview URL in the system browser (restricted to the running server). */
export async function openPageSimUrl(url, origin) {
  const target = String(url || '').trim()
  if (!origin) throw new ScmError('模拟服务还没有启动。', 'PAGESIM_NOT_RUNNING', 409)
  if (!target.startsWith(`${origin}/`) && target !== origin) {
    throw new ScmError('只能打开当前模拟服务地址下的页面。', 'PAGESIM_URL_INVALID', 400)
  }
  const platform = process.platform
  let result
  if (platform === 'win32') {
    result = await run('cmd', ['/c', 'start', '', target], { timeout: 15_000 })
  } else if (platform === 'darwin') {
    result = await run('open', [target], { timeout: 15_000 })
  } else {
    result = await run('xdg-open', [target], { timeout: 15_000 })
  }
  return { opened: result.ok, url: target, ...(result.ok ? {} : { reason: result.stderr || result.stdout || '打开浏览器失败' }) }
}
