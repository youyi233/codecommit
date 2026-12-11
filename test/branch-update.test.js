import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { gitBranches, gitUpdateBranch } from '../lib/git.js'

function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'core.quotepath=false', ...args], { cwd, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr || result.stdout}`)
  return result.stdout.trim()
}

async function makeRepo(directory) {
  git(directory, 'init', '-b', 'main')
  git(directory, 'config', 'user.name', 'Code Commit Test')
  git(directory, 'config', 'user.email', 'codecommit@example.invalid')
  await writeFile(join(directory, 'a.txt'), 'one\n', 'utf8')
  git(directory, 'add', '--', 'a.txt')
  git(directory, 'commit', '-m', 'first')
}

test('fast-forwards a branch that is not checked out, and flags divergence', async () => {
  const remote = await mkdtemp(join(tmpdir(), 'dsh-codecommit-branch-remote-'))
  const seed = await mkdtemp(join(tmpdir(), 'dsh-codecommit-branch-seed-'))
  const work = await mkdtemp(join(tmpdir(), 'dsh-codecommit-branch-work-'))
  try {
    git(remote, 'init', '--bare')
    await makeRepo(seed)
    git(seed, 'remote', 'add', 'origin', remote)
    git(seed, 'push', '-u', 'origin', 'main')
    // A bare repo keeps HEAD on `master`, so a clone of a `main`-only repo
    // would land with no branch at all.
    git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/main')

    // The branch to cherry-pick from, published once.
    git(seed, 'checkout', '-b', 'mock')
    git(seed, 'push', '-u', 'origin', 'mock')

    git(work, 'clone', remote, '.')
    git(work, 'config', 'user.name', 'Code Commit Test')
    git(work, 'config', 'user.email', 'codecommit@example.invalid')
    // The dialog only lists branches that exist locally; a clone only has main.
    git(work, 'branch', '--track', 'mock', 'origin/mock')

    // Someone else moves `mock` forward after the clone.
    git(seed, 'checkout', 'mock')
    await writeFile(join(seed, 'picked.txt'), 'picked\n', 'utf8')
    git(seed, 'add', '--', 'picked.txt')
    git(seed, 'commit', '-m', 'work to cherry-pick')
    git(seed, 'push', 'origin', 'mock')
    const seedHead = git(seed, 'rev-parse', '--short', 'HEAD')

    // The working copy stays on main: updating `mock` must not check it out.
    assert.equal(git(work, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main')
    const updated = await gitUpdateBranch(work, 'mock')
    assert.equal(updated.updated, true)
    assert.equal(updated.upstream, 'origin/mock')
    assert.equal(updated.behind, 1)
    assert.equal(updated.head, seedHead)
    assert.equal(git(work, 'rev-parse', '--short', 'mock'), seedHead)
    assert.equal(git(work, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main')

    // Already up to date: a second call reports it instead of pretending to work.
    const again = await gitUpdateBranch(work, 'mock')
    assert.equal(again.updated, false)
    assert.equal(again.behind, 0)

    // A local commit on `mock` plus new upstream work is divergence. Updating
    // would drop that commit, so it has to refuse.
    git(work, 'checkout', 'mock')
    await writeFile(join(work, 'local.txt'), 'local\n', 'utf8')
    git(work, 'add', '--', 'local.txt')
    git(work, 'commit', '-m', 'local only')
    git(work, 'checkout', 'main')
    await writeFile(join(seed, 'later.txt'), 'later\n', 'utf8')
    git(seed, 'add', '--', 'later.txt')
    git(seed, 'commit', '-m', 'upstream moved on')
    git(seed, 'push', 'origin', 'mock')

    await assert.rejects(
      () => gitUpdateBranch(work, 'mock'),
      error => {
        assert.equal(error.code, 'BRANCH_DIVERGED')
        assert.equal(error.meta?.ahead, 1)
        assert.equal(error.meta?.behind, 1)
        return true
      },
    )
    // Nothing was rewritten by the refused update.
    assert.equal(git(work, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main')
    assert.match(git(work, 'log', '-1', '--format=%s', 'mock'), /local only/)
  } finally {
    await rm(remote, { recursive: true, force: true })
    await rm(seed, { recursive: true, force: true })
    await rm(work, { recursive: true, force: true })
  }
})

test('branches report how far behind they are, and a local-only branch has no upstream', async () => {
  const remote = await mkdtemp(join(tmpdir(), 'dsh-codecommit-track-remote-'))
  const seed = await mkdtemp(join(tmpdir(), 'dsh-codecommit-track-seed-'))
  const work = await mkdtemp(join(tmpdir(), 'dsh-codecommit-track-work-'))
  try {
    git(remote, 'init', '--bare')
    await makeRepo(seed)
    git(seed, 'remote', 'add', 'origin', remote)
    git(seed, 'push', '-u', 'origin', 'main')
    git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/main')
    git(seed, 'checkout', '-b', 'mock')
    git(seed, 'push', '-u', 'origin', 'mock')

    git(work, 'clone', remote, '.')
    git(work, 'config', 'user.name', 'Code Commit Test')
    git(work, 'config', 'user.email', 'codecommit@example.invalid')
    git(work, 'branch', '--track', 'mock', 'origin/mock')
    git(work, 'fetch', 'origin')

    // Fresh clone: nothing ahead or behind yet.
    const fresh = await gitBranches(work)
    assert.equal(fresh.tracking.mock.behind, 0)
    assert.equal(fresh.tracking.mock.upstream, 'origin/mock')

    await writeFile(join(seed, 'b.txt'), 'two\n', 'utf8')
    git(seed, 'add', '--', 'b.txt')
    git(seed, 'commit', '-m', 'second')
    git(seed, 'push', 'origin', 'mock')

    git(work, 'fetch', 'origin')
    const stale = await gitBranches(work)
    // This is the badge the dialog shows before you cherry-pick from it.
    assert.equal(stale.tracking.mock.behind, 1)

    git(work, 'branch', 'solo')
    await assert.rejects(
      () => gitUpdateBranch(work, 'solo'),
      error => {
        assert.equal(error.code, 'BRANCH_NO_UPSTREAM')
        // The message has to say where it looked, not just "no upstream".
        assert.deepEqual(error.meta?.remotes, ['origin'])
        return true
      },
    )

    // A branch without an upstream is *unknown*, not in sync. `gitBranches`
    // reports upstream '' and behind 0 for it — the state that made the dialog
    // answer 已是最新 without ever asking the remote.
    git(work, 'branch', '--no-track', 'feature', 'origin/mock')
    const unknowns = await gitBranches(work)
    assert.equal(unknowns.tracking.feature.upstream, '')
    assert.equal(unknowns.tracking.feature.behind, 0)

    // An upstream can be another local branch (`branch.<name>.remote = .`);
    // that path has no remote to fetch, so it moves the ref directly.
    git(work, 'checkout', 'main')
    git(work, 'branch', 'ahead')
    git(work, 'checkout', 'ahead')
    await writeFile(join(work, 'ahead.txt'), 'ahead\n', 'utf8')
    git(work, 'add', '--', 'ahead.txt')
    git(work, 'commit', '-m', 'ahead of main')
    git(work, 'checkout', 'main')
    git(work, 'branch', '--set-upstream-to=ahead', 'main')
    const local = await gitUpdateBranch(work, 'main')
    assert.equal(local.updated, true)
    assert.equal(local.upstream, 'ahead')
    assert.equal(git(work, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main')
  } finally {
    await rm(remote, { recursive: true, force: true })
    await rm(seed, { recursive: true, force: true })
    await rm(work, { recursive: true, force: true })
  }
})

test('a branch with no upstream is fast-forwarded from the same-named remote branch', async () => {
  const remote = await mkdtemp(join(tmpdir(), 'dsh-codecommit-noup-remote-'))
  const seed = await mkdtemp(join(tmpdir(), 'dsh-codecommit-noup-seed-'))
  const work = await mkdtemp(join(tmpdir(), 'dsh-codecommit-noup-work-'))
  try {
    git(remote, 'init', '--bare')
    await makeRepo(seed)
    git(seed, 'remote', 'add', 'origin', remote)
    git(seed, 'push', '-u', 'origin', 'main')
    git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/main')
    git(seed, 'checkout', '-b', 'feature')
    git(seed, 'push', '-u', 'origin', 'feature')
    git(seed, 'checkout', 'main')

    git(work, 'clone', remote, '.')
    git(work, 'config', 'user.name', 'Code Commit Test')
    git(work, 'config', 'user.email', 'codecommit@example.invalid')
    // No tracking config at all — exactly what a hand-made branch looks like.
    git(work, 'branch', '--no-track', 'feature', 'origin/feature')

    git(seed, 'checkout', 'feature')
    await writeFile(join(seed, 'c.txt'), 'three\n', 'utf8')
    git(seed, 'add', '--', 'c.txt')
    git(seed, 'commit', '-m', 'moved after the local branch existed')
    git(seed, 'push', 'origin', 'feature')
    const seedHead = git(seed, 'rev-parse', '--short', 'HEAD')

    const result = await gitUpdateBranch(work, 'feature')
    assert.equal(result.updated, true)
    assert.equal(result.upstream, 'origin/feature')
    // The caller has to know the upstream was inferred, so the UI can say so.
    assert.equal(result.upstreamConfigured, false)
    assert.equal(result.behind, 1)
    assert.equal(git(work, 'rev-parse', '--short', 'feature'), seedHead)
    // Updating a branch is not switching to it.
    assert.equal(git(work, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main')
  } finally {
    await rm(remote, { recursive: true, force: true })
    await rm(seed, { recursive: true, force: true })
    await rm(work, { recursive: true, force: true })
  }
})
