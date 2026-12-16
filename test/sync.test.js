import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { gitSyncBranches } from '../lib/git.js'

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

test('syncs every behind branch with one fetch and leaves ahead/diverged branches alone', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-sync-'))
  const remote = join(root, 'remote.git')
  const work = join(root, 'work')
  const repo = join(root, 'repo')
  try {
    await mkdir(work, { recursive: true })
    git(root, 'init', '--bare', remote)
    git(work, 'init', '-b', 'main')
    git(work, 'config', 'user.name', 'Code Commit Test')
    git(work, 'config', 'user.email', 'codecommit@example.invalid')
    await writeFile(join(work, 'a.txt'), 'one\n', 'utf8')
    git(work, 'add', '--', 'a.txt')
    git(work, 'commit', '-m', 'first')
    git(work, 'remote', 'add', 'origin', remote)
    git(work, 'push', '-u', 'origin', 'main')

    git(work, 'checkout', '-b', 'feature')
    await writeFile(join(work, 'f.txt'), 'feature\n', 'utf8')
    git(work, 'add', '--', 'f.txt')
    git(work, 'commit', '-m', 'feature first')
    git(work, 'push', '-u', 'origin', 'feature')

    git(work, 'checkout', 'main')
    git(work, 'checkout', '-b', 'div')
    await writeFile(join(work, 'd.txt'), 'base\n', 'utf8')
    git(work, 'add', '--', 'd.txt')
    git(work, 'commit', '-m', 'div base')
    git(work, 'push', '-u', 'origin', 'div')
    git(work, 'checkout', 'main')

    git(root, 'clone', '-b', 'main', remote, repo)
    git(repo, 'config', 'user.name', 'Code Commit Test')
    git(repo, 'config', 'user.email', 'codecommit@example.invalid')
    git(repo, 'branch', 'feature', 'origin/feature')
    git(repo, 'branch', 'div', 'origin/div')
    git(repo, 'branch', 'localonly')

    // `div` gets a local commit, then the remote gets a different one.
    git(repo, 'checkout', 'div')
    await writeFile(join(repo, 'local.txt'), 'local\n', 'utf8')
    git(repo, 'add', '--', 'local.txt')
    git(repo, 'commit', '-m', 'local div change')
    const divBefore = git(repo, 'rev-parse', 'div')
    git(repo, 'checkout', 'main')
    git(work, 'checkout', 'div')
    await writeFile(join(work, 'remote.txt'), 'remote\n', 'utf8')
    git(work, 'add', '--', 'remote.txt')
    git(work, 'commit', '-m', 'remote div change')
    git(work, 'push')

    // Advance both behind branches on the remote.
    git(work, 'checkout', 'main')
    await writeFile(join(work, 'a.txt'), 'two\n', 'utf8')
    git(work, 'commit', '-am', 'main second')
    git(work, 'push')
    git(work, 'checkout', 'feature')
    await writeFile(join(work, 'f.txt'), 'feature two\n', 'utf8')
    git(work, 'commit', '-am', 'feature second')
    git(work, 'push')

    const result = await gitSyncBranches(repo)
    assert.equal(result.fetched, true)
    assert.equal(result.counts.updated, 2)
    assert.equal(result.counts.diverged, 1)
    assert.equal(result.counts.skipped, 1)
    assert.equal(result.counts.failed, 0)

    const byBranch = new Map(result.branches.map(item => [item.branch, item]))
    assert.equal(byBranch.get('main').status, 'updated')
    assert.equal(byBranch.get('main').behind, 1)
    assert.equal(byBranch.get('feature').status, 'updated')
    assert.equal(byBranch.get('feature').behind, 1)
    assert.equal(byBranch.get('div').status, 'diverged')
    assert.equal(byBranch.get('localonly').status, 'skipped')
    assert.equal(byBranch.get('localonly').reason, 'no-upstream')

    assert.equal(git(repo, 'rev-parse', 'main'), git(repo, 'rev-parse', 'origin/main'))
    assert.equal(git(repo, 'rev-parse', 'feature'), git(repo, 'rev-parse', 'origin/feature'))
    assert.equal(git(repo, 'rev-parse', 'div'), divBefore)
    assert.equal(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main')

    // Explicit branch filter only touches the requested branch and does not
    // report the others at all.
    git(work, 'checkout', 'main')
    await writeFile(join(work, 'a.txt'), 'three\n', 'utf8')
    git(work, 'commit', '-am', 'main third')
    git(work, 'push')
    const filtered = await gitSyncBranches(repo, { branches: ['localonly', 'main'] })
    assert.deepEqual(filtered.branches.map(item => item.branch), ['localonly', 'main'])
    assert.equal(filtered.counts.updated, 1)
    assert.equal(filtered.counts.skipped, 1)
    assert.equal(git(repo, 'rev-parse', 'main'), git(repo, 'rev-parse', 'origin/main'))

    // Running again reports everything settled, with no further writes.
    const again = await gitSyncBranches(repo)
    assert.equal(again.counts.updated, 0)
    assert.equal(again.counts.failed, 0)
    assert.equal(again.counts.diverged, 1)
    assert.equal(again.counts.skipped, 1)
    const againMain = again.branches.find(item => item.branch === 'main')
    assert.equal(againMain.status, 'synced')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('sync on an empty repo returns no branches instead of throwing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-sync-empty-'))
  try {
    git(root, 'init', '-b', 'main')
    const result = await gitSyncBranches(root)
    assert.deepEqual(result.branches, [])
    assert.deepEqual(result.counts, { updated: 0, synced: 0, diverged: 0, skipped: 0, failed: 0 })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
