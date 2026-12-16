import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { gitSequence, gitSequenceAction, gitStatus } from '../lib/git.js'

function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'core.quotepath=false', ...args], { cwd, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(result.stderr || result.stdout)
  return result.stdout.trim()
}

function gitAllowFail(cwd, ...args) {
  return spawnSync('git', args, { cwd, encoding: 'utf8' })
}

async function makeConflict() {
  const work = await mkdtemp(join(tmpdir(), 'dsh-codecommit-sequence-'))
  git(work, 'init', '-b', 'main')
  git(work, 'config', 'user.name', 'Code Commit Test')
  git(work, 'config', 'user.email', 'codecommit@example.invalid')
  await writeFile(join(work, 'a.txt'), 'base\n', 'utf8')
  git(work, 'add', '--', 'a.txt')
  git(work, 'commit', '-m', 'base')

  git(work, 'checkout', '-b', 'feature')
  await writeFile(join(work, 'a.txt'), 'feature\n', 'utf8')
  git(work, 'commit', '-am', 'feat: change a.txt')
  const hash = git(work, 'rev-parse', 'HEAD')

  git(work, 'checkout', 'main')
  await writeFile(join(work, 'a.txt'), 'main\n', 'utf8')
  git(work, 'commit', '-am', 'main: change a.txt')

  const picked = gitAllowFail(work, 'cherry-pick', '--no-edit', hash)
  assert.notEqual(picked.status, 0, 'cherry-pick should stop on a conflict')
  return { work, hash }
}

test('a stopped cherry-pick is not reported as a rebase', async () => {
  const { work } = await makeConflict()
  try {
    assert.equal(await gitSequence(work), 'cherry-pick')
    const status = await gitStatus(work)
    assert.equal(status.sequence, 'cherry-pick')
    assert.equal(status.rebaseInProgress, false)
    assert.equal(status.counts.conflicted, 1)
  } finally {
    await rm(work, { recursive: true, force: true })
  }
})

test('continuing a cherry-pick keeps the original commit message', async () => {
  const { work } = await makeConflict()
  try {
    await writeFile(join(work, 'a.txt'), 'merged\n', 'utf8')
    git(work, 'add', '--', 'a.txt')

    const result = await gitSequenceAction(work, 'continue')
    assert.equal(result.operation, 'cherry-pick')
    assert.equal(result.inProgress, null)
    assert.equal(git(work, 'log', '-1', '--pretty=%s'), 'feat: change a.txt')
    assert.equal(await gitSequence(work), null)
    const status = await gitStatus(work)
    assert.equal(status.counts.conflicted, 0)
    assert.equal(status.clean, true)
  } finally {
    await rm(work, { recursive: true, force: true })
  }
})

test('aborting a cherry-pick returns to the pre-pick commit', async () => {
  const { work } = await makeConflict()
  try {
    const before = git(work, 'rev-parse', 'HEAD')
    const result = await gitSequenceAction(work, 'abort')
    assert.equal(result.operation, 'cherry-pick')
    assert.equal(result.inProgress, null)
    assert.equal(git(work, 'rev-parse', 'HEAD'), before)
    assert.equal(await gitSequence(work), null)
  } finally {
    await rm(work, { recursive: true, force: true })
  }
})

test('refuses to continue a merge, which has no continue step', async () => {
  const work = await mkdtemp(join(tmpdir(), 'dsh-codecommit-sequence-merge-'))
  try {
    git(work, 'init', '-b', 'main')
    git(work, 'config', 'user.name', 'Code Commit Test')
    git(work, 'config', 'user.email', 'codecommit@example.invalid')
    await writeFile(join(work, 'a.txt'), 'base\n', 'utf8')
    git(work, 'add', '--', 'a.txt')
    git(work, 'commit', '-m', 'base')
    git(work, 'checkout', '-b', 'feature')
    await writeFile(join(work, 'a.txt'), 'feature\n', 'utf8')
    git(work, 'commit', '-am', 'feature')
    git(work, 'checkout', 'main')
    await writeFile(join(work, 'a.txt'), 'main\n', 'utf8')
    git(work, 'commit', '-am', 'main')
    const merged = gitAllowFail(work, 'merge', 'feature')
    assert.notEqual(merged.status, 0)
    assert.equal(await gitSequence(work), 'merge')

    await assert.rejects(
      () => gitSequenceAction(work, 'continue'),
      error => error.code === 'MERGE_CONTINUE_UNSUPPORTED',
    )
    await gitSequenceAction(work, 'abort')
    assert.equal(await gitSequence(work), null)
  } finally {
    await rm(work, { recursive: true, force: true })
  }
})

test('real unresolved conflict still reports SEQUENCE_UNRESOLVED', async () => {
  const { work } = await makeConflict()
  try {
    await assert.rejects(
      () => gitSequenceAction(work, 'continue'),
      error => error.code === 'SEQUENCE_UNRESOLVED',
    )
  } finally {
    await rm(work, { recursive: true, force: true })
  }
})

test('resolving to the current side yields an empty cherry-pick, not a conflict', async () => {
  const { work } = await makeConflict()
  try {
    // Taking main's version makes the cherry-pick empty (same tree as HEAD).
    await writeFile(join(work, 'a.txt'), 'main\n', 'utf8')
    git(work, 'add', '--', 'a.txt')
    await assert.rejects(
      () => gitSequenceAction(work, 'continue'),
      error => {
        assert.equal(error.code, 'SEQUENCE_EMPTY')
        assert.doesNotMatch(error.message, /还有冲突没解决/)
        return true
      },
    )
    const skipped = await gitSequenceAction(work, 'skip')
    assert.equal(skipped.operation, 'cherry-pick')
    assert.equal(skipped.inProgress, null)
    assert.equal(await gitSequence(work), null)
  } finally {
    await rm(work, { recursive: true, force: true })
  }
})

test('status exposes the remaining picks of a multi-commit cherry-pick', async () => {
  const { work } = await makeConflict()
  try {
    const { mkdir } = await import('node:fs/promises')
    const { writeFile: wf } = await import('node:fs/promises')
    await mkdir(join(work, '.git', 'sequencer'), { recursive: true })
    await wf(join(work, '.git', 'sequencer', 'todo'), [
      'pick c71d3046b09b5a89cab9cdbaad063ab207fd1bbd 电子商城兼容福利商城双重配置2',
      'pick c9ff34d000000000000000000000000000000000 电子商城兼容福利商城双重配置',
      '',
    ].join('\n'), 'utf8')
    const status = await gitStatus(work)
    assert.equal(status.sequence, 'cherry-pick')
    assert.equal(status.sequenceQueue.length, 2)
    assert.equal(status.sequenceQueue[0].hash.slice(0, 7), 'c71d304')
    assert.match(status.sequenceQueue[1].subject, /电子商城兼容福利商城双重配置/)
  } finally {
    await rm(work, { recursive: true, force: true })
  }
})
