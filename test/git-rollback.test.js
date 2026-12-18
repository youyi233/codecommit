import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { gitCommit, gitPush, gitRollbackCommit, gitCommitRollbackPlan } from '../lib/git.js'
import { createCodeCommitService } from '../lib/service.js'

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

async function makeRepo(root, count = 3) {
  await mkdir(root, { recursive: true })
  git(root, 'init', '-b', 'main')
  git(root, 'config', 'user.name', 'Code Commit Test')
  git(root, 'config', 'user.email', 'codecommit@example.invalid')
  await writeFile(join(root, 'app.txt'), 'line one\n', 'utf8')
  git(root, 'add', '--', 'app.txt')
  git(root, 'commit', '-m', 'c1')
  for (let index = 2; index <= count; index += 1) {
    await writeFile(join(root, 'app.txt'), `line one\nline ${index}\n`, 'utf8')
    git(root, 'add', '--', 'app.txt')
    git(root, 'commit', '-m', `c${index}`)
  }
}

test('plan offers undo only for an unpushed HEAD and undo keeps changes in worktree', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-rollback-undo-'))
  try {
    await makeRepo(root, 3)
    const head = git(root, 'rev-parse', 'HEAD')
    const plan = await gitCommitRollbackPlan(root, head)
    assert.equal(plan.isHead, true)
    assert.equal(plan.recommended, 'undo')
    const undo = plan.actions.find(item => item.action === 'undo')
    assert.equal(undo.available, true)
    assert.equal(plan.actions.find(item => item.action === 'reset-hard').available, false)

    const result = await gitRollbackCommit(root, head, 'undo')
    assert.equal(result.ok, true)
    assert.equal(git(root, 'log', '-1', '--format=%s'), 'c2')
    assert.match(git(root, 'status', '--porcelain'), /^M app\.txt$/m)
    assert.match(await readFile(join(root, 'app.txt'), 'utf8'), /line 3/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('revert creates an inverse commit; conflicts leave a revert sequence to resolve', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-rollback-revert-'))
  try {
    await makeRepo(root, 3)
    const commits = git(root, 'log', '--format=%H', '--reverse').split('\n')
    const c2 = commits[1]
    // c3 changed the same line after c2, so reverting c2 conflicts with c3.
    const conflictPlan = await gitCommitRollbackPlan(root, c2)
    assert.equal(conflictPlan.isHead, false)
    assert.equal(conflictPlan.afterCount, 1)
    assert.equal(conflictPlan.actions.find(item => item.action === 'undo').available, false)
    const conflicted = await gitRollbackCommit(root, c2, 'revert')
    assert.equal(conflicted.conflicted, true)
    assert.equal(git(root, 'status', '--porcelain').includes('UU'), true)
    git(root, 'revert', '--abort')

    // Clean revert: an older commit adds a file, a later commit does not touch it.
    const root2 = await mkdtemp(join(tmpdir(), 'dsh-codecommit-rollback-revert2-'))
    try {
      await makeRepo(root2, 1)
      await writeFile(join(root2, 'temp.txt'), 'x\n', 'utf8')
      git(root2, 'add', '--', 'temp.txt')
      git(root2, 'commit', '-m', 'add temp')
      const addCommit = git(root2, 'rev-parse', 'HEAD')
      await writeFile(join(root2, 'later.txt'), 'y\n', 'utf8')
      git(root2, 'add', '--', 'later.txt')
      git(root2, 'commit', '-m', 'later')
      const applied = await gitRollbackCommit(root2, addCommit, 'revert')
      assert.equal(applied.ok, true)
      assert.equal(applied.conflicted, false)
      assert.equal(git(root2, 'log', '-1', '--format=%s').startsWith('Revert "add temp"'), true)
      await assert.rejects(() => readFile(join(root2, 'temp.txt')))
      assert.equal(await readFile(join(root2, 'later.txt'), 'utf8'), 'y\n')
    } finally {
      await rm(root2, { recursive: true, force: true })
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('reset-soft rolls the branch back and keeps later changes staged', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-rollback-soft-'))
  try {
    await makeRepo(root, 3)
    const commits = git(root, 'log', '--format=%H', '--reverse').split('\n')
    const target = commits[1]
    const plan = await gitCommitRollbackPlan(root, target)
    assert.equal(plan.afterCount, 1)
    assert.equal(plan.actions.find(item => item.action === 'reset-soft').available, true)
    const result = await gitRollbackCommit(root, target, 'reset-soft')
    assert.equal(result.ok, true)
    assert.equal(git(root, 'rev-parse', 'HEAD'), target)
    assert.match(git(root, 'diff', '--cached', '--name-only'), /app\.txt/)
    assert.match(await readFile(join(root, 'app.txt'), 'utf8'), /line 3/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('reset-hard backs up the old HEAD and stashes uncommitted changes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-rollback-hard-'))
  try {
    await makeRepo(root, 3)
    const commits = git(root, 'log', '--format=%H', '--reverse').split('\n')
    const target = commits[0]
    const oldHead = git(root, 'rev-parse', 'HEAD')
    await writeFile(join(root, 'app.txt'), 'dirty edit\n', 'utf8')
    await writeFile(join(root, 'scratch.txt'), 'untracked\n', 'utf8')
    const plan = await gitCommitRollbackPlan(root, target)
    assert.equal(plan.afterCount, 2)
    assert.equal(plan.clean, false)
    assert.equal(plan.untrackedCount, 1)
    assert.equal(plan.actions.find(item => item.action === 'reset-hard').available, true)
    assert.equal(plan.actions.find(item => item.action === 'reset-soft').available, false)
    assert.equal(plan.actions.find(item => item.action === 'revert').available, false)

    const result = await gitRollbackCommit(root, target, 'reset-hard')
    assert.equal(result.ok, true)
    assert.equal(git(root, 'rev-parse', 'HEAD'), target)
    assert.equal(result.stashed, true)
    assert.ok(result.backupBranch.startsWith('codecommit-backup-'))
    assert.equal(git(root, 'rev-parse', result.backupBranch), oldHead)
    assert.equal(git(root, 'stash', 'list').includes('codecommit 回滚前自动暂存'), true)
    assert.equal(git(root, 'status', '--porcelain'), '')
    assert.ok(!(await readFile(join(root, 'scratch.txt'), 'utf8').catch(() => null)))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('service exposes rollback plan and execution with refreshed repo status', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-codecommit-rollback-service-'))
  try {
    const root = join(workspace, 'app')
    await makeRepo(root, 2)
    const target = git(root, 'log', '--format=%H', '--reverse').split('\n')[0]
    const workspaceRegistry = { list: () => [{ id: 'w1', title: 'Test', path: workspace }] }
    const ctx = { workspaceRegistry, get: key => (key === 'workspaceRegistry' ? workspaceRegistry : undefined) }
    const service = createCodeCommitService({ ctx })
    const plan = await service.rollbackPlan({ repo: root, hash: target })
    assert.equal(plan.kind, 'git')
    assert.equal(plan.afterCount, 1)
    assert.equal(plan.actions.find(item => item.action === 'reset-soft').available, true)
    const result = await service.rollbackCommit({ repo: root, hash: target, action: 'reset-soft' })
    assert.equal(result.ok, true)
    assert.equal(result.status.hasCommits, true)
    assert.equal(result.status.ahead, 0)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('plan blocks rollback of commits outside the current branch and pushed HEAD undo', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-rollback-branch-'))
  const remote = await mkdtemp(join(tmpdir(), 'dsh-codecommit-rollback-remote-'))
  try {
    await makeRepo(root, 2)
    git(root, 'checkout', '-b', 'feature')
    await writeFile(join(root, 'feature.txt'), 'feature\n', 'utf8')
    git(root, 'add', '--', 'feature.txt')
    git(root, 'commit', '-m', 'feature commit')
    const featureCommit = git(root, 'rev-parse', 'HEAD')
    git(root, 'checkout', 'main')
    const otherPlan = await gitCommitRollbackPlan(root, featureCommit)
    assert.equal(otherPlan.isAncestor, false)
    assert.equal(otherPlan.actions.every(item => !item.available), true)
    assert.match(otherPlan.actions[0].reason, /不在当前分支上/)

    git(remote, 'init', '--bare')
    git(root, 'remote', 'add', 'origin', remote)
    await gitPush(root, { remote: 'origin' })
    const pushedPlan = await gitCommitRollbackPlan(root, git(root, 'rev-parse', 'HEAD'))
    assert.equal(pushedPlan.headPushed, true)
    assert.equal(pushedPlan.actions.find(item => item.action === 'undo').available, false)
    assert.match(pushedPlan.actions.find(item => item.action === 'undo').reason, /已经推送到远程/)
    assert.equal(pushedPlan.actions.find(item => item.action === 'revert').available, true)
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(remote, { recursive: true, force: true })
  }
})
