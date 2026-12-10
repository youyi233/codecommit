import { ScmError, clampText, run } from './util.js'

const FIELD = '\x1f'
const RECORD = '\x1e'
const MAX_DIFF = 350_000

function gitArgs(args) {
  return ['-c', 'core.quotepath=false', '-c', 'color.ui=false', ...args]
}

async function git(repo, args, options = {}) {
  return run('git', gitArgs(['-C', repo, ...args]), {
    cwd: repo,
    timeout: options.timeout ?? 60_000,
    maxBuffer: 8 * 1024 * 1024,
  })
}

function validateHash(hash) {
  if (!/^[0-9a-f]{4,64}$/i.test(String(hash || ''))) {
    throw new ScmError('提交哈希无效。', 'INVALID_COMMIT')
  }
  return String(hash)
}

function validateBranch(branch) {
  const value = String(branch || '').trim()
  if (!value) return ''
  if (value.startsWith('-') || /[\s~^:?*[\\]/.test(value) || value.includes('..')) {
    throw new ScmError('分支名包含无效字符。', 'INVALID_BRANCH')
  }
  return value
}

function parseGitLog(output) {
  return output.split(RECORD)
    .map(record => record.trim())
    .filter(Boolean)
    .map(record => {
      const [hash, shortHash, author, email, date, parents, refs, subject, body] = record.split(FIELD)
      return {
        hash,
        shortHash,
        author,
        email,
        date,
        parents: parents ? parents.split(' ').filter(Boolean) : [],
        refs: refs ? refs.split(',').map(item => item.trim()).filter(Boolean) : [],
        subject,
        body: body || '',
      }
    })
}

const LOG_FORMAT = ['%H', '%h', '%an', '%ae', '%aI', '%P', '%D', '%s', '%b'].join('%x1f') + '%x1e'

export async function gitHistory(repo, options = {}) {
  const limit = Math.min(Math.max(Number(options.limit) || 50, 1), 200)
  const branch = validateBranch(options.branch)
  const args = ['log', `-n${limit}`, '--date=iso-strict', `--pretty=format:${LOG_FORMAT}`]
  if (branch) args.push(branch)
  args.push('--')
  const result = await git(repo, args)
  if (!result.ok) {
    if (result.stderr.includes('does not have any commits')) return { branch, commits: [] }
    throw new ScmError(result.stderr.trim() || '无法读取 Git 提交记录。', 'GIT_HISTORY_FAILED', 409)
  }
  const current = await git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])
  return {
    branch: branch || (current.ok ? current.stdout.trim() : ''),
    commits: parseGitLog(result.stdout),
  }
}

function parseNameStatus(output) {
  const files = []
  for (const line of output.split('\n')) {
    if (!line.trim()) continue
    const parts = line.split('\t')
    const rawStatus = parts[0].trim()
    const status = rawStatus[0]
    const path = parts.length > 2 ? `${parts[1]} → ${parts[2]}` : parts[1]
    if (!path) continue
    files.push({ status, path })
  }
  return files
}

export async function gitCommitDetail(repo, hash) {
  const commitHash = validateHash(hash)
  const header = await git(repo, ['show', '-s', '--date=iso-strict', `--pretty=format:${LOG_FORMAT}`, commitHash])
  if (!header.ok) {
    throw new ScmError(header.stderr.trim() || '找不到这个提交。', 'COMMIT_NOT_FOUND', 404)
  }
  const parsed = parseGitLog(header.stdout)[0]
  if (!parsed) throw new ScmError('找不到这个提交。', 'COMMIT_NOT_FOUND', 404)
  const [names, patch] = await Promise.all([
    git(repo, ['show', '--name-status', '--format=', '--no-renames', commitHash]),
    git(repo, ['show', '--patch', '--format=', '--no-color', commitHash]),
  ])
  return {
    commit: parsed,
    files: names.ok ? parseNameStatus(names.stdout) : [],
    diff: patch.ok ? clampText(patch.stdout, MAX_DIFF).text : '',
  }
}

function decodeXml(value) {
  return String(value)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

function parseSvnLog(xml) {
  const entries = []
  const entryRe = /<logentry\b([^>]*)>([\s\S]*?)<\/logentry>/g
  let match
  while ((match = entryRe.exec(xml))) {
    const revision = /\brevision="([^"]*)"/.exec(match[1])?.[1] || ''
    const body = match[2]
    const read = tag => {
      const found = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`).exec(body)
      return found ? decodeXml(found[1]) : ''
    }
    const paths = []
    const pathRe = /<path\b[^>]*action="([^"]*)"[^>]*>([\s\S]*?)<\/path>/g
    let pathMatch
    while ((pathMatch = pathRe.exec(body))) {
      paths.push({ action: pathMatch[1], path: decodeXml(pathMatch[2]) })
    }
    entries.push({
      hash: revision,
      shortHash: revision,
      revision,
      author: read('author'),
      email: '',
      date: read('date'),
      subject: read('msg').split('\n')[0] || `r${revision}`,
      body: read('msg'),
      paths,
      refs: [],
      parents: [],
    })
  }
  return entries
}

async function svn(repo, args, options = {}) {
  return run('svn', args, { cwd: repo, timeout: options.timeout ?? 60_000, maxBuffer: 8 * 1024 * 1024 })
}

export async function svnHistory(repo, options = {}) {
  const limit = Math.min(Math.max(Number(options.limit) || 50, 1), 200)
  const result = await svn(repo, ['log', '--xml', '-l', String(limit), '--non-interactive', '--no-auth-cache'])
  if (!result.ok) {
    throw new ScmError(result.stderr.trim() || '无法读取 SVN 提交记录。', 'SVN_HISTORY_FAILED', 409)
  }
  return { branch: '', commits: parseSvnLog(result.stdout) }
}

export async function svnCommitDetail(repo, revision) {
  const value = String(revision || '').trim()
  if (!/^\d+$/.test(value)) throw new ScmError('SVN 版本号无效。', 'INVALID_REVISION')
  const [log, diff] = await Promise.all([
    svn(repo, ['log', '--xml', '-r', value, '-v', '--non-interactive', '--no-auth-cache']),
    svn(repo, ['diff', '-c', value, '--non-interactive', '--no-auth-cache']),
  ])
  if (!log.ok) throw new ScmError(log.stderr.trim() || '找不到这个 SVN 版本。', 'COMMIT_NOT_FOUND', 404)
  const entry = parseSvnLog(log.stdout)[0]
  if (!entry) throw new ScmError('找不到这个 SVN 版本。', 'COMMIT_NOT_FOUND', 404)
  return {
    commit: entry,
    files: entry.paths.map(item => ({ status: item.action?.[0] || 'M', path: item.path })),
    diff: diff.ok ? clampText(diff.stdout, MAX_DIFF).text : '',
  }
}

export async function gitBranchCompare(repo, targetBranch) {
  const target = validateBranch(targetBranch)
  if (!target) throw new ScmError('请选择要对比的分支。', 'NO_BRANCH')
  const currentResult = await git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])
  const current = currentResult.ok ? currentResult.stdout.trim() : ''
  if (!current) throw new ScmError('无法识别当前分支。', 'NO_CURRENT_BRANCH')
  if (current === target) {
    return { current, target, ahead: 0, behind: 0, commits: [] }
  }
  const local = await git(repo, ['rev-parse', '--verify', `refs/heads/${target}`])
  const remote = await git(repo, ['rev-parse', '--verify', `refs/remotes/origin/${target}`])
  if (!local.ok && !remote.ok) {
    throw new ScmError('目标分支不存在。', 'BRANCH_NOT_FOUND', 404)
  }
  const targetRef = local.ok ? target : `origin/${target}`
  const count = await git(repo, ['rev-list', '--left-right', '--count', `${current}...${targetRef}`])
  const [ahead, behind] = count.ok ? count.stdout.trim().split(/\s+/).map(Number) : [0, 0]
  const [log, cherry] = await Promise.all([
    git(repo, ['log', `--pretty=format:${LOG_FORMAT}`, `${current}..${targetRef}`, '--']),
    git(repo, ['cherry', current, targetRef], { timeout: 180_000 }),
  ])
  // `git cherry` compares patch ids, so a commit that was already cherry-picked
  // (and therefore has a different hash) is reported with a leading `-`.
  const picked = new Set(
    cherry.ok
      ? cherry.stdout
        .split('\n')
        .map(line => /^-\s+(\S+)/.exec(line.trim())?.[1])
        .filter(Boolean)
      : [],
  )
  const commits = log.ok ? parseGitLog(log.stdout) : []
  const likelyPicked = await findApproximatePicks(repo, current, commits, picked)
  return {
    current,
    target,
    targetRef,
    ahead,
    behind,
    commits: commits.map(commit => ({
      ...commit,
      picked: picked.has(commit.hash),
      likelyPicked: likelyPicked.has(commit.hash),
    })),
  }
}

function sameMembers(a, b) {
  if (!a || !b || a.size !== b.size) return false
  for (const value of a) if (!b.has(value)) return false
  return true
}

/** File sets for many commits in one `git show` call, keyed by commit hash. */
async function collectNameSets(repo, hashes) {
  const sets = new Map()
  if (hashes.length === 0) return sets
  const result = await git(repo, ['show', '--name-only', '--format=%x01%H', ...hashes], { timeout: 180_000 })
  if (!result.ok) return sets
  let current = ''
  for (const raw of result.stdout.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    if (line.startsWith('\x01')) {
      current = line.slice(1).trim()
      sets.set(current, new Set())
      continue
    }
    sets.get(current)?.add(line)
  }
  return sets
}

/**
 * Second-pass detection for commits whose content reached the branch through a
 * conflicted cherry-pick (the patch id changes, so `git cherry` reports `+`).
 *
 * A commit counts as an approximate pick when the current branch holds another
 * commit by the same author with the same subject *and* the exact same set of
 * touched files. Comparing file sets keeps duplicate titles with different
 * content out, which subject matching alone cannot do.
 */
async function findApproximatePicks(repo, current, commits, picked) {
  const pending = commits.filter(commit => !picked.has(commit.hash))
  if (pending.length === 0) return new Set()
  const history = await git(repo, ['log', '--format=%H%x1f%an%x1f%s', current, '--'], { timeout: 120_000 })
  if (!history.ok) return new Set()
  const byKey = new Map()
  for (const line of history.stdout.split('\n')) {
    const [hash, author, subject] = line.split(FIELD)
    if (!hash || !subject) continue
    const key = `${author}${FIELD}${subject}`
    const bucket = byKey.get(key)
    if (bucket) bucket.push(hash)
    else byKey.set(key, [hash])
  }
  const pairs = []
  for (const commit of pending) {
    const candidates = byKey.get(`${commit.author}${FIELD}${commit.subject}`)
    if (candidates?.length) pairs.push({ commit, candidates })
  }
  if (pairs.length === 0) return new Set()
  const wanted = new Set()
  for (const { commit, candidates } of pairs) {
    wanted.add(commit.hash)
    for (const hash of candidates) wanted.add(hash)
  }
  const sets = await collectNameSets(repo, [...wanted].slice(0, 400))
  const likely = new Set()
  for (const { commit, candidates } of pairs) {
    const mine = sets.get(commit.hash)
    if (!mine || mine.size === 0) continue
    if (candidates.some(hash => sameMembers(sets.get(hash), mine))) likely.add(commit.hash)
  }
  return likely
}

export async function gitCherryPick(repo, hashes) {
  const list = (Array.isArray(hashes) ? hashes : []).map(validateHash)
  if (list.length === 0) throw new ScmError('请选择要优选的提交。', 'NO_COMMITS')
  const result = await git(repo, ['cherry-pick', '--no-edit', ...list], { timeout: 300_000 })
  const status = await git(repo, ['status', '--porcelain'])
  const conflicted = status.ok && status.stdout.split('\n').some(line => /^(UU|AA|DD|AU|UA|DU|UD)\s/.test(line))
  return {
    picked: list,
    ok: result.ok,
    conflicted,
    output: `${result.stdout}${result.stderr}`.trim(),
  }
}
