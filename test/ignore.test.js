import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { applyGitIgnore } from '../lib/ignore.js'

function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'core.quotepath=false', ...args], { cwd, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(result.stderr || result.stdout)
  return result.stdout.trim()
}

async function makeRepo(root) {
  git(root, 'init', '-b', 'main')
  git(root, 'config', 'user.name', 'Code Commit Test')
  git(root, 'config', 'user.email', 'codecommit@example.invalid')
  await writeFile(join(root, 'tracked.txt'), 'tracked\n', 'utf8')
  git(root, 'add', '--', 'tracked.txt')
  git(root, 'commit', '-m', 'initial')
}

test('writes an idempotent Git ignore rule for an untracked file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-ignore-'))
  try {
    await makeRepo(root)
    await writeFile(join(root, 'build junk.log'), 'junk\n', 'utf8')
    const first = await applyGitIgnore({ repo: root, paths: ['build junk.log'] })
    assert.deepEqual(first.added, ['/build junk.log'])
    const content = await readFile(join(root, '.gitignore'), 'utf8')
    assert.match(content, /\/build junk\.log/)

    const second = await applyGitIgnore({ repo: root, paths: ['build junk.log'] })
    assert.deepEqual(second.added, [])
    assert.equal(git(root, 'status', '--porcelain'), '?? .gitignore')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('untracks a tracked file while keeping it on disk', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-untrack-'))
  try {
    await makeRepo(root)
    const result = await applyGitIgnore({
      repo: root,
      paths: ['tracked.txt'],
      untrack: true,
      trackedPaths: ['tracked.txt'],
    })
    assert.deepEqual(result.untracked, ['tracked.txt'])
    await stat(join(root, 'tracked.txt'))
    assert.equal(
      spawnSync('git', ['ls-files', '--error-unmatch', 'tracked.txt'], { cwd: root }).status,
      1,
    )
    const status = git(root, 'status', '--porcelain')
    assert.match(status, /\?\? \.gitignore/)
    assert.match(status, /D  tracked\.txt/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
