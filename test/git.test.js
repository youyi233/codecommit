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
