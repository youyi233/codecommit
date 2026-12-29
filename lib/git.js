import { existsSync } from 'node:fs'
import { readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { ScmError, clampText, normalizeRelativePath, run } from './util.js'
import { resolveGitNetworkAuth } from './git-auth.js'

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

/** Remote URLs for the named remotes, or for every remote when omitted. */
async function remoteUrlsFor(root, remotes) {
  let names = Array.isArray(remotes) ? remotes.filter(Boolean) : null
  if (!names) {
    const listed = await git(root, ['remote'])
    names = listed.ok ? listed.stdout.split('\n').map(item => item.trim()).filter(Boolean) : []
  }
  const urls = []
  for (const name of [...new Set(names)]) {
    const got = await git(root, ['remote', 'get-url', name])
    if (got.ok && got.stdout.trim()) urls.push(got.stdout.trim())
  }
  return urls
}

/**
 * Local credential search + verification for the repo's http(s) remotes.
 * Progress events (auth finding/verifying, reused protocol) go straight to the
 * shared `onProgress` channel so the panel shows the whole process.
 */
async function prepareNetAuth(root, { remotes, onProgress } = {}) {
  const urls = await remoteUrlsFor(root, remotes)
  if (urls.length === 0) return { args: [], auth: null }
  const auth = await resolveGitNetworkAuth({ urls, onProgress })
  return { args: auth.args || [], auth }
}

function netErrorHint(auth) {
  return auth?.hint ? `（${auth.hint}）` : ''
}

/** Progress helper: emits nothing when the caller did not ask for progress. */
function progressOf(options) {
  return typeof options?.onProgress === 'function' ? options.onProgress : null
}

/** Committer time of HEAD in milliseconds; 0 when the repo has no commits yet. */
export async function gitLastCommitTime(root) {
  const result = await git(root, ['log', '-1', '--format=%ct'])
  if (!result.ok) return 0
  const seconds = Number(result.stdout.trim())
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0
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
  // Always probe: a cherry-pick whose conflicts are all resolved but not yet
  // continued has no conflicted files left, and that is exactly the moment the
  // panel has to offer "继续优选" instead of silently looking clean.
  const sequence = await gitSequence(root)
  const rebaseInProgress = sequence === 'rebase'
  // A multi-commit cherry-pick keeps the remaining picks in sequencer/todo.
  // Showing it explains why the same file asks to be resolved again: the next
  // commit in the queue touches it too.
  let sequenceQueue = []
  if (sequence === 'cherry-pick' || sequence === 'revert') {
    const todo = await readFile(join(await gitDirOf(root), 'sequencer', 'todo'), 'utf8').catch(() => '')
    sequenceQueue = todo.split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line && !line.startsWith('#'))
      .map(line => {
        const match = /^\S+\s+([0-9a-f]{4,40})\s*(.*)$/i.exec(line)
        return match ? { hash: match[1], subject: match[2] || '' } : null
      })
      .filter(Boolean)
  }

  return {
    kind: 'git',
    branch,
    rebaseInProgress,
    sequence,
    sequenceQueue,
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
  if (!paths.length) return { staged: [], skipped: [], vanished: [] }
  const index = await indexPathSet(root)
  // A path that is no longer in the index AND no longer on disk is a staged
  // deletion (or an already-committed one). `git add <path>` cannot match it:
  // Git answers "pathspec ... did not match any files" and aborts the whole
  // batch, so deletions never go through `git add`. They already sit in the
  // wanted state; the commit side decides how to include them.
  const vanished = paths.filter(path => !index.has(path) && !existsSync(join(root, path)))
  const vanishedSet = new Set(vanished)
  const present = paths.filter(path => !vanishedSet.has(path))
  const untracked = present.filter(path => !index.has(path))
  const ignored = untracked.length > 0 ? await ignoredAmong(root, untracked) : new Set()
  // Tracked entries always go through `git add` even when a pattern matches
  // them: ignore rules never apply to paths Git already knows about.
  const addable = present.filter(path => index.has(path) || !ignored.has(path))
  const skipped = present.filter(path => !index.has(path) && ignored.has(path))
  if (addable.length === 0) return { staged: [], skipped, vanished }
  const joined = addable.join('\0')
  if (addable.length > 80 || joined.length > 8_000) {
    await gitOk(root, ['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], {
      timeout: 120_000,
      env: {},
      input: `${joined}\0`,
    })
    return { staged: addable, skipped, vanished }
  }
  await gitOk(root, ['add', '-A', '--', ...addable], { timeout: 90_000, env: {} })
  return { staged: addable, skipped, vanished }
}

async function pathsInHead(root, paths) {
  return pathsInRevision(root, paths, 'HEAD')
}

async function pathsInRevision(root, paths, rev) {
  if (paths.length === 0) return new Set()
  const result = await git(root, ['cat-file', '--batch-check'], {
    input: `${paths.map(path => `${rev}:${path}`).join('\n')}\n`,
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

/**
 * Put the selected paths back to what the remote branch (or HEAD) has.
 *
 * "Back to the remote" is the only reset people ask for before pushing: the
 * local edit was never meant to be theirs. Files that do not exist in the
 * target revision have to disappear from the worktree as well, otherwise a
 * stray new file keeps the repository dirty forever.
 */
export async function gitRestoreTo(root, paths, { source = 'head' } = {}) {
  const list = [...new Set((Array.isArray(paths) ? paths : [])
    .map(path => normalizeRelativePath(String(path ?? '')))
    .filter(Boolean))]
  if (list.length === 0) return { source, rev: 'HEAD', label: '', restored: [], removed: [] }

  let rev = 'HEAD'
  let label = '上次提交（HEAD）'
  if (source === 'upstream') {
    const upstream = await git(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])
    if (!upstream.ok || !upstream.stdout.trim()) {
      throw new ScmError(
        '当前分支没有设置上游分支，拿不到远端版本。可以先推送一次，或改用「回滚到上次提交」。',
        'NO_UPSTREAM',
        409,
      )
    }
    rev = upstream.stdout.trim()
    label = `远端 ${rev}`
  }

  const exists = await pathsInRevision(root, list, rev)
  const tracked = list.filter(path => exists.has(path))
  const absent = list.filter(path => !exists.has(path))

  if (tracked.length > 0) {
    const result = await pathspecCall(root, ['restore', `--source=${rev}`, '--staged', '--worktree'], tracked)
    if (!result.ok) {
      throw new ScmError(
        plainHint(`${result.stderr}${result.stdout}`) || `无法把文件恢复到 ${label} 的版本。`,
        'RESTORE_FAILED',
        409,
        { git: plainHint(result.stderr), rev },
      )
    }
  }

  const removed = []
  if (absent.length > 0) {
    // `git rm --cached` clears index entries; untracked files simply are not
    // there, so --ignore-unmatch keeps that case quiet.
    await pathspecCall(root, ['rm', '--cached', '-f', '--quiet', '--ignore-unmatch'], absent)
    for (const relative of absent) {
      const full = join(root, relative)
      try {
        await unlink(full)
        removed.push(relative)
      } catch (error) {
        if (error?.code !== 'ENOENT') removed.push(relative)
      }
    }
  }

  return { source, rev, label, restored: tracked, removed }
}

/** Whether HEAD is already contained in any remote-tracking branch. */
async function headSharedWithRemote(root) {
  const result = await git(root, ['branch', '-r', '--contains', 'HEAD'], { timeout: 60_000 })
  return result.ok && result.stdout.trim() !== ''
}

/**
 * Commit only `livePaths` plus removals for `deletions` while the real index
 * keeps changes the user did not select.
 *
 * `git commit -- <pathspec>` cannot express a staged deletion: a path that has
 * left the index and the worktree never matches a pathspec, so Git aborts the
 * whole commit with "pathspec ... did not match any file(s) known to git".
 * Instead the commit runs against a throwaway index built from HEAD plus the
 * selected entries, and the real index is left untouched — selected entries
 * already equal the new HEAD, unselected ones stay staged. Hooks still run and
 * see the same selection through GIT_INDEX_FILE.
 */
async function commitSelectionWithDeletions(root, livePaths, deletions, message, amend) {
  const conflicts = await git(root, ['ls-files', '-u', '-z'], { maxBuffer: 1 << 26 })
  if (conflicts.ok && conflicts.stdout.trim()) {
    throw new ScmError('还有未解决的冲突文件，不能只提交部分更改；请先解决冲突，或全选提交。', 'CONFLICTS_UNRESOLVED', 409)
  }
  const gitDirResult = await gitOk(root, ['rev-parse', '--absolute-git-dir'])
  const gitDir = gitDirResult.stdout.trim()
  const tmp = join(
    gitDir,
    `codecommit-commit-index-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
  )
  const env = { GIT_INDEX_FILE: tmp }
  try {
    const head = await git(root, ['rev-parse', '-q', '--verify', 'HEAD'])
    if (head.ok) await gitOk(root, ['read-tree', 'HEAD'], { env })
    const entries = []
    if (livePaths.length > 0) {
      const wanted = new Set(livePaths)
      const listed = await gitOk(root, ['ls-files', '-s', '-z'], { maxBuffer: 1 << 26 })
      for (const record of listed.stdout.split('\0')) {
        if (!record) continue
        const tab = record.indexOf('\t')
        if (tab < 0) continue
        if (wanted.has(record.slice(tab + 1))) entries.push(`${record}\0`)
      }
    }
    for (const path of deletions) entries.push(`0 ${'0'.repeat(40)}\t${path}\0`)
    if (entries.length > 0) {
      await gitOk(root, ['update-index', '-z', '--index-info'], { env, input: entries.join('') })
    }
    return await gitOk(root, ['commit', '-m', message, ...(amend ? ['--amend'] : [])], {
      timeout: 180_000,
      env,
    })
  } finally {
    await unlink(tmp).catch(() => {})
    await unlink(`${tmp}.lock`).catch(() => {})
  }
}

export async function gitCommit(root, paths, message, options = {}) {
  const amend = options.amend === true
  if (!paths.length) throw new ScmError('请至少选择一个文件。', 'NO_FILES')
  if (!message.trim()) throw new ScmError('提交说明不能为空。', 'EMPTY_MESSAGE')
  if (amend) {
    const head = await git(root, ['rev-parse', '-q', '--verify', 'HEAD'])
    if (!head.ok) throw new ScmError('还没有任何提交可以修改。', 'AMEND_NO_HEAD', 409)
    const sequence = await gitSequence(root)
    if (sequence) {
      throw new ScmError(
        `正在进行${SEQUENCE_LABELS[sequence] || sequence}，不能修改上次提交；先完成或中止它。`,
        'AMEND_OPERATION',
        409,
      )
    }
    if (await headSharedWithRemote(root)) {
      throw new ScmError('上次提交已经包含在远程分支里，不能再修改；请新提交一次。', 'AMEND_PUSHED', 409)
    }
  }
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

  // Deletions are judged after staging: a selected file that is now absent
  // from both the index and the worktree is a staged deletion whether it was
  // staged by the user earlier or by `git add -A` just now.
  const indexAfter = await indexPathSet(root)
  const vanished = paths.filter(path => !indexAfter.has(path) && !existsSync(join(root, path)))
  const headPaths = [...new Set([...skipped, ...vanished])]
  const inHead = headPaths.length > 0 ? await pathsInHead(root, headPaths) : new Set()
  // Staged deletions in the selection: ignored files that were tracked before
  // (`git rm --cached`) and vanished paths that are still in HEAD.
  const ignoredDeletions = skipped.filter(path => inHead.has(path))
  const liveDeletions = vanished.filter(path => inHead.has(path))
  const dropped = new Set([
    // Ignored and never committed: nothing to contribute, keep it out of the
    // pathspec so Git does not answer with "did not match any file(s)".
    ...skipped.filter(path => !inHead.has(path)),
    // Already absent from HEAD too: that deletion was committed before.
    ...vanished.filter(path => !inHead.has(path)),
  ])
  const targets = paths.filter(path => !dropped.has(path))
  if (targets.length === 0) {
    if (skipped.length > 0 && dropped.size === skipped.length) {
      throw new ScmError('选中的文件都被 .gitignore 忽略了，没有可提交的内容。', 'ALL_IGNORED', 409)
    }
    throw new ScmError('选中的文件都已经从版本库里删掉了，没有可提交的内容。', 'NOTHING_TO_COMMIT', 409)
  }

  const deletionSet = new Set([...ignoredDeletions, ...liveDeletions])
  const deletions = targets.filter(path => deletionSet.has(path))
  const liveTargets = targets.filter(path => !deletionSet.has(path))
  const amendFlag = amend ? ['--amend'] : []

  if (deletions.length > 0) {
    // Deletions cannot ride along a `git commit -- <pathspec>` (Git reports
    // "pathspec did not match any file(s) known to git"). When the selection
    // already covers every staged path the plain whole-index commit is exact;
    // otherwise isolate the selection through a temporary index.
    const staged = await stagedPathList(root)
    const chosen = new Set(targets)
    if (staged.every(path => chosen.has(path))) {
      const result = await gitOk(root, ['commit', '-m', message, ...amendFlag], { timeout: 180_000, env: {} })
      return {
        output: `${result.stdout}${result.stderr}`.trim(),
        operation: null,
        wholeIndex: true,
        committedDeletions: deletions.length,
        ignoredDeletions: ignoredDeletions.length,
      }
    }
    const result = await commitSelectionWithDeletions(root, liveTargets, deletions, message, amend)
    return {
      output: `${result.stdout}${result.stderr}`.trim(),
      operation: null,
      wholeIndex: false,
      partialIndex: true,
      committedDeletions: deletions.length,
      ignoredDeletions: ignoredDeletions.length,
    }
  }

  const joined = liveTargets.join('\0')
  const result = liveTargets.length > 80 || joined.length > 8_000
    ? await gitOk(root, ['commit', '-m', message, ...amendFlag, '--pathspec-from-file=-', '--pathspec-file-nul'], {
      timeout: 180_000,
      env: {},
      input: `${joined}\0`,
    })
    : await gitOk(root, ['commit', '-m', message, ...amendFlag, '--', ...liveTargets], {
      timeout: 180_000,
      env: {},
    })
  return { output: `${result.stdout}${result.stderr}`.trim(), operation: null, wholeIndex: false }
}

/**
 * Undo the last commit, keeping every file change in the working tree. Only an
 * unpushed HEAD qualifies; rewriting a commit a remote already has is not a
 * local operation anymore.
 */
export async function gitUndoLastCommit(root) {
  const head = await git(root, ['rev-parse', '-q', '--verify', 'HEAD'])
  if (!head.ok) throw new ScmError('这个仓库还没有提交可以撤销。', 'UNDO_NO_HEAD', 409)
  const sequence = await gitSequence(root)
  if (sequence) {
    throw new ScmError(
      `正在进行${SEQUENCE_LABELS[sequence] || sequence}，不能撤销提交；先完成或中止它。`,
      'UNDO_OPERATION',
      409,
    )
  }
  const parent = await git(root, ['rev-parse', '-q', '--verify', 'HEAD^'])
  if (!parent.ok) {
    throw new ScmError('只有一个提交，无法撤销（会清空整个历史）；可以改用「修改上次提交」。', 'UNDO_ROOT_COMMIT', 409)
  }
  if (await headSharedWithRemote(root)) {
    throw new ScmError(
      '上次提交已经包含在远程分支里（按本地远程引用判断），撤销会改写历史；先点「更新」确认，或改用新提交回滚内容。',
      'UNDO_PUSHED',
      409,
    )
  }
  const info = await git(root, ['log', '-1', '--date=iso-strict', '--pretty=format:%h%x1f%s%x1f%an%x1f%aI'])
  const [shortHash = '', subject = '', author = '', date = ''] = info.ok ? info.stdout.trim().split('\x1f') : []
  const reset = await git(root, ['reset', '--mixed', 'HEAD~1'], { timeout: 180_000 })
  if (!reset.ok) {
    throw new ScmError(plainHint(reset.stderr) || '撤销提交失败。', 'UNDO_FAILED', 409, { git: plainHint(reset.stderr) })
  }
  return {
    undone: { shortHash, subject, author, date },
    output: `${reset.stdout}${reset.stderr}`.trim(),
  }
}

const ROLLBACK_ACTIONS = new Set(['revert', 'undo', 'reset-soft', 'reset-hard'])

/** Whether any remote-tracking branch already contains `rev`. */
async function remoteContainsCommit(root, rev) {
  const result = await git(root, ['branch', '-r', '--contains', rev], { timeout: 60_000 })
  return result.ok && result.stdout.trim() !== ''
}

function rollbackStamp(date = new Date()) {
  const pad = value => String(value).padStart(2, '0')
  return {
    compact: `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`,
    readable: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`,
  }
}

async function readCommitMeta(root, full) {
  const info = await git(root, [
    'log', '-1', '--date=iso-strict',
    '--pretty=format:%H%x1f%h%x1f%s%x1f%an%x1f%aI%x1f%P',
    full,
  ])
  if (!info.ok) {
    return { hash: full, shortHash: full.slice(0, 7), subject: '', author: '', date: '', parents: [] }
  }
  const [hash = full, shortHash = full.slice(0, 7), subject = '', author = '', date = '', parents = ''] = info.stdout.trim().split('\x1f')
  return {
    hash,
    shortHash,
    subject,
    author,
    date,
    parents: parents ? parents.split(' ').filter(Boolean) : [],
  }
}

/**
 * Inspect a commit and decide which rollback ways are safe right now.
 *
 * Every destructive reset is gated: the commit has to be on the current branch
 * (otherwise a right-click on another branch's history would silently move
 * this branch to a stranger's commit), the working tree has to be clean for
 * operations that would mix in local edits, and an in-progress rebase/merge/
 * cherry-pick/revert blocks everything until it is finished or aborted.
 */
export async function gitCommitRollbackPlan(root, hash) {
  const raw = String(hash || '').trim()
  if (!/^[0-9a-f]{4,64}$/i.test(raw)) {
    throw new ScmError('提交哈希无效。', 'INVALID_COMMIT')
  }
  const headRes = await git(root, ['rev-parse', '-q', '--verify', 'HEAD'])
  if (!headRes.ok) {
    throw new ScmError('这个仓库还没有提交，无法回滚。', 'ROLLBACK_NO_HEAD', 409)
  }
  const resolved = await git(root, ['rev-parse', '-q', '--verify', `${raw}^{commit}`])
  if (!resolved.ok) {
    throw new ScmError('找不到这次提交，可能已经被清理或不是提交对象。', 'ROLLBACK_COMMIT_MISSING', 404)
  }
  const full = resolved.stdout.trim()
  const head = headRes.stdout.trim()
  const meta = await readCommitMeta(root, full)
  const isHead = full === head
  const status = await gitStatus(root)
  const sequence = status.sequence || (status.rebaseInProgress ? 'rebase' : '')
  const ancestor = await git(root, ['merge-base', '--is-ancestor', full, 'HEAD'])
  const isAncestor = ancestor.ok
  let afterCount = 0
  if (isAncestor && !isHead) {
    const count = await git(root, ['rev-list', '--count', `${full}..HEAD`])
    afterCount = count.ok ? Number(count.stdout.trim()) || 0 : 0
  }
  const commitPushed = await remoteContainsCommit(root, full)
  const headPushed = isHead ? commitPushed : await remoteContainsCommit(root, 'HEAD')
  const trackedDirty = status.files.some(file => !file.untracked)
  const untrackedCount = status.files.filter(file => file.untracked).length
  const dirtyCount = status.files.length
  const mergeCommit = meta.parents.length > 1
  const sequenceLabel = SEQUENCE_LABELS[sequence] || sequence
  const baseBlocked = sequence
    ? `正在进行${sequenceLabel}，先完成或中止后再回滚。`
    : !isAncestor
      ? '这次提交不在当前分支上，请先切换到它所在的分支再回滚。'
      : ''

  let revertReason = baseBlocked
  if (!revertReason && mergeCommit) revertReason = '合并提交不能直接生成反向提交，请用「回滚到此提交」。'
  if (!revertReason && trackedDirty) revertReason = '工作区有未提交的改动，先提交或暂存后再撤销改动。'

  let undoReason = baseBlocked
  if (!undoReason && !isHead) undoReason = '只适用于当前分支最新一次提交；较早的提交请用「撤销改动（新建反向提交）」。'
  if (!undoReason && meta.parents.length === 0) undoReason = '这是第一个提交，撤销会清空全部历史。'
  if (!undoReason && headPushed) undoReason = '最新提交已经推送到远程，撤销会改写历史；请用「撤销改动（新建反向提交）」。'

  let softReason = baseBlocked
  if (!softReason && isHead) softReason = '当前分支已经在这个提交上。'
  if (!softReason && trackedDirty) softReason = '工作区有未提交的改动，先提交、暂存或撤销后再回滚。'

  let hardReason = baseBlocked
  if (!hardReason && isHead) hardReason = '当前分支已经在这个提交上。'

  const actions = [
    {
      action: 'revert',
      label: '撤销改动（新建反向提交）',
      shortLabel: '撤销改动',
      description: '生成一个反向提交抵消这次提交的改动，不改写已有历史，适合已经推送到远程的提交；如果和后续提交冲突，会停在回滚中让你解决冲突。',
      available: !revertReason,
      reason: revertReason || '',
      danger: false,
    },
    {
      action: 'undo',
      label: '撤销此次提交（改动保留到工作区）',
      shortLabel: '撤销提交',
      description: '只退回最新一次提交，这次提交的文件改动全部留在工作区，不会丢代码；已经推送到远程的提交不能这样撤销。',
      available: !undoReason,
      reason: undoReason || '',
      danger: false,
    },
    {
      action: 'reset-soft',
      label: '回滚到此提交（之后改动保留在工作区）',
      shortLabel: '回滚并保留改动',
      description: `把当前分支退回到这次提交，之后的 ${afterCount} 个提交会变成暂存区里的改动，代码不丢，可以重新整理后再提交。`,
      available: !softReason,
      reason: softReason || '',
      danger: false,
    },
    {
      action: 'reset-hard',
      label: '回滚到此提交（丢弃之后的提交）',
      shortLabel: '彻底回滚',
      description: `把当前分支和文件直接退回到这次提交，丢弃之后的 ${afterCount} 个提交${trackedDirty || untrackedCount > 0 ? '；未提交的改动会先自动暂存保留' : ''}，并自动创建一个备份分支，随时可以找回。`,
      available: !hardReason,
      reason: hardReason || '',
      danger: true,
    },
  ]

  const recommended = actions.find(item => item.available && item.action === 'undo')?.action
    || actions.find(item => item.available)?.action
    || ''

  return {
    commit: meta,
    branch: status.branch,
    upstream: status.upstream,
    isHead,
    isAncestor,
    mergeCommit,
    pushed: commitPushed,
    headPushed,
    afterCount,
    clean: !trackedDirty,
    untrackedCount,
    dirtyCount,
    sequence: sequence || '',
    actions,
    recommended,
  }
}

/**
 * Execute one rollback action after re-checking the plan. Destructive resets
 * always leave a backup branch (and stash uncommitted edits first) so nothing
 * the user had is unreachable afterwards.
 */
export async function gitRollbackCommit(root, hash, action) {
  const selected = String(action || '').trim()
  if (!ROLLBACK_ACTIONS.has(selected)) {
    throw new ScmError('不支持的回滚方式。', 'INVALID_ROLLBACK_ACTION', 400)
  }
  const plan = await gitCommitRollbackPlan(root, hash)
  const option = plan.actions.find(item => item.action === selected)
  if (!option) throw new ScmError('不支持的回滚方式。', 'INVALID_ROLLBACK_ACTION', 400)
  if (!option.available) {
    throw new ScmError(`不能${option.label}：${option.reason}`, 'ROLLBACK_UNAVAILABLE', 409, {
      action: selected,
      reason: option.reason,
    })
  }
  const full = plan.commit.hash

  if (selected === 'undo') {
    const result = await gitUndoLastCommit(root)
    return {
      action: selected,
      ok: true,
      commit: plan.commit,
      undone: result.undone,
      output: result.output,
      message: `已撤销提交 ${result.undone.shortHash || plan.commit.shortHash}，文件改动已保留在工作区。`,
    }
  }

  if (selected === 'revert') {
    const result = await git(root, ['revert', '--no-edit', full], {
      timeout: 180_000,
      env: { GIT_EDITOR: 'true' },
    })
    const raw = `${result.stdout}\n${result.stderr}`.trim()
    const after = await gitStatus(root)
    const conflicted = after.counts.conflicted > 0 || after.sequence === 'revert'
    if (!result.ok) {
      if (conflicted) {
        return {
          action: selected,
          ok: false,
          conflicted: true,
          commit: plan.commit,
          output: raw,
          message: `回滚 ${plan.commit.shortHash} 时发生冲突，请先解决冲突再继续回滚。`,
        }
      }
      throw new ScmError(plainHint(raw) || '生成反向提交失败。', 'ROLLBACK_REVERT_FAILED', 409, { git: plainHint(raw) })
    }
    return {
      action: selected,
      ok: true,
      conflicted: false,
      commit: plan.commit,
      output: raw,
      message: `已生成反向提交，抵消 ${plan.commit.shortHash}（${plan.commit.subject || '无说明'}）的改动。`,
    }
  }

  if (selected === 'reset-soft') {
    const result = await git(root, ['reset', '--soft', full], { timeout: 180_000 })
    if (!result.ok) {
      throw new ScmError(plainHint(result.stderr) || '回滚分支失败。', 'ROLLBACK_RESET_FAILED', 409, { git: plainHint(result.stderr) })
    }
    return {
      action: selected,
      ok: true,
      commit: plan.commit,
      dropped: plan.afterCount,
      output: `${result.stdout}${result.stderr}`.trim(),
      message: `已回滚到 ${plan.commit.shortHash}，之后 ${plan.afterCount} 个提交的改动已保留在暂存区。`,
    }
  }

  // reset-hard: stash uncommitted work, back up the old HEAD on a branch, then reset.
  const stamp = rollbackStamp()
  const needsStash = !plan.clean || plan.untrackedCount > 0
  let stashMessage = ''
  if (needsStash) {
    stashMessage = `codecommit 回滚前自动暂存（${stamp.readable}）`
    const stash = await git(root, ['stash', 'push', '--include-untracked', '-m', stashMessage], {
      timeout: 120_000,
      env: {},
    })
    if (!stash.ok) {
      throw new ScmError(
        plainHint(`${stash.stdout}\n${stash.stderr}`) || '回滚前暂存未提交改动失败，已取消回滚。',
        'ROLLBACK_STASH_FAILED',
        409,
        { git: plainHint(stash.stderr) },
      )
    }
  }
  const branches = await git(root, ['branch', '--format=%(refname:short)'])
  const existingBranches = new Set((branches.stdout || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean))
  let backupBranch = `codecommit-backup-${stamp.compact}`
  for (let index = 2; existingBranches.has(backupBranch) && index < 100; index += 1) {
    backupBranch = `codecommit-backup-${stamp.compact}-${index}`
  }
  const backup = await git(root, ['branch', backupBranch, 'HEAD'], { env: {} })
  if (!backup.ok) {
    if (needsStash) {
      await git(root, ['stash', 'pop', '--index'], { timeout: 120_000, env: {} }).catch(() => {})
    }
    throw new ScmError(
      plainHint(backup.stderr) || '创建备份分支失败，已取消回滚。',
      'ROLLBACK_BACKUP_FAILED',
      409,
      { git: plainHint(backup.stderr) },
    )
  }
  const reset = await git(root, ['reset', '--hard', full], { timeout: 180_000, env: {} })
  if (!reset.ok) {
    throw new ScmError(
      plainHint(reset.stderr) || `回滚失败；原提交已备份到分支 ${backupBranch}。`,
      'ROLLBACK_RESET_FAILED',
      409,
      { git: plainHint(reset.stderr), backupBranch, stashed: needsStash },
    )
  }
  return {
    action: selected,
    ok: true,
    commit: plan.commit,
    dropped: plan.afterCount,
    backupBranch,
    stashed: needsStash,
    stashMessage,
    output: `${reset.stdout}${reset.stderr}`.trim(),
    message: `已回滚到 ${plan.commit.shortHash}，丢弃了之后 ${plan.afterCount} 个提交；原状态已备份到分支 ${backupBranch}${needsStash ? '，未提交改动已暂存保留' : ''}。`,
  }
}

/**
 * Read-only diff for the AI commit helper. Compares HEAD to the working tree
 * (staged + unstaged for the selected paths); an unborn branch has no HEAD, so
 * fall back to the index. Output is capped so a huge generated file does not
 * turn into a multi-megabyte prompt.
 */
export async function gitReviewDiff(root, paths, { maxChars = 60_000 } = {}) {
  const head = await git(root, ['rev-parse', '-q', '--verify', 'HEAD'])
  const args = head.ok
    ? ['diff', '--no-color', '--unified=2', 'HEAD', '--', ...paths]
    : ['diff', '--no-color', '--unified=2', '--cached', '--', ...paths]
  const result = await git(root, args, { timeout: 120_000, maxBuffer: 24 * 1024 * 1024 })
  if (!result.ok) {
    throw new ScmError(
      plainHint(`${result.stdout}\n${result.stderr}`) || '无法读取这次改动的差异。',
      'REVIEW_DIFF_FAILED',
      409,
      result.stderr,
    )
  }
  const full = result.stdout
  return { diff: full.length > maxChars ? full.slice(0, maxChars) : full, truncated: full.length > maxChars }
}

export async function gitRecentSubjects(root, limit = 12) {
  const result = await git(root, ['log', `-${limit}`, '--pretty=%s'])
  if (!result.ok) return []
  return result.stdout.split('\n').map(line => line.trim()).filter(Boolean)
}

/**
 * Per-line last commit for the viewer's blame column. `--line-porcelain`
 * repeats the commit info for every line, so a row is complete the moment its
 * tab-prefixed content arrives. Git marks lines that are not committed yet
 * with an all-zero hash (and prefixes boundary commits with `^`).
 */
export function parseBlamePorcelain(output) {
  const rows = []
  let current = null
  for (const raw of String(output ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    if (raw.startsWith('\t')) {
      if (!current) continue
      const uncommitted = /^0+$/.test(current.hash)
      rows.push({
        line: rows.length + 1,
        hash: uncommitted ? '' : current.hash,
        shortHash: uncommitted ? '' : current.hash.slice(0, 7),
        author: uncommitted ? '' : current.author,
        date: uncommitted ? '' : current.date,
        summary: uncommitted ? '' : current.summary,
        uncommitted,
      })
      current = null
      continue
    }
    const header = /^\^?([0-9a-f]{40}) \d+ (\d+)(?: \d+)?$/.exec(raw)
    if (header) {
      current = { hash: header[1], line: Number(header[2]), author: '', date: '', summary: '' }
      continue
    }
    if (!current) continue
    const field = /^([a-z-]+) (.*)$/.exec(raw)
    if (!field) continue
    if (field[1] === 'author') current.author = field[2]
    else if (field[1] === 'author-time') {
      const seconds = Number(field[2])
      current.date = Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : ''
    } else if (field[1] === 'summary') current.summary = field[2]
  }
  return rows
}

export async function gitBlame(root, relativePath) {
  const path = normalizeRelativePath(relativePath)
  if (!path) throw new ScmError('缺少要标注的文件路径。', 'NO_PATH', 400)
  const result = await git(root, ['blame', '--line-porcelain', '--', path], { timeout: 120_000 })
  if (!result.ok) {
    const raw = `${result.stderr}\n${result.stdout}`
    if (/no such path|does not exist|no such file/i.test(raw)) {
      throw new ScmError('这个文件还没有被 Git 跟踪，没有行级提交记录。', 'BLAME_UNTRACKED', 409, raw)
    }
    throw new ScmError(plainHint(raw) || '无法读取行级提交记录。', 'BLAME_FAILED', 409, raw)
  }
  return { path, lines: parseBlamePorcelain(result.stdout) }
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

  // `--abbrev-ref --symbolic-full-name` answers "origin/main", which hides the
  // `refs/remotes/` prefix; ask for the full ref so the remote/branch split is
  // unambiguous (branches may contain slashes themselves).
  const upstream = await git(root, ['rev-parse', '--symbolic-full-name', '@{u}'])
  const upstreamRef = upstream.ok ? upstream.stdout.trim() : ''
  const hasUpstream = upstreamRef !== ''
  // Push the exact ref `git pull` reads from. With `push.default = simple` git
  // refuses or silently picks a differently named same-name branch, which is how
  // "update succeeds, push is still rejected" turned into a dialog loop.
  const remoteRef = upstreamRef.startsWith('refs/remotes/') ? upstreamRef.slice('refs/remotes/'.length) : ''
  const [upstreamRemote, ...upstreamParts] = remoteRef.split('/')
  const upstreamBranch = upstreamParts.join('/')
  const pushToUpstream = Boolean(upstreamBranch) && (!options.remote || options.remote === upstreamRemote)
  const onProgress = progressOf(options)
  // Look up + verify local credentials once, before any network call.
  const net = await prepareNetAuth(root, { onProgress })
  const pushArgs = list => [...net.args, ...list]
  onProgress?.({ key: 'push', state: 'running', label: `推送 ${upstreamRemote || preferred.name}` })

  let args
  if (pushToUpstream) {
    args = ['push', '--porcelain', upstreamRemote, `HEAD:refs/heads/${upstreamBranch}`]
  } else if (hasUpstream && options.remote) {
    args = ['push', '--porcelain', options.remote]
  } else if (hasUpstream) {
    args = ['push', '--porcelain']
  } else {
    args = ['push', '--porcelain', '-u', preferred.name, 'HEAD']
  }
  let result = await git(root, pushArgs(args), { timeout: 300_000, env: {} })
  // A GitLab project with no default branch yet refuses *every* new branch
  // ("A default branch (e.g. main) does not yet exist …" + `pre-receive hook
  // declined`). Nothing is ahead or behind in that case — the only way in is to
  // land the default branch first, then repeat the push the user asked for.
  let bootstrapped = ''
  let seedRefused = false
  if (!result.ok) {
    const raw = `${result.stdout}\n${result.stderr}`.trim()
    const defaultBranch = defaultBranchFrom(raw)
    if (defaultBranch) {
      const source = await git(root, ['show-ref', '--verify', '--quiet', `refs/heads/${defaultBranch}`])
      const seed = await git(root, pushArgs([
        'push', '--porcelain', preferred.name,
        `${source.ok ? `refs/heads/${defaultBranch}` : 'HEAD'}:refs/heads/${defaultBranch}`,
      ]), { timeout: 300_000, env: {} })
      if (seed.ok) {
        const retry = await git(root, pushArgs(args), { timeout: 300_000, env: {} })
        if (retry.ok) {
          result = retry
          bootstrapped = defaultBranch
        }
      } else {
        // GitLab protects the default branch at Maintainer level, so a Developer
        // gets `pre-receive hook declined` for the seed push too - and that one
        // line is the whole story: only somebody with rights can open the project.
        seedRefused = true
      }
    }
  }
  if (!result.ok) {
    const raw = `${result.stdout}\n${result.stderr}`.trim()
    const detail = remoteSaid(raw)
    const defaultBranch = defaultBranchFrom(raw)
    if (defaultBranch) {
      const project = /does not yet exist for (\S+)/i.exec(raw)?.[1] || ''
      throw new ScmError(
        `远程项目${project ? ` ${project} ` : ''}还是空的、没有默认分支（${defaultBranch}）。`
        + 'GitLab 规定空项目必须先由 Owner/Maintainer 建出默认分支，'
        + `${seedRefused ? '我试着先把本地分支推成默认分支，服务器同样拒绝了（Developer 无权创建默认分支）' : '再推任何分支都会被 pre-receive 拒绝'}；`
        + '让有权限的人在项目网页上建一次默认分支，或把默认分支保护放开后重试。',
        'PUSH_NO_DEFAULT_BRANCH',
        409,
        { branch: defaultBranch, project, git: detail || raw },
      )
    }
    // A server-side hook (protected branch, push rules, size limit) says no. It
    // is not "you are behind", so offering 先更新 would loop: surface its words.
    if (/\[remote rejected\]|pre-receive hook declined|hook declined/i.test(raw)) {
      throw new ScmError(
        `远程拒绝了这个推送：${detail || plainHint(raw) || '服务器 hook 拒绝'}`,
        'PUSH_REMOTE_REFUSED',
        409,
        { git: detail || raw },
      )
    }
    if (/\[rejected\]|\(fetch first\)|non-fast-forward|更新被拒绝|推送被拒绝/i.test(raw)) {
      const { ahead, behind } = await divergenceFromUpstream(root)
      throw new ScmError(
        behind > 0
          ? `远端还有 ${behind} 个提交没有拉取，先更新再推送。`
          : '远端有本地没有的提交，先更新再推送。',
        'PUSH_REJECTED',
        409,
        { ahead, behind, git: plainHint(raw) },
      )
    }
    throw new ScmError(plainHint(raw) || '推送失败。', 'GIT_PUSH_FAILED', 409, raw)
  }
  onProgress?.({ key: 'push', state: 'done', label: `已推送到 ${upstreamRemote || preferred.name}` })
  const pushed = pushToUpstream
    ? remotes.find(remote => remote.name === upstreamRemote) || preferred
    : preferred
  return {
    remote: pushed.name,
    url: pushed.url,
    branch: pushToUpstream ? upstreamBranch : '',
    upstream: hasUpstream ? remoteRef : '',
    setUpstream: !hasUpstream,
    bootstrapped,
    output: `${result.stdout}${result.stderr}`.trim(),
  }
}

/**
 * `A default branch (e.g. main) does not yet exist for <project>` names the
 * branch the server wants. Guessing `main` is wrong often enough (trunk, dev)
 * that the name has to come out of the message.
 */
function defaultBranchFrom(text) {
  const match = /default branch \(e\.g\. ([^)\s]+)\)/i.exec(String(text || ''))
  return match ? match[1] : ''
}

/** The server's own sentences, without git's `remote:` prefix wall. */
function remoteSaid(text) {
  return String(text || '')
    .split(/\r?\n/)
    .filter(line => /^remote:/.test(line))
    .map(line => line.replace(/^remote:\s?/, '').trim())
    .filter(line => line && !/^-{3,}$/.test(line) && !/^https?:\/\//.test(line))
    .join(' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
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

/** Distances in both directions between HEAD and its upstream branch. */
async function divergenceFromUpstream(root) {
  const result = await git(root, ['rev-list', '--left-right', '--count', 'HEAD...@{u}'])
  if (!result.ok) return { ahead: 0, behind: 0 }
  const [ahead, behind] = result.stdout.trim().split(/\s+/).map(value => Number(value) || 0)
  return { ahead, behind }
}

/**
 * Git answers a blocked pull with a wall of `hint:` lines (and repeats the
 * prefix), which is unreadable inside a toast. Keep the sentences, drop the
 * prefix and the "turn this advice off" line.
 */
function plainHint(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map(line => line.replace(/^\s*(?:hint|提示)\s*[:：]\s*/i, '').trim())
    .filter(line => line && !/^Disable this message|^禁用此消息/i.test(line))
    .join(' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

function classifyUpdateFailure(text) {
  if (/Diverging branches can't be fast-forwarded|Not possible to fast-forward|无法.{0,4}快进|不能.{0,4}快进|non-fast-forward/i.test(text)) {
    return 'diverged'
  }
  if (/cannot pull with rebase|You have unstaged changes|未暂存|有未提交的改动|请先提交/i.test(text)) return 'dirty'
  if (/CONFLICT|冲突|could not apply|无法应用/i.test(`${text}`)) return 'conflict'
  return ''
}

export const UPDATE_STRATEGIES = ['ff', 'rebase', 'merge']

const SEQUENCE_LABELS = { rebase: '变基', 'cherry-pick': '优选', revert: '回滚提交', merge: '合并' }

/** A stopped rebase leaves rebase-merge/ (merge backend) or rebase-apply/ behind. */
async function gitDirOf(root) {
  const dirResult = await git(root, ['rev-parse', '--absolute-git-dir'])
  return dirResult.ok && dirResult.stdout.trim() ? dirResult.stdout.trim() : join(root, '.git')
}

/**
 * Which multi-step operation (if any) left the repository half-finished. A
 * cherry-pick that stopped on a conflict looks exactly like a rebase to the
 * status output, and the old code only offered "继续变基", which git refuses.
 */
export async function gitSequence(root) {
  const gitDir = await gitDirOf(root)
  if (existsSync(join(gitDir, 'rebase-merge')) || existsSync(join(gitDir, 'rebase-apply'))) return 'rebase'
  if (existsSync(join(gitDir, 'MERGE_HEAD'))) return 'merge'
  if (existsSync(join(gitDir, 'CHERRY_PICK_HEAD'))) return 'cherry-pick'
  if (existsSync(join(gitDir, 'REVERT_HEAD'))) return 'revert'
  // Multi-commit picks keep the queue in .git/sequencer; the *_HEAD file only
  // exists between steps, so the todo list is the reliable marker.
  if (existsSync(join(gitDir, 'sequencer'))) {
    try {
      const todo = await readFile(join(gitDir, 'sequencer', 'todo'), 'utf8')
      return /\brevert\b/.test(todo.split('\n').find(line => line.trim()) || '') ? 'revert' : 'cherry-pick'
    } catch {
      return 'cherry-pick'
    }
  }
  return null
}

/** Kept for callers that only care about rebase. */
async function rebaseStopped(root) {
  return (await gitSequence(root)) === 'rebase'
}

/** True while the index still holds unmerged entries (real unresolved conflicts). */
async function gitHasUnmerged(root) {
  const result = await git(root, ['ls-files', '-u'])
  return result.ok && result.stdout.trim().length > 0
}

function isEmptyPickOutput(raw) {
  return /previous cherry-pick is now empty|now empty, possibly due to conflict resolution|nothing to commit|no changes added to commit|变为空提交/i.test(raw)
}

/**
 * Finish, skip or drop whatever stopped on a conflict. `GIT_EDITOR=true` keeps
 * `--continue` from blocking on an editor window nobody can see, and makes a
 * cherry-pick reuse the original commit message instead of asking for a new one.
 */
export async function gitSequenceAction(root, action = 'continue') {
  const operation = await gitSequence(root)
  if (!operation) {
    throw new ScmError('当前没有进行中的变基、优选或回滚。', 'SEQUENCE_NOT_RUNNING', 409)
  }
  const step = action === 'abort' ? '--abort' : action === 'skip' ? '--skip' : '--continue'
  if (operation === 'merge' && step !== '--abort') {
    throw new ScmError('合并冲突解决后直接提交即可，没有“继续合并”这一步。', 'MERGE_CONTINUE_UNSUPPORTED', 409)
  }
  const args = operation === 'merge' ? ['merge', '--abort'] : [operation, step]
  const result = await git(root, args, {
    timeout: 180_000,
    env: { GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true' },
  })
  const label = SEQUENCE_LABELS[operation] || operation
  if (!result.ok) {
    const raw = `${result.stdout}\n${result.stderr}`.trim()
    if (/no rebase in progress|no cherry-pick|no revert|没有正在进行的|No .* in progress/i.test(raw)) {
      throw new ScmError(`当前没有进行中的${label}。`, 'SEQUENCE_NOT_RUNNING', 409, { git: plainHint(raw), operation })
    }
    // Trust the index, not the wording: an empty cherry-pick failure says
    // "possibly due to conflict resolution", which used to match the conflict
    // regex and tell the user conflicts remained when the tree was clean.
    const unmerged = await gitHasUnmerged(root)
    if (unmerged) {
      throw new ScmError(`还有冲突没解决，先把冲突文件标记为已解决再继续${label}。`, 'SEQUENCE_UNRESOLVED', 409, {
        git: plainHint(raw),
        operation,
      })
    }
    if (isEmptyPickOutput(raw)) {
      throw new ScmError(`这次${label}的改动已经在当前分支里了（解决冲突后变成空提交），不是还有冲突。可以跳过这个提交继续后面的${label}，或中止${label}退出。`, 'SEQUENCE_EMPTY', 409, {
        git: plainHint(raw),
        operation,
      })
    }
    throw new ScmError(plainHint(raw) || `${label}操作失败。`, 'SEQUENCE_FAILED', 409, {
      git: plainHint(raw),
      operation,
    })
  }
  return {
    operation,
    action: step.replace('--', ''),
    output: `${result.stdout}${result.stderr}`.trim(),
    inProgress: await gitSequence(root),
  }
}

/**
 * Finish or drop a rebase that stopped on a conflict. `GIT_EDITOR=true` keeps
 * `--continue` from blocking on an editor window nobody can see.
 */
export async function gitRebaseAction(root, action = 'continue') {
  const step = action === 'abort' ? '--abort' : action === 'skip' ? '--skip' : '--continue'
  const result = await git(root, ['rebase', step], {
    timeout: 180_000,
    env: { GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true' },
  })
  if (!result.ok) {
    const raw = `${result.stdout}\n${result.stderr}`.trim()
    if (/no rebase in progress|没有正在进行的|No rebase/i.test(raw)) {
      throw new ScmError('当前没有进行中的变基。', 'REBASE_NOT_RUNNING', 409, { git: plainHint(raw) })
    }
    const unmerged = await gitHasUnmerged(root)
    if (unmerged) {
      throw new ScmError('还有冲突没解决，先把冲突文件标记为已解决再继续。', 'REBASE_UNRESOLVED', 409, {
        git: plainHint(raw),
      })
    }
    if (isEmptyPickOutput(raw)) {
      throw new ScmError('这个提交的改动已经在当前分支里了（解决冲突后变成空提交），不是还有冲突。跳过这个提交继续即可，或中止变基退出。', 'SEQUENCE_EMPTY', 409, {
        git: plainHint(raw),
      })
    }
    throw new ScmError(plainHint(raw) || '变基操作失败。', 'REBASE_FAILED', 409, { git: plainHint(raw) })
  }
  return {
    action: step.replace('--', ''),
    output: `${result.stdout}${result.stderr}`.trim(),
    rebaseInProgress: await rebaseStopped(root),
  }
}

export async function gitUpdate(root, strategy = 'ff', options = {}) {
  const mode = UPDATE_STRATEGIES.includes(strategy) ? strategy : 'ff'
  const onProgress = progressOf(options)
  const net = await prepareNetAuth(root, { onProgress })
  const upstream = await git(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])
  let branch = upstream.ok ? upstream.stdout.trim() : ''
  let adopted = false

  // A branch that was created locally, or pushed once without `-u`, has no
  // upstream. Answering "fetch only, set an upstream yourself" deadlocked the
  // push flow: push is rejected with 先更新, update answers 没有 upstream, and
  // the same dialog comes back forever. A same-named remote branch is exactly
  // what `git push -u origin HEAD` would have paired it with, so adopt that and
  // let the normal pull path run.
  if (!branch) {
    onProgress?.({ key: 'fetch', state: 'running', label: '拉取远程更新（fetch --all）' })
    const fetched = await gitOk(root, [...net.args, 'fetch', '--all', '--prune'], { timeout: 300_000, env: {} })
    const head = await git(root, ['rev-parse', '--abbrev-ref', 'HEAD'])
    const current = head.ok ? head.stdout.trim() : ''
    const listed = current && current !== 'HEAD'
      ? await git(root, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes'])
      : null
    const refs = listed && listed.ok
      ? listed.stdout.split('\n').map(line => line.trim()).filter(Boolean)
      : []
    const matches = refs.filter(ref => !ref.endsWith('/HEAD') && ref.endsWith(`/${current}`))
    branch = matches.find(ref => ref.startsWith('origin/')) || matches[0] || ''
    if (!branch) {
      return {
        fetchedWithoutUpstream: true,
        strategy: mode,
        output: `${fetched.stdout}${fetched.stderr}`.trim(),
        message: current === 'HEAD'
          ? '当前是分离 HEAD，没法确定上游分支，已执行 fetch；先切到一个分支再更新。'
          : '当前分支没有 upstream，远程也没有同名分支，已执行 fetch；先推送一次（会自动建立上游）再更新。',
      }
    }
    adopted = true
    // Record the pairing so this and every later push stops guessing.
    await git(root, ['branch', `--set-upstream-to=${branch}`, current], { timeout: 60_000, env: {} })
  }
  const args = mode === 'rebase' ? ['pull', '--rebase']
    : mode === 'merge' ? ['pull', '--no-ff', '--no-edit']
      : ['pull', '--ff-only']
  onProgress?.({ key: 'pull', state: 'running', label: `更新当前分支（${mode === 'rebase' ? '变基' : mode === 'merge' ? '合并' : '仅快进'}）：${branch}` })
  const result = await git(root, [...net.args, ...args], { timeout: 300_000, env: {} })
  if (result.ok) {
    onProgress?.({ key: 'pull', state: 'done', label: `已更新 ${branch}` })
    return {
      fetchedWithoutUpstream: false,
      upstream: branch,
      upstreamAdopted: adopted,
      strategy: mode,
      output: `${result.stdout}${result.stderr}`.trim(),
    }
  }

  const raw = `${result.stdout}\n${result.stderr}`.trim()
  const kind = classifyUpdateFailure(raw)
  const { ahead, behind } = await divergenceFromUpstream(root)
  const meta = { ahead, behind, upstream: branch, strategy: mode, git: plainHint(raw) }

  if (kind === 'diverged') {
    throw new ScmError(
      `本地和 ${branch} 分叉了：本地 ${ahead} 个提交没推送，远端 ${behind} 个提交没拉取。`,
      'UPDATE_DIVERGED',
      409,
      meta,
    )
  }
  if (kind === 'dirty') {
    throw new ScmError('工作区有未提交的改动，Git 拒绝变基。先提交或暂存再更新。', 'UPDATE_DIRTY', 409, meta)
  }
  if (kind === 'conflict') {
    throw new ScmError(
      `和 ${branch} ${mode === 'rebase' ? '变基' : '合并'}时冲突了，解决冲突后继续。`,
      'UPDATE_CONFLICT',
      409,
      meta,
    )
  }
  throw new ScmError(`${plainHint(raw) || '更新失败。'}${netErrorHint(net.auth)}`, 'UPDATE_FAILED', 409, meta)
}

/**
 * `%(upstream:track)` prints `[ahead 2, behind 5]`, `[gone]` or nothing. Catching
 * this up front lets the dialog mark a stale branch before you cherry-pick from
 * it; a pick from an outdated branch fails or brings an outdated patch.
 */
function parseTracking(text) {
  const tracking = {}
  for (const line of String(text || '').split('\n')) {
    const [branch, upstream, track] = line.split('\t')
    if (!branch) continue
    const ahead = Number(/ahead (\d+)/.exec(track || '')?.[1] || 0)
    const behind = Number(/behind (\d+)/.exec(track || '')?.[1] || 0)
    tracking[branch] = {
      upstream: (upstream || '').trim(),
      ahead,
      behind,
      gone: /gone/.test(track || ''),
    }
  }
  return tracking
}

export async function gitBranches(root) {
  const [local, remote, current, track] = await Promise.all([
    git(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']),
    git(root, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes']),
    git(root, ['rev-parse', '--abbrev-ref', 'HEAD']),
    git(root, ['for-each-ref', '--format=%(refname:short)\t%(upstream:short)\t%(upstream:track)', 'refs/heads']),
  ])
  const locals = local.ok ? local.stdout.split('\n').map(item => item.trim()).filter(Boolean) : []
  const remotes = remote.ok
    ? remote.stdout.split('\n').map(item => item.trim()).filter(item => item && !item.endsWith('/HEAD'))
    : []
  return {
    current: current.ok ? current.stdout.trim() : '',
    local: locals,
    remote: remotes,
    tracking: track.ok ? parseTracking(track.stdout) : {},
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

/**
 * Fast-forward a local branch from its upstream without switching to it.
 *
 * Cherry-pick targets go stale fast: you fetch, look at a branch, and by the
 * time you pick from it the remote has moved. Updating the source branch first
 * is the cheap fix, but `git pull` only works on the checked-out branch, and
 * switching branches just to update one throws away the current context.
 *
 * A plain `git fetch <remote> <branch>:<branch>` refuses anything that is not a
 * fast-forward, which is exactly the guard we want: never rewrite local work
 * silently. The current branch (and one checked out in another worktree) cannot
 * be fetched into, so those go through `merge --ff-only`.
 */
export async function gitUpdateBranch(root, branch, options = {}) {
  const name = validateCheckoutTarget(branch)
  const onProgress = progressOf(options)
  // Updating a branch that only exists on the remote would report "already up
  // to date" for a ref nobody can cherry-pick from.
  const localRef = await git(root, ['show-ref', '--verify', '--quiet', `refs/heads/${name}`])
  if (!localRef.ok) {
    throw new ScmError(
      `本地没有 ${name} 这个分支。先在列表里切换过去（会自动从远程建出来），再更新。`,
      'BRANCH_NOT_FOUND',
      404,
      { branch: name },
    )
  }
  const upstreamRef = await git(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', `${name}@{u}`])
  let upstream = upstreamRef.ok ? upstreamRef.stdout.trim() : ''
  // `%(upstream)` is empty for a branch that never got one set — which is
  // common for branches created locally, or created by a `checkout -b` of a
  // remote ref. Treating that as "in sync" made the dialog answer 已是最新
  // without asking the remote anything, so any same-named remote branch is a
  // better guess than silence. `origin` wins when several remotes have it.
  const upstreamConfigured = Boolean(upstream)
  if (!upstream) {
    const listed = await git(root, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes'])
    const branches = listed.ok
      ? listed.stdout.split('\n').map(item => item.trim()).filter(Boolean)
      : []
    const matches = branches.filter(ref => ref.endsWith(`/${name}`))
    upstream = matches.find(ref => ref.startsWith('origin/')) || matches[0] || ''
  }
  // An upstream may also be a local branch (`branch.<name>.remote = .`), which
  // has no remote prefix and no network step worth running.
  const remote = upstream.includes('/') ? upstream.slice(0, upstream.indexOf('/')) : ''
  const fetchArgs = remote ? ['fetch', remote, '--prune'] : ['fetch', '--all', '--prune']
  const net = await prepareNetAuth(root, { remotes: remote ? [remote] : null, onProgress })
  onProgress?.({ key: 'fetch', state: 'running', label: `拉取 ${remote || '远程'}（fetch --prune）` })
  const fetched = await git(root, [...net.args, ...fetchArgs], { timeout: 300_000, env: {} })
  if (!fetched.ok) {
    onProgress?.({
      key: 'fetch',
      state: 'failed',
      label: `拉取 ${remote || '远程'} 失败`,
      detail: plainHint(`${fetched.stdout}\n${fetched.stderr}`) || '网络不通',
    })
    throw new ScmError(
      `拉取 ${remote || '远程'} 失败：${plainHint(`${fetched.stdout}\n${fetched.stderr}`) || '网络不通'}${netErrorHint(net.auth)}`,
      'BRANCH_UPDATE_FETCH_FAILED',
      409,
      { git: plainHint(`${fetched.stdout}\n${fetched.stderr}`), remote },
    )
  }
  onProgress?.({ key: 'fetch', state: 'done', label: `拉取 ${remote || '远程'} 完成` })
  if (!upstream) {
    const listed = await git(root, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes'])
    const remotes = listed.ok
      ? [...new Set(listed.stdout.split('\n').map(item => item.trim().split('/')[0]).filter(Boolean))]
      : []
    throw new ScmError(
      `${name} 没有上游分支，${remotes.length > 0 ? `已在 ${remotes.join('、')} 里找过同名的分支，也没有` : '仓库连远程都没有'}。`
      + '要么给它设置 upstream，要么先切过去再拉。',
      'BRANCH_NO_UPSTREAM',
      409,
      { branch: name, remotes },
    )
  }

  const before = await git(root, ['rev-parse', '--short', name])
  const counts = await git(root, ['rev-list', '--left-right', '--count', `${name}...${upstream}`])
  const [aheadText = '0', behindText = '0'] = counts.ok ? counts.stdout.trim().split(/\s+/) : []
  const ahead = Number(aheadText) || 0
  const behind = Number(behindText) || 0
  const meta = {
    branch: name,
    upstream,
    upstreamConfigured,
    ahead,
    behind,
    git: plainHint(fetched.stderr),
  }

  if (behind === 0) {
    onProgress?.({
      key: 'branch',
      state: 'done',
      label: `${name} 已是最新${ahead > 0 ? `（领先 ${ahead} 个提交）` : ''}`,
    })
    return {
      branch: name,
      upstream,
      upstreamConfigured,
      ahead,
      behind,
      updated: false,
      checked: true,
      head: before.ok ? before.stdout.trim() : '',
      output: `${fetched.stdout}${fetched.stderr}`.trim(),
    }
  }
  if (ahead > 0) {
    onProgress?.({ key: 'branch', state: 'warn', label: `${name} 与 ${upstream} 分叉（领先 ${ahead}、落后 ${behind}），未改动` })
    throw new ScmError(
      `${name} 和 ${upstream} 分叉了：本地 ${ahead} 个提交没推送、远端 ${behind} 个没拉取。`
      + '快进会丢掉本地提交，所以没有动它；先处理分叉再更新。',
      'BRANCH_DIVERGED',
      409,
      meta,
    )
  }

  const current = await git(root, ['rev-parse', '--abbrev-ref', 'HEAD'])
  const isCurrent = current.ok && current.stdout.trim() === name
  onProgress?.({ key: 'ff', state: 'running', label: `快进 ${name} → ${upstream}（${behind} 个提交）` })
  let result
  if (isCurrent) {
    result = await git(root, ['merge', '--ff-only', upstream], { timeout: 120_000, env: {} })
  } else if (remote) {
    const remoteBranch = upstream.slice(remote.length + 1)
    result = await git(root, [...net.args, 'fetch', remote, `${remoteBranch}:${name}`], { timeout: 300_000, env: {} })
  } else {
    // Local upstream: move the ref, and let `git branch -f` refuse if the
    // branch is checked out in another worktree.
    result = await git(root, ['branch', '-f', name, upstream], { timeout: 60_000, env: {} })
  }
  if (!result.ok) {
    const raw = `${result.stdout}\n${result.stderr}`
    const hint = plainHint(raw)
    if (/checked out at|refusing to fetch into|工作区中检出/i.test(raw)) {
      throw new ScmError(
        `${name} 在另一个工作区里被检出，不能在这里快进；先到那边更新，或先切回来。`,
        'BRANCH_CHECKED_OUT',
        409,
        { ...meta, git: hint },
      )
    }
    if (/local changes|未提交|would be overwritten|覆盖/i.test(raw)) {
      throw new ScmError('工作区有未提交的改动，Git 拒绝快进。先提交或暂存再更新。', 'UPDATE_DIRTY', 409, {
        ...meta,
        git: hint,
      })
    }
    if (/non-fast-forward|rejected|拒绝/i.test(raw)) {
      throw new ScmError(`${name} 没法快进到 ${upstream}，远端历史被改写过。`, 'BRANCH_DIVERGED', 409, {
        ...meta,
        git: hint,
      })
    }
    throw new ScmError(hint || '更新分支失败。', 'BRANCH_UPDATE_FAILED', 409, { ...meta, git: hint })
  }
  const after = await git(root, ['rev-parse', '--short', name])
  onProgress?.({ key: 'ff', state: 'done', label: `${name} 已快进 ${behind} 个提交`, detail: `${before.ok ? before.stdout.trim() : ''} → ${after.ok ? after.stdout.trim() : ''}` })
  return {
    branch: name,
    upstream,
    upstreamConfigured,
    ahead,
    behind,
    updated: true,
    checked: true,
    head: after.ok ? after.stdout.trim() : '',
    previous: before.ok ? before.stdout.trim() : '',
    output: `${result.stdout}${result.stderr}`.trim(),
  }
}

/**
 * Fetch once, then fast-forward every local branch that is strictly behind its
 * upstream. Doing this branch by branch through `gitUpdateBranch` runs one
 * fetch per branch, which is slow and still leaves the user right-clicking
 * each row; a repo with `main` and `sh-main` both behind is the normal case.
 *
 * Branches that are ahead or diverged are never rewritten — only a pure
 * behind-only branch moves. The checked-out branch fast-forwards with
 * `merge --ff-only` (it cannot be fetched into), the others with `branch -f`.
 */
export async function gitSyncBranches(root, options = {}) {
  const onProgress = progressOf(options)
  const requested = Array.isArray(options.branches)
    ? [...new Set(options.branches.map(name => validateCheckoutTarget(name)).filter(Boolean))]
    : null
  const listed = await git(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])
  if (!listed.ok) {
    throw new ScmError(
      plainHint(listed.stderr) || '无法列出本地分支。',
      'BRANCH_LIST_FAILED',
      409,
      { git: listed.stderr },
    )
  }
  const localBranches = listed.stdout.split('\n').map(item => item.trim()).filter(Boolean)
  const targets = requested && requested.length > 0 ? requested : localBranches
  const net = await prepareNetAuth(root, { onProgress })
  onProgress?.({ key: 'fetch', state: 'running', label: '拉取所有远程（fetch --all --prune）' })
  const fetched = await git(root, [...net.args, 'fetch', '--all', '--prune'], { timeout: 300_000, env: {} })
  if (!fetched.ok) {
    onProgress?.({
      key: 'fetch',
      state: 'failed',
      label: '拉取远程失败',
      detail: plainHint(`${fetched.stdout}\n${fetched.stderr}`) || '网络不通',
    })
    throw new ScmError(
      `拉取远程失败：${plainHint(`${fetched.stdout}\n${fetched.stderr}`) || '网络不通'}${netErrorHint(net.auth)}`,
      'BRANCH_SYNC_FETCH_FAILED',
      409,
      { git: plainHint(`${fetched.stdout}\n${fetched.stderr}`) },
    )
  }
  onProgress?.({ key: 'fetch', state: 'done', label: '拉取远程完成' })
  const remoteListed = await git(root, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes'])
  const remoteRefs = remoteListed.ok
    ? remoteListed.stdout.split('\n').map(item => item.trim()).filter(Boolean)
    : []
  const currentResult = await git(root, ['rev-parse', '--abbrev-ref', 'HEAD'])
  const current = currentResult.ok ? currentResult.stdout.trim() : ''

  const results = []
  for (const name of targets) {
    const base = { branch: name }
    if (!localBranches.includes(name)) {
      results.push({ ...base, status: 'skipped', reason: 'missing', message: '本地没有这个分支' })
      continue
    }
    try {
      const upstreamRef = await git(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', `${name}@{u}`])
      let upstream = upstreamRef.ok ? upstreamRef.stdout.trim() : ''
      const upstreamConfigured = Boolean(upstream)
      if (!upstream) {
        const matches = remoteRefs.filter(ref => ref.endsWith(`/${name}`))
        upstream = matches.find(ref => ref.startsWith('origin/')) || matches[0] || ''
      }
      if (!upstream) {
        results.push({
          ...base,
          status: 'skipped',
          reason: 'no-upstream',
          upstream: '',
          upstreamConfigured: false,
          message: '没有上游分支，无法快进',
        })
        continue
      }
      const counts = await git(root, ['rev-list', '--left-right', '--count', `${name}...${upstream}`])
      const [aheadText = '0', behindText = '0'] = counts.ok ? counts.stdout.trim().split(/\s+/) : []
      const ahead = Number(aheadText) || 0
      const behind = Number(behindText) || 0
      const info = { upstream, upstreamConfigured, ahead, behind }
      if (behind === 0) {
        results.push({
          ...base,
          ...info,
          status: 'synced',
          checked: true,
          message: ahead > 0 ? `已是最新（领先 ${ahead} 个提交）` : '已是最新',
        })
        continue
      }
      if (ahead > 0) {
        results.push({
          ...base,
          ...info,
          status: 'diverged',
          message: `领先 ${ahead}、落后 ${behind}，没有动它`,
        })
        continue
      }
      const before = await git(root, ['rev-parse', '--short', name])
      const moved = current === name
        ? await git(root, ['merge', '--ff-only', upstream], { timeout: 120_000, env: {} })
        : await git(root, ['branch', '-f', name, upstream], { timeout: 60_000 })
      if (!moved.ok) {
        const raw = `${moved.stdout}\n${moved.stderr}`
        let message = plainHint(raw) || '快进失败'
        if (/checked out at|refusing to fetch into|工作区中检出/i.test(raw)) {
          message = '在另一个工作区里被检出，不能在这里快进'
        } else if (/local changes|未提交|would be overwritten|覆盖/i.test(raw)) {
          message = '工作区有未提交的改动，Git 拒绝快进'
        }
        results.push({ ...base, ...info, status: 'failed', message })
        continue
      }
      const head = await git(root, ['rev-parse', '--short', name])
      results.push({
        ...base,
        ...info,
        status: 'updated',
        checked: true,
        previous: before.ok ? before.stdout.trim() : '',
        head: head.ok ? head.stdout.trim() : '',
        message: `快进 ${behind} 个提交`,
      })
    } catch (error) {
      results.push({ ...base, status: 'failed', message: error?.message || '同步失败' })
    }
  }
  const counts = { updated: 0, synced: 0, diverged: 0, skipped: 0, failed: 0 }
  for (const item of results) counts[item.status] = (counts[item.status] || 0) + 1
  for (const item of results) {
    const state = item.status === 'updated' || item.status === 'synced'
      ? 'done'
      : item.status === 'failed' ? 'failed' : 'warn'
    const detail = item.status === 'updated' && item.previous
      ? `${item.previous} → ${item.head}`
      : undefined
    onProgress?.({
      key: `branch:${item.branch}`,
      state,
      label: `分支 ${item.branch}：${item.message || item.status}`,
      ...(detail ? { detail } : {}),
    })
  }
  return { branches: results, counts, fetched: true }
}

/**
 * Create a local branch, optionally from another branch instead of `HEAD`.
 *
 * The branch dialog could only switch, so starting a branch from the one you
 * were looking at meant dropping to a terminal. `checkout` stays opt-in: a dirty
 * working tree makes `git checkout` refuse, and silently moving somebody's repo
 * from a diff panel is worse than one extra click.
 */
export async function gitCreateBranch(root, input = {}) {
  const name = String(input.name || '').trim()
  if (!name) throw new ScmError('请填写新分支名。', 'NO_BRANCH_NAME')
  // `check-ref-format` is the only authority on what git will accept: reflog
  // syntax (`@{1}`), a trailing dot, `//` and friends all pass a naive regex.
  const format = await git(root, ['check-ref-format', '--branch', name])
  if (!format.ok) {
    throw new ScmError(`「${name}」不是合法的分支名：${plainHint(format.stderr) || 'git 拒绝了它'}。`, 'INVALID_BRANCH_NAME', 400, {
      branch: name,
    })
  }
  const exists = await git(root, ['show-ref', '--verify', '--quiet', `refs/heads/${name}`])
  if (exists.ok) {
    throw new ScmError(`本地已经有 ${name} 这个分支了。`, 'BRANCH_EXISTS', 409, { branch: name })
  }

  const requested = String(input.from || '').trim()
  let from = requested
  if (from) {
    const [local, remote] = await Promise.all([
      git(root, ['show-ref', '--verify', '--quiet', `refs/heads/${from}`]),
      git(root, ['show-ref', '--verify', '--quiet', `refs/remotes/${from}`]),
    ])
    if (!local.ok && !remote.ok) {
      throw new ScmError(`找不到 ${from} 这个分支，没法当起点。`, 'BRANCH_NOT_FOUND', 404, { branch: from })
    }
  } else {
    const head = await git(root, ['rev-parse', '--abbrev-ref', 'HEAD'])
    from = head.ok ? head.stdout.trim() : 'HEAD'
  }

  const created = await git(root, ['branch', name, from], { timeout: 60_000 })
  if (!created.ok) {
    throw new ScmError(
      plainHint(`${created.stdout}\n${created.stderr}`) || '创建分支失败。',
      'BRANCH_CREATE_FAILED',
      409,
      { branch: name, from },
    )
  }

  const head = await git(root, ['rev-parse', '--short', name])
  let checkedOut = false
  let warning = ''
  if (input.checkout === true) {
    const switched = await git(root, ['checkout', name], { timeout: 120_000, env: {} })
    checkedOut = switched.ok
    if (!switched.ok) {
      warning = plainHint(`${switched.stdout}\n${switched.stderr}`) || '切换失败，分支已创建但没有切过去。'
    }
  }
  return {
    branch: name,
    from,
    created: true,
    checkedOut,
    warning,
    head: head.ok ? head.stdout.trim() : '',
    output: `${created.stdout}${created.stderr}`.trim(),
  }
}

async function gitStashForSwitch(root, message) {
  const before = await git(root, ['rev-parse', '-q', '--verify', 'refs/stash'])
  const result = await git(root, ['stash', 'push', '--include-untracked', '-m', message], {
    timeout: 180_000,
    env: {},
  })
  if (!result.ok) {
    throw new ScmError(
      plainHint(`${result.stdout}\n${result.stderr}`) || '暂存未提交的改动失败。',
      'STASH_FAILED',
      409,
      result.stderr,
    )
  }
  const after = await git(root, ['rev-parse', '-q', '--verify', 'refs/stash'])
  // "No local changes to save" also exits 0; the stash ref is the only reliable
  // signal that a new entry was actually created.
  return before.ok !== after.ok || (before.ok && after.ok && before.stdout.trim() !== after.stdout.trim())
}

/**
 * Switch branches. With `stash: true` a dirty working tree (including untracked
 * files) is parked first and restored on the other side, so a multi-module
 * batch switch does not stop at the first repo with half-finished edits. If the
 * checkout itself fails the stash is put back immediately; if restoring later
 * conflicts, the stash entry is kept and `stashConflict` tells the caller.
 */
export async function gitCheckout(root, branch, options = {}) {
  let target = validateCheckoutTarget(branch)
  if (target.startsWith('origin/')) target = target.slice('origin/'.length)
  const localRef = await git(root, ['show-ref', '--verify', '--quiet', `refs/heads/${target}`])
  const remoteRef = await git(root, ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${target}`])
  let stashed = false
  if (options.stash === true) {
    const dirty = await git(root, ['status', '--porcelain'])
    if (dirty.ok && dirty.stdout.trim()) {
      stashed = await gitStashForSwitch(root, options.stashMessage || `codecommit: 切换到 ${target} 前暂存`)
    }
  }
  let result
  try {
    if (!localRef.ok && remoteRef.ok) {
      result = await gitOk(root, ['checkout', '-b', target, '--track', `origin/${target}`], {
        timeout: 120_000,
        env: {},
      })
    } else {
      result = await gitOk(root, ['checkout', target], { timeout: 120_000, env: {} })
    }
  } catch (error) {
    if (stashed) {
      await git(root, ['stash', 'pop'], { timeout: 180_000, env: {} })
      throw error
    }
    const raw = `${error?.detail || ''}\n${error?.message || ''}`
    if (/would be overwritten|commit your changes|stash them|untracked working tree files/i.test(raw)) {
      throw new ScmError(
        '工作区有未提交的改动，切换分支会覆盖它们。勾选「先暂存未提交的改动」再切换，或先提交这些改动。',
        'CHECKOUT_DIRTY',
        409,
        raw,
      )
    }
    throw error
  }
  let stashConflict = false
  if (stashed) {
    const pop = await git(root, ['stash', 'pop'], { timeout: 180_000, env: {} })
    if (!pop.ok) stashConflict = true
  }
  return {
    branch: target,
    createdFromRemote: !localRef.ok && remoteRef.ok,
    stashed,
    stashConflict,
    output: `${result.stdout}${result.stderr}`.trim(),
  }
}
