import { createHash } from 'node:crypto'
import { mkdirSync, statSync } from 'node:fs'
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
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

function cleanMetricRule(rule) {
  if (rule === true || rule === 'all') return { all: true }
  if (!plainObject(rule)) return null
  const out = {}
  if (rule.all === true) out.all = true
  if (typeof rule.field === 'string' && rule.field.trim()) out.field = cleanText(rule.field, 80)
  for (const key of ['equals', 'nequals']) {
    if (rule[key] !== undefined && rule[key] !== null) out[key] = String(rule[key])
  }
  for (const key of ['gt', 'gte', 'lt', 'lte']) {
    if (rule[key] !== undefined && Number.isFinite(Number(rule[key]))) out[key] = Number(rule[key])
  }
  if (Array.isArray(rule.in)) out.in = rule.in.map(value => String(value))
  if (typeof rule.distinct === 'string' && rule.distinct.trim()) out.distinct = cleanText(rule.distinct, 80)
  if (typeof rule.sum === 'string' && rule.sum.trim()) out.sum = cleanText(rule.sum, 80)
  for (const key of ['and', 'or']) {
    if (!Array.isArray(rule[key])) continue
    const parts = rule[key].map(cleanMetricRule).filter(Boolean)
    if (parts.length > 0) out[key] = parts
  }
  return Object.keys(out).length > 0 ? out : null
}

function cleanMetricMap(input) {
  if (!plainObject(input)) return {}
  const out = {}
  for (const [key, rule] of Object.entries(input)) {
    const safeKey = cleanText(key, 80)
    const cleaned = cleanMetricRule(rule)
    if (safeKey && cleaned) out[safeKey] = cleaned
  }
  return out
}

function metricMatches(row, rule) {
  if (!plainObject(row) || !plainObject(rule)) return false
  if (typeof rule.field === 'string') {
    const value = row[rule.field]
    const text = value === undefined || value === null ? '' : String(value)
    if (rule.equals !== undefined && text !== String(rule.equals)) return false
    if (rule.nequals !== undefined && text === String(rule.nequals)) return false
    if (Array.isArray(rule.in) && !rule.in.map(String).includes(text)) return false
    const number = Number(value)
    if (rule.gt !== undefined && !(Number.isFinite(number) && number > rule.gt)) return false
    if (rule.gte !== undefined && !(Number.isFinite(number) && number >= rule.gte)) return false
    if (rule.lt !== undefined && !(Number.isFinite(number) && number < rule.lt)) return false
    if (rule.lte !== undefined && !(Number.isFinite(number) && number <= rule.lte)) return false
  }
  if (Array.isArray(rule.and) && !rule.and.every(part => metricMatches(row, part))) return false
  if (Array.isArray(rule.or) && !rule.or.some(part => metricMatches(row, part))) return false
  return true
}

function metricValue(rows, rule) {
  if (!plainObject(rule)) return 0
  if (rule.all === true) return rows.length
  if (typeof rule.distinct === 'string') {
    return new Set(rows
      .map(row => (plainObject(row) ? row[rule.distinct] : undefined))
      .filter(value => value !== undefined && value !== null && String(value).trim() !== '')).size
  }
  if (typeof rule.sum === 'string') {
    const total = rows.reduce((sum, row) => {
      const value = plainObject(row) ? Number(row[rule.sum]) : NaN
      return Number.isFinite(value) ? sum + value : sum
    }, 0)
    return Math.round(total * 100) / 100
  }
  return rows.filter(row => metricMatches(row, rule)).length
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
        // Custom list endpoint (non-datagrid pages): `getOrder` returns
        // `{ [root]: rows, total, ... }` instead of a datagrid page_load.
        ...(spec.method ? { method: cleanText(spec.method, 80) } : {}),
        ...(typeof spec.root === 'string' ? { root: cleanText(spec.root, 80) } : {}),
        ...(plainObject(spec.extra) ? { extra: cloneJson(spec.extra) } : {}),
        ...(plainObject(spec.sum)
          ? {
              sum: Object.fromEntries(
                Object.entries(spec.sum)
                  .map(([field, source]) => [cleanText(field, 80), cleanText(source, 80)])
                  .filter(([field, source]) => field && source),
              ),
            }
          : {}),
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
    if (plainObject(action.tabs)) {
      const spec = action.tabs
      const cleanedTabs = {}
      if (typeof spec.dataset === 'string' && Array.isArray(datasets[spec.dataset])) cleanedTabs.dataset = spec.dataset
      if (spec.field) cleanedTabs.field = cleanText(spec.field, 80)
      if (spec.method) cleanedTabs.method = cleanText(spec.method, 80)
      if (spec.totalKey) cleanedTabs.totalKey = cleanText(spec.totalKey, 80)
      if (plainObject(spec.titles)) {
        const titles = {}
        for (const [key, value] of Object.entries(spec.titles)) {
          const safeKey = cleanText(key, 80)
          const safeTitle = cleanText(value, 120)
          if (safeKey && safeTitle) titles[safeKey] = safeTitle
        }
        if (Object.keys(titles).length > 0) cleanedTabs.titles = titles
      }
      if (cleanedTabs.dataset && Object.keys(cleanedTabs.titles || {}).length > 0) cleaned.tabs = cleanedTabs
    }
    if (plainObject(action.meta)) {
      const spec = action.meta
      if (typeof spec.dataset !== 'string' || !Array.isArray(datasets[spec.dataset])) {
        throw new ScmError(`动作 ${name} 的 meta 引用了不存在或不是数组的数据集：${spec.dataset}`, 'PAGESIM_MOCK_INVALID', 400)
      }
      const tabs = cleanMetricMap(spec.tabs)
      const summary = cleanMetricMap(spec.summary)
      if (Object.keys(tabs).length > 0 || Object.keys(summary).length > 0) {
        cleaned.meta = {
          method: cleanText(spec.method || 'getStatMeta', 80) || 'getStatMeta',
          dataset: spec.dataset,
          tabs,
          summary,
        }
      }
    }
    if (action.computed !== undefined && action.computed !== null) {
      const list = Array.isArray(action.computed) ? action.computed : [action.computed]
      const computed = []
      for (const spec of list) {
        if (!plainObject(spec)) continue
        if (typeof spec.dataset !== 'string' || !Array.isArray(datasets[spec.dataset])) {
          throw new ScmError(`动作 ${name} 的 computed 引用了不存在或不是数组的数据集：${spec.dataset}`, 'PAGESIM_MOCK_INVALID', 400)
        }
        const method = cleanText(spec.method, 80)
        const metrics = cleanMetricMap(spec.metrics)
        if (!method || Object.keys(metrics).length === 0) continue
        const rawTemplate = typeof spec.template === 'string' ? spec.template.trim() : ''
        const template = rawTemplate
          ? cleanText(rawTemplate, 400)
          : Object.keys(metrics).map(key => `${key}=$${key}`).join('|')
        computed.push({ method, dataset: spec.dataset, template, metrics })
      }
      if (computed.length > 0) cleaned.computed = computed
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
    assetsDir: cleanText(raw.assetsDir, 1000) || deriveAssetsDir(raw.pagesDir),
    frameworkDir: cleanText(raw.frameworkDir, 1000),
    routePrefixes: Array.isArray(raw.routePrefixes)
      ? raw.routePrefixes
        .map(prefix => cleanText(prefix, 80).replace(/^\/+|\/+$/g, ''))
        .filter(Boolean)
      : [],
    resourcesDirs: Array.isArray(raw.resourcesDirs)
      ? raw.resourcesDirs.map(dirPath => cleanText(dirPath, 1000)).filter(Boolean)
      : [],
    routeSource: cleanText(raw.routeSource, 1000),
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

// ---- pixel placeholder images for mock data ---------------------------------

const IMAGE_PLACEHOLDER_PATH = '/__mock/placeholder.svg'
const PIXEL_PALETTE = [
  ['#e8f0fe', '#4c7bd9'],
  ['#fdecea', '#d9534f'],
  ['#e6f4ea', '#34a853'],
  ['#fff4e5', '#e8842c'],
  ['#f3e8fd', '#8e44ad'],
  ['#e0f7fa', '#0097a7'],
  ['#fce4ec', '#c2185b'],
  ['#eef2f7', '#5b6b7f'],
]

function hashSeed(text) {
  const source = String(text ?? '')
  let hash = 2166136261
  for (let index = 0; index < source.length; index += 1) {
    hash ^= source.charCodeAt(index)
    hash = Math.imul(hash, 16777619) >>> 0
  }
  return hash >>> 0
}

/**
 * Pixel-style placeholder image (symmetric identicon blocks, deterministic per
 * seed) used wherever a mock row carries an image field but no real asset.
 */
export function renderPixelPlaceholderSvg(seed, size = 80) {
  const dimension = Math.min(240, Math.max(24, Math.round(Number(size) || 80)))
  const hash = hashSeed(seed)
  const palette = PIXEL_PALETTE[hash % PIXEL_PALETTE.length]
  const grid = 5
  const cell = dimension / grid
  let state = (hash || 1) >>> 0
  const rand = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 4294967296
  }
  const cells = []
  for (let row = 0; row < grid; row += 1) {
    for (let col = 0; col <= Math.floor(grid / 2); col += 1) {
      if (rand() > 0.55) continue
      for (const target of new Set([col, grid - 1 - col])) {
        cells.push(`<rect x="${(target * cell).toFixed(2)}" y="${(row * cell).toFixed(2)}" width="${cell.toFixed(2)}" height="${cell.toFixed(2)}" fill="${palette[1]}"/>`)
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${dimension}" height="${dimension}" viewBox="0 0 ${dimension} ${dimension}">`
    + `<rect width="${dimension}" height="${dimension}" fill="${palette[0]}"/>${cells.join('')}</svg>`
}

/** Does a response field name look like an image URL (img / imageUrl / productPic ...)? */
export function isMockImageField(field) {
  const name = String(field || '').trim()
  if (!name) return false
  const tokens = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
  if (tokens.length === 0) return false
  const last = tokens[tokens.length - 1]
  if (/^(name|value|list|text|desc|description|count|num|cls|class|style|type|status|color|code|id|width|height|size)$/.test(last)) return false
  if (/^(?:img|image|picture|photo|thumbnail|thumb|avatar|logo|pic)(?:url|src|path|file)?$/.test(last)) return true
  if (/^(?:url|src|path|file)$/.test(last)) return tokens.slice(0, -1).some(token => /^(?:img|image|picture|photo|thumbnail|thumb|avatar|logo|pic)$/.test(token))
  return false
}

/**
 * Walk a mock response and swap image-typed fields for pixel placeholder URLs.
 * Runs on the response only, so the saved dataset keeps whatever the model wrote
 * and every image gets a stable per-item color/pattern (seed from row label).
 */
export function decorateMockImages(value, context = {}) {
  if (Array.isArray(value)) return value.map(item => decorateMockImages(item, context))
  if (!plainObject(value)) return value
  const labelKeys = ['materialName', 'productName', 'goodsName', 'categoryname', 'name', 'title', 'orderNum', 'supplierName']
  const foundLabel = labelKeys.map(key => value[key]).find(item => typeof item === 'string' && item.trim())
  const label = foundLabel ? foundLabel.trim() : context.label
  const next = label ? { ...context, label } : context
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    const scalar = item === null || item === undefined || typeof item !== 'object'
    if (scalar && isMockImageField(key)) {
      const seed = hashSeed(`${label || ''}|${key}|${item === null || item === undefined ? '' : String(item)}`)
      out[key] = `${IMAGE_PLACEHOLDER_PATH}?seed=${seed}`
    } else {
      out[key] = decorateMockImages(item, next)
    }
  }
  return out
}

function tabTitleMatches(row, field, title) {
  if (!plainObject(row)) return false
  const wanted = String(title || '').trim()
  if (!wanted) return false
  const candidates = field ? [row[field]] : Object.values(row)
  for (const raw of candidates) {
    if (raw === null || raw === undefined) continue
    if (Array.isArray(raw) || typeof raw === 'object') continue
    const value = String(raw).trim()
    if (!value) continue
    if (value === wanted || value.includes(wanted)) return true
  }
  return false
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

/** Search controls submitted by the FUI form (`commonDto`) that can filter rows. */
function parseRequestFilters(bodyRaw) {
  const filters = []
  if (!bodyRaw) return filters
  let raw = ''
  try {
    raw = new URLSearchParams(bodyRaw).get('commonDto') || ''
  } catch {
    return filters
  }
  if (!raw) return filters
  let list
  try {
    list = JSON.parse(raw)
  } catch {
    return filters
  }
  if (!Array.isArray(list)) return filters
  for (const item of list) {
    if (!plainObject(item)) continue
    const type = String(item.type || '').toLowerCase()
    if (!/(?:textbox|combobox|datepicker|numberbox|searchbox|autocomplete)/.test(type)) continue
    const field = cleanText(item.bind || item.id || '', 80)
    const value = item.value === undefined || item.value === null ? '' : String(item.value).trim()
    if (!field || !value) continue
    if (filters.some(entry => entry.field === field)) continue
    filters.push({ field, value, exact: /(?:combobox|datepicker)/.test(type) })
  }
  return filters
}

function filterRows(rows, filters) {
  if (!Array.isArray(rows) || filters.length === 0) return rows
  const known = filters.filter(filter => rows.some(row => plainObject(row) && Object.prototype.hasOwnProperty.call(row, filter.field)))
  if (known.length === 0) return rows
  return rows.filter(row => {
    if (!plainObject(row)) return false
    return known.every(filter => {
      const value = row[filter.field]
      const text = value === undefined || value === null ? '' : String(value)
      if (filter.exact) return text === filter.value
      return text.toLowerCase().includes(filter.value.toLowerCase())
    })
  })
}

function handleMock(state, config, url, bodyRaw, log) {
  const match = /(?:^|\/)rest\/([^/]+)\/([^/]+)$/.exec(url.pathname)
  if (!match) return null
  const actionName = match[1]
  const method = match[2].split('.')[0]
  const params = new URLSearchParams(bodyRaw || '')
  const action = state.actions[actionName]
  if (!action) return wrapOk({})
  const filters = parseRequestFilters(bodyRaw)
  const scopedRows = datasetName => filterRows(
    Array.isArray(state.datasets[datasetName]) ? state.datasets[datasetName] : [],
    filters,
  )

  // Plain summary-string endpoints (`getPoolStats`): key=value|key=value
  // computed from the current (filtered) rows.
  const computedList = Array.isArray(action.computed) ? action.computed : []
  const computed = computedList.find(spec => method === (spec.method || ''))
  if (computed) {
    const rows = scopedRows(computed.dataset)
    const values = {}
    for (const [key, rule] of Object.entries(plainObject(computed.metrics) ? computed.metrics : {})) {
      values[key] = metricValue(rows, rule)
    }
    return wrapOk(fillTemplate(computed.template || '', values, formatNow()))
  }

  // Report stats endpoint (e.g. getStatMeta): live tab counts + summary bar
  // computed from the dataset rows so they follow the generated mock data.
  if (plainObject(action.meta) && method === (action.meta.method || 'getStatMeta')) {
    const spec = action.meta
    const rows = scopedRows(spec.dataset)
    const tabs = {}
    for (const [key, rule] of Object.entries(plainObject(spec.tabs) ? spec.tabs : {})) {
      tabs[key] = metricValue(rows, rule)
    }
    const summary = {}
    for (const [key, rule] of Object.entries(plainObject(spec.summary) ? spec.summary : {})) {
      summary[key] = metricValue(rows, rule)
    }
    return wrapOk({ success: true, tabs, summary })
  }

  // Top-of-page tab counters (e.g. getTabNum): count dataset rows per tab title.
  if (plainObject(action.tabs) && method === (action.tabs.method || 'getTabNum')) {
    const spec = action.tabs
    const rows = scopedRows(spec.dataset)
    const titles = plainObject(spec.titles) ? spec.titles : {}
    const totalKey = spec.totalKey || 'all'
    const counts = { [totalKey]: rows.length }
    for (const [key, title] of Object.entries(titles)) {
      if (key === totalKey) continue
      counts[key] = rows.reduce((sum, row) => sum + (tabTitleMatches(row, spec.field, title) ? 1 : 0), 0)
    }
    return wrapOk(counts)
  }

  const command = action.commands && Object.prototype.hasOwnProperty.call(action.commands, method)
    ? action.commands[method]
    : null
  if (command) return runCommand(state, actionName, method, command, url, params, log)

  if (action.list) {
    const spec = action.list
    const rows = scopedRows(spec.dataset)
    if (spec.method) {
      if (method === spec.method) {
        if (!spec.root) return wrapOk(rows)
        const payload = { ...(plainObject(spec.extra) ? cloneJson(spec.extra) : {}) }
        payload[spec.root] = rows
        payload.total = rows.length
        for (const [field, source] of Object.entries(spec.sum || {})) {
          const total = rows.reduce((sum, row) => {
            const value = Number(plainObject(row) ? row[source] : NaN)
            return Number.isFinite(value) ? sum + value : sum
          }, 0)
          payload[field] = Math.round(total * 100) / 100
        }
        return wrapOk(payload)
      }
    } else if (method === 'getDataGridModel') {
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
    } else if (method === 'page_load') {
      const gridId = spec.gridId || config.gridId || 'datagrid'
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

// ---- automatic page discovery / naive config --------------------------------

const SEARCH_SKIP_DIRS = new Set([
  'node_modules', '.git', '.svn', '.hg', 'target', 'dist', 'build', 'out',
  'coverage', '.idea', '.vscode', '.gradle', 'obj', 'vendor', '__pycache__',
])
/**
 * Backup / archive folders (`cherry_backup_*`, `backup_old`, `xxx_bak` ...) hold
 * stale copies of pages. They are not deployed, so searching them only surfaces
 * pages that cannot be mapped to a URL prefix and crowd out the real ones.
 */
function isBackupDirName(name) {
  const lower = String(name || '').toLowerCase()
  if (!lower) return false
  if (lower.startsWith('cherry_backup') || lower.startsWith('cherry-backup')) return true
  if (lower === 'backup' || lower === 'backups' || lower === 'bak') return true
  if (/^(?:backup|bak)[._-]/.test(lower)) return true
  if (/[._-](?:bak|backup)$/.test(lower)) return true
  return false
}

const MAX_SEARCH_FILES = 8000
const MAX_SEARCH_READ_BYTES = 64 * 1024 * 1024
const SEARCH_TIME_LIMIT = 9000
const MAX_SEARCH_RESULTS = 120

/**
 * Translate an absolute page directory into the URL prefix the browser sees.
 * FUI/Epoint pages live under `META-INF/resources/<module>/<page>` and are
 * served at `/qytpframe_cs/<module>/<page>`; plain webapp/static folders map
 * after the marker itself.
 */
export function deriveBasePathForDir(dirPath, options = {}) {
  const posix = toPosix(resolve(String(dirPath || '')))
  const lower = posix.toLowerCase()
  const routePrefixes = Array.isArray(options.routePrefixes) ? options.routePrefixes : []
  const markers = [
    ['/meta-inf/resources/', '/qytpframe_cs'],
    ['/src/main/webapp/', ''],
    ['/webcontent/', ''],
    ['/src/main/resources/static/', ''],
    ['/src/main/resources/public/', ''],
  ]
  for (const [marker, prefix] of markers) {
    let idx = lower.lastIndexOf(marker)
    if (idx < 0) continue
    // Prefer the first occurrence inside a module build folder when nested.
    const first = lower.indexOf(marker)
    if (first >= 0) idx = first
    let rest = posix.slice(idx + marker.length).replace(/^\/+|\/+$/g, '')
    // Epoint deploys `META-INF/resources/<productPagePath>/...` without the
    // product prefix in the browser URL (`sh/materialmanage/x.html` is served
    // as `/qytpframe_cs/materialmanage/x.html`), so drop a leading route prefix.
    if (prefix && routePrefixes.length > 0 && rest) {
      const segments = rest.split('/')
      if (routePrefixes.includes(segments[0])) rest = segments.slice(1).join('/')
    }
    const raw = `${prefix}${rest ? `/${rest}` : ''}`
    try {
      const normalized = normalizeBasePath(raw)
      if (normalized) return normalized
    } catch {
      return ''
    }
  }
  return ''
}

/**
 * Which product layers a page's static assets may come from.
 *
 * Epoint only rewrites HTML pages through `productPagePath` (the chain ends at
 * the project layer, e.g. `sh`). Non-HTML assets (js/css/images) are NOT routed
 * through that chain: relative URLs resolve in the page's own layer first and
 * then fall back to its original base product layer (`sh-mall` -> `mall`), never
 * to unrelated product layers that happen to share the same path (ecmall/szcg).
 */
export function resolvePageAssetLayers(pagesDir, routePrefixes = []) {
  const prefixes = Array.isArray(routePrefixes) ? routePrefixes : []
  const posix = toPosix(resolve(String(pagesDir || '')))
  const lower = posix.toLowerCase()
  const marker = '/meta-inf/resources/'
  const markerIndex = lower.lastIndexOf(marker)
  if (markerIndex < 0) return { pageLayer: '', originLayer: '', layers: [] }
  const rest = posix.slice(markerIndex + marker.length)
  const pageLayer = rest.split('/')[0] || ''
  let originLayer = pageLayer
  if (pageLayer && prefixes.includes(pageLayer)) {
    const metaIndex = lower.lastIndexOf('/meta-inf/')
    const modulePath = metaIndex >= 0 ? posix.slice(0, metaIndex) : posix
    const segments = modulePath.split('/')
    for (let index = segments.length - 1; index >= 0; index -= 1) {
      const tokens = segments[index].toLowerCase().split('-')
      if (!tokens.includes(pageLayer)) continue
      const tokenIndex = tokens.indexOf(pageLayer)
      // `sh-mall-action` means the `sh` project layer customizes the `mall`
      // product pages, so relative assets it does not own fall back to `mall`.
      for (let next = tokenIndex + 1; next < tokens.length; next += 1) {
        if (prefixes.includes(tokens[next]) && tokens[next] !== pageLayer) {
          originLayer = tokens[next]
          break
        }
      }
      break
    }
  }
  const layers = []
  for (const layer of [pageLayer, originLayer]) {
    if (layer && prefixes.includes(layer) && !layers.includes(layer)) layers.push(layer)
  }
  return { pageLayer, originLayer, layers }
}

/** Read `projectPagePath` / `productPagePath` from an epointframe.properties text. */
export function parseRoutePrefixes(propertiesText) {
  const project = []
  const product = []
  for (const line of String(propertiesText || '').split(/\r?\n/)) {
    const match = /^\s*(projectPagePath|productPagePath)\s*[=:]\s*(.*)$/.exec(line)
    if (!match) continue
    const value = match[2].replace(/#.*$/, '').trim()
    const target = match[1] === 'projectPagePath' ? project : product
    for (const part of value.split(/[,;]/)) {
      const prefix = part.trim().replace(/^\/+|\/+$/g, '')
      if (prefix && !target.includes(prefix)) target.push(prefix)
    }
  }
  const ordered = []
  for (const prefix of [...project, ...product]) {
    if (!ordered.includes(prefix)) ordered.push(prefix)
  }
  return { project, product, ordered }
}

/**
 * Scan a workspace for the Epoint page-route config (`epointframe.properties`)
 * and every module `META-INF/resources` root. Prefix order matters: the
 * framework resolves a URL without a product prefix by trying project page
 * paths first, then product page paths in the configured order.
 */
export async function findWorkspaceRoutes(input = {}) {
  const starts = []
  const workspace = cleanText(input.workspace, 1000)
  if (workspace) starts.push(resolve(workspace))
  const pageDir = cleanText(input.pageDir, 1000)
  if (pageDir) {
    let cur = resolve(pageDir)
    for (let up = 0; up < 8 && starts.length < 2; up += 1) {
      const parent = dirname(cur)
      if (!parent || parent === cur) break
      cur = parent
      if (!starts.includes(cur)) starts.push(cur)
    }
  }
  const visited = new Set()
  const queue = starts.map(dir => ({ dir, depth: 0 }))
  const routeSources = []
  const resourcesDirs = []
  let checked = 0
  const startedAt = Date.now()
  while (queue.length > 0 && checked < 12000 && Date.now() - startedAt < 5000) {
    const { dir, depth } = queue.shift()
    if (visited.has(dir)) continue
    visited.add(dir)
    checked += 1
    const posixPath = toPosix(dir)
    if (/\/meta-inf\/resources$/i.test(posixPath)) {
      resourcesDirs.push(posixPath)
      continue
    }
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    entries.sort((left, right) => left.name.localeCompare(right.name, 'zh-CN'))
    for (const entry of entries) {
      if (entry.isFile() && entry.name === 'epointframe.properties') {
        try {
          const file = join(dir, entry.name)
          const parsed = parseRoutePrefixes(await readFile(file, 'utf8'))
          if (parsed.ordered.length > 0) routeSources.push({ file: toPosix(file), prefixes: parsed.ordered })
        } catch { /* ignore unreadable config */ }
        continue
      }
      if (!entry.isDirectory()) continue
      const name = entry.name.toLowerCase()
      if (name.startsWith('.') || name.startsWith('~') || isBackupDirName(entry.name)) continue
      if (FRAMEWORK_SKIP_DIRS.has(name)) continue
      if (depth >= 12) continue
      queue.push({ dir: join(dir, entry.name), depth: depth + 1 })
    }
  }
  // `qytpframe_cs` is served by the malltpframe webapp; when the workspace has
  // several epointframe.properties (malltpbidder, malltpframe ...) its route
  // order is the canonical one.
  const chosen = routeSources.find(source => /\/malltpframe\//i.test(source.file))
    || routeSources[0]
  return {
    routePrefixes: chosen ? chosen.prefixes : [],
    routeSource: chosen ? chosen.file : '',
    resourcesDirs,
  }
}

/** Pull title, page action names and the datagrid id out of a page's HTML. */
export function detectPageMeta(html) {
  const text = String(html || '')
  const head = text.slice(0, 400_000)
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(head)
  const title = titleMatch ? decodeHtmlTitle(titleMatch[1]).slice(0, 160) : ''
  const actions = new Set()
  const collect = regex => {
    regex.lastIndex = 0
    let match
    while ((match = regex.exec(head))) {
      const name = String(match[1] || '').trim()
      if (!name || name === 'resource' || name === 'jsboot') continue
      actions.add(name)
    }
  }
  collect(/epoint\.initPage\(\s*['"]([A-Za-z0-9_$.-]+)['"]/g)
  collect(/\/rest\/([A-Za-z0-9_$.-]+)\/[A-Za-z0-9_$.]+/g)
  let gridId = 'datagrid'
  const hasGrid = /datagrid/i.test(head)
  const tagRegex = /<[^>]*class=["'][^"']*datagrid[^"']*["'][^>]*>/gi
  const tagMatch = tagRegex.exec(head)
  if (tagMatch) {
    const idMatch = /\bid=["']([^"']+)["']/i.exec(tagMatch[0])
    if (idMatch && idMatch[1]) gridId = idMatch[1]
  }
  return { title, actions: [...actions].sort(), gridId, hasGrid }
}

function hasMockContent(mock) {
  if (!plainObject(mock)) return false
  return Object.keys(mock.datasets || {}).length > 0 || Object.keys(mock.actions || {}).length > 0
}

/**
 * Decide which pages directory + URL prefix serve a given absolute page file.
 * Pages inside the currently configured pages directory keep that config
 * (and its mock rules) so sibling HTML / relative links keep working.
 */
export function planPageLocation(absPath, existing = {}, options = {}) {
  const abs = resolve(String(absPath || ''))
  const routePrefixes = Array.isArray(options.routePrefixes)
    ? options.routePrefixes
    : (Array.isArray(existing?.routePrefixes) ? existing.routePrefixes : [])
  const existingDir = existing?.pagesDir ? resolve(String(existing.pagesDir)) : ''
  let insideExisting = false
  if (existingDir) {
    const rel = relative(existingDir, abs)
    insideExisting = Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel)
  }
  if (insideExisting && existing.basePath) {
    // Re-derive so a saved config created before route support loses its
    // product prefix (e.g. `/qytpframe_cs/sh/materialmanage` -> `/qytpframe_cs/materialmanage`).
    const derived = deriveBasePathForDir(existingDir, { routePrefixes })
    return {
      pagesDir: existingDir,
      basePath: derived || existing.basePath,
      insideExisting: true,
      reuseMock: hasMockContent(existing.mock),
    }
  }
  const dir = dirname(abs)
  let basePath = deriveBasePathForDir(dir, { routePrefixes })
  if (!basePath && existing?.basePath && existing?.pagesDir) {
    const existingDirResolved = resolve(String(existing.pagesDir))
    if (dirname(abs) === existingDirResolved) basePath = existing.basePath
  }
  return {
    pagesDir: dir,
    basePath,
    insideExisting: false,
    reuseMock: Boolean(basePath && existing?.basePath === basePath && hasMockContent(existing?.mock)),
  }
}

export function autoMockForPage(meta) {
  const datasets = {}
  const actions = {}
  meta.actions.forEach((name, index) => {
    if (meta.hasGrid) {
      const dataset = `autoRows${index + 1}`
      datasets[dataset] = []
      actions[name] = { list: dataset }
    } else {
      actions[name] = {}
    }
  })
  return parsePageSimMock({ datasets, actions })
}

/** Directory that maps to the `/qytpframe_cs/...` URL prefix: `<...>/META-INF/resources`. */
export function deriveAssetsDir(dirPath) {
  const posix = toPosix(resolve(String(dirPath || '')))
  const lower = posix.toLowerCase()
  const marker = '/meta-inf/resources'
  const idx = lower.lastIndexOf(marker)
  if (idx < 0) return ''
  const end = idx + marker.length
  if (end < posix.length && posix[end] !== '/') return ''
  return posix.slice(0, end)
}

const FRAMEWORK_SKIP_DIRS = new Set([
  'node_modules', '.git', '.svn', '.hg', 'target', 'dist', 'build', 'out',
  'coverage', '.idea', '.vscode', '.gradle', 'obj', 'vendor', '__pycache__',
  'pages', 'docs', 'download',
])

/**
 * Find the directory that holds the FUI framework assets (`frame/fui/js/cssboot.js`,
 * miniui, libs ...). Typically `<workspace>/dzjy-mall/mall-web/tpweb-mall/Html`.
 * Bounded BFS so large workspaces stay fast.
 */
export async function findFrameworkDir(input = {}) {
  const starts = []
  const workspace = cleanText(input.workspace, 1000)
  if (workspace) starts.push(resolve(workspace))
  const pageDir = cleanText(input.pageDir, 1000)
  if (pageDir) {
    let cur = resolve(pageDir)
    for (let up = 0; up < 6 && starts.length < 2; up += 1) {
      const parent = dirname(cur)
      if (!parent || parent === cur) break
      cur = parent
      if (!starts.includes(cur)) starts.push(cur)
    }
  }
  const visited = new Set()
  const queue = starts.map(dir => ({ dir, depth: 0 }))
  let checked = 0
  while (queue.length > 0 && checked < 2500) {
    const { dir, depth } = queue.shift()
    if (visited.has(dir)) continue
    visited.add(dir)
    checked += 1
    try {
      const info = await stat(join(dir, 'frame', 'fui', 'js', 'cssboot.js'))
      if (info.isFile()) return dir
    } catch { /* keep looking */ }
    if (depth >= 6) continue
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    entries.sort((left, right) => left.name.localeCompare(right.name, 'zh-CN'))
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const name = entry.name.toLowerCase()
      if (name.startsWith('.') || name.startsWith('~') || name.startsWith('cherry_backup')) continue
      if (FRAMEWORK_SKIP_DIRS.has(name)) continue
      queue.push({ dir: join(dir, entry.name), depth: depth + 1 })
    }
  }
  return ''
}

/** Replace the build-time placeholders some static boot scripts still carry. */
export function substituteBootVars(source) {
  return String(source || '')
    .replace(/\$\{EPOINTMALLSERVICENAME\}/g, '')
    .replace(/\$\{TENANTGUID\}/g, '')
    .replace(/\$\{THEME\}/g, 'blue')
    .replace(/\$\{INDEXNAVHIDETIME\}/g, '0')
    .replace(/\$\{BAIDU_PVUV_CODE\}/g, '')
}

function samePageProject(existing, basePath) {
  const left = String(existing?.basePath || '').split('/').filter(Boolean)
  const right = String(basePath || '').split('/').filter(Boolean)
  return left.length >= 2 && right.length >= 2 && left[0] === right[0] && left[1] === right[1]
}

/**
 * Build a ready-to-run simulator config from one page file: directory, URL
 * prefix, grid id, upstream address and mock rules (reusing the saved mock
 * rules when the page belongs to the already configured project).
 */
export async function buildAutoPageConfig(input = {}) {
  const rawPath = String(input.absPath || input.file || '').trim()
  if (!rawPath) throw new ScmError('缺少要模拟的页面路径。', 'PAGESIM_PAGE_REQUIRED', 400)
  const abs = resolve(rawPath)
  let info
  try {
    info = await stat(abs)
  } catch (error) {
    throw new ScmError(`页面文件不存在或无法访问：${abs}${error?.code === 'ENOENT' ? '' : `（${error.message}）`}`, 'PAGESIM_PAGE_MISSING', 400)
  }
  if (!info.isFile()) throw new ScmError(`不是页面文件：${abs}`, 'PAGESIM_PAGE_INVALID', 400)
  if (!PAGE_EXTENSIONS.has(extname(abs).toLowerCase())) {
    throw new ScmError(`只能模拟 .html / .htm 页面：${basename(abs)}`, 'PAGESIM_PAGE_INVALID', 400)
  }
  const existing = plainObject(input.existing) ? input.existing : {}
  const html = await readFile(abs, 'utf8').catch(() => '')
  const meta = detectPageMeta(html)
  const workspace = input.workspace || existing.workspace || ''
  const routes = await findWorkspaceRoutes({ workspace, pageDir: dirname(abs) })
  const routePrefixes = routes.routePrefixes.length > 0
    ? routes.routePrefixes
    : (Array.isArray(existing.routePrefixes) ? existing.routePrefixes : [])
  let resourcesDirs = routes.resourcesDirs.length > 0
    ? routes.resourcesDirs
    : (Array.isArray(existing.resourcesDirs) ? existing.resourcesDirs : [])
  const ownAssetsDir = deriveAssetsDir(dirname(abs))
  if (ownAssetsDir) {
    const ownPosix = toPosix(ownAssetsDir)
    resourcesDirs = [ownPosix, ...resourcesDirs.filter(dirPath => toPosix(dirPath) !== ownPosix)]
  }
  const plan = planPageLocation(abs, existing, { routePrefixes })
  let basePath = plan.basePath || (plan.insideExisting ? existing.basePath : '') || ''
  if (!basePath) {
    throw new ScmError('无法从目录自动识别 URL 前缀，请展开「高级设置」手动填写 URL 前缀。', 'PAGESIM_BASE_PATH_UNKNOWN', 400)
  }
  let mock = null
  let reusedMock = false
  if (plan.insideExisting && hasMockContent(existing.mock)) {
    mock = existing.mock
    reusedMock = true
  } else if (existing.basePath === basePath && hasMockContent(existing.mock)) {
    mock = existing.mock
    reusedMock = true
  }
  if (!mock) mock = autoMockForPage(meta)
  const pagesDir = plan.pagesDir
  const relFile = toPosix(relative(resolve(pagesDir), abs))
  const title = meta.title || basename(abs).replace(/\.html?$/i, '')
  // Never carry another project's upstream host over: a stale `upstream` just
  // returns 404/302 for this app's assets and makes the preview look unstyled.
  const upstream = existing.upstream && samePageProject(existing, basePath) ? existing.upstream : ''
  const assetsDir = deriveAssetsDir(pagesDir)
  const frameworkDir = await findFrameworkDir({
    workspace,
    pageDir: pagesDir,
  })
  const config = normalizePageSimConfig({
    name: title,
    port: existing.port === undefined || existing.port === null ? 9099 : existing.port,
    basePath,
    pagesDir: toPosix(pagesDir),
    upstream,
    assetsDir: toPosix(assetsDir),
    frameworkDir: toPosix(frameworkDir),
    routePrefixes,
    resourcesDirs,
    routeSource: routes.routeSource || existing.routeSource || '',
    gridId: meta.gridId || 'datagrid',
    mock,
  })
  const page = {
    absPath: toPosix(abs),
    file: relFile || toPosix(basename(abs)),
    fileName: basename(abs),
    title,
    actions: meta.actions,
    gridId: meta.gridId,
    basePath: config.basePath,
    pagesDir: toPosix(pagesDir),
    reuseMock: reusedMock,
  }
  return {
    config,
    page,
    reusedMock,
    derived: {
      basePath: config.basePath,
      pagesDir: config.pagesDir,
      assetsDir: config.assetsDir,
      frameworkDir: config.frameworkDir,
      routePrefixes: config.routePrefixes,
      routeSource: config.routeSource,
      resourcesDirs: config.resourcesDirs,
      gridId: config.gridId,
      actions: meta.actions,
    },
  }
}

async function readPageSnippet(abs) {
  const info = await stat(abs)
  const limit = Math.min(info.size, 256 * 1024)
  if (limit <= 0) return ''
  const buffer = Buffer.alloc(limit)
  const handle = await open(abs, 'r')
  try {
    const { bytesRead } = await handle.read(buffer, 0, limit, 0)
    return buffer.toString('utf8', 0, bytesRead)
  } finally {
    await handle.close().catch(() => {})
  }
}

/**
 * Search local HTML pages by keyword (file name, `<title>` or relative path).
 * Results already carry the auto-derived pagesDir / URL prefix / actions so the
 * UI can start them with one click.
 */
export async function searchPageSimPages(input = {}) {
  const query = cleanText(input.query, 200)
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean)
  const limit = Math.max(1, Math.min(MAX_SEARCH_RESULTS, Number(input.limit) || 60))
  const existing = plainObject(input.existing) ? input.existing : {}
  const roots = []
  const addRoot = value => {
    const text = cleanText(value, 1000)
    if (!text) return
    const abs = resolve(text)
    if (!roots.includes(abs)) roots.push(abs)
  }
  addRoot(input.pagesDir)
  if (!input.pagesDir || input.includeWorkspace) addRoot(input.workspace)
  if (!input.pagesDir && !input.workspace) addRoot(input.extraDir)
  if (!roots.length) throw new ScmError('当前没有打开工作区，无法搜索页面。', 'PAGESIM_WORKSPACE_MISSING', 400)

  const rootErrors = []
  const validRoots = []
  for (const root of roots) {
    try {
      const info = await stat(root)
      if (info.isDirectory()) validRoots.push(root)
      else rootErrors.push(`不是文件夹：${root}`)
    } catch {
      rootErrors.push(`目录不存在：${root}`)
    }
  }
  if (!validRoots.length) {
    throw new ScmError(`搜索目录无法访问：${rootErrors.join('；')}`, 'PAGESIM_SEARCH_ROOT_INVALID', 400)
  }

  const stack = validRoots.map(root => ({ dir: root, depth: 0, root }))
  const files = []
  let scannedDirs = 0
  let scanTruncated = false
  let timeUp = false
  const startedAt = Date.now()

  while (stack.length > 0) {
    if (files.length >= MAX_SEARCH_FILES || Date.now() - startedAt > SEARCH_TIME_LIMIT) {
      scanTruncated = true
      break
    }
    const current = stack.pop()
    scannedDirs += 1
    let entries
    try {
      entries = await readdir(current.dir, { withFileTypes: true })
    } catch {
      continue
    }
    entries.sort((left, right) => left.name.localeCompare(right.name, 'zh-CN'))
    for (const entry of entries) {
      const name = entry.name
      if (name.startsWith('.') || name.startsWith('~')) continue
      const abs = join(current.dir, name)
      if (entry.isDirectory()) {
        if (SEARCH_SKIP_DIRS.has(name.toLowerCase())) continue
        if (isBackupDirName(name)) continue
        if (current.depth >= 20) { scanTruncated = true; continue }
        stack.push({ dir: abs, depth: current.depth + 1, root: current.root })
        continue
      }
      if (!entry.isFile() || !PAGE_EXTENSIONS.has(extname(name).toLowerCase())) continue
      files.push({ abs, root: current.root, depth: current.depth })
      if (files.length >= MAX_SEARCH_FILES) { scanTruncated = true; break }
    }
  }

  let readBudget = MAX_SEARCH_READ_BYTES
  const matched = []
  for (const file of files) {
    if (Date.now() - startedAt > SEARCH_TIME_LIMIT + 2000) { scanTruncated = true; break }
    const relRoot = toPosix(relative(file.root, file.abs))
    const fileName = basename(file.abs)
    let html = ''
    try {
      const info = await stat(file.abs)
      if (info.size > 0 && readBudget > 0) {
        const allowance = Math.min(info.size, 256 * 1024, readBudget)
        if (allowance === info.size) {
          html = await readPageSnippet(file.abs)
        } else {
          html = (await readPageSnippet(file.abs)).slice(0, allowance)
        }
        readBudget -= Math.min(readBudget, html.length)
      }
    } catch {
      continue
    }
    const meta = detectPageMeta(html)
    const haystack = `${relRoot} ${fileName} ${meta.title}`.toLowerCase()
    if (tokens.length > 0 && !tokens.every(token => haystack.includes(token))) continue
    const fileNameLower = fileName.toLowerCase()
    const relLower = relRoot.toLowerCase()
    const titleLower = meta.title.toLowerCase()
    let score = 0
    for (const token of tokens) {
      if (fileNameLower === token) score += 60
      else if (fileNameLower.includes(token)) score += 30
      if (titleLower.includes(token)) score += 24
      if (relLower.includes(token)) score += 10
    }
    if (tokens.length === 0) {
      score -= file.depth * 4
      if (/(?:^|\/)(?:frame|fui|miniui|static\/lib)\//i.test(relRoot.toLowerCase())) score -= 80
      if (/(?:^|\/)(?:index|list|main|app)\.html?$/i.test(relLower)) score += 8
    }
    score -= file.depth
    // Real deployable pages live under `META-INF/resources/...` (or webapp /
    // static roots); those are the only ones that can be mapped to a URL
    // prefix and started with one click, so they must rank above loose files.
    if (/\/meta-inf\/resources\//i.test(toPosix(file.abs))) score += 45
    if (meta.actions.length > 0) score += 6
    matched.push({
      absPath: toPosix(file.abs),
      fileName,
      title: meta.title || fileName.replace(/\.html?$/i, ''),
      relativePath: relRoot,
      root: toPosix(file.root),
      depth: file.depth,
      score,
      actions: meta.actions,
      gridId: meta.gridId,
    })
  }

  matched.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score
    const leftKey = `${left.relativePath}`
    const rightKey = `${right.relativePath}`
    return leftKey.localeCompare(rightKey, 'zh-CN')
  })

  const total = matched.length
  const pagesOut = matched.slice(0, limit).map(item => {
    const plan = planPageLocation(item.absPath, existing)
    let size = 0
    let mtimeMs = 0
    try {
      const st = statSync(item.absPath)
      size = st.size
      mtimeMs = st.mtimeMs
    } catch { /* keep zeros */ }
    const basePath = plan.basePath || ''
    const pagesDir = toPosix(plan.pagesDir)
    const relFile = toPosix(relative(resolve(plan.pagesDir), item.absPath)) || item.fileName
    return {
      absPath: item.absPath,
      fileName: item.fileName,
      file: relFile,
      title: item.title,
      relativePath: item.relativePath,
      pagesDir,
      basePath,
      gridId: item.gridId,
      actions: item.actions,
      size,
      mtimeMs,
      reuseMock: plan.reuseMock,
      ready: Boolean(basePath),
    }
  })

  return {
    query,
    roots: validRoots.map(toPosix),
    scannedFiles: files.length,
    scannedDirs,
    total,
    pages: pagesOut,
    truncated: scanTruncated || total > pagesOut.length,
    scanTruncated,
  }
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
      return false
    }
    if (!info.isFile()) return false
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

  function staticRest(pathname) {
    for (const prefix of config.proxyPrefixes) {
      if (!pathname.startsWith(prefix)) continue
      const raw = pathname.slice(prefix.length)
      try {
        return decodeURIComponent(raw)
      } catch {
        return ''
      }
    }
    return ''
  }

  function rootRest(pathname) {
    if (!pathname || pathname[0] !== '/') return ''
    try {
      return decodeURIComponent(pathname.slice(1))
    } catch {
      return ''
    }
  }

  function safeAssetPath(root, rel) {
    if (!root || !rel) return ''
    if (rel.includes('\0')) return ''
    const segments = rel.split('/')
    if (segments.some(segment => !segment || segment === '..')) return ''
    const abs = resolve(root, rel)
    const check = relative(resolve(root), abs)
    if (!check || check.startsWith('..') || isAbsolute(check)) return ''
    return abs
  }

  async function serveLocalAsset(req, res, url) {
    // Prefix-stripped URLs make relative references one level shallower than
    // the physical module folder, so a page's `../../../frame/fui/js/cssboot.js`
    // resolves to `/frame/fui/js/cssboot.js` (server root, no `/qytpframe_cs`).
    // Serve those root-relative framework requests from the same folders.
    const rest = staticRest(url.pathname) || rootRest(url.pathname)
    if (!rest) return false
    const candidates = []
    const push = (root, rel) => {
      if (!root) return
      const abs = safeAssetPath(root, rel)
      if (abs && !candidates.includes(abs)) candidates.push(abs)
    }
    if (config.assetsDir) push(config.assetsDir, rest)
    if (config.frameworkDir) {
      const fwRoot = resolve(config.frameworkDir)
      // Shared framework assets live at the web root (`/qytpframe_cs/frame/...`,
      // `/qytpframe_cs/pages/...`); module pages reference them as
      // `/<module>/frame/fui/...`, so also try the suffix after `frame/fui/`.
      push(fwRoot, rest)
      // Pages/assets referenced without the `pages/` segment
      // (`/qytpframe_cs/css/common_blue.css` → `Html/pages/css/common_blue.css`,
      // `/js/common_util.js` → `Html/pages/js/common_util.js`).
      push(fwRoot, `pages/${rest}`)
      const marker = rest.indexOf('/frame/fui/')
      if (marker >= 0) push(fwRoot, rest.slice(marker + 1))
    }
    // Deeper pages sometimes keep one extra leading directory after the prefix
    // was stripped (`ncmall/pages/js/common_util.js` for `Html/pages/js/...`).
    // Peel leading segments and retry the shared framework/module folders.
    const parts = rest.split('/')
    for (let index = 1; index < parts.length - 1; index += 1) {
      const tail = parts.slice(index).join('/')
      if (!/^(frame|pages|js|css|images)\//.test(tail)) continue
      if (config.frameworkDir) {
        const fwRoot = resolve(config.frameworkDir)
        push(fwRoot, tail)
        push(fwRoot, `pages/${tail}`)
      }
      if (config.assetsDir) push(config.assetsDir, tail)
    }
    for (const abs of candidates) {
      if (!abs) continue
      let info
      try {
        info = await stat(abs)
      } catch {
        continue
      }
      if (!info.isFile()) continue
      try {
        const ext = extname(abs).toLowerCase()
        let buffer = await readFile(abs)
        if ((ext === '.js' || ext === '.css') && buffer.includes('${')) {
          // Static boot/theme files still contain placeholders like `${THEME}`;
          // the Java deployment replaces them at publish time.
          buffer = Buffer.from(substituteBootVars(buffer.toString('utf8')), 'utf8')
        }
        log(`ASSET 200 ${url.pathname} ${buffer.length}`)
        sendBuffer(res, 200, buffer, MIME_TYPES[ext] || 'application/octet-stream', req.method)
      } catch (error) {
        log(`ASSET ERR ${url.pathname} ${error.message}`)
        sendBuffer(res, 500, 'read error', 'text/plain; charset=utf-8', req.method)
      }
      return true
    }
    return false
  }

  async function tryServeFile(req, res, url, abs, tag) {
    let info
    try {
      info = await stat(abs)
    } catch {
      return false
    }
    if (!info.isFile()) return false
    try {
      const ext = extname(abs).toLowerCase()
      let buffer = await readFile(abs)
      if ((ext === '.js' || ext === '.css') && buffer.includes('${')) {
        buffer = Buffer.from(substituteBootVars(buffer.toString('utf8')), 'utf8')
      }
      log(`${tag} 200 ${url.pathname} ${buffer.length}`)
      sendBuffer(res, 200, buffer, MIME_TYPES[ext] || 'application/octet-stream', req.method)
    } catch (error) {
      log(`${tag} ERR ${url.pathname} ${error.message}`)
      sendBuffer(res, 500, 'read error', 'text/plain; charset=utf-8', req.method)
    }
    return true
  }

  /**
   * Epoint route replacement only applies to HTML pages: a page URL without a
   * product prefix walks `productPagePath` and the chain finally lands on the
   * project layer (e.g. `sh`), which is the LAST configured prefix.
   *
   * Static assets (js/css/images) do not go through that route chain. An
   * explicit layer in the URL (`/qytpframe_cs/mall/...`) is served from that
   * layer directly; otherwise assets resolve in the page's own layer and its
   * original base product layer (`sh` -> `mall`), never by picking some middle
   * product module that happens to have a same-named file.
   */
  async function serveRoutedLocal(req, res, url) {
    const rest = staticRest(url.pathname)
    if (!rest) return false
    // `/qytpframe_cs/frame/fui/...` is the shared framework bundle. Some product
    // modules carry stale copies under `<prefix>/frame/fui` (e.g. szcg) that are
    // generated for another deploy and break boot; always serve the canonical
    // `Html/frame/fui` first via the asset handler below.
    if (rest === 'frame' || rest.startsWith('frame/')) return false
    const roots = []
    const addRoot = dirPath => {
      if (!dirPath) return
      const abs = resolve(dirPath)
      if (!roots.includes(abs)) roots.push(abs)
    }
    if (config.assetsDir) addRoot(config.assetsDir)
    for (const dirPath of config.resourcesDirs || []) addRoot(dirPath)
    if (roots.length === 0) return false
    const prefixes = Array.isArray(config.routePrefixes) ? config.routePrefixes : []
    const segments = rest.split('/')
    const first = segments[0]
    const explicitLayer = prefixes.includes(first) ? first : ''
    if (explicitLayer) {
      // Layer name in the URL: JS/assets are fetched from that exact layer.
      for (const root of roots) {
        const abs = safeAssetPath(root, rest)
        if (abs && await tryServeFile(req, res, url, abs, 'ROUTE')) return true
      }
      return false
    }
    const isPage = /\.x?html?$/i.test(rest)
    if (isPage) {
      // HTML route replacement: scan from the last configured prefix (`sh`)
      // towards the first; the final matching layer wins.
      for (let index = prefixes.length - 1; index >= 0; index -= 1) {
        const rel = `${prefixes[index]}/${rest}`
        for (const root of roots) {
          const abs = safeAssetPath(root, rel)
          if (abs && await tryServeFile(req, res, url, abs, 'ROUTE')) return true
        }
      }
      for (const root of roots) {
        const abs = safeAssetPath(root, rest)
        if (abs && await tryServeFile(req, res, url, abs, 'ROUTE')) return true
      }
      return false
    }
    // Static assets: own layer, then its original base product layer.
    const { layers } = resolvePageAssetLayers(config.pagesDir, prefixes)
    const rels = []
    for (const layer of layers) rels.push(`${layer}/${rest}`)
    rels.push(rest)
    for (const rel of rels) {
      for (const root of roots) {
        const abs = safeAssetPath(root, rel)
        if (abs && await tryServeFile(req, res, url, abs, 'ROUTE')) return true
      }
    }
    return false
  }

  async function serveBootScript(req, res, url) {
    if (!config.frameworkDir) return false
    let source
    try {
      source = await readFile(join(resolve(config.frameworkDir), 'frame', 'fui', 'js', 'jsboot.js'), 'utf8')
    } catch {
      return false
    }
    const firstSegment = config.basePath.split('/').filter(Boolean)[0] || 'qytpframe_cs'
    const stub = `window.EpFrameSysParams = Object.assign({ _rootPath: location.origin + ${JSON.stringify(`/${firstSegment}`)}, epoint_local: 'zh_CN', ui_fontsize: 1, grid_allow_unselect: true, ui_grid_pagesize: 20, jquery_version_hide: true, source_to_load_before_miniui: '', source_to_load_after_miniui: '' }, window.EpFrameSysParams || {});\n`
    const buffer = Buffer.from(stub + substituteBootVars(source), 'utf8')
    log(`BOOT 200 ${url.pathname} ${buffer.length}`)
    sendBuffer(res, 200, buffer, 'text/javascript; charset=utf-8', req.method)
    return true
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
      // Deterministic pixel placeholder images referenced by mock rows.
      if ((req.method === 'GET' || req.method === 'HEAD') && /\/__mock\/placeholder\.svg$/.test(pathname)) {
        const seed = url.searchParams.get('seed') || '0'
        const size = Number(url.searchParams.get('size') || 80)
        const body = Buffer.from(renderPixelPlaceholderSvg(seed, size), 'utf8')
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Content-Length': body.length,
          'Cache-Control': 'public, max-age=3600',
        })
        if (req.method === 'HEAD') res.end()
        else res.end(body)
        return
      }
      if ((req.method === 'POST' || req.method === 'GET')
        && /(?:^|\/)rest\/([^/]+)\/([^/]+)$/.test(pathname)
        && !/\/rest\/resource(?:\/|$)/.test(pathname)) {
        const bodyRaw = req.method === 'POST' ? await readRequestBody(req, MAX_ACTION_BODY) : ''
        log(`ACTION ${pathname} | ${bodyRaw.slice(0, 600)}`)
        const data = handleMock(runtime.state, config, url, bodyRaw, log)
        sendJson(res, decorateMockImages(data || wrapOk({})), req.method)
        return
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        if (await serveRoutedLocal(req, res, url)) return
        const local = localPageTarget(config, pathname)
        let pageMissing = false
        if (local) {
          if (await serveLocal(req, res, url, local)) return
          // The URL sits under the page directory but the file is not there.
          // Assets and framework lookups may still resolve it (deeper relative
          // references), so keep going and only 404 if they all miss.
          if (!local.error) pageMissing = true
        }
        if (/\/rest\/resource\/jsboot$/.test(pathname) && await serveBootScript(req, res, url)) return
        if (await serveLocalAsset(req, res, url)) return
        if (pageMissing) {
          log(`PAGE 404 ${url.pathname}`)
          sendBuffer(res, 404, `not found: ${pathname}`, 'text/plain; charset=utf-8', req.method)
          return
        }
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
