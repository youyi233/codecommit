import { execFile } from 'node:child_process'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'

const MAX_OUTPUT = 24 * 1024 * 1024

export class ScmError extends Error {
  constructor(message, code = 'SCM_ERROR', status = 400, detail = '') {
    super(message)
    this.name = 'ScmError'
    this.code = code
    this.status = status
    this.detail = detail
    // Structured payloads (ahead/behind, upstream, git sentence) travel as
    // `meta` so the panel can offer 变基/合并 without parsing English text.
    this.meta = detail && typeof detail === 'object' && !Array.isArray(detail) ? detail : undefined
  }
}

function decode(buffer) {
  if (!buffer || buffer.length === 0) return ''
  const utf8 = new TextDecoder('utf-8', { fatal: false }).decode(buffer)
  if (!utf8.includes('\uFFFD')) return utf8
  try {
    return new TextDecoder('gb18030', { fatal: false }).decode(buffer)
  } catch {
    return utf8
  }
}

/**
 * A process that never started has no stderr, but "spawn ENAMETOOLONG" tells the
 * user nothing. Map the two failures a git wrapper can actually hit.
 */
function spawnReason(error) {
  if (!error) return ''
  if (error.code === 'ENAMETOOLONG') {
    return '命令参数过长，超出了系统允许的命令行长度上限（一次传入的路径或提交太多）。'
  }
  if (error.code === 'ENOENT') {
    return '找不到可执行文件，请确认 git / svn 已安装并在 PATH 中。'
  }
  return ''
}

export function run(command, args, options = {}) {
  const {
    cwd,
    timeout = 60_000,
    env = {},
    input,
    maxBuffer = MAX_OUTPUT,
  } = options

  return new Promise(resolvePromise => {
    const fail = error => resolvePromise({
      ok: false,
      code: 1,
      timedOut: false,
      stdout: '',
      stderr: spawnReason(error) || error?.message || '',
      error: error || null,
    })
    let child
    try {
      child = execFile(command, args, {
        cwd,
        timeout,
        maxBuffer,
        windowsHide: true,
        shell: false,
        encoding: 'buffer',
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          GCM_INTERACTIVE: 'Never',
          ...env,
        },
      }, (error, stdout, stderr) => {
        const code = typeof error?.code === 'number' ? error.code : (error ? 1 : 0)
        const timedOut = Boolean(error?.killed || error?.signal === 'SIGTERM')
        resolvePromise({
          ok: !error,
          code,
          timedOut,
          stdout: decode(stdout),
          // A spawn failure never reaches the program, so stderr stays empty and
          // the raw message ("spawn ENAMETOOLONG") is all a caller could report.
          stderr: decode(stderr) || spawnReason(error),
          error: error || null,
        })
      })
    } catch (error) {
      // Windows rejects an oversized argv while spawning, and that can surface
      // either as an async error or straight out of execFile - both mean the
      // command never ran, so report it as a normal failed run.
      fail(error)
      return
    }
    if (input !== undefined && child.stdin) {
      child.stdin.end(input)
    }
  })
}

export async function runOk(command, args, options = {}) {
  const result = await run(command, args, options)
  if (!result.ok) {
    const reason = result.timedOut
      ? `命令执行超时（${options.timeout ?? 60_000}ms）`
      : (result.stderr.trim() || result.stdout.trim() || `退出码 ${result.code}`)
    throw new ScmError(reason, 'COMMAND_FAILED', 409, result.stderr || result.stdout)
  }
  return result
}

export function toPosix(value) {
  return String(value).replace(/\\/g, '/')
}

export function isInside(root, target) {
  const rel = relative(resolve(root), resolve(target))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/**
 * The workspace a directory actually belongs to.
 *
 * Workspaces nest: `D:/work` and `D:/work/shop` can both be registered, and a
 * repo under `D:/work/shop/app` belongs to the second one. Returning the first
 * match opened the conversation in a sibling workspace, which is exactly the
 * bug this exists to fix. The longest registered path wins; ties keep the
 * earlier entry so the registry order still means something.
 */
export function deepestWorkspace(workspaces, target) {
  let best = null
  for (const workspace of workspaces || []) {
    if (!workspace?.path || !isInside(workspace.path, target)) continue
    if (best === null || String(workspace.path).length > String(best.path).length) best = workspace
  }
  return best
}

export async function safeRealpath(value) {
  try {
    return await realpath(value)
  } catch {
    return null
  }
}

export async function isDirectory(value) {
  try {
    return (await stat(value)).isDirectory()
  } catch {
    return false
  }
}

export function xmlDecode(value) {
  return String(value)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&amp;/g, '&')
}

export function clampText(value, limit = 120_000) {
  const text = String(value ?? '')
  if (text.length <= limit) return { text, truncated: false }
  return {
    text: `${text.slice(0, Math.max(0, limit - 80))}\n…（内容过长，已截断 ${text.length - limit + 80} 个字符）`,
    truncated: true,
  }
}

export async function mapLimit(items, limit, mapper) {
  const list = Array.from(items)
  const output = new Array(list.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(Math.max(1, limit), list.length) }, async () => {
    while (true) {
      const index = cursor
      cursor += 1
      if (index >= list.length) return
      output[index] = await mapper(list[index], index)
    }
  })
  await Promise.all(workers)
  return output
}

export function normalizeRelativePath(input) {
  const raw = String(input ?? '').trim()
  if (!raw) throw new ScmError('文件路径不能为空。', 'INVALID_PATH')
  if (raw.includes('\0')) throw new ScmError('文件路径包含无效字符。', 'INVALID_PATH')
  const normalized = raw.replace(/\\/g, '/').replace(/^\.\//, '')
  if (normalized === '.' || normalized.endsWith('/')) {
    throw new ScmError('请指定仓库内的具体文件，而不是目录。', 'INVALID_PATH')
  }
  if (normalized.startsWith('/') || /^[a-zA-Z]:\//.test(normalized)) {
    throw new ScmError('文件路径必须是仓库内的相对路径。', 'INVALID_PATH')
  }
  if (normalized.split('/').includes('..')) {
    throw new ScmError('文件路径不能跳出仓库目录。', 'INVALID_PATH')
  }
  return normalized
}

export function isoNow() {
  return new Date().toISOString()
}
