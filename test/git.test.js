import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  gitBlame,
  gitCheckout,
  gitCommit,
  gitDiff,
  gitPush,
  gitRestore,
  gitStage,
  gitStatus,
  gitUndoLastCommit,
  gitUpdate,
} from '../lib/git.js'

function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd,
    encoding: 'utf8',
  })
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`)
  }
  return result.stdout.trim()
}

async function makeRepo(root) {
  await mkdir(root, { recursive: true })
  git(root, 'init', '-b', 'main')
  git(root, 'config', 'user.name', 'Code Commit Test')
  git(root, 'config', 'user.email', 'codecommit@example.invalid')
  await writeFile(join(root, 'app.txt'), 'line one\nline two\n', 'utf8')
  git(root, 'add', '--', 'app.txt')
  git(root, 'commit', '-m', 'initial')
}

test('reads changes, commits only selected files, and reports ahead state', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-git-'))
  try {
    await makeRepo(root)
    await writeFile(join(root, 'app.txt'), 'line one changed\nline two\n', 'utf8')
    await writeFile(join(root, 'notes.txt'), 'untracked\n', 'utf8')

    const before = await gitStatus(root)
    assert.equal(before.clean, false)
    assert.equal(before.counts.changed, 2)
    assert.equal(before.files.find(file => file.path === 'app.txt').status, 'M')
    assert.equal(before.files.find(file => file.path === 'notes.txt').untracked, true)

    const diff = await gitDiff(root, 'notes.txt')
    assert.match(diff.diff, /\+untracked/)

    await gitCommit(root, ['app.txt'], 'update app')
    const after = await gitStatus(root)
    assert.equal(after.files.some(file => file.path === 'app.txt'), false)
    assert.equal(after.files.some(file => file.path === 'notes.txt'), true)
    assert.equal(after.ahead, 0)

    await gitStage(root, ['notes.txt'])
    const staged = await gitStatus(root)
    assert.equal(staged.files.find(file => file.path === 'notes.txt').staged, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('detects and resolves a real merge conflict', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-conflict-'))
  try {
    await makeRepo(root)
    git(root, 'checkout', '-b', 'feature')
    await writeFile(join(root, 'app.txt'), 'line one\nline two from feature\n', 'utf8')
    git(root, 'commit', '-am', 'feature change')
    git(root, 'checkout', 'main')
    await writeFile(join(root, 'app.txt'), 'line one\nline two from main\n', 'utf8')
    git(root, 'commit', '-am', 'main change')

    const merge = spawnSync('git', ['merge', 'feature'], { cwd: root, encoding: 'utf8' })
    assert.notEqual(merge.status, 0)

    const status = await gitStatus(root)
    assert.equal(status.counts.conflicted, 1)
    const content = await readFile(join(root, 'app.txt'), 'utf8')
    assert.match(content, /<<<<<<< HEAD/)

    await gitStage(root, ['app.txt'])
    const resolved = await gitStatus(root)
    assert.equal(resolved.counts.conflicted, 0)
    assert.equal(resolved.files.some(file => file.path === 'app.txt' && file.staged), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('pushes a branch to a local bare remote and creates upstream', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-push-'))
  const remote = await mkdtemp(join(tmpdir(), 'dsh-codecommit-remote-'))
  try {
    await makeRepo(root)
    git(remote, 'init', '--bare')
    git(root, 'remote', 'add', 'origin', remote)

    const first = await gitPush(root, { remote: 'origin' })
    assert.equal(first.setUpstream, true)
    assert.match(first.remote, /origin/)

    await writeFile(join(root, 'app.txt'), 'line one\nline two pushed\n', 'utf8')
    await gitCommit(root, ['app.txt'], 'second commit')
    const afterCommit = await gitStatus(root)
    assert.equal(afterCommit.ahead, 1)
    const second = await gitPush(root, { remote: 'origin' })
    assert.equal(second.setUpstream, false)
    const afterPush = await gitStatus(root)
    assert.equal(afterPush.ahead, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(remote, { recursive: true, force: true })
  }
})

test('commits a large selection through the pathspec file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-many-'))
  try {
    await makeRepo(root)
    const paths = []
    for (let index = 0; index < 120; index += 1) {
      const path = `bulk/file-${String(index).padStart(3, '0')}.txt`
      await mkdir(join(root, 'bulk'), { recursive: true })
      await writeFile(join(root, path), `content ${index}\n`, 'utf8')
      paths.push(path)
    }
    await gitCommit(root, paths, 'add bulk files')
    const status = await gitStatus(root)
    assert.equal(status.files.some(file => file.path.startsWith('bulk/')), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('undoes a stopped-tracking deletion and unstages a staged addition', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-restore-'))
  try {
    await makeRepo(root)
    // The rule is what "忽略 + 停止跟踪" writes, and it is exactly why the file
    // no longer shows up as untracked after its index entry is dropped.
    await writeFile(join(root, '.gitignore'), '/app.txt\n', 'utf8')
    git(root, 'add', '--', '.gitignore')
    git(root, 'commit', '-m', 'ignore app')
    git(root, 'update-index', '--force-remove', '--', 'app.txt')
    await writeFile(join(root, 'fresh.txt'), 'new\n', 'utf8')
    git(root, 'add', '--', 'fresh.txt')

    const before = await gitStatus(root)
    assert.equal(before.files.find(file => file.path === 'app.txt').index, 'D')
    assert.equal(before.files.find(file => file.path === 'fresh.txt').index, 'A')

    const result = await gitRestore(root, ['app.txt', 'fresh.txt'])
    assert.deepEqual(result.restored, ['app.txt'])
    assert.deepEqual(result.unstaged, ['fresh.txt'])

    const after = await gitStatus(root)
    assert.equal(after.files.some(file => file.path === 'app.txt'), false)
    assert.equal(after.files.find(file => file.path === 'fresh.txt').untracked, true)
    assert.match(await readFile(join(root, 'app.txt'), 'utf8'), /^line one\r?\nline two\r?\n$/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('throws away local edits and brings a deleted file back', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-discard-'))
  try {
    await makeRepo(root)
    await writeFile(join(root, 'app.txt'), 'rewritten\n', 'utf8')
    await rm(join(root, 'gone.txt'), { force: true })
    await writeFile(join(root, 'gone.txt'), 'to be deleted\n', 'utf8')
    git(root, 'add', '--', 'gone.txt')
    git(root, 'commit', '-m', 'add gone')
    await rm(join(root, 'gone.txt'))

    const result = await gitRestore(root, ['app.txt', 'gone.txt'])
    assert.deepEqual(result.restored.sort(), ['app.txt', 'gone.txt'])
    const after = await gitStatus(root)
    assert.equal(after.clean, true)
    assert.match(await readFile(join(root, 'app.txt'), 'utf8'), /^line one\r?\nline two\r?\n$/)
    assert.match(await readFile(join(root, 'gone.txt'), 'utf8'), /^to be deleted\r?\n$/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('unstages everything before the first commit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-unborn-'))
  try {
    await mkdir(root, { recursive: true })
    git(root, 'init', '-b', 'main')
    await writeFile(join(root, 'first.txt'), 'hello\n', 'utf8')
    git(root, 'add', '--', 'first.txt')

    const result = await gitRestore(root, ['first.txt'])
    assert.equal(result.headless, true)
    const after = await gitStatus(root)
    assert.equal(after.files.find(file => file.path === 'first.txt').untracked, true)
    assert.equal(await readFile(join(root, 'first.txt'), 'utf8'), 'hello\n')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('commits an ignored cached deletion without refusing the whole batch', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-ignored-del-'))
  try {
    await makeRepo(root)
    await writeFile(join(root, 'dropped.txt'), 'keep me\n', 'utf8')
    git(root, 'add', '--', 'dropped.txt')
    git(root, 'commit', '-m', 'add dropped')
    // The file stays on disk, the ignore rule is new, the index entry is gone.
    await writeFile(join(root, '.gitignore'), '/dropped.txt\n', 'utf8')
    git(root, 'rm', '--cached', '--', 'dropped.txt')

    const before = await gitStatus(root)
    const row = before.files.find(file => file.path === 'dropped.txt')
    assert.equal(row.status, 'D')
    assert.equal(row.staged, true)

    const result = await gitCommit(root, ['dropped.txt', '.gitignore'], 'stop tracking dropped')
    assert.equal(result.wholeIndex, true)
    const after = await gitStatus(root)
    assert.equal(after.files.some(file => file.path === 'dropped.txt'), false)
    assert.equal(await readFile(join(root, 'dropped.txt'), 'utf8'), 'keep me\n')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('skips ignored untracked files instead of failing the commit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-ignored-new-'))
  try {
    await makeRepo(root)
    await writeFile(join(root, '.gitignore'), '/ignored.log\n', 'utf8')
    await writeFile(join(root, 'ignored.log'), 'noise\n', 'utf8')
    await writeFile(join(root, 'other.txt'), 'real change\n', 'utf8')

    // A stale list can still hand both paths over; the ignored one must not
    // abort `git add` for the file the user actually picked.
    const result = await gitCommit(root, ['other.txt', 'ignored.log'], 'add other')
    assert.equal(result.wholeIndex, false)
    const after = await gitStatus(root)
    assert.equal(after.files.some(file => file.path === 'other.txt'), false)
    assert.equal(after.files.some(file => file.path === 'ignored.log'), false)
    assert.equal(await readFile(join(root, 'ignored.log'), 'utf8'), 'noise\n')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('commits a cached deletion alone and leaves unrelated staged work staged', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-ignored-busy-'))
  try {
    await makeRepo(root)
    await writeFile(join(root, 'dropped.txt'), 'keep me\n', 'utf8')
    git(root, 'add', '--', 'dropped.txt')
    git(root, 'commit', '-m', 'add dropped')
    await writeFile(join(root, '.gitignore'), '/dropped.txt\n', 'utf8')
    git(root, 'rm', '--cached', '--', 'dropped.txt')
    await writeFile(join(root, 'stray.txt'), 'staged elsewhere\n', 'utf8')
    git(root, 'add', '--', 'stray.txt')

    const result = await gitCommit(root, ['dropped.txt'], 'only dropped')
    assert.equal(result.wholeIndex, false)
    assert.equal(result.partialIndex, true)
    assert.equal(result.committedDeletions, 1)
    assert.equal(git(root, 'log', '-1', '--pretty=%s'), 'only dropped')
    assert.equal(git(root, 'ls-tree', '--name-only', 'HEAD').includes('dropped.txt'), false)
    assert.equal(await readFile(join(root, 'dropped.txt'), 'utf8'), 'keep me\n')
    // The unrelated staged addition must still sit in the index.
    assert.equal(git(root, 'diff', '--cached', '--name-only'), 'stray.txt')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('commits a staged deletion together with selected edits and leaves other staged files alone', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-deleted-'))
  try {
    await makeRepo(root)
    await writeFile(join(root, 'gone.txt'), 'bye\n', 'utf8')
    await writeFile(join(root, 'other.txt'), 'other\n', 'utf8')
    git(root, 'add', '--', 'gone.txt', 'other.txt')
    git(root, 'commit', '-m', 'add both')
    // The file is removed and its deletion staged, exactly like the UI does.
    await rm(join(root, 'gone.txt'))
    await gitStage(root, ['gone.txt'])
    assert.equal(git(root, 'status', '--porcelain', '--', 'gone.txt'), 'D  gone.txt')
    // Staging an already staged deletion again must stay a quiet no-op instead
    // of failing with "pathspec 'gone.txt' did not match any files".
    const restage = await gitStage(root, ['gone.txt'])
    assert.deepEqual(restage.staged, [])
    assert.deepEqual(restage.vanished, ['gone.txt'])

    await writeFile(join(root, 'app.txt'), 'line one\nline two edited\n', 'utf8')
    await writeFile(join(root, 'other.txt'), 'other staged\n', 'utf8')
    git(root, 'add', '--', 'other.txt')

    const result = await gitCommit(root, ['gone.txt', 'app.txt'], 'drop gone and edit app')
    assert.equal(result.wholeIndex, false)
    assert.equal(result.partialIndex, true)
    assert.equal(result.committedDeletions, 1)
    assert.equal(git(root, 'log', '-1', '--pretty=%s'), 'drop gone and edit app')
    const files = git(root, 'show', '--name-status', '--format=', 'HEAD')
    assert.match(files, /^D\tgone\.txt$/m)
    assert.match(files, /^M\tapp\.txt$/m)
    assert.doesNotMatch(files, /other\.txt/)
    // Unselected staged edit is untouched and the committed entries are clean.
    assert.equal(git(root, 'diff', '--cached', '--name-only'), 'other.txt')
    assert.equal(git(root, 'status', '--porcelain', '--', 'gone.txt', 'app.txt'), '')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

async function makeDivergedPair(base) {
  const origin = join(base, 'origin.git')
  const mine = join(base, 'mine')
  const theirs = join(base, 'theirs')
  await mkdir(origin, { recursive: true })
  git(origin, 'init', '--bare', '-b', 'main')

  await mkdir(mine, { recursive: true })
  git(base, 'clone', origin, mine)
  git(mine, 'config', 'user.name', 'Mine')
  git(mine, 'config', 'user.email', 'mine@example.invalid')
  await writeFile(join(mine, 'app.txt'), 'line one\nline two\n', 'utf8')
  git(mine, 'add', '--', 'app.txt')
  git(mine, 'commit', '-m', 'initial')
  git(mine, 'push', '-u', 'origin', 'main')

  git(base, 'clone', origin, theirs)
  git(theirs, 'config', 'user.name', 'Theirs')
  git(theirs, 'config', 'user.email', 'theirs@example.invalid')
  await writeFile(join(theirs, 'remote.txt'), 'from the other machine\n', 'utf8')
  git(theirs, 'add', '--', 'remote.txt')
  git(theirs, 'commit', '-m', 'remote work')
  git(theirs, 'push', 'origin', 'main')

  await writeFile(join(mine, 'local.txt'), 'done locally\n', 'utf8')
  git(mine, 'add', '--', 'local.txt')
  git(mine, 'commit', '-m', 'local work')
  git(mine, 'fetch', 'origin')
  return { mine, theirs }
}

test('reports a diverged pull instead of dumping git hints', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-codecommit-diverged-'))
  try {
    const { mine } = await makeDivergedPair(base)
    await assert.rejects(
      () => gitUpdate(mine),
      error => {
        assert.equal(error.code, 'UPDATE_DIVERGED')
        assert.equal(error.status, 409)
        assert.equal(error.meta.ahead, 1)
        assert.equal(error.meta.behind, 1)
        assert.equal(error.meta.upstream, 'origin/main')
        assert.match(error.message, /分叉/)
        // The merged sentence must not keep git's repeated "hint: hint:" noise.
        assert.doesNotMatch(error.message, /hint:/)
        return true
      },
    )
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('rebases local work onto the remote when asked', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-codecommit-rebase-'))
  try {
    const { mine } = await makeDivergedPair(base)
    const result = await gitUpdate(mine, 'rebase')
    assert.equal(result.strategy, 'rebase')
    assert.equal(result.upstream, 'origin/main')
    // Both files survive and history is linear: one commit on top of the other.
    assert.equal(git(mine, 'log', '--oneline').split('\n').length, 3)
    assert.match(await readFile(join(mine, 'remote.txt'), 'utf8'), /^from the other machine\r?\n$/)
    assert.match(await readFile(join(mine, 'local.txt'), 'utf8'), /^done locally\r?\n$/)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('merges the remote when asked instead of rebasing', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-codecommit-merge-'))
  try {
    const { mine } = await makeDivergedPair(base)
    const result = await gitUpdate(mine, 'merge')
    assert.equal(result.strategy, 'merge')
    const log = git(mine, 'log', '--oneline', '--merges')
    assert.match(log, /Merge/)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('flags a rebase that hits a conflict', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-codecommit-conflict-'))
  try {
    const { mine, theirs } = await makeDivergedPair(base)
    // Both sides rewrite the same line of app.txt, so the rebase must stop.
    await writeFile(join(mine, 'app.txt'), 'line one\nmine\n', 'utf8')
    git(mine, 'commit', '-am', 'local edit')
    await writeFile(join(theirs, 'app.txt'), 'line one\ntheirs\n', 'utf8')
    git(theirs, 'commit', '-am', 'remote edit')
    git(theirs, 'push', 'origin', 'main')
    git(mine, 'fetch', 'origin')

    await assert.rejects(
      () => gitUpdate(mine, 'rebase'),
      error => {
        assert.equal(error.code, 'UPDATE_CONFLICT')
        assert.match(error.message, /冲突/)
        return true
      },
    )
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('update adopts a same-named remote branch instead of deadlocking a rejected push', async () => {
  // The loop: push is rejected with 先更新, update answers 没有 upstream, the
  // dialog returns forever. A branch pushed once without -u is enough to hit it.
  const author = await mkdtemp(join(tmpdir(), 'dsh-codecommit-adopt-author-'))
  const clone = await mkdtemp(join(tmpdir(), 'dsh-codecommit-adopt-clone-'))
  const remote = await mkdtemp(join(tmpdir(), 'dsh-codecommit-adopt-remote-'))
  try {
    await makeRepo(author)
    git(remote, 'init', '--bare')
    git(author, 'remote', 'add', 'origin', remote)
    git(author, 'push', '-u', 'origin', 'main')
    git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/main')
    git(author, 'checkout', '-b', 'mock')
    git(author, 'push', 'origin', 'mock')

    git(clone, 'clone', remote, '.')
    git(clone, 'config', 'user.name', 'Code Commit Test')
    git(clone, 'config', 'user.email', 'codecommit@example.invalid')
    git(clone, 'checkout', 'mock')
    // Exactly the state a `push origin mock` (no -u) leaves behind.
    git(clone, 'branch', '--unset-upstream')

    await writeFile(join(author, 'app.txt'), 'line one\nline two from author\n', 'utf8')
    git(author, 'commit', '-am', 'author moved on')
    git(author, 'push', 'origin', 'mock')

    await assert.rejects(() => gitPush(clone, { remote: 'origin' }), /先更新/)

    const updated = await gitUpdate(clone)
    assert.equal(updated.fetchedWithoutUpstream, false)
    assert.equal(updated.upstreamAdopted, true)
    assert.equal(updated.upstream, 'origin/mock')
    assert.equal(git(clone, 'rev-parse', '--abbrev-ref', 'mock@{u}'), 'origin/mock')
    assert.match(await readFile(join(clone, 'app.txt'), 'utf8'), /author/)

    // The retry the UI now does automatically: nothing left to reject.
    const pushed = await gitPush(clone, { remote: 'origin' })
    assert.equal(pushed.setUpstream, false)
    assert.equal(pushed.branch, 'mock')
    assert.equal(git(clone, 'rev-parse', '--short', 'mock'), git(clone, 'rev-parse', '--short', 'origin/mock'))
  } finally {
    await rm(author, { recursive: true, force: true })
    await rm(clone, { recursive: true, force: true })
    await rm(remote, { recursive: true, force: true })
  }
})

test('push goes to the upstream branch, not a same-named one', async () => {
  // With push.default = simple a renamed pairing either errors out or pushes a
  // ref that `pull` never reads, so "updated" and "still rejected" coexist.
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-push-upstream-'))
  const remote = await mkdtemp(join(tmpdir(), 'dsh-codecommit-push-upstream-remote-'))
  try {
    await makeRepo(root)
    git(remote, 'init', '--bare')
    git(root, 'remote', 'add', 'origin', remote)
    git(root, 'push', '-u', 'origin', 'main')
    git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/main')

    git(root, 'checkout', '-b', 'mock')
    git(root, 'branch', '--set-upstream-to=origin/main', 'mock')
    await writeFile(join(root, 'app.txt'), 'line one\nline two mock\n', 'utf8')
    git(root, 'commit', '-am', 'mock work')

    const pushed = await gitPush(root, { remote: 'origin' })
    assert.equal(pushed.remote, 'origin')
    assert.equal(pushed.branch, 'main')
    assert.equal(git(remote, 'rev-parse', '--abbrev-ref', 'main'), 'main')
    assert.equal(git(remote, 'log', '-1', '--format=%s', 'refs/heads/main'), 'mock work')
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(remote, { recursive: true, force: true })
  }
})

/** A bare repository that answers like GitLab's pre-receive hook. */
async function makeGuardedRemote(dir, script) {
  git(dir, 'init', '--bare')
  git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/main')
  const hook = join(dir, 'hooks', 'pre-receive')
  await writeFile(hook, `#!/bin/sh\n${script}\n`, 'utf8')
  await chmod(hook, 0o755)
}

test('bootstraps the default branch before pushing to an empty gitlab project', async () => {
  // GitLab refuses every branch while the project has no default branch
  // ("A default branch (e.g. main) does not yet exist") and answers with
  // `[remote rejected] (pre-receive hook declined)`. Treating that as "you are
  // behind" is what kept telling the user to create an upstream forever.
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-default-'))
  const remote = await mkdtemp(join(tmpdir(), 'dsh-codecommit-default-remote-'))
  try {
    await makeGuardedRemote(remote, [
      'while read old new ref; do',
      '  case "$ref" in refs/heads/main) continue ;; esac',
      '  if ! git rev-parse --verify --quiet refs/heads/main >/dev/null; then',
      '    echo "GitLab:         "',
      '    echo "GitLab: A default branch (e.g. main) does not yet exist for demo/project"',
      '    echo "GitLab: Ask a project Owner or Maintainer to create a default branch:"',
      '    echo "GitLab:   http://git.example/demo/project/-/project_members"',
      '    exit 1',
      '  fi',
      'done',
    ].join('\n'))
    await makeRepo(root)
    git(root, 'remote', 'add', 'origin', remote)
    // Here `main` and `mock` share a commit, exactly like the reported repo.
    git(root, 'checkout', '-b', 'mock')

    const pushed = await gitPush(root, { remote: 'origin' })
    assert.equal(pushed.bootstrapped, 'main')
    assert.equal(pushed.setUpstream, true)
    assert.equal(git(remote, 'rev-parse', '--verify', 'refs/heads/main').length > 0, true)
    assert.equal(git(remote, 'rev-parse', '--verify', 'refs/heads/mock').length > 0, true)
    assert.equal(git(root, 'rev-parse', '--abbrev-ref', 'mock@{u}'), 'origin/mock')
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(remote, { recursive: true, force: true })
  }
})

test('a hook rejection is not sold as "pull first"', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-hook-'))
  const remote = await mkdtemp(join(tmpdir(), 'dsh-codecommit-hook-remote-'))
  try {
    await makeGuardedRemote(remote, [
      'echo "GitLab: You are not allowed to push code to protected branches on this project."',
      'exit 1',
    ].join('\n'))
    await makeRepo(root)
    git(root, 'remote', 'add', 'origin', remote)

    await assert.rejects(
      () => gitPush(root, { remote: 'origin' }),
      error => {
        assert.equal(error.code, 'PUSH_REMOTE_REFUSED')
        assert.match(error.message, /protected branches/)
        return true
      },
    )
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(remote, { recursive: true, force: true })
  }
})

test('amend rewrites only the selected files and leaves other staged work alone', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-amend-'))
  try {
    await makeRepo(root)
    await writeFile(join(root, 'app.txt'), 'line one\nline two v2\n', 'utf8')
    await gitCommit(root, ['app.txt'], 'second commit')

    await writeFile(join(root, 'app.txt'), 'line one\nline two v3\n', 'utf8')
    await writeFile(join(root, 'notes.txt'), 'staged but not selected\n', 'utf8')
    git(root, 'add', '--', 'notes.txt')

    const result = await gitCommit(root, ['app.txt'], 'second commit amended', { amend: true })
    assert.equal(result.wholeIndex, false)
    assert.equal(git(root, 'log', '-1', '--pretty=%s'), 'second commit amended')
    assert.equal(git(root, 'rev-list', '--count', 'HEAD'), '2')
    assert.match(git(root, 'show', 'HEAD:app.txt'), /v3/)
    assert.equal(git(root, 'ls-tree', '--name-only', 'HEAD').includes('notes.txt'), false)
    // The unselected staged file must still sit in the index, untouched.
    assert.equal(git(root, 'diff', '--cached', '--name-only'), 'notes.txt')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('amend and undo refuse a HEAD a remote branch already contains', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-rewrite-'))
  const remote = await mkdtemp(join(tmpdir(), 'dsh-codecommit-rewrite-remote-'))
  try {
    await makeRepo(root)
    git(remote, 'init', '--bare')
    git(root, 'remote', 'add', 'origin', remote)
    git(root, 'push', '-u', 'origin', 'main')
    git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/main')
    // A second commit so HEAD has a parent: undo must fail because the branch
    // is already on the remote, not because HEAD is the root commit.
    await writeFile(join(root, 'app.txt'), 'line one\nline two v2\n', 'utf8')
    await gitCommit(root, ['app.txt'], 'second pushed')
    git(root, 'push', 'origin', 'main')

    await writeFile(join(root, 'app.txt'), 'changed\n', 'utf8')
    await assert.rejects(
      () => gitCommit(root, ['app.txt'], 'nope', { amend: true }),
      error => {
        assert.equal(error.code, 'AMEND_PUSHED')
        return true
      },
    )
    await assert.rejects(
      () => gitUndoLastCommit(root),
      error => {
        assert.equal(error.code, 'UNDO_PUSHED')
        return true
      },
    )
    assert.equal(git(root, 'rev-list', '--count', 'HEAD'), '2')
    assert.match(git(root, 'status', '--porcelain'), /^M app\.txt$/m)
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(remote, { recursive: true, force: true })
  }
})

test('undo last commit keeps every file change in the working tree', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-undo-'))
  try {
    await makeRepo(root)
    await assert.rejects(
      () => gitUndoLastCommit(root),
      error => {
        assert.equal(error.code, 'UNDO_ROOT_COMMIT')
        return true
      },
    )
    await writeFile(join(root, 'app.txt'), 'line one\nline two\nline three\n', 'utf8')
    await gitCommit(root, ['app.txt'], 'second')
    const undone = await gitUndoLastCommit(root)
    assert.equal(undone.undone.subject, 'second')
    assert.equal(git(root, 'rev-list', '--count', 'HEAD'), '1')
    assert.match(git(root, 'status', '--porcelain'), /^M app\.txt$/m)
    assert.match(await readFile(join(root, 'app.txt'), 'utf8'), /line three/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})


test('blame reports per-line commit info and marks uncommitted lines', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-blame-'))
  try {
    await makeRepo(root)
    await writeFile(join(root, 'app.txt'), 'line one\nline two v2\n', 'utf8')
    git(root, 'commit', '-am', 'second')
    await writeFile(join(root, 'app.txt'), 'line one\nline two v2\nline three local\n', 'utf8')
    const result = await gitBlame(root, 'app.txt')
    assert.equal(result.lines.length, 3)
    assert.equal(result.lines[0].author, 'Code Commit Test')
    assert.equal(result.lines[0].summary, 'initial')
    assert.equal(result.lines[1].summary, 'second')
    assert.match(result.lines[1].shortHash, /^[0-9a-f]{7}$/)
    assert.equal(result.lines[0].hash.startsWith('0000000'), false)
    assert.equal(result.lines[2].uncommitted, true)
    assert.equal(result.lines[2].hash, '')
    await writeFile(join(root, 'fresh.txt'), 'new\n', 'utf8')
    await assert.rejects(() => gitBlame(root, 'fresh.txt'), error => error.code === 'BLAME_UNTRACKED')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('checkout with stash parks dirty edits, restores them and flags conflicts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-stash-'))
  try {
    await makeRepo(root)
    git(root, 'checkout', '-b', 'feature')
    await writeFile(join(root, 'app.txt'), 'feature line\n', 'utf8')
    git(root, 'commit', '-am', 'feature tweak')
    git(root, 'checkout', 'main')

    await writeFile(join(root, 'notes.txt'), 'untracked note\n', 'utf8')
    const carried = await gitCheckout(root, 'feature', { stash: true })
    assert.equal(carried.stashed, true)
    assert.equal(carried.stashConflict, false)
    assert.equal(git(root, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feature')
    assert.equal((await readFile(join(root, 'notes.txt'), 'utf8')).replace(/\r\n/g, '\n'), 'untracked note\n')
    assert.equal(git(root, 'stash', 'list'), '')

    await writeFile(join(root, 'app.txt'), 'dirty local\n', 'utf8')
    await assert.rejects(
      () => gitCheckout(root, 'main'),
      error => {
        assert.equal(error.code, 'CHECKOUT_DIRTY')
        assert.match(error.message, /先暂存/)
        return true
      },
    )
    assert.equal(git(root, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feature')

    const conflicted = await gitCheckout(root, 'main', { stash: true })
    assert.equal(conflicted.stashed, true)
    assert.equal(conflicted.stashConflict, true)
    assert.equal(git(root, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main')
    assert.match(git(root, 'status', '--porcelain'), /^UU app\.txt$/m)
    assert.match(git(root, 'stash', 'list'), /codecommit: 切换到 main 前暂存/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
