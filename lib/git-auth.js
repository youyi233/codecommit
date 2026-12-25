/**
 * Automatic Git credentials for HTTP(S) remotes.
 *
 * The panel runs git with `GIT_TERMINAL_PROMPT=0` / `GCM_INTERACTIVE=Never` so
 * a background command can never hang waiting for input. That also means a
 * remote which needs a login fails with "could not read Username" even when the
 * machine already holds working credentials for that server (for example under
 * a different protocol, or in `~/.git-credentials` while the active helper is
 * Git Credential Manager).
 *
 * This module looks for those credentials locally, verifies each candidate
 * against the remote with a cheap `git ls-remote --heads`, and returns the
 * Basic authorization header for the first one the server accepts. Everything
 * it does is reported through `onProgress({ key, state, label, detail })` so the
 * UI progress panel can show the whole search.
 *
 * Passwords never leave this module except as the base64 Authorization header
 * handed to git; progress events only carry the username, protocol/host and
 * where the credential came from.
 */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { run } from './util.js'

const DEFAULT_PORTS = { http: '80', https: '443' }
const QUERY_TIMEOUT_MS = 20_000
const PROBE_TIMEOUT_MS = 25_000
const SUCCESS_TTL_MS = 60_000

/** remoteUrl -> { expires, cred } for credentials the server already accepted. */
const successCache = new Map()

export function clearGitAuthCache() {
  successCache.clear()
}

/** Parse an http(s) remote URL; ssh / scp-like / local paths return null. */
export function parseGitRemote(remoteUrl) {
  const raw = String(remoteUrl || '').trim()
  if (!/^https?:\/\//i.test(raw)) return null
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    return null
  }
  const protocol = parsed.protocol.slice(0, -1).toLowerCase()
  if (protocol !== 'http' && protocol !== 'https') return null
  const port = parsed.port && parsed.port !== DEFAULT_PORTS[protocol] ? parsed.port : ''
  const host = port ? `${parsed.hostname}:${port}` : parsed.hostname
  return {
    remote: raw,
    protocol,
    hostname: parsed.hostname,
    port,
    host,
    path: parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '',
    username: decodeURIComponent(parsed.username || ''),
    hasInlinePassword: Boolean(parsed.password),
    origin: `${protocol}://${host}`,
  }
}

/**
 * Credential lookups to try for a remote: the remote's own protocol first,
 * then the same host on the other protocol (http <-> https). A server that
 * answers on both often keeps the working entry under the other scheme, and
 * helpers like Git Credential Manager key credentials by host — the path is
 * carried along so URL-scoped helper configs still match, but does not need a
 * separate path-less retry.
 */
export function credentialCandidates(parsed) {
  if (!parsed) return []
  const other = parsed.protocol === 'https' ? 'http' : 'https'
  const make = protocol => ({ protocol, host: parsed.host, path: parsed.path, username: parsed.username })
  return [make(parsed.protocol), make(other)]
}

/**
 * Parse `~/.git-credentials` (git's `store` helper file). Lines look like
 * `http://user:pass@host` and are percent-encoded the way git wrote them.
 */
export async function readCredentialsFile(filePath) {
  const target = filePath || join(homedir(), '.git-credentials')
  let text = ''
  try {
    text = await readFile(target, 'utf8')
  } catch {
    return []
  }
  const credentials = []
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    let parsed
    try {
      parsed = new URL(line)
    } catch {
      continue
    }
    const protocol = parsed.protocol.slice(0, -1).toLowerCase()
    if (protocol !== 'http' && protocol !== 'https') continue
    if (!parsed.username) continue
    credentials.push({
      protocol,
      host: parsed.host,
      origin: `${protocol}://${parsed.host}`,
      username: decodeURIComponent(parsed.username),
      password: decodeURIComponent(parsed.password || ''),
      source: 'git-credentials-file',
    })
  }
  return credentials
}

/** `git -c http.<origin>/.extraHeader=...` arguments for Basic auth. */
export function buildAuthHeaderArgs(origin, username, password) {
  const token = Buffer.from(`${username || ''}:${password || ''}`, 'utf8').toString('base64')
  return ['-c', `http.${origin}/.extraHeader=Authorization: Basic ${token}`]
}

function sourceLabel(source) {
  return source === 'git-credentials-file' ? '~/.git-credentials' : 'Git 凭据助手'
}

/** Ask git's configured credential helper(s) for one protocol/host candidate. */
async function queryCredentialHelper(candidate) {
  const lines = [
    `protocol=${candidate.protocol}`,
    `host=${candidate.host}`,
    ...(candidate.path ? [`path=${candidate.path}`] : []),
    ...(candidate.username ? [`username=${candidate.username}`] : []),
  ]
  const result = await run('git', ['credential', 'fill'], {
    input: `${lines.join('\n')}\n\n`,
    timeout: QUERY_TIMEOUT_MS,
    // GCM auto-detection otherwise burns ~2s per lookup before falling back.
    env: { GCM_AUTODETECT_TIMEOUT: '500' },
  })
  if (!result.ok) return null
  const fields = {}
  for (const line of result.stdout.split(/\r?\n/)) {
    const index = line.indexOf('=')
    if (index > 0) fields[line.slice(0, index)] = line.slice(index + 1)
  }
  if (!fields.password) return null
  const protocol = fields.protocol || candidate.protocol
  const host = fields.host || candidate.host
  return {
    protocol,
    host,
    origin: `${protocol}://${host}`,
    username: fields.username || candidate.username || '',
    password: fields.password,
    source: 'git-credential',
  }
}

/**
 * Find every locally stored credential that could belong to this remote,
 * from the configured git credential helper(s) and from `~/.git-credentials`.
 * The remote protocol's own entries are listed first; the caller still has to
 * verify them because a stale password is rejected by the server.
 */
export async function collectLocalCredentials(remoteUrl, options = {}) {
  const parsed = parseGitRemote(remoteUrl)
  const events = []
  const emit = event => {
    events.push(event)
    options.onProgress?.(event)
  }
  if (!parsed) return { parsed: null, candidates: [], credentials: [], events }

  const candidates = credentialCandidates(parsed)
  const found = []
  const addFound = cred => {
    if (!cred.password) return
    const key = `${cred.protocol}|${cred.host}|${cred.username}|${cred.password}`
    if (found.some(item => item.key === key)) return
    found.push({ ...cred, key })
  }

  for (const candidate of candidates) {
    const scope = `${candidate.protocol}://${candidate.host}${candidate.path && candidate.path === parsed.path ? candidate.path : ''}`
    const stepKey = `auth-find:${candidate.protocol}:${candidate.host}:${candidate.path}`
    emit({
      key: stepKey,
      state: 'running',
      label: `查找本机 ${candidate.protocol}://${candidate.host} 的 Git 凭据`,
    })
    const cred = await queryCredentialHelper(candidate)
    if (!cred) {
      emit({ key: stepKey, state: 'miss', label: `本机没有 ${candidate.protocol}://${candidate.host} 的 Git 凭据` })
      continue
    }
    addFound(cred)
    const reused = cred.protocol !== parsed.protocol
    emit({
      key: stepKey,
      state: 'done',
      label: `找到本机凭据：${scope}`,
      detail: `${cred.username || '（未记录用户名）'} · ${sourceLabel(cred.source)}${reused ? ' · 协议不同，自动复用' : ''}`,
    })
  }

  // The store-helper file is only read by git when `credential.helper=store`
  // is active; the active helper may be GCM, so look at the file directly too.
  const allowed = new Set(candidates.map(candidate => `${candidate.protocol}://${candidate.host}`))
  const fileCreds = (await readCredentialsFile(options.credentialsFile))
    .filter(cred => allowed.has(`${cred.protocol}://${cred.host}`))
  for (const cred of fileCreds) addFound(cred)
  if (fileCreds.length > 0) {
    const listed = [...new Set(found.filter(cred => cred.source === 'git-credentials-file')
      .map(cred => `${cred.username}（${cred.protocol}://${cred.host}）`))]
    emit({
      key: 'auth-file',
      state: 'done',
      label: `~/.git-credentials 里有 ${listed.length} 条该主机的凭据`,
      detail: listed.join('、'),
    })
  }

  found.sort((left, right) => Number(right.protocol === parsed.protocol) - Number(left.protocol === parsed.protocol))
  return { parsed, candidates, credentials: found, events }
}

/**
 * Verify one credential against the remote with a read-only `ls-remote`.
 * `authError` distinguishes "server said no" (try the next credential) from
 * "network unreachable" (trying more credentials is pointless).
 */
export async function probeRemoteWithCredential(remoteUrl, cred, options = {}) {
  // The header must be scoped to the URL git actually contacts — a credential
  // stored for https://host has to be sent to an http://host remote.
  const target = parseGitRemote(remoteUrl)
  const origin = target?.origin || cred.origin
  const result = await run('git', [
    ...buildAuthHeaderArgs(origin, cred.username, cred.password),
    'ls-remote', '--heads', remoteUrl,
  ], { timeout: options.timeout ?? PROBE_TIMEOUT_MS, env: {} })
  if (result.ok) return { ok: true, authError: false, reason: '' }
  const raw = `${result.stdout}\n${result.stderr}`.trim()
  const authError = /401|403|authentication failed|access denied|invalid username|invalid password|could not read username|terminal prompts disabled|permission denied|not authorized|requires authentication/i.test(raw)
  // git retries the login prompt after a 401 and reports that instead of the
  // HTTP status, so translate "prompts disabled" into what actually happened.
  const reason = authError
    ? (/access denied|authentication failed/i.test(raw)
      ? '远端拒绝认证：Access denied（凭据无效、已过期或无此仓库权限）'
      : '远端拒绝认证（凭据无效、已过期或无此仓库权限）')
    : (raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean).slice(-1)[0] || '未知错误')
  return { ok: false, authError, reason }
}

/**
 * Resolve authorization headers for one or more remote URLs.
 *
 * Returns `{ args, used, rejected, missing, hint }`:
 * - `args`: `git -c ...` flags to place before the network subcommand
 * - `hint`: a one-line explanation to append when the git command then fails
 */
export async function resolveGitNetworkAuth(input = {}) {
  const urls = (Array.isArray(input.urls) ? input.urls : [input.url])
    .map(url => String(url || '').trim())
    .filter(Boolean)
  const args = []
  const used = []
  const rejected = []
  const missing = []
  const seenOrigins = new Set()
  const onProgress = input.onProgress
  // Injectable for tests; production always verifies with `git ls-remote`.
  const probeCredential = typeof input.probe === 'function' ? input.probe : probeRemoteWithCredential

  for (const url of urls) {
    const parsed = parseGitRemote(url)
    if (!parsed || parsed.hasInlinePassword) continue
    if (seenOrigins.has(parsed.origin)) continue
    seenOrigins.add(parsed.origin)

    const cached = successCache.get(url)
    if (cached && cached.expires > Date.now()) {
      // Scope the header to the remote's origin, not the credential's: an
      // https credential reused for an http remote has to be sent to http.
      args.push(...buildAuthHeaderArgs(parsed.origin, cached.cred.username, cached.cred.password))
      used.push(cached.cred)
      onProgress?.({
        key: `auth-ok:${parsed.host}`,
        state: 'done',
        label: `复用已验证的本机凭据：${cached.cred.origin}`,
        detail: `${cached.cred.username || '—'} · ${sourceLabel(cached.cred.source)}`,
      })
      continue
    }

    onProgress?.({ key: `auth:${parsed.host}`, state: 'running', label: `自动查找 ${parsed.host} 的本机 Git 凭据` })
    const collected = await collectLocalCredentials(url, { onProgress })

    if (collected.credentials.length === 0) {
      missing.push(parsed.host)
      onProgress?.({
        key: `auth:${parsed.host}`,
        state: 'warn',
        label: `本机没有 ${parsed.host} 的 Git 凭据`,
        detail: '在本机用 Git 命令行登录一次保存凭据，或写入 ~/.git-credentials',
      })
      continue
    }

    let chosen = null
    let networkStopped = false
    for (const cred of collected.credentials) {
      const label = `${cred.origin}（${sourceLabel(cred.source)}，用户 ${cred.username || '—'}）`
      const verifyKey = `auth-check:${parsed.host}:${cred.origin}:${cred.username}`
      onProgress?.({ key: verifyKey, state: 'running', label: `验证本机凭据：${label}` })
      const probe = await probeCredential(url, cred)
      if (probe.ok) {
        chosen = cred
        onProgress?.({ key: verifyKey, state: 'done', label: `本机凭据可用：${label}` })
        break
      }
      if (!probe.authError) {
        onProgress?.({
          key: verifyKey,
          state: 'warn',
          label: `无法验证本机凭据：${probe.reason || '网络不通'}`,
          detail: label,
        })
        networkStopped = true
        break
      }
      rejected.push({ ...cred, reason: probe.reason })
      onProgress?.({
        key: verifyKey,
        state: 'failed',
        label: `凭据被远端拒绝：${label}`,
        detail: probe.reason,
      })
    }

    if (chosen) {
      successCache.set(url, { expires: Date.now() + SUCCESS_TTL_MS, cred: chosen })
      args.push(...buildAuthHeaderArgs(parsed.origin, chosen.username, chosen.password))
      used.push(chosen)
      onProgress?.({
        key: `auth-ok:${parsed.host}`,
        state: 'done',
        label: `使用本机凭据：${chosen.origin}`,
        detail: `${chosen.username || '—'} · ${sourceLabel(chosen.source)}${chosen.protocol !== parsed.protocol ? ` · 复用 ${chosen.protocol} 凭据` : ''}`,
      })
    } else if (!networkStopped && rejected.length > 0) {
      onProgress?.({
        key: `auth:${parsed.host}`,
        state: 'failed',
        label: `本机凭据都没有通过 ${parsed.host} 的认证`,
        detail: '请更新本机保存的 Git 凭据（系统凭据管理器或 ~/.git-credentials）后重试',
      })
    }
  }

  const parts = []
  if (rejected.length > 0) {
    const list = [...new Set(rejected.map(cred => `${cred.origin} ${cred.username || ''}`.trim()))].join('、')
    parts.push(`本机凭据被远端拒绝（${list}），请更新本机凭据后重试`)
  }
  if (missing.length > 0) {
    parts.push(`本机没有找到 ${[...new Set(missing)].join('、')} 的 Git 凭据，请先在本机用 Git 登录保存一次`)
  }
  return { args, used, rejected, missing, hint: parts.join('；') }
}
