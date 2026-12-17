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
    input: options.input,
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

/** Newest first across two `log` runs: ISO dates compare correctly as text. */
function mergeHistory(...lists) {
  const map = new Map()
  for (const commits of lists) {
    for (const commit of commits) if (!map.has(commit.hash)) map.set(commit.hash, commit)
  }
  return [...map.values()].sort((a, b) => String(b.date).localeCompare(String(a.date)))
}

export async function gitHistory(repo, options = {}) {
  const limit = Math.min(Math.max(Number(options.limit) || 50, 1), 200)
  const skip = Math.min(Math.max(Number(options.skip) || 0, 0), 100_000)
  const branch = validateBranch(options.branch)
  const query = String(options.query || '').trim().slice(0, 200)
  const base = ['log', '--date=iso-strict', `--pretty=format:${LOG_FORMAT}`]
  const range = branch ? [branch] : []
  const current = await git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])
  const currentBranch = current.ok ? current.stdout.trim() : ''

  // Searching has to leave the 80 rows the panel happens to hold: ask git for
  // matches in the whole history. Subject and author are separate predicates
  // in git (no OR between them), so run both and merge - deduping by hash and
  // re-sorting keeps a commit that matches both from showing up twice.
  if (query) {
    const cap = Math.min(skip + limit + 1, 200)
    // `--fixed-strings` applies to both --grep and --author: a literal "c++"
    // or "a{b" is searched as typed instead of blowing up as a regex.
    const [byText, byAuthor, byHash] = await Promise.all([
      git(repo, [...base, `-n${cap}`, '-i', '--fixed-strings', `--grep=${query}`, ...range, '--']),
      git(repo, [...base, `-n${cap}`, '-i', '--fixed-strings', `--author=${query}`, ...range, '--']),
      /^[0-9a-f]{4,40}$/i.test(query)
        ? git(repo, ['log', '-1', '--date=iso-strict', `--pretty=format:${LOG_FORMAT}`, query, '--'])
        : Promise.resolve(null),
    ])
    if (!byText.ok && !byAuthor.ok) {
      if (/does not have any commits/i.test(`${byText.stderr}\n${byAuthor.stderr}`)) {
        return { branch, commits: [], hasMore: false, total: 0, query }
      }
      throw new ScmError(byText.stderr.trim() || byAuthor.stderr.trim() || '无法搜索提交记录。', 'GIT_HISTORY_FAILED', 409)
    }
    const all = mergeHistory(
      byText.ok ? parseGitLog(byText.stdout) : [],
      byAuthor.ok ? parseGitLog(byAuthor.stdout) : [],
      byHash?.ok ? parseGitLog(byHash.stdout) : [],
    )
    const page = all.slice(skip, skip + limit)
    return {
      branch: branch || currentBranch,
      commits: page,
      hasMore: all.length > skip + limit && skip + limit < 200,
      total: all.length,
      query,
    }
  }

  const args = ['log', `-n${limit + 1}`, '--date=iso-strict', `--pretty=format:${LOG_FORMAT}`]
  if (skip) args.push(`--skip=${skip}`)
  args.push(...range, '--')
  const result = await git(repo, args)
  if (!result.ok) {
    if (result.stderr.includes('does not have any commits')) {
      return { branch, commits: [], hasMore: false }
    }
    throw new ScmError(result.stderr.trim() || '无法读取 Git 提交记录。', 'GIT_HISTORY_FAILED', 409)
  }
  const parsed = parseGitLog(result.stdout)
  return {
    branch: branch || currentBranch,
    commits: parsed.slice(0, limit),
    hasMore: parsed.length > limit,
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

/**
 * Just the touched files of a commit, with per-file line counts. Much cheaper
 * than `gitCommitDetail` because no patch text is produced — used by the branch
 * compare list to preview a commit on hover.
 */
export async function gitCommitFiles(repo, hash) {
  const commitHash = validateHash(hash)
  const [names, stats, header] = await Promise.all([
    git(repo, ['show', '--name-status', '--format=', '--no-renames', commitHash]),
    git(repo, ['show', '--numstat', '--format=', '--no-renames', commitHash]),
    git(repo, ['show', '-s', '--pretty=format:%H%x1f%s', commitHash]),
  ])
  if (!names.ok) {
    throw new ScmError(names.stderr.trim() || '找不到这个提交。', 'COMMIT_NOT_FOUND', 404)
  }
  const counts = new Map()
  if (stats.ok) {
    for (const line of stats.stdout.split('\n')) {
      const parts = line.split('\t')
      if (parts.length < 3) continue
      const path = parts.slice(2).join('\t')
      counts.set(path, {
        added: Number(parts[0]) || 0,
        removed: Number(parts[1]) || 0,
      })
    }
  }
  const files = parseNameStatus(names.stdout).map(file => {
    const tail = file.path.includes(' → ') ? file.path.slice(file.path.lastIndexOf(' → ') + 3) : file.path
    const count = counts.get(file.path) ?? counts.get(tail)
    return {
      ...file,
      added: count?.added ?? 0,
      removed: count?.removed ?? 0,
    }
  })
  return {
    commit: commitHash,
    subject: header.ok ? header.stdout.split(FIELD)[1] || '' : '',
    files,
    total: files.length,
    added: files.reduce((sum, file) => sum + file.added, 0),
    removed: files.reduce((sum, file) => sum + file.removed, 0),
  }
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

export async function gitBranchCompare(repo, targetBranch, options = {}) {
  const target = validateBranch(targetBranch)
  if (!target) throw new ScmError('请选择要对比的分支。', 'NO_BRANCH')
  // `since` (YYYY-MM-DD) keeps the payload small on branches with thousands of
  // unique commits: the dialog opens on a three-month window, not on all of them.
  const since = /^\d{4}-\d{2}-\d{2}$/.test(String(options.since || '')) ? String(options.since) : ''
  const currentResult = await git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])
  const current = currentResult.ok ? currentResult.stdout.trim() : ''
  if (!current) throw new ScmError('无法识别当前分支。', 'NO_CURRENT_BRANCH')
  if (current === target) {
    return { current, target, since, ahead: 0, behind: 0, commits: [] }
  }
  const local = await git(repo, ['rev-parse', '--verify', `refs/heads/${target}`])
  const remote = await git(repo, ['rev-parse', '--verify', `refs/remotes/origin/${target}`])
  if (!local.ok && !remote.ok) {
    throw new ScmError('目标分支不存在。', 'BRANCH_NOT_FOUND', 404)
  }
  const targetRef = local.ok ? target : `origin/${target}`
  const count = await git(repo, ['rev-list', '--left-right', '--count', `${current}...${targetRef}`])
  const [ahead, behind] = count.ok ? count.stdout.trim().split(/\s+/).map(Number) : [0, 0]
  const logArgs = ['log', `--pretty=format:${LOG_FORMAT}`, `${current}..${targetRef}`]
  if (since) logArgs.push(`--since=${since} 00:00:00`)
  logArgs.push('--')
  const [log, cherry] = await Promise.all([
    git(repo, logArgs, { timeout: 180_000, maxBuffer: 32 * 1024 * 1024 }),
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
  // Same content can also reach the branch through a different commit (a sibling
  // commit, or a pick that was split in pieces and given a new message), which
  // the subject pairing above can never see. Compare the resulting blobs instead.
  const applied = await findAppliedCommits(
    repo,
    current,
    commits.filter(commit => !picked.has(commit.hash) && !likelyPicked.has(commit.hash)),
  )
  for (const hash of applied) likelyPicked.add(hash)
  return {
    current,
    target,
    targetRef,
    since,
    ahead,
    behind,
    commits: commits.map(commit => ({
      ...commit,
      picked: picked.has(commit.hash),
      likelyPicked: likelyPicked.has(commit.hash),
      // Merge commits cannot be cherry-picked without `-m` and dragging in a
      // whole branch is never what the user wants here.
      isMerge: Array.isArray(commit.parents) && commit.parents.length > 1,
    })),
  }
}

function sameMembers(a, b) {
  if (!a || !b || a.size !== b.size) return false
  for (const value of a) if (!b.has(value)) return false
  return true
}

/**
 * Windows refuses to start a process whose command line passes ~32 KB, which
 * arrives as an opaque `spawn ENAMETOOLONG` before git even runs. Anything that
 * forwards a user-sized list of paths or hashes has to be split, so keep every
 * argv well under the limit instead of trusting the caller.
 */
const MAX_ARG_BYTES = 6_000

function chunkArgs(items, maxBytes = MAX_ARG_BYTES) {
  const chunks = []
  let current = []
  let bytes = 0
  for (const item of items) {
    const size = Buffer.byteLength(item) + 1
    if (current.length > 0 && bytes + size > maxBytes) {
      chunks.push(current)
      current = []
      bytes = 0
    }
    current.push(item)
    bytes += size
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

function parseNumstat(text, info) {
  let current = null
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    if (line.startsWith('\x01')) {
      current = { files: new Set(), changes: new Map() }
      info.set(line.slice(1).trim(), current)
      continue
    }
    if (!current) continue
    const parts = line.split('\t')
    if (parts.length < 3) continue
    const added = Number(parts[0])
    const removed = Number(parts[1])
    const path = parts.slice(2).join('\t')
    // Renames arrive as `old => new`; record the new path only.
    const file = path.includes(' => ') ? path.slice(path.lastIndexOf(' => ') + 4).replace(/[{}]/g, '') : path
    current.files.add(file)
    if (Number.isFinite(added) && Number.isFinite(removed)) current.changes.set(file, { added, removed })
  }
}

/**
 * File sets and per-file change sizes for many commits, keyed by commit hash.
 * Sizes are kept per file on purpose: a pick often bundles an unrelated file,
 * and comparing whole-commit totals would reject a perfect match over churn that
 * lives entirely in the extra file (the `8ee3ff6` miss).
 */
async function collectCommitInfo(repo, hashes) {
  const info = new Map()
  if (hashes.length === 0) return info
  for (const batch of chunkArgs(hashes)) {
    const result = await git(repo, ['show', '--numstat', '--format=%x01%H', ...batch], { timeout: 180_000 })
    if (!result.ok) continue
    parseNumstat(result.stdout, info)
  }
  return info
}

/** Intersection of two file sets, as an array. */
function sharedMembers(a, b) {
  if (!a || !b) return []
  const smaller = a.size <= b.size ? a : b
  const other = a.size <= b.size ? b : a
  return [...smaller].filter(value => other.has(value))
}

/**
 * Added/removed totals restricted to the given files. Any file the commit does
 * not touch counts as zero, so a bundled unrelated file never affects the
 * comparison.
 */
function churnOver(commit, files) {
  const totals = { added: 0, removed: 0 }
  if (!commit?.changes) return totals
  for (const file of files) {
    const change = commit.changes.get(file)
    if (!change) continue
    totals.added += change.added
    totals.removed += change.removed
  }
  return totals
}

/**
 * Share of a commit's churn that lives in the given files, 0..1, or null when
 * the commit has no line changes at all (binary-only or empty).
 *
 * A pick applies the whole source commit, so the shared files normally carry
 * all of its churn. A pair that only overlaps on one small file out of many is
 * a coincidence (same subject, same author, similar tweak elsewhere) and must
 * not be reported as a pick.
 */
function churnShare(commit, files) {
  let total = 0
  for (const change of commit.changes.values()) total += change.added + change.removed
  if (total === 0) return null
  let shared = 0
  for (const file of files) {
    const change = commit.changes.get(file)
    if (change) shared += change.added + change.removed
  }
  return shared / total
}

/**
 * Cheapest reject: how much of the source commit's churn sits outside the files
 * both commits touched. Below half is treated as no evidence.
 */
const MIN_CHURN_COVERAGE = 0.5

/**
 * A pick does not have to carry the whole source commit: the rest of it may have
 * been applied separately (`7fa72f2`: three of six files landed under another
 * message). A low-coverage overlap is still accepted when the shared part is a
 * large, near-identical block — that cannot be two same-titled edits that happen
 * to touch one small file.
 */
const MIN_PARTIAL_CHURN = 30
const PARTIAL_SIMILARITY = 0.95

/**
 * Cheap reject for candidate pairs whose churn over the shared files is far
 * apart. Kept loose so a pick with a few manual edits still reaches the line
 * comparison. Only shared files count: churn inside an extra file must not
 * reject an otherwise identical pick.
 */
function churnIsClose(a, b) {
  if (!a || !b) return false
  const delta = Math.abs(a.added - b.added) + Math.abs(a.removed - b.removed)
  const total = a.added + a.removed + b.added + b.removed
  if (total === 0) return false
  return delta <= Math.max(4, total * 0.15)
}

/** Blob ids of the given paths at one commit, keyed by repo-relative path. */
async function blobMap(repo, hash, files) {
  const result = await git(repo, ['ls-tree', '-r', hash, '--', ...files], { timeout: 90_000 })
  if (!result.ok) return null
  const map = new Map()
  for (const raw of result.stdout.split('\n')) {
    const match = /^\d+ blob ([0-9a-f]+)\t(.+)$/.exec(raw.trim())
    if (match) map.set(match[2], match[1])
  }
  return map
}

/**
 * The added and removed lines a commit introduces in the given files, ignoring
 * context and hunk headers. Line numbers and context never enter the comparison,
 * so a pick that landed a few files lower in the branch still matches.
 */
async function changedLines(repo, hash, files) {
  if (files.length === 0) return null
  const diff = await git(
    repo,
    ['diff', '--no-color', '--no-ext-diff', '--unified=0', `${hash}^`, hash, '--', ...files],
    { timeout: 180_000 },
  )
  if (!diff.ok) return null
  const lines = []
  for (const raw of diff.stdout.split('\n')) {
    if (!raw || raw.startsWith('+++') || raw.startsWith('---')) continue
    if (raw.startsWith('+') || raw.startsWith('-')) lines.push(raw)
  }
  return lines.length > 0 ? lines : null
}

/** Multiset Dice coefficient over changed lines. */
function lineSimilarity(a, b) {
  if (!a || !b || a.length === 0 || b.length === 0) return 0
  const counts = new Map()
  for (const line of a) counts.set(line, (counts.get(line) ?? 0) + 1)
  let shared = 0
  for (const line of b) {
    const left = counts.get(line)
    if (!left) continue
    shared += 1
    if (left === 1) counts.delete(line)
    else counts.set(line, left - 1)
  }
  return (2 * shared) / (a.length + b.length)
}

/**
 * Second-pass detection for commits whose content reached the branch through a
 * cherry-pick that was not byte-identical (`git cherry` reports `+` because the
 * patch id changed).
 *
 * A commit counts as a likely pick when the current branch holds another commit
 * by the same author with the same subject and the two touch at least one file
 * in common, plus one of:
 *
 *   - every shared file is byte-identical after both commits (a pick that turned
 *     an add into an edit on a branch that already had the file), or
 *   - the added/removed lines over those shared files are (almost) identical
 *     (a pick resolved with a few manual edits, or one that bundles an extra
 *     unrelated file).
 *
 * Neither signal alone is safe: comparing file sets misses an extra file (the
 * `df9c915e` miss) yet happily matches two different edits that happen to touch
 * the same file, churn totals miss an add-vs-edit landing (the `2507cece` miss),
 * and subject matching alone matches every reused title on the branch.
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
  const info = await collectCommitInfo(repo, [...wanted].slice(0, 400))
  const likely = new Set()
  let budget = 400
  for (const { commit, candidates } of pairs) {
    const mine = info.get(commit.hash)
    if (!mine || mine.files.size === 0) continue
    for (const hash of candidates.slice(0, 6)) {
      const theirs = info.get(hash)
      const files = sharedMembers(theirs?.files, mine.files)
      if (files.length === 0 || files.length > 200) continue
      // The whole source change normally sits in the files both commits touched.
      // A partial overlap is only believable when what it does share is a large
      // identical block, otherwise it is just a same-titled tweak.
      const mineChurn = churnOver(mine, files)
      const theirsChurn = churnOver(theirs, files)
      const sharedChurn = mineChurn.added + mineChurn.removed
      const coverage = churnShare(mine, files)
      const partial = coverage !== null && coverage < MIN_CHURN_COVERAGE
      if (partial && sharedChurn < MIN_PARTIAL_CHURN) continue
      if (budget <= 0) break
      const churnClose = churnIsClose(theirsChurn, mineChurn)
      if (!churnClose) {
        // A pick that lands on a file the branch already had shows up as an edit
        // (+101/-97) while the same commit on the source side is a pure add
        // (+1028/-0), so churn totals say nothing. Only the resulting blobs
        // match. Compare those and stop: line diffs are meaningless here.
        if (partial) continue
        budget -= 2
        const [mineBlobs, theirsBlobs] = await Promise.all([
          blobMap(repo, commit.hash, files),
          blobMap(repo, hash, files),
        ])
        if (mineBlobs?.size === files.length && theirsBlobs?.size === files.length
          && files.every(file => mineBlobs.get(file) === theirsBlobs.get(file))) {
          likely.add(commit.hash)
          break
        }
        continue
      }
      // Churn is comparable, so compare the actual changed lines instead. Extra
      // files on either side are already ignored above.
      const identicalFiles = sameMembers(theirs.files, mine.files)
      budget -= 2
      const [mineLines, theirsLines] = await Promise.all([
        changedLines(repo, commit.hash, files),
        changedLines(repo, hash, files),
      ])
      if (!mineLines || !theirsLines) continue
      const similarity = lineSimilarity(mineLines, theirsLines)
      const threshold = partial ? PARTIAL_SIMILARITY : (identicalFiles ? 0.8 : 0.92)
      const pass = similarity >= threshold
      if (pass) {
        likely.add(commit.hash)
        break
      }
    }
  }
  return likely
}

/**
 * Last safety net, independent of author and subject: a commit counts as already
 * applied when every file it touches still has, somewhere in the current
 * branch's history for that exact path, a blob with the same content.
 *
 * This catches content that reached the branch without a traceable pick — a
 * sibling commit carrying the same edit (`0943922` landed as `1104cf3a`, and one
 * of its two files came in even earlier through `e0960fb7`), or a pick that was
 * split into several commits with fresh messages (`168bf8d`). Matching the
 * whole-file blob is deliberate: a later commit may have edited the file again,
 * so comparing against the branch tip would keep missing old picks.
 *
 * Deleted files, or a commit whose post-image never existed on this branch,
 * never qualify — every file has to match.
 */
async function findAppliedCommits(repo, current, commits) {
  if (commits.length === 0) return new Set()
  const batch = commits.slice(0, 200)
  const info = await collectCommitInfo(repo, batch.map(commit => commit.hash))
  const pairs = []
  for (const commit of batch) {
    const entry = info.get(commit.hash)
    if (!entry || entry.files.size === 0 || entry.files.size > 60) continue
    pairs.push({ hash: commit.hash, files: [...entry.files] })
  }
  if (pairs.length === 0) return new Set()
  const paths = [...new Set(pairs.flatMap(pair => pair.files))]
  // Every blob any of these paths ever held on the current branch, a few hundred
  // paths per call: a single `rev-list` with thousands of pathspecs blows past
  // the Windows command line limit (the `spawn ENAMETOOLONG` on ztb-szcg).
  const known = new Map()
  for (const batch of chunkArgs(paths)) {
    const history = await git(repo, ['rev-list', '--objects', current, '--', ...batch], {
      timeout: 180_000,
      maxBuffer: 32 * 1024 * 1024,
    })
    // A failed batch would silently drop paths and then "prove" a commit was
    // never applied, so the whole detection gives up instead.
    if (!history.ok) return new Set()
    for (const raw of history.stdout.split('\n')) {
      const space = raw.indexOf(' ')
      if (space <= 0) continue
      const blob = raw.slice(0, space)
      const path = raw.slice(space + 1)
      if (!path) continue
      const bucket = known.get(path)
      if (bucket) bucket.add(blob)
      else known.set(path, new Set([blob]))
    }
  }
  const queries = []
  for (const pair of pairs) for (const file of pair.files) queries.push(`${pair.hash}:${file}`)
  const resolved = await git(repo, ['cat-file', '--batch-check'], {
    input: `${queries.join('\n')}\n`,
    timeout: 180_000,
  })
  if (!resolved.ok) return new Set()
  const lines = resolved.stdout.split('\n')
  const applied = new Set()
  let cursor = 0
  for (const pair of pairs) {
    let hits = 0
    for (const file of pair.files) {
      const blob = /^([0-9a-f]{7,64}) blob /.exec(lines[cursor++] ?? '')?.[1]
      if (blob && known.get(file)?.has(blob)) hits += 1
    }
    if (hits === pair.files.length) applied.add(pair.hash)
  }
  return applied
}

/**
 * The commits that a push would send to the remote, newest first. Without an
 * upstream (first push) every commit reachable from HEAD is pending, so the list
 * falls back to the most recent ones with `firstPush` set.
 */
export async function gitPendingCommits(repo, options = {}) {
  const limit = Math.min(Math.max(Number(options.limit) || 50, 1), 200)
  const [head, upstream] = await Promise.all([
    git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']),
    git(repo, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']),
  ])
  const branch = head.ok ? head.stdout.trim() : ''
  const tracking = upstream.ok ? upstream.stdout.trim() : ''
  const args = ['log', `-n${limit}`, '--date=iso-strict', `--pretty=format:${LOG_FORMAT}`]
  // No upstream means "first push", but that is not the same as "every commit
  // is unpushed": a branch cut from origin/mock, or renamed after a push, is
  // already on the remote. Listing its whole history as 未推送 is what made a
  // freshly switched branch look like a hundred pending commits. Subtracting
  // every remote-tracking ref leaves the commits the push would actually add.
  if (tracking) args.push(`${tracking}..HEAD`)
  else args.push('HEAD', '--not', '--remotes')
  args.push('--')
  const result = await git(repo, args)
  if (!result.ok) {
    if (/does not have any commits|bad revision|unknown revision/i.test(result.stderr)) {
      return { branch, upstream: tracking, firstPush: !tracking, total: 0, commits: [] }
    }
    throw new ScmError(result.stderr.trim() || '无法读取待推送的提交。', 'PENDING_FAILED', 409)
  }
  const commits = parseGitLog(result.stdout)
  let total = commits.length
  if (tracking) {
    const count = await git(repo, ['rev-list', '--count', `${tracking}..HEAD`])
    if (count.ok) total = Number(count.stdout.trim()) || commits.length
  } else {
    const count = await git(repo, ['rev-list', '--count', 'HEAD', '--not', '--remotes'])
    if (count.ok) total = Number(count.stdout.trim()) || 0
  }
  return { branch, upstream: tracking, firstPush: !tracking, total, commits }
}

/**
 * Put selected hashes in apply order (oldest first, parent before child).
 *
 * `git branch compare` lists commits newest-first because that is what readers
 * want on screen; feeding that order straight into `git cherry-pick` replays
 * the newest change first and lets the older commits overwrite it (the
 * 2026-12-17 sh-mock incident where 1..5 were picked as 5,4,3,2,1). Sort by
 * commit date ascending, then repair any remaining parent/child inversion so a
 * clock skew or same-second commits still apply parents before children.
 */
async function orderPicksChronologically(repo, list) {
  if (list.length <= 1) return list
  const dates = await git(repo, ['rev-list', '--no-walk=sorted', '--reverse', ...list], { timeout: 60_000 })
  let ordered = dates.ok
    ? dates.stdout.split(/\s+/).map(value => value.trim()).filter(Boolean)
    : []
  if (ordered.length !== list.length) ordered = [...list].reverse()
  const parentsResult = await git(repo, ['rev-list', '--no-walk', '--parents', ...ordered], { timeout: 60_000 })
  if (!parentsResult.ok) return ordered
  const parents = new Map()
  for (const line of parentsResult.stdout.split('\n')) {
    const parts = line.trim().split(/\s+/).filter(Boolean)
    if (parts.length > 0) parents.set(parts[0], parts.slice(1))
  }
  // Move any parent that appears after its child (or after a descendant) in
  // front of it. Bounded by the number of commits.
  for (let guard = 0; guard < ordered.length * ordered.length; guard += 1) {
    let moved = false
    for (let i = 0; i < ordered.length && !moved; i += 1) {
      const hash = ordered[i]
      for (const parent of parents.get(hash) || []) {
        const at = ordered.indexOf(parent)
        if (at > i) {
          ordered.splice(at, 1)
          ordered.splice(i, 0, parent)
          moved = true
          break
        }
      }
    }
    if (!moved) break
  }
  return ordered
}

export async function gitCherryPick(repo, hashes) {
  const list = (Array.isArray(hashes) ? hashes : []).map(validateHash)
  if (list.length === 0) throw new ScmError('请选择要优选的提交。', 'NO_COMMITS')
  const ordered = await orderPicksChronologically(repo, list)
  // Cherry-pick applies the list in order, so a split run leaves exactly the
  // same history as one call; it only keeps the argv under the Windows limit.
  let output = ''
  let ok = true
  for (const batch of chunkArgs(ordered)) {
    const result = await git(repo, ['cherry-pick', '--no-edit', ...batch], { timeout: 300_000 })
    output += `${result.stdout}${result.stderr}`
    if (!result.ok) {
      ok = false
      break
    }
  }
  const status = await git(repo, ['status', '--porcelain'])
  const conflicted = status.ok && status.stdout.split('\n').some(line => /^(UU|AA|DD|AU|UA|DU|UD)\s/.test(line))
  return {
    picked: ordered,
    ok,
    conflicted,
    output: output.trim(),
  }
}
