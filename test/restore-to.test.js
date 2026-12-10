import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { gitRestoreTo, gitStatus } from '../lib/git.js'

function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'core.quotepath=false', ...args], { cwd, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(result.stderr || result.stdout)
  return result.stdout.trim()
}

async function exists(path) {
  return access(path).then(() => true, () => false)
}

async function makeRepo() {
  const work = await mkdtemp(join(tmpdir(), 'dsh-codecommit-restore-'))
  const remote = await mkdtemp(join(tmpdir(), 'dsh-codecommit-restore-remote-'))
  git(work, 'init', '-b', 'main')
  git(work, 'config', 'user.name', 'Code Commit Test')
  git(work, 'config', 'user.email', 'codecommit@example.invalid')
  await writeFile(join(work, 'tracked.txt'), 'remote\n', 'utf8')
  await writeFile(join(work, 'gone.txt'), 'remote\n', 'utf8')
  git(work, 'add', '--', 'tracked.txt', 'gone.txt')
  git(work, 'commit', '-m', 'base')
  git(remote, 'init', '--bare')
  git(work, 'remote', 'add', 'origin', remote)
  git(work, 'push', '-u', 'origin', 'main')
  git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/main')
  return { work, remote }
}

test('restores an edited file to the version the remote has', async () => {
  const { work, remote } = await makeRepo()
  try {
    // A commit that only exists locally: the remote still holds "remote".
    await writeFile(join(work, 'tracked.txt'), 'local\n', 'utf8')
    git(work, 'add', '--', 'tracked.txt')
    git(work, 'commit', '-m', 'local edit')
    await writeFile(join(work, 'tracked.txt'), 'working\n', 'utf8')

    const result = await gitRestoreTo(work, ['tracked.txt'], { source: 'upstream' })
    assert.equal(result.rev, 'origin/main')
    assert.deepEqual(result.restored, ['tracked.txt'])
    assert.match(await readFile(join(work, 'tracked.txt'), 'utf8'), /^remote\r?\n$/)
    // The worktree now matches the remote, but HEAD still holds the local commit:
    // the difference shows up as a *staged* change (index = remote content).
    const status = await gitStatus(work)
    const entry = status.files.find(file => file.path === 'tracked.txt')
    assert.equal(entry?.staged, true)
    assert.equal(entry?.unstaged, false)
  } finally {
    await rm(work, { recursive: true, force: true })
    await rm(remote, { recursive: true, force: true })
  }
})

test('deletes files the remote does not have', async () => {
  const { work, remote } = await makeRepo()
  try {
    await writeFile(join(work, 'brand-new.txt'), 'draft\n', 'utf8')
    git(work, 'add', '--', 'brand-new.txt')
    await writeFile(join(work, 'untracked.txt'), 'draft\n', 'utf8')
    git(work, 'rm', '--quiet', '--', 'gone.txt')

    const result = await gitRestoreTo(work, ['brand-new.txt', 'untracked.txt', 'gone.txt'], { source: 'upstream' })
    assert.deepEqual(result.removed.sort(), ['brand-new.txt', 'untracked.txt'])
    assert.deepEqual(result.restored, ['gone.txt'])
    assert.equal(await exists(join(work, 'brand-new.txt')), false)
    assert.equal(await exists(join(work, 'untracked.txt')), false)
    assert.match(await readFile(join(work, 'gone.txt'), 'utf8'), /^remote\r?\n$/)
    const status = await gitStatus(work)
    assert.equal(status.files.length, 0)
  } finally {
    await rm(work, { recursive: true, force: true })
    await rm(remote, { recursive: true, force: true })
  }
})

test('restores to HEAD when asked for the last commit', async () => {
  const { work, remote } = await makeRepo()
  try {
    await writeFile(join(work, 'tracked.txt'), 'committed\n', 'utf8')
    git(work, 'add', '--', 'tracked.txt')
    git(work, 'commit', '-m', 'committed')
    await writeFile(join(work, 'tracked.txt'), 'scratch\n', 'utf8')

    const result = await gitRestoreTo(work, ['tracked.txt'], { source: 'head' })
    assert.equal(result.rev, 'HEAD')
    assert.match(await readFile(join(work, 'tracked.txt'), 'utf8'), /^committed\r?\n$/)
  } finally {
    await rm(work, { recursive: true, force: true })
    await rm(remote, { recursive: true, force: true })
  }
})

test('refuses to restore to a remote when the branch has no upstream', async () => {
  const work = await mkdtemp(join(tmpdir(), 'dsh-codecommit-restore-noup-'))
  try {
    git(work, 'init', '-b', 'main')
    git(work, 'config', 'user.name', 'Code Commit Test')
    git(work, 'config', 'user.email', 'codecommit@example.invalid')
    await writeFile(join(work, 'a.txt'), 'one\n', 'utf8')
    git(work, 'add', '--', 'a.txt')
    git(work, 'commit', '-m', 'only')

    await assert.rejects(
      () => gitRestoreTo(work, ['a.txt'], { source: 'upstream' }),
      error => error.code === 'NO_UPSTREAM' && /上游分支/.test(error.message),
    )
  } finally {
    await rm(work, { recursive: true, force: true })
  }
})
