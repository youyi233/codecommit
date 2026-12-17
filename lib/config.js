import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { ScmError } from './util.js'
import { createStorageStore, defaultStorageSettings, normalizeStorageSettings, resolveConfigPath } from './config-sync.js'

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
      if (error?.code === 'ENOENT') {
        return { global: { ...DEFAULT_CONFIG }, workspaces: {} }
      }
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
    return { global, workspaces }
  }

  async function writeStore(store, settings) {
    const storage = settings || await readStorage()
    const target = resolveConfigPath(storage, filePath)
    await mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.tmp`
    await writeFile(temporary, `${JSON.stringify(store, null, 2)}\n`, 'utf8')
    await rename(temporary, target)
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
    return {
      configPath: activePath,
      localPath: filePath,
      storagePath,
      defaults: { ...DEFAULT_CONFIG },
      global: store.global,
      workspace: workspace ? store.workspaces[workspace] || {} : {},
      effective: effectiveOf(store, workspace),
      workspaces: store.workspaces,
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
    const storage = settings || await readStorage()
    const global = sanitize(input.global || {})
    const workspaces = {}
    for (const [workspace, value] of Object.entries(input.workspaces || {})) {
      if (!workspace || !value || typeof value !== 'object') continue
      const partial = sanitize(value, { partial: true })
      if (Object.keys(partial).length > 0) workspaces[workspace] = partial
    }
    await writeStore({ global, workspaces }, storage)
    return view(input.workspace, storage)
  }

  async function effective(workspace) {
    return effectiveOf(await readStore(), workspace)
  }

  /** Persist the result of the last git commit/push into the local storage file. */
  async function updateSyncResult(settings, record) {
    const next = normalizeStorageSettings({ ...settings, lastSync: record })
    return writeStorage(next)
  }

  return {
    filePath,
    storagePath,
    view,
    save,
    effective,
    readStore,
    readStorage,
    writeStorage,
    updateSyncResult,
  }
}
