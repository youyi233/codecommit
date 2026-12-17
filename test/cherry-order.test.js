import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { gitCherryPick } from '../lib/history.js'

function git(cwd, args, env = {}) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...env } })
  if (result.status !== 0) throw new Error(result.stderr || result.stdout)
  return result.stdout.trim()
}

test('gitCherryPick applies newest-first input oldest-first so later changes win', async () => {
  const work = await mkdtemp(join(tmpdir(), 'dsh-codecommit-cherry-order-'))
  try {
    git(work, ['init', '-q', '-b', 'main'])
    git(work, ['config', 'user.name', 'Code Commit Test'])
    git(work, ['config', 'user.email', 'codecommit@example.invalid'])
    await writeFile(join(work, 'a.txt'), 'base\n', 'utf8')
    git(work, ['add', '--', 'a.txt'])
    git(work, ['commit', '-qm', 'base'])
    git(work, ['checkout', '-qb', 'feature'])
    const sameSecond = { GIT_COMMITTER_DATE: '2026-01-01T00:00:00+0000', GIT_AUTHOR_DATE: '2026-01-01T00:00:00+0000' }
    for (let i = 1; i <= 3; i += 1) {
      await writeFile(join(work, 'a.txt'), `v${i}\n`, 'utf8')
      git(work, ['add', '--', 'a.txt'])
      git(work, ['commit', '-qm', `c${i}`], sameSecond)
    }
    // newest -> oldest, exactly what the compare API hands the picker.
    const hashes = git(work, ['rev-list', 'main..feature']).split('\n')
    git(work, ['checkout', '-q', 'main'])
    const result = await gitCherryPick(work, hashes)
    assert.equal(result.ok, true)
    assert.deepEqual(result.picked.slice().reverse(), hashes)
    const subjects = git(work, ['log', '--format=%s', 'main']).split('\n').reverse()
    assert.deepEqual(subjects, ['base', 'c1', 'c2', 'c3'])
    assert.equal(git(work, ['show', 'main:a.txt']), 'v3')
  } finally {
    await rm(work, { recursive: true, force: true })
  }
})
