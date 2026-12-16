import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { applyGitIgnore, gitExtPatterns } from '../lib/ignore.js'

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

test('untracks a tracked file while keeping it on disk', async () => {  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-untrack-'))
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

test('writes an extension rule that covers every directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-ext-'))
  try {
    await makeRepo(root)
    await mkdir(join(root, 'deep', 'nested'), { recursive: true })
    await writeFile(join(root, 'a.xml'), '<a/>\n', 'utf8')
    await writeFile(join(root, 'deep', 'nested', 'b.xml'), '<b/>\n', 'utf8')
    await writeFile(join(root, 'deep', 'keep.txt'), 'keep\n', 'utf8')

    const result = await applyGitIgnore({ repo: root, scope: 'ext', extensions: ['xml'] })
    assert.deepEqual(result.added, ['*.xml'])
    const content = await readFile(join(root, '.gitignore'), 'utf8')
    assert.equal(content.trim(), '*.xml')

    const status = git(root, 'status', '--porcelain', '--untracked-files=all')
    assert.doesNotMatch(status, /\.xml/)
    assert.match(status, /deep\/keep\.txt/)

    const again = await applyGitIgnore({ repo: root, scope: 'ext', extensions: ['.xml', '*.xml'] })
    assert.deepEqual(again.added, [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('ignores the directories of a loose multi-file selection', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-dirs-'))
  try {
    await makeRepo(root)
    await mkdir(join(root, 'src', 'main', 'sub'), { recursive: true })
    await mkdir(join(root, 'other'), { recursive: true })
    await writeFile(join(root, 'src', 'main', 'A.java'), 'class A {}\n', 'utf8')
    await writeFile(join(root, 'src', 'main', 'sub', 'B.java'), 'class B {}\n', 'utf8')
    await writeFile(join(root, 'other', 'C.java'), 'class C {}\n', 'utf8')
    await writeFile(join(root, 'root.txt'), 'root\n', 'utf8')

    const result = await applyGitIgnore({
      repo: root,
      scope: 'dir',
      paths: ['src/main/A.java', 'src/main/sub/B.java', 'other/C.java'],
    })
    assert.deepEqual([...result.added].sort(), ['/other/', '/src/main/'])
    const status = git(root, 'status', '--porcelain', '--untracked-files=all')
    assert.doesNotMatch(status, /\.java/)
    assert.match(status, /root\.txt/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('ignore presets append whole rule sets alongside a path rule', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-ignore-preset-'))
  try {
    await makeRepo(root)
    await writeFile(join(root, 'junk.tmp'), 'x\n', 'utf8')
    const result = await applyGitIgnore({ repo: root, paths: ['junk.tmp'], presets: ['maven', 'ide'] })
    assert.ok(result.added.includes('/junk.tmp'))
    assert.ok(result.added.includes('/target/'))
    assert.ok(result.added.includes('*.class'))
    assert.ok(result.added.includes('/.idea/'))
    assert.ok(result.presetPatterns.includes('*.iml'))
    const content = await readFile(join(root, '.gitignore'), 'utf8')
    assert.match(content, /^\/target\/$/m)
    const again = await applyGitIgnore({ repo: root, paths: ['junk.tmp'], presets: ['maven'] })
    assert.deepEqual(again.added, [])
    await assert.rejects(
      () => applyGitIgnore({ repo: root, paths: ['junk.tmp'], presets: ['nope'] }),
      error => error.code === 'UNKNOWN_IGNORE_PRESET',
    )
    const presetsOnly = await applyGitIgnore({ repo: root, presets: ['node'] })
    assert.deepEqual(presetsOnly.added, ['/node_modules/', '/dist/'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
