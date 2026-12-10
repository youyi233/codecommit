import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  gitCommit,
  gitDiff,
  gitPush,
  gitRestore,
  gitStage,
  gitStatus,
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

test('refuses a whole-index commit when unrelated changes are staged', async () => {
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

    await assert.rejects(
      () => gitCommit(root, ['dropped.txt'], 'only dropped'),
      error => error.code === 'IGNORED_DELETION_NEEDS_FULL_COMMIT',
    )
    // Nothing was committed behind the user's back.
    const log = git(root, 'log', '--oneline', '--max-count=1')
    assert.match(log, /add dropped$/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
