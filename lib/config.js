import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { ScmError } from './util.js'
import { createStorageStore, defaultStorageSettings, normalizeStorageSettings, resolveCommonTablesPath, resolveConfigPath } from './config-sync.js'
import {
  COMMON_TABLES_FILE,
  emptyCommonTablesDocument,
  mergeIncomingTables,
  normalizeCommonTablesDocument,
  normalizeWorkspaceTablesForSave,
  serializeCommonTablesDocument,
  tablesForWorkspace,
} from './common-tables.js'

const MAX_HIDDEN_REPOS = 5_000
const MAX_SKIP_REPOS = 5_000
const MAX_HASHES_PER_REPO = 10_000
const HASH_PATTERN = /^[0-9a-f]{7,40}$/i

export const DEFAULT_CONFIG = Object.freeze({
  mavenCommand: 'mvn',
  mavenGoals: 'install',
  mavenArgs: '',
  mavenSettings: '',
  localRepository: '~/.m2/repository',
  remoteRepository: 'https://repo.maven.apache.org/maven2',
  repositoryId: 'dsh-codecommit',
  mirrorAll: false,
  profiles: '',
  skipTests: false,
  offline: false,
  timeoutSeconds: 1800,
})

const STRING_FIELDS = [
  'mavenCommand',
  'mavenGoals',
  'mavenArgs',
  'mavenSettings',
  'localRepository',
  'remoteRepository',
  'repositoryId',
  'profiles',
]
const BOOLEAN_FIELDS = ['mirrorAll', 'skipTests', 'offline']

function sanitize(input = {}, options = {}) {
  const partial = options.partial === true
  const result = {}
  for (const field of STRING_FIELDS) {
    if (!(field in input)) continue
    const value = input[field]
    if (typeof value !== 'string') throw new ScmError(`${field} 必须是文本。`, 'INVALID_CONFIG')
    result[field] = value.trim()
  }
  for (const field of BOOLEAN_FIELDS) {
    if (!(field in input)) continue
    const value = input[field]
    if (typeof value !== 'boolean') throw new ScmError(`${field} 必须是布尔值。`, 'INVALID_CONFIG')
    result[field] = value
  }
  if ('timeoutSeconds' in input) {
    const value = Number(input.timeoutSeconds)
    if (!Number.isFinite(value) || value < 30 || value > 7200) {
      throw new ScmError('Maven 超时必须是 30 到 7200 秒。', 'INVALID_CONFIG')
    }
    result.timeoutSeconds = Math.round(value)
  }
  if (!partial) {
    const merged = { ...DEFAULT_CONFIG, ...result }
    if (!merged.mavenCommand) throw new ScmError('Maven 命令不能为空。', 'INVALID_CONFIG')
    if (!merged.mavenGoals) throw new ScmError('Maven 目标不能为空。', 'INVALID_CONFIG')
    if (merged.remoteRepository && !/^https?:\/\//i.test(merged.remoteRepository)) {
      throw new ScmError('Maven 仓库地址必须以 http:// 或 https:// 开头。', 'INVALID_CONFIG')
    }
    return merged
  }
  return result
}

function normalizeHiddenRepos(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  const result = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const repo = item.trim()
    if (!repo || seen.has(repo)) continue
    seen.add(repo)
    result.push(repo)
    if (result.length >= MAX_HIDDEN_REPOS) break
  }
  return result
}

function normalizeSkips(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const result = {}
  let repos = 0
  for (const [repo, list] of Object.entries(value)) {
    const key = String(repo || '').trim()
    if (!key || !Array.isArray(list)) continue
    const hashes = []
    const seen = new Set()
    for (const hash of list) {
      if (typeof hash !== 'string' || !HASH_PATTERN.test(hash)) continue
      const normalized = hash.toLowerCase()
      if (seen.has(normalized)) continue
      seen.add(normalized)
      hashes.push(normalized)
      if (hashes.length >= MAX_HASHES_PER_REPO) break
    }
    if (hashes.length === 0) continue
    result[key] = hashes
    repos += 1
    if (repos >= MAX_SKIP_REPOS) break
  }
  return result
}

function emptyStore() {
  return { global: { ...DEFAULT_CONFIG }, workspaces: {}, hiddenRepos: [], skips: {} }
}

export function createConfigStore(options = {}) {
  const filePath = options.filePath
    || process.env.DSH_CODECOMMIT_CONFIG
    || join(homedir(), '.dsh-codecommit', 'config.json')
  // Local-machine storage settings (local file vs git repo). Kept beside the
  // local config file so tests passing a temp configPath stay isolated.
  const storagePath = options.storagePath
    || process.env.DSH_CODECOMMIT_STORAGE
    || join(dirname(filePath), 'storage.json')
  const storageStore = createStorageStore({ filePath: storagePath })
  const databasesPath = options.databasesPath
    || process.env.DSH_CODECOMMIT_DATABASES
    || join(dirname(filePath), 'databases.json')
  // Config rows, hidden repository paths and "no need to cherry-pick" marks
  // share one JSON document: switching local <-> Git moves all of them
  // together, and a 30s debounced sync commits them in a single commit.
  let queue = Promise.resolve()

  function exclusive(task) {
    const run = queue.then(task, task)
    queue = run.then(() => undefined, () => undefined)
    return run
  }

  async function readStorage() {
    return storageStore.read()
  }

  async function writeStorage(input) {
    return storageStore.write(input)
  }

  async function readStore(settings) {
    const storage = settings || await readStorage()
    const target = resolveConfigPath(storage, filePath)
    let raw
    try {
      raw = await readFile(target, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return emptyStore()
      throw new ScmError(`无法读取插件配置：${error.message}`, 'CONFIG_READ_FAILED', 500)
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new ScmError('插件配置文件不是有效的 JSON。', 'CONFIG_INVALID_JSON', 500)
    }
    const global = sanitize(parsed?.global || {})
    const workspaces = {}
    for (const [workspace, value] of Object.entries(parsed?.workspaces || {})) {
      if (!value || typeof value !== 'object') continue
      workspaces[workspace] = sanitize(value, { partial: true })
    }
    return {
      global,
      workspaces,
      hiddenRepos: normalizeHiddenRepos(parsed?.hiddenRepos),
      skips: normalizeSkips(parsed?.skips),
    }
  }

  async function writeStore(store, settings) {
    const storage = settings || await readStorage()
    const target = resolveConfigPath(storage, filePath)
    await mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.tmp`
    const document = {
      global: store.global,
      workspaces: store.workspaces,
      hiddenRepos: normalizeHiddenRepos(store.hiddenRepos),
      skips: normalizeSkips(store.skips),
    }
    await writeFile(temporary, `${JSON.stringify(document, null, 2)}\n`, 'utf8')
    await rename(temporary, target)
  }

  function activeStorageSettings(storage) {
    return storage || defaultStorageSettings()
  }

  function commonTablesPath(storage) {
    return resolveCommonTablesPath(activeStorageSettings(storage), filePath)
  }

  async function readCommonTablesDocument(storage) {
    const target = commonTablesPath(storage)
    let raw
    try {
      raw = await readFile(target, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return emptyCommonTablesDocument()
      throw new ScmError(`无法读取常用表文件：${error.message}`, 'COMMON_TABLES_READ_FAILED', 500)
    }
    if (!raw.trim()) return emptyCommonTablesDocument()
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new ScmError(`常用表文件不是有效的 JSON：${target}`, 'COMMON_TABLES_INVALID_JSON', 500)
    }
    return normalizeCommonTablesDocument(parsed)
  }

  async function writeCommonTablesDocument(doc, storage) {
    const target = commonTablesPath(storage)
    await mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.tmp`
    await writeFile(temporary, serializeCommonTablesDocument(doc), 'utf8')
    await rename(temporary, target)
  }

  async function readCommonTables(workspace, storage) {
    const doc = await readCommonTablesDocument(storage)
    const key = String(workspace || '').trim()
    return {
      path: commonTablesPath(storage),
      updatedAt: doc.updatedAt,
      tables: key ? tablesForWorkspace(doc, key) : [],
      workspaces: Object.fromEntries(Object.entries(doc.workspaces).map(([name, value]) => [name, value.tables.length])),
    }
  }

  /** Replace one workspace's whole table list (manual add/edit/delete). */
  async function saveCommonTables(workspace, tables, storage) {
    const key = String(workspace || '').trim()
    if (!key) throw new ScmError('缺少工作区路径。', 'INVALID_WORKSPACE', 400)
    return exclusive(async () => {
      const active = storage || await readStorage()
      const doc = await readCommonTablesDocument(active)
      const normalized = normalizeWorkspaceTablesForSave(tables)
      if (normalized.length === 0) delete doc.workspaces[key]
      else doc.workspaces[key] = { tables: normalized }
      doc.updatedAt = new Date().toISOString()
      await writeCommonTablesDocument(doc, active)
      return {
        path: commonTablesPath(active),
        updatedAt: doc.updatedAt,
        tables: normalized,
        workspaces: Object.fromEntries(Object.entries(doc.workspaces).map(([name, value]) => [name, value.tables.length])),
      }
    })
  }

  /**
   * Merge freshly fetched/scanned tables into a workspace.
   * Database wins over code for the same table name; code never overwrites a
   * database-sourced entry.
   */
  async function mergeCommonTables(workspace, incoming, source, storage) {
    const key = String(workspace || '').trim()
    if (!key) throw new ScmError('缺少工作区路径。', 'INVALID_WORKSPACE', 400)
    return exclusive(async () => {
      const active = storage || await readStorage()
      const doc = await readCommonTablesDocument(active)
      const existing = tablesForWorkspace(doc, key)
      const merged = mergeIncomingTables(existing, incoming, source)
      const normalized = normalizeWorkspaceTablesForSave(merged.tables)
      if (normalized.length === 0) delete doc.workspaces[key]
      else doc.workspaces[key] = { tables: normalized }
      doc.updatedAt = new Date().toISOString()
      await writeCommonTablesDocument(doc, active)
      return {
        path: commonTablesPath(active),
        updatedAt: doc.updatedAt,
        tables: normalized,
        summary: merged.summary,
        workspaces: Object.fromEntries(Object.entries(doc.workspaces).map(([name, value]) => [name, value.tables.length])),
      }
    })
  }

  function syncFiles(storage) {
    const active = activeStorageSettings(storage)
    return {
      synced: [
        {
          key: 'config',
          label: '插件配置（Maven、隐藏仓库、无需优选标记）',
          path: resolveConfigPath(active, filePath),
          fileName: active.git?.fileName || 'config.json',
          editable: false,
        },
        {
          key: 'commonTables',
          label: '常用表（按项目维护的表结构与业务说明）',
          path: commonTablesPath(active),
          fileName: active.git?.commonTablesFile || COMMON_TABLES_FILE,
          editable: false,
        },
      ],
      localOnly: [
        { key: 'storage', label: '同步设置（本机）', path: storagePath },
        { key: 'databases', label: '数据库连接（含密码，本机）', path: databasesPath },
      ],
    }
  }

  function effectiveOf(store, workspace) {
    return {
      ...DEFAULT_CONFIG,
      ...store.global,
      ...(workspace ? store.workspaces[workspace] || {} : {}),
    }
  }

  async function view(workspace, settings) {
    const storage = settings || await readStorage()
    const store = await readStore(storage)
    const activePath = resolveConfigPath(storage, filePath)
    const tablesPath = commonTablesPath(storage)
    return {
      configPath: activePath,
      localPath: filePath,
      storagePath,
      databasesPath,
      commonTablesPath: tablesPath,
      commonTablesFile: storage.git?.commonTablesFile || COMMON_TABLES_FILE,
      syncFiles: syncFiles(storage),
      defaults: { ...DEFAULT_CONFIG },
      global: store.global,
      workspace: workspace ? store.workspaces[workspace] || {} : {},
      effective: effectiveOf(store, workspace),
      workspaces: store.workspaces,
      hiddenRepos: store.hiddenRepos,
      storage: {
        settings: storage,
        defaults: defaultStorageSettings(),
        localPath: filePath,
        activePath,
        storagePath,
      },
    }
  }

  async function save(input = {}, settings) {
    return exclusive(async () => {
      const storage = settings || await readStorage()
      const global = sanitize(input.global || {})
      const workspaces = {}
      for (const [workspace, value] of Object.entries(input.workspaces || {})) {
        if (!workspace || !value || typeof value !== 'object') continue
        const partial = sanitize(value, { partial: true })
        if (Object.keys(partial).length > 0) workspaces[workspace] = partial
      }
      // Keep the preference fields when only Maven settings are saved.
      const current = await readStore(storage)
      await writeStore({
        global,
        workspaces,
        hiddenRepos: current.hiddenRepos,
        skips: current.skips,
      }, storage)
      return view(input.workspace, storage)
    })
  }

  async function effective(workspace) {
    return effectiveOf(await readStore(), workspace)
  }

  async function hiddenRepos(settings) {
    const store = await readStore(settings)
    return store.hiddenRepos
  }

  /** Hide/unhide one repo path; toggles when `hidden` is omitted. */
  async function setHiddenRepo(repo, hidden, settings) {
    const target = String(repo || '').trim()
    if (!target || target.length > 1000) {
      throw new ScmError('仓库路径无效。', 'INVALID_REPO', 400)
    }
    return exclusive(async () => {
      const storage = settings || await readStorage()
      const store = await readStore(storage)
      const set = new Set(store.hiddenRepos)
      const next = typeof hidden === 'boolean' ? hidden : !set.has(target)
      if (next) set.add(target)
      else set.delete(target)
      store.hiddenRepos = [...set]
      await writeStore(store, storage)
      return { hidden: next, hiddenRepos: store.hiddenRepos }
    })
  }

  async function skipsFor(repo, settings) {
    const store = await readStore(settings)
    return new Set(store.skips[String(repo || '')] || [])
  }

  /** Flip a "no need to cherry-pick" mark, or force it with `skipped`. */
  async function toggleSkip(repo, hash, skipped, settings) {
    const target = String(repo || '').trim()
    const value = String(hash || '').trim().toLowerCase()
    if (!target) throw new ScmError('仓库路径无效。', 'INVALID_REPO', 400)
    if (!HASH_PATTERN.test(value)) throw new ScmError('提交哈希无效。', 'INVALID_HASH', 400)
    return exclusive(async () => {
      const storage = settings || await readStorage()
      const store = await readStore(storage)
      const hashes = new Set(store.skips[target] || [])
      const next = typeof skipped === 'boolean' ? skipped : !hashes.has(value)
      if (next) hashes.add(value)
      else hashes.delete(value)
      if (hashes.size > 0) store.skips[target] = [...hashes]
      else delete store.skips[target]
      await writeStore(store, storage)
      return next
    })
  }

  /**
   * Import the old per-machine skips.json once, so marks made before the
   * document was merged into config.json are not silently dropped.
   */
  async function importSkips(legacy) {
    const entries = Object.entries(legacy && typeof legacy === 'object' ? legacy : {})
    if (entries.length === 0) return false
    return exclusive(async () => {
      const storage = await readStorage()
      const store = await readStore(storage)
      let changed = false
      for (const [repo, list] of entries) {
        const target = String(repo || '').trim()
        if (!target || !Array.isArray(list)) continue
        const merged = new Set(store.skips[target] || [])
        for (const hash of list) {
          if (typeof hash === 'string' && HASH_PATTERN.test(hash)) merged.add(hash.toLowerCase())
        }
        if (merged.size > 0) {
          store.skips[target] = [...merged]
          changed = true
        }
      }
      if (changed) await writeStore(store, storage)
      return changed
    })
  }

  /** Persist the result of the last git commit/push into the local storage file. */
  async function updateSyncResult(settings, record) {
    const next = normalizeStorageSettings({ ...settings, lastSync: record })
    return writeStorage(next)
  }

  return {
    filePath,
    storagePath,
    databasesPath,
    view,
    save,
    effective,
    readStore,
    readStorage,
    writeStorage,
    updateSyncResult,
    commonTablesPath,
    readCommonTables,
    saveCommonTables,
    mergeCommonTables,
    hiddenRepos,
    setHiddenRepo,
    skipsFor,
    toggleSkip,
    importSkips,
  }
}
