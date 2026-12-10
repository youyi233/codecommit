import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ScmError, clampText, normalizeRelativePath, run } from './util.js'

const READ_ENV = { GIT_OPTIONAL_LOCKS: '0' }

function gitArgs(args) {
  return ['-c', 'core.quotepath=false', '-c', 'color.ui=false', ...args]
}

function splitRecord(line, fieldCount) {
  const parts = line.split(' ')
  return {
    fields: parts.slice(0, fieldCount),
    path: parts.slice(fieldCount).join(' '),
  }
}

function isUnmerged(x, y) {
  return x === 'U' || y === 'U' || ['AA', 'DD', 'AU', 'UA', 'DU', 'UD'].includes(`${x}${y}`)
}

function statusLetter(x, y, unmerged) {
  if (unmerged) return 'U'
  if (x === 'R' || y === 'R') return 'R'
  if (x === 'C' || y === 'C') return 'C'
  if (x === 'A' || y === 'A') return 'A'
  if (x === 'D' || y === 'D') return 'D'
  return 'M'
}

async function git(root, args, options = {}) {
  return run('git', gitArgs(['-C', root, ...args]), {
    cwd: root,
    timeout: options.timeout ?? 60_000,
    env: options.env ?? READ_ENV,
    maxBuffer: options.maxBuffer,
    input: options.input,
  })
}

async function gitOk(root, args, options = {}) {
  const result = await git(root, args, options)
  if (!result.ok) {
    throw new ScmError(
      result.stderr.trim() || result.stdout.trim() || `Git 命令失败（退出码 ${result.code}）`,
      'GIT_FAILED',
      409,
      result.stderr || result.stdout,
    )
  }
  return result
}

/**
 * Read `git status --porcelain=v2 -z --branch` and normalize it for the UI.
 */
export async function gitStatus(root) {
  const result = await git(root, [
    'status',
    '--porcelain=v2',
    '--branch',
    '-z',
    '--untracked-files=all',
  ])
  if (!result.ok) {
    throw new ScmError(
      result.stderr.trim() || '无法读取 Git 状态。',
      'GIT_STATUS_FAILED',
      409,
      result.stderr,
    )
  }

  const tokens = result.stdout.split('\0')
  const files = []
  let branch = ''
  let upstream = null
  let ahead = 0
  let behind = 0
  let oid = ''

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (!token) continue

    if (token.startsWith('# branch.oid ')) {
      oid = token.slice('# branch.oid '.length)
      continue
    }
    if (token.startsWith('# branch.head ')) {
      branch = token.slice('# branch.head '.length)
      continue
    }
    if (token.startsWith('# branch.upstream ')) {
      upstream = token.slice('# branch.upstream '.length)
      continue
    }
    if (token.startsWith('# branch.ab ')) {
      const match = /\+(\d+)\s+-(\d+)/.exec(token)
      if (match) {
        ahead = Number(match[1])
        behind = Number(match[2])
      }
      continue
    }
    if (token.startsWith('#')) continue

    const kind = token[0]
    if (kind === '1') {
      const record = splitRecord(token, 8)
      const [, xy] = record.fields
      const x = xy?.[0] ?? '.'
      const y = xy?.[1] ?? '.'
      const unmerged = isUnmerged(x, y)
      files.push({
        path: record.path,
        origPath: null,
        index: x,
        worktree: y,
        status: statusLetter(x, y, unmerged),
        staged: !unmerged && x !== '.',
        unstaged: !unmerged && y !== '.',
        conflicted: unmerged,
        untracked: false,
      })
      continue
    }
    if (kind === '2') {
      const record = splitRecord(token, 9)
      const [, xy] = record.fields
      const x = xy?.[0] ?? '.'
      const y = xy?.[1] ?? '.'
      const origPath = tokens[i + 1] || null
      i += 1
      files.push({
        path: record.path,
        origPath,
        index: x,
        worktree: y,
        status: statusLetter(x, y, false),
        staged: x !== '.',
        unstaged: y !== '.',
        conflicted: false,
        untracked: false,
      })
      continue
    }
    if (kind === 'u') {
      const record = splitRecord(token, 10)
      const [, xy] = record.fields
      files.push({
        path: record.path,
        origPath: null,
        index: xy?.[0] ?? 'U',
        worktree: xy?.[1] ?? 'U',
        status: 'U',
        staged: false,
        unstaged: true,
        conflicted: true,
        untracked: false,
      })
      continue
    }
    if (kind === '?') {
      files.push({
        path: token.slice(2),
        origPath: null,
        index: '?',
        worktree: '?',
        status: '?',
        staged: false,
        unstaged: true,
        conflicted: false,
        untracked: true,
      })
    }
  }

  files.sort((left, right) => left.path.localeCompare(right.path))
  const conflictedCount = files.filter(file => file.conflicted).length
  const stagedCount = files.filter(file => file.staged).length
  const unstagedCount = files.filter(file => file.unstaged).length
  const untrackedCount = files.filter(file => file.untracked).length

  return {
    kind: 'git',
    branch,
    detached: branch === '(detached)',
    upstream,
    ahead,
    behind,
    hasCommits: oid !== '(initial)' && Boolean(oid),
    clean: files.length === 0,
    files,
    counts: {
      changed: files.length,
      staged: stagedCount,
      unstaged: unstagedCount,
      untracked: untrackedCount,
      conflicted: conflictedCount,
    },
  }
}

function isBinary(buffer) {
  return buffer.includes(0)
}

function addedFileDiff(path, text) {
  const lines = text.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  const body = lines.map(line => `+${line}`).join('\n')
  return [
    `diff --git a/${path} b/${path}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${path}`,
    `@@ -0,0 +1,${lines.length} @@`,
    body,
    '',
  ].join('\n')
}

export async function gitDiff(root, relativePath, staged = false) {
  const rel = normalizeRelativePath(relativePath)
  const args = ['diff', '--no-color', '--no-ext-diff', '--unified=3']
  if (staged) args.push('--cached')
  args.push('--', rel)
  const result = await git(root, args)
  if (!result.ok) {
    throw new ScmError(result.stderr.trim() || '无法读取文件差异。', 'GIT_DIFF_FAILED', 409, result.stderr)
  }
  let text = result.stdout
  if (!text.trim()) {
    const absolute = join(root, rel)
    const buffer = await readFile(absolute).catch(() => null)
    if (buffer) {
      if (isBinary(buffer)) {
        return { diff: '', binary: true, path: rel, staged: false }
      }
      text = addedFileDiff(rel, buffer.toString('utf8'))
    }
  }
  return { diff: clampText(text, 300_000).text, binary: false, path: rel, staged: Boolean(staged) }
}

// `.gitignore` is the one staging failure `-f` must not fix: the path is on
// disk but deliberately untracked, and forcing it back would re-add exactly
// what the user just ignored. `git add` aborts the whole batch when a pathspec
// matches such a file, so they are detected up front and left out.
async function ignoredAmong(root, paths) {
  if (paths.length === 0) return new Set()
  const result = await git(root, ['check-ignore', '--no-index', '-z', '--stdin'], {
    timeout: 60_000,
    env: {},
    input: `${paths.join('\0')}\0`,
  })
  // Exit code 1 means "nothing matched", which is the normal case.
  if (result.code !== 0) return new Set()
  return new Set(result.stdout.split('\0').filter(Boolean))
}

async function indexPathSet(root) {
  const result = await git(root, ['ls-files', '-z'], { maxBuffer: 1 << 26 })
  if (!result.ok) return new Set()
  return new Set(result.stdout.split('\0').filter(Boolean))
}

async function stagedPathList(root) {
  const result = await git(root, ['diff', '--cached', '--name-only', '-z'], { maxBuffer: 1 << 26 })
  if (!result.ok) return []
  return result.stdout.split('\0').filter(Boolean)
}

export async function gitStage(root, paths) {
  if (!paths.length) return { staged: [], skipped: [] }
  const index = await indexPathSet(root)
  const untracked = paths.filter(path => !index.has(path))
  const ignored = untracked.length > 0 ? await ignoredAmong(root, untracked) : new Set()
  // Tracked entries always go through `git add` even when a pattern matches
  // them: ignore rules never apply to paths Git already knows about.
  const addable = paths.filter(path => index.has(path) || !ignored.has(path))
  const skipped = paths.filter(path => !index.has(path) && ignored.has(path))
  if (addable.length === 0) return { staged: [], skipped }
  const joined = addable.join('\0')
  if (addable.length > 80 || joined.length > 8_000) {
    await gitOk(root, ['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], {
      timeout: 120_000,
      env: {},
      input: `${joined}\0`,
    })
    return { staged: addable, skipped }
  }
  await gitOk(root, ['add', '-A', '--', ...addable], { timeout: 90_000, env: {} })
  return { staged: addable, skipped }
}

async function pathsInHead(root, paths) {
  if (paths.length === 0) return new Set()
  const result = await git(root, ['cat-file', '--batch-check'], {
    input: `${paths.map(path => `HEAD:${path}`).join('\n')}\n`,
    maxBuffer: 1 << 26,
  })
  if (!result.ok) return new Set()
  const lines = result.stdout.split('\n')
  const present = new Set()
  paths.forEach((path, index) => {
    const line = lines[index] || ''
    if (line && !/\smissing$/.test(line)) present.add(path)
  })
  return present
}

async function pathspecCall(root, args, paths) {
  const joined = paths.join('\0')
  if (paths.length > 80 || joined.length > 8_000) {
    return gitOk(root, [...args, '--pathspec-from-file=-', '--pathspec-file-nul'], {
      timeout: 120_000,
      env: {},
      input: `${joined}\0`,
    })
  }
  return gitOk(root, [...args, '--', ...paths], { timeout: 90_000, env: {} })
}

/**
 * Put the selected paths back to their `HEAD` state.
 *
 * This is the only way a *tracked* file leaves the change list: ignore rules
 * never apply to paths Git already tracks, so an ignored tracked file keeps
 * showing up (and an untracked-but-staged file keeps a pending deletion).
 * Paths that were never in `HEAD` (staged additions) can only be unstaged,
 * which hands them back to the worktree as untracked files.
 */
export async function gitRestore(root, paths, { worktree = true } = {}) {
  if (!paths.length) return { restored: [], unstaged: [], headless: false }
  const head = await git(root, ['rev-parse', '-q', '--verify', 'HEAD'])
  if (!head.ok) {
    // Nothing committed yet, so there is no state to restore to. Dropping the
    // index entries is the whole job here; the files stay untouched on disk.
    const input = `${paths.join('\0')}\0`
    await gitOk(root, ['update-index', '--force-remove', '-z', '--stdin'], {
      timeout: 60_000,
      env: {},
      input,
    })
    return { restored: [], unstaged: paths, headless: true }
  }
  const inHead = await pathsInHead(root, paths)
  const tracked = paths.filter(path => inHead.has(path))
  const staged = paths.filter(path => !inHead.has(path))
  if (staged.length > 0) {
    await pathspecCall(root, ['restore', '--staged'], staged)
  }
  if (tracked.length > 0) {
    await pathspecCall(
      root,
      ['restore', '--source=HEAD', '--staged', ...(worktree ? ['--worktree'] : [])],
      tracked,
    )
  }
  return { restored: tracked, unstaged: staged, headless: false }
}

export async function gitCommit(root, paths, message) {
  if (!paths.length) throw new ScmError('请至少选择一个文件。', 'NO_FILES')
  if (!message.trim()) throw new ScmError('提交说明不能为空。', 'EMPTY_MESSAGE')
  const { skipped } = await gitStage(root, paths)

  // Git refuses a pathspec-limited commit while a merge/cherry-pick/revert is
  // in progress. The merge result is already a single unit, so commit the
  // index and tell the caller that the whole staged result was included.
  const mergeState = await git(root, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])
  const cherryState = await git(root, ['rev-parse', '-q', '--verify', 'CHERRY_PICK_HEAD'])
  const revertState = await git(root, ['rev-parse', '-q', '--verify', 'REVERT_HEAD'])
  const operation = mergeState.ok ? 'merge' : cherryState.ok ? 'cherry-pick' : revertState.ok ? 'revert' : null
  if (operation) {
    const result = await gitOk(root, ['commit', '-m', message], {
      timeout: 180_000,
      env: {},
    })
    return {
      output: `${result.stdout}${result.stderr}`.trim(),
      operation,
      wholeIndex: true,
    }
  }

  let targets = paths
  if (skipped.length > 0) {
    const inHead = await pathsInHead(root, skipped)
    // A path the user ignored and that was never committed has nothing to
    // contribute; keep it out of the pathspec so Git does not answer with
    // "pathspec did not match any file(s) known to git".
    targets = paths.filter(path => !skipped.includes(path) || inHead.has(path))
    if (targets.length === 0) {
      throw new ScmError('选中的文件都被 .gitignore 忽略了，没有可提交的内容。', 'ALL_IGNORED', 409)
    }
    const deletions = skipped.filter(path => inHead.has(path))
    if (deletions.length > 0) {
      // `git commit -- <path>` silently drops a cached deletion: there is no
      // index entry to commit, so Git reports "nothing added to commit" and the
      // user sees a successful commit that left the file in the list. The whole
      // index has to go in, which is only safe when nothing else is staged.
      const staged = await stagedPathList(root)
      const chosen = new Set(targets)
      if (!staged.every(path => chosen.has(path))) {
        throw new ScmError(
          `有 ${deletions.length} 个文件被 .gitignore 忽略，属于「已暂存的删除」，`
          + '只能随整份索引一起提交；但索引里还有没勾选的内容。'
          + '请先提交或取消暂存这些内容，再提交当前选择。',
          'IGNORED_DELETION_NEEDS_FULL_COMMIT',
          409,
        )
      }
      const result = await gitOk(root, ['commit', '-m', message], { timeout: 180_000, env: {} })
      return {
        output: `${result.stdout}${result.stderr}`.trim(),
        operation: null,
        wholeIndex: true,
        ignoredDeletions: deletions.length,
      }
    }
  }

  const joined = targets.join('\0')
  const result = targets.length > 80 || joined.length > 8_000
    ? await gitOk(root, ['commit', '-m', message, '--pathspec-from-file=-', '--pathspec-file-nul'], {
      timeout: 180_000,
      env: {},
      input: `${joined}\0`,
    })
    : await gitOk(root, ['commit', '-m', message, '--', ...targets], {
      timeout: 180_000,
      env: {},
    })
  return { output: `${result.stdout}${result.stderr}`.trim(), operation: null, wholeIndex: false }
}

export async function gitRemote(root) {
  const remotes = await git(root, ['remote'])
  if (!remotes.ok) return []
  const names = remotes.stdout.split('\n').map(item => item.trim()).filter(Boolean)
  const detail = []
  for (const name of names) {
    const url = await git(root, ['remote', 'get-url', name])
    detail.push({ name, url: url.ok ? url.stdout.trim() : '' })
  }
  return detail
}

export async function gitPush(root, options = {}) {
  const remotes = await gitRemote(root)
  if (remotes.length === 0) {
    throw new ScmError('这个仓库没有配置远程地址，无法推送。', 'NO_REMOTE', 409)
  }
  const preferred = options.remote
    ? remotes.find(remote => remote.name === options.remote)
    : remotes.find(remote => remote.name === 'origin') || remotes[0]
  if (!preferred) {
    throw new ScmError(`没有找到远程 ${options.remote}。`, 'NO_REMOTE', 409)
  }

  const upstream = await git(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])
  const hasUpstream = upstream.ok && upstream.stdout.trim() !== ''
  const args = hasUpstream
    ? ['push', '--porcelain']
    : ['push', '--porcelain', '-u', preferred.name, 'HEAD']
  const result = await git(root, args, { timeout: 300_000, env: {} })
  if (!result.ok) {
    throw new ScmError(
      result.stderr.trim() || result.stdout.trim() || '推送失败。',
      'GIT_PUSH_FAILED',
      409,
      `${result.stdout}\n${result.stderr}`.trim(),
    )
  }
  return {
    remote: preferred.name,
    url: preferred.url,
    setUpstream: !hasUpstream,
    output: `${result.stdout}${result.stderr}`.trim(),
  }
}

export async function gitShowStage(root, stage, relativePath) {
  const rel = normalizeRelativePath(relativePath)
  const result = await git(root, ['show', `:${stage}:${rel}`])
  return result.ok ? result.stdout : null
}

export async function gitConflictSides(root, relativePath) {
  const [base, ours, theirs] = await Promise.all([
    gitShowStage(root, 1, relativePath),
    gitShowStage(root, 2, relativePath),
    gitShowStage(root, 3, relativePath),
  ])
  return { base, ours, theirs }
}

export async function gitCheckoutSide(root, relativePath, side) {
  const flag = side === 'theirs' ? '--theirs' : '--ours'
  const rel = normalizeRelativePath(relativePath)
  const result = await git(root, ['checkout', flag, '--', rel], { timeout: 60_000, env: {} })
  if (!result.ok) {
    throw new ScmError(result.stderr.trim() || '无法取出整文件版本。', 'GIT_CHECKOUT_FAILED', 409, result.stderr)
  }
  await gitStage(root, [rel])
  return { content: await readFile(join(root, rel), 'utf8').catch(() => ''), side }
}

export async function gitVersion() {
  const result = await run('git', ['--version'], { timeout: 10_000 })
  return result.ok ? result.stdout.trim() : null
}

export async function gitUpdate(root) {
  const upstream = await git(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])
  if (!upstream.ok || !upstream.stdout.trim()) {
    const fetched = await gitOk(root, ['fetch', '--all', '--prune'], { timeout: 300_000, env: {} })
    return {
      fetchedWithoutUpstream: true,
      output: `${fetched.stdout}${fetched.stderr}`.trim(),
      message: '当前分支没有 upstream，已执行 fetch；请在设置 upstream 后再 pull。',
    }
  }
  const result = await gitOk(root, ['pull', '--ff-only'], { timeout: 300_000, env: {} })
  return {
    fetchedWithoutUpstream: false,
    upstream: upstream.stdout.trim(),
    output: `${result.stdout}${result.stderr}`.trim(),
  }
}

export async function gitBranches(root) {
  const [local, remote, current] = await Promise.all([
    git(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']),
    git(root, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes']),
    git(root, ['rev-parse', '--abbrev-ref', 'HEAD']),
  ])
  const locals = local.ok ? local.stdout.split('\n').map(item => item.trim()).filter(Boolean) : []
  const remotes = remote.ok
    ? remote.stdout.split('\n').map(item => item.trim()).filter(item => item && !item.endsWith('/HEAD'))
    : []
  return {
    current: current.ok ? current.stdout.trim() : '',
    local: locals,
    remote: remotes,
  }
}

function validateCheckoutTarget(branch) {
  const target = String(branch || '').trim()
  if (!target) throw new ScmError('请选择要切换的分支。', 'NO_BRANCH')
  if (target.startsWith('-') || /[\s~^:?*[\\]/.test(target) || target.includes('..')) {
    throw new ScmError('分支名包含无效字符。', 'INVALID_BRANCH')
  }
  return target
}

export async function gitCheckout(root, branch) {
  let target = validateCheckoutTarget(branch)
  if (target.startsWith('origin/')) target = target.slice('origin/'.length)
  const localRef = await git(root, ['show-ref', '--verify', '--quiet', `refs/heads/${target}`])
  const remoteRef = await git(root, ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${target}`])
  let result
  if (!localRef.ok && remoteRef.ok) {
    result = await gitOk(root, ['checkout', '-b', target, '--track', `origin/${target}`], {
      timeout: 120_000,
      env: {},
    })
  } else {
    result = await gitOk(root, ['checkout', target], { timeout: 120_000, env: {} })
  }
  return {
    branch: target,
    createdFromRemote: !localRef.ok && remoteRef.ok,
    output: `${result.stdout}${result.stderr}`.trim(),
  }
}
