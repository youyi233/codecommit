import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { gitRebaseAction, gitStatus, gitUpdate } from '../lib/git.js'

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

/** Mine and theirs share an origin, then both commit - a guaranteed divergence. */
async function makeDivergedPair(base) {
  const origin = join(base, 'origin.git')
  const mine = join(base, 'mine')
  const theirs = join(base, 'theirs')
  await mkdir(origin, { recursive: true })
  git(origin, 'init', '--bare', '-b', 'main')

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

/** Paint both sides of app.txt differently so the rebase stops on a conflict. */
async function makeRebaseConflict(base) {
  const { mine, theirs } = await makeDivergedPair(base)
  await writeFile(join(mine, 'app.txt'), 'line one\nmine\n', 'utf8')
  git(mine, 'commit', '-am', 'local edit')
  await writeFile(join(theirs, 'app.txt'), 'line one\ntheirs\n', 'utf8')
  git(theirs, 'commit', '-am', 'remote edit')
  git(theirs, 'push', 'origin', 'main')
  git(mine, 'fetch', 'origin')
  const headBefore = git(mine, 'rev-parse', 'HEAD')
  await assert.rejects(() => gitUpdate(mine, 'rebase'), error => error.code === 'UPDATE_CONFLICT')
  return { mine, headBefore }
}

test('detects, continues and aborts a stopped rebase', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-codecommit-rebase-state-'))
  try {
    const { mine } = await makeRebaseConflict(base)

    const stopped = await gitStatus(mine)
    assert.equal(stopped.rebaseInProgress, true)
    assert.ok(stopped.counts.conflicted > 0)

    // Continuing with unresolved files must not quietly swallow the conflict.
    await assert.rejects(
      () => gitRebaseAction(mine, 'continue'),
      error => error.code === 'REBASE_UNRESOLVED',
    )

    await writeFile(join(mine, 'app.txt'), 'line one\nmerged\n', 'utf8')
    git(mine, 'add', '--', 'app.txt')
    const resumed = await gitRebaseAction(mine, 'continue')
    assert.equal(resumed.action, 'continue')
    assert.equal(resumed.rebaseInProgress, false)

    const after = await gitStatus(mine)
    assert.equal(after.counts.conflicted, 0)
    assert.equal(after.rebaseInProgress, false)
    assert.match(await readFile(join(mine, 'app.txt'), 'utf8'), /^line one\r?\nmerged\r?\n$/)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('aborts a stopped rebase and returns to the commit before it', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-codecommit-rebase-abort-'))
  try {
    const { mine, headBefore } = await makeRebaseConflict(base)

    const result = await gitRebaseAction(mine, 'abort')
    assert.equal(result.action, 'abort')
    assert.equal(result.rebaseInProgress, false)
    assert.equal(git(mine, 'rev-parse', 'HEAD'), headBefore)

    const status = await gitStatus(mine)
    assert.equal(status.counts.conflicted, 0)
    assert.equal(status.rebaseInProgress, false)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})
