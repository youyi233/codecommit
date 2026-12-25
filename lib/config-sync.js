import { execFile } from 'node:child_process'
import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { ScmError } from './util.js'
import { resolveGitNetworkAuth } from './git-auth.js'

// push goes over the network and can take much longer than a local git call.
const GIT_TIMEOUT = 120000
const MAX_REMOTE = 500
const MAX_BRANCH = 120
const MAX_AUTHOR = 100
const MAX_EMAIL = 200
const MAX_MESSAGE = 200
export const STORAGE_MODES = ['local', 'git']
export const DEFAULT_STORAGE_REPO_DIR = join(homedir(), '.dsh-codecommit', 'repo')
export const DEFAULT_STORAGE_FILE_NAME = 'config.json'
export const DEFAULT_COMMON_TABLES_FILE_NAME = 'common-tables.json'

export function defaultStorageSettings() {
  return {
    mode: 'local',
    git: {
      remote: '',
      dir: DEFAULT_STORAGE_REPO_DIR,
      branch: 'main',
      fileName: DEFAULT_STORAGE_FILE_NAME,
      commonTablesFile: DEFAULT_COMMON_TABLES_FILE_NAME,
      authorName: 'DSH CodeCommit',
      authorEmail: 'codecommit@localhost',
      autoPush: true,
      message: 'chore: update codecommit config',
    },
    lastSync: null,
  }
}

function text(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

function expandHome(value) {
  const path = String(value || '').trim()
  if (!path) return ''
  if (path === '~') return homedir()
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2))
  return path
}

function asDir(value) {
  const dir = expandHome(value)
  if (!dir) return DEFAULT_STORAGE_REPO_DIR
  if (!isAbsolute(dir)) {
    throw new ScmError('配置仓库目录必须是绝对路径，例如 D:\\codecommit-config 或 /home/me/codecommit-config。', 'INVALID_DIR', 400)
  }
  return dir
}

function asFileName(value) {
  const name = text(value, 120) || DEFAULT_STORAGE_FILE_NAME
  if (/[\\/:*?"<>|]/.test(name) || name === '.' || name === '..' || !/\.json$/i.test(name)) {
    throw new ScmError('配置文件名必须是仓库根目录下的 .json 文件，例如 config.json。', 'INVALID_FILE_NAME', 400)
  }
  return name
}

function asBranch(value) {
  const branch = text(value, MAX_BRANCH) || 'main'
  if (!/^[A-Za-z0-9._/-]+$/.test(branch) || branch.startsWith('-') || branch.startsWith('/') || branch.endsWith('/')) {
    throw new ScmError('分支名只能包含字母、数字、点、下划线、斜杠和短横线。', 'INVALID_BRANCH', 400)
  }
  return branch
}

/** Normalize storage settings; malformed values are rejected instead of silently stored. */
export function normalizeStorageSettings(input = {}) {
  const settings = defaultStorageSettings()
  const raw = input && typeof input === 'object' ? input : {}
  if (STORAGE_MODES.includes(raw.mode)) settings.mode = raw.mode

  const git = raw.git && typeof raw.git === 'object' ? raw.git : {}
  settings.git.remote = text(git.remote, MAX_REMOTE)
  settings.git.dir = asDir(git.dir)
  settings.git.branch = asBranch(git.branch)
  settings.git.fileName = asFileName(git.fileName)
  settings.git.commonTablesFile = asFileName(git.commonTablesFile || DEFAULT_COMMON_TABLES_FILE_NAME)
  if (settings.git.commonTablesFile.toLowerCase() === settings.git.fileName.toLowerCase()) {
    throw new ScmError('常用表文件名不能和插件配置文件名相同，否则会互相覆盖。', 'INVALID_FILE_NAME', 400)
  }
  settings.git.authorName = text(git.authorName, MAX_AUTHOR) || 'DSH CodeCommit'
  settings.git.authorEmail = text(git.authorEmail, MAX_EMAIL) || 'codecommit@localhost'
  settings.git.autoPush = git.autoPush !== false
  settings.git.message = text(git.message, MAX_MESSAGE) || 'chore: update codecommit config'

  if (raw.lastSync && typeof raw.lastSync === 'object') {
    settings.lastSync = {
      at: typeof raw.lastSync.at === 'string' ? raw.lastSync.at : '',
      ok: raw.lastSync.ok === true,
      changed: raw.lastSync.changed === true,
      pushed: raw.lastSync.pushed === true,
      commit: typeof raw.lastSync.commit === 'string' ? raw.lastSync.commit : '',
      branch: typeof raw.lastSync.branch === 'string' ? raw.lastSync.branch : '',
      message: typeof raw.lastSync.message === 'string' ? raw.lastSync.message.slice(0, 500) : '',
    }
  }
  return settings
}

/** Where the shared config JSON lives for the selected storage mode. */
export function resolveConfigPath(settings, localPath) {
  if (settings?.mode === 'git') {
    return join(expandHome(settings.git.dir), settings.git.fileName)
  }
  return localPath
}

/**
 * Separate common-tables document so table edits and config edits never fight
 * over the same file in the shared repo (and never overwrite each other).
 */
export function resolveCommonTablesPath(settings, localConfigPath) {
  if (settings?.mode === 'git') {
    return join(expandHome(settings.git.dir), settings.git.commonTablesFile || DEFAULT_COMMON_TABLES_FILE_NAME)
  }
  return join(dirname(localConfigPath), settings?.git?.commonTablesFile || DEFAULT_COMMON_TABLES_FILE_NAME)
}

export function createStorageStore(options = {}) {
  const filePath = options.filePath
    || process.env.DSH_CODECOMMIT_STORAGE
    || join(homedir(), '.dsh-codecommit', 'storage.json')
  let cache = null
  let queue = Promise.resolve()

  async function readFromDisk() {
    let raw
    try {
      raw = await readFile(filePath, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return defaultStorageSettings()
      throw new ScmError(`无法读取配置同步设置：${error.message}`, 'STORAGE_READ_FAILED', 500)
    }
    if (!raw.trim()) return defaultStorageSettings()
    try {
      return normalizeStorageSettings(JSON.parse(raw))
    } catch {
      return defaultStorageSettings()
    }
  }

  async function read() {
    if (!cache) cache = await readFromDisk()
    return cache
  }

  async function write(next) {
    const settings = normalizeStorageSettings(next)
    const task = queue.then(async () => {
      await mkdir(dirname(filePath), { recursive: true })
      const temp = `${filePath}.${process.pid}.tmp`
      await writeFile(temp, `${JSON.stringify(settings, null, 2)}\n`, 'utf8')
      await rename(temp, filePath)
      cache = settings
      return settings
    })
    queue = task.then(() => undefined, () => undefined)
    return task
  }

  return {
    filePath,
    read,
    write,
    async reload() {
      cache = null
      return read()
    },
  }
}

// ---------------------------------------------------------------------------
// Git operations (system git; credentials come from the machine's git config)
// ---------------------------------------------------------------------------

const NETWORK_GIT_COMMANDS = new Set(['ls-remote', 'clone', 'push', 'fetch', 'pull'])

function execGit(args, cwd) {
  return new Promise((resolve, reject) => {
    execFile('git', args, {
      cwd,
      timeout: GIT_TIMEOUT,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr || stdout || error.message || '').trim()
        reject(new ScmError(detail || 'git 命令执行失败。', 'GIT_FAILED', 502))
        return
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') })
    })
  })
}

/**
 * Network commands get the same automatic local-credential lookup as branch
 * sync: try the remote protocol first, then other credentials stored for the
 * same host (including ~/.git-credentials), keeping whichever the server
 * accepts. Local read-only commands skip all of that.
 */
async function run(args, cwd) {
  let finalArgs = args
  const command = args.find(arg => !arg.startsWith('-'))
  if (command && NETWORK_GIT_COMMANDS.has(command)) {
    try {
      const urls = args.filter(arg => /^https?:\/\//i.test(arg))
      if (urls.length === 0 && cwd) {
        const origin = await execGit(['remote', 'get-url', 'origin'], cwd).catch(() => null)
        if (origin?.stdout?.trim()) urls.push(origin.stdout.trim())
      }
      if (urls.length > 0) {
        const auth = await resolveGitNetworkAuth({ urls })
        if (auth.args.length > 0) finalArgs = [...auth.args, ...args]
      }
    } catch {
      // Best-effort: a lookup failure must never block the git command itself.
    }
  }
  return execGit(finalArgs, cwd)
}

async function pathExists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

async function isRepo(dir) {
  return pathExists(join(dir, '.git'))
}

async function isEmptyDir(dir) {
  try {
    const entries = await readdir(dir)
    return entries.length === 0
  } catch (error) {
    if (error?.code === 'ENOENT') return true
    throw error
  }
}

async function currentBranch(dir) {
  const { stdout } = await run(['rev-parse', '--abbrev-ref', 'HEAD'], dir)
  return stdout.trim()
}

async function hasCommit(dir) {
  try {
    await run(['rev-parse', '--verify', 'HEAD'], dir)
    return true
  } catch {
    return false
  }
}

async function branchExists(dir, branch) {
  try {
    await run(['rev-parse', '--verify', `refs/heads/${branch}`], dir)
    return true
  } catch {
    return false
  }
}

async function remoteHasHeads(remote) {
  const { stdout } = await run(['ls-remote', '--heads', remote])
  return stdout.trim().length > 0
}

async function ensureRemote(dir, remote) {
  if (!remote) return
  const { stdout } = await run(['remote'], dir)
  const names = stdout.split('\n').map(item => item.trim()).filter(Boolean)
  if (names.includes('origin')) {
    const { stdout: current } = await run(['remote', 'get-url', 'origin'], dir)
    if (current.trim() !== remote) await run(['remote', 'set-url', 'origin', remote], dir)
    return
  }
  await run(['remote', 'add', 'origin', remote], dir)
}

/**
 * Ensure the configured directory is a usable git repo: clone when the remote
 * has commits, otherwise init. Existing repos keep their current branch.
 */
export async function ensureRepo(settings) {
  const { dir, branch, remote } = settings.git
  await mkdir(dir, { recursive: true })

  let created = ''
  if (!(await isRepo(dir))) {
    if (!(await isEmptyDir(dir))) {
      throw new ScmError(
        `目录 ${dir} 里已有文件但不是 git 仓库。请换一个空目录，或先把这个目录变成仓库。`,
        'DIR_NOT_EMPTY',
        409,
      )
    }
    let hasHeads = false
    if (remote) {
      try {
        hasHeads = await remoteHasHeads(remote)
      } catch (error) {
        throw new ScmError(`无法访问远端仓库：${error.message}`, 'REMOTE_UNREACHABLE', 502)
      }
    }
    if (hasHeads) {
      await run(['clone', remote, dir])
      created = 'clone'
    } else {
      await run(['init'], dir)
      created = 'init'
    }
  }

  await ensureRemote(dir, remote)

  let actual = 'HEAD'
  if (!(await hasCommit(dir))) {
    await run(['symbolic-ref', 'HEAD', `refs/heads/${branch}`], dir)
    actual = branch
  } else {
    actual = await currentBranch(dir)
    if (created === 'clone' && actual !== branch && actual !== 'HEAD') {
      if (await branchExists(dir, branch)) await run(['checkout', branch], dir)
      else await run(['checkout', '-b', branch], dir)
      actual = branch
    }
  }

  return { dir, branch: actual, created }
}

/** Stage and commit everything in the config repo, then push when enabled. */
export async function syncRepo(settings, message) {
  const repo = await ensureRepo(settings)
  const { dir, branch } = repo
  const git = settings.git

  await run(['add', '-A'], dir)
  const { stdout: status } = await run(['status', '--porcelain'], dir)
  if (!status.trim()) {
    return { ok: true, changed: false, pushed: false, commit: '', branch, message: '配置没有变化，跳过提交' }
  }

  await run([
    '-c', `user.name=${git.authorName}`,
    '-c', `user.email=${git.authorEmail}`,
    'commit', '-m', message || git.message,
  ], dir)

  const { stdout: sha } = await run(['rev-parse', '--short', 'HEAD'], dir)
  const commit = sha.trim()

  if (!git.autoPush) {
    return { ok: true, changed: true, pushed: false, commit, branch, message: '已提交到本地仓库（自动推送已关闭）' }
  }
  if (!git.remote) {
    return { ok: true, changed: true, pushed: false, commit, branch, message: '已提交到本地仓库（未配置远端地址，跳过推送）' }
  }

  await run(['push', '-u', 'origin', branch], dir)
  return { ok: true, changed: true, pushed: true, commit, branch, message: '已提交并推送' }
}

/** Read-only check: git available, dir usable, remote reachable. Creates nothing. */
export async function testConnection(settings) {
  const { dir, remote, branch } = settings.git
  let version = ''
  try {
    const { stdout } = await run(['--version'])
    version = stdout.trim()
  } catch (error) {
    return { ok: false, gitVersion: '', dir, branch, isRepo: false, remoteOk: null, message: `git 不可用：${error.message}` }
  }
  const result = {
    ok: true,
    gitVersion: version,
    dir,
    branch,
    isRepo: await isRepo(dir),
    remoteOk: null,
    message: '',
  }
  if (remote) {
    try {
      const heads = await run(['ls-remote', '--heads', remote])
      result.remoteOk = true
      const count = heads.stdout.split('\n').filter(Boolean).length
      result.message = count > 0 ? `远端可访问，有 ${count} 个分支` : '远端可访问，还是空仓库'
    } catch (error) {
      result.ok = false
      result.remoteOk = false
      result.message = `远端不可访问：${error.message}`
    }
  } else {
    result.message = '未配置远端地址，只会创建本地仓库'
  }
  return result
}
