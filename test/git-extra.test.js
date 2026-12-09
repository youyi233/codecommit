import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile, access } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { gitBranches, gitCheckout, gitUpdate } from '../lib/git.js'

function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'core.quotepath=false', ...args], { cwd, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(result.stderr || result.stdout)
  return result.stdout.trim()
}

test('pulls from upstream and switches branches', async () => {
  const first = await mkdtemp(join(tmpdir(), 'dsh-codecommit-update-a-'))
  const second = await mkdtemp(join(tmpdir(), 'dsh-codecommit-update-b-'))
  const remote = await mkdtemp(join(tmpdir(), 'dsh-codecommit-update-remote-'))
  try {
    git(first, 'init', '-b', 'main')
    git(first, 'config', 'user.name', 'Code Commit Test')
    git(first, 'config', 'user.email', 'codecommit@example.invalid')
    await writeFile(join(first, 'a.txt'), 'one\n', 'utf8')
    git(first, 'add', '--', 'a.txt')
    git(first, 'commit', '-m', 'first')
    git(remote, 'init', '--bare')
    git(first, 'remote', 'add', 'origin', remote)
    git(first, 'push', '-u', 'origin', 'main')
    git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/main')

    git(second, 'clone', remote, '.')
    git(second, 'config', 'user.name', 'Code Commit Test')
    git(second, 'config', 'user.email', 'codecommit@example.invalid')
    await writeFile(join(second, 'b.txt'), 'two\n', 'utf8')
    git(second, 'add', '--', 'b.txt')
    git(second, 'commit', '-m', 'second')
    git(second, 'push', 'origin', 'main')

    const pulled = await gitUpdate(first)
    assert.equal(pulled.fetchedWithoutUpstream, false)
    await access(join(first, 'b.txt'))

    git(first, 'checkout', '-b', 'feature')
    git(first, 'checkout', 'main')
    const branches = await gitBranches(first)
    assert.equal(branches.current, 'main')
    assert.ok(branches.local.includes('feature'))
    assert.ok(branches.remote.includes('origin/main'))

    const checkout = await gitCheckout(first, 'feature')
    assert.equal(checkout.branch, 'feature')
    assert.equal(git(first, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feature')
  } finally {
    await rm(first, { recursive: true, force: true })
    await rm(second, { recursive: true, force: true })
    await rm(remote, { recursive: true, force: true })
  }
})
