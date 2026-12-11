import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { searchRepositories } from '../lib/search.js'

function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'core.quotepath=false', ...args], { cwd, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(result.stderr || result.stdout)
  return result.stdout.trim()
}

async function makeRepo(root) {
  await mkdir(join(root, 'src'), { recursive: true })
  await mkdir(join(root, 'ignored'), { recursive: true })
  git(root, 'init', '-b', 'main')
  git(root, 'config', 'user.name', 'Code Commit Test')
  git(root, 'config', 'user.email', 'codecommit@example.invalid')
  await writeFile(join(root, 'src', 'app.js'), 'export const value = "NEEDLE_123"\n', 'utf8')
  await writeFile(join(root, 'ignored', 'secret.js'), 'const hidden = "NEEDLE_123"\n', 'utf8')
  await writeFile(join(root, '.gitignore'), 'ignored/\n', 'utf8')
  git(root, 'add', '--', '.gitignore', 'src/app.js')
  git(root, 'commit', '-m', 'initial')
  await writeFile(join(root, 'src', 'untracked.js'), 'const extra = "NEEDLE_123"\n', 'utf8')
}

async function makeJavaRepo(root) {
  await mkdir(join(root, 'src/main/java/yichang'), { recursive: true })
  await mkdir(join(root, 'src/main/java/basic'), { recursive: true })
  git(root, 'init', '-b', 'main')
  git(root, 'config', 'user.name', 'Code Commit Test')
  git(root, 'config', 'user.email', 'codecommit@example.invalid')
  await writeFile(join(root, 'src/main/java/yichang/BannerControllerAction.java'), [
    'package yichang;',
    '',
    '@RestController',
    '@RequestMapping("/yichang")',
    'public class BannerControllerAction {',
    '',
    '    @RequestMapping("/basicinfo_index/getbannernotice")',
    '    public Object getBannerNotice() {',
    '        return null;',
    '    }',
    '}',
    '',
  ].join('\n'), 'utf8')
  await writeFile(join(root, 'src/main/java/basic/CgOrderControllerAction.java'), 'class CgOrderControllerAction {}\n', 'utf8')
  await writeFile(join(root, 'src/main/java/basic/OrderAction.java'), 'class OrderAction {}\n', 'utf8')
  git(root, 'add', '-A')
  git(root, 'commit', '-m', 'initial')
}

test('filename search treats bare * and ? as globs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-search-glob-'))
  try {
    await makeJavaRepo(root)
    const result = await searchRepositories({
      repos: [{ path: root, kind: 'git' }],
      query: 'Control*Action',
      mode: 'name',
    })
    const names = result.results.map(item => item.name).sort()
    assert.deepEqual(names, ['BannerControllerAction.java', 'CgOrderControllerAction.java'])
    assert.equal(result.fallback, '')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('filename search accepts a real regex', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-search-regex-'))
  try {
    await makeJavaRepo(root)
    const result = await searchRepositories({
      repos: [{ path: root, kind: 'git' }],
      query: '^CgOrder.*Action\\.java$',
      mode: 'name',
    })
    assert.deepEqual(result.results.map(item => item.path), ['src/main/java/basic/CgOrderControllerAction.java'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an endpoint path finds the controller when no file has that name', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-search-endpoint-'))
  try {
    await makeJavaRepo(root)
    // The path is split across class and method annotations, so a plain filename
    // search finds nothing and the endpoint fallback has to stitch it together.
    const result = await searchRepositories({
      repos: [{ path: root, kind: 'git' }],
      query: '/yichang/basicinfo_index/getbannernotice',
      mode: 'name',
    })
    assert.equal(result.fallback, 'endpoint')
    assert.equal(result.results.length, 1)
    const hit = result.results[0]
    assert.equal(hit.path, 'src/main/java/yichang/BannerControllerAction.java')
    assert.ok(hit.text.includes('getbannernotice'), hit.text)
    assert.equal(hit.line, 7)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an endpoint path with an unknown segment stays empty', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-search-endpoint-miss-'))
  try {
    await makeJavaRepo(root)
    const result = await searchRepositories({
      repos: [{ path: root, kind: 'git' }],
      query: 'yichang/nosuchindex/getbannernotice',
      mode: 'name',
    })
    assert.equal(result.results.length, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a folder fragment still searches filenames, not endpoints', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-search-folder-'))
  try {
    await makeJavaRepo(root)
    const result = await searchRepositories({
      repos: [{ path: root, kind: 'git' }],
      query: 'java/basic',
      mode: 'name',
    })
    assert.equal(result.fallback, '')
    assert.ok(result.results.length > 0)
    assert.ok(result.results.every(item => item.type === 'file'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('filename search returns tracked and untracked non-ignored files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-search-name-'))
  try {
    await makeRepo(root)
    const result = await searchRepositories({
      repos: [{ path: root, kind: 'git' }],
      query: 'app',
      mode: 'name',
    })
    assert.equal(result.results.length, 1)
    assert.equal(result.results[0].path, 'src/app.js')
    assert.equal(result.results[0].type, 'file')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('content search includes untracked files and excludes ignored files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-search-content-'))
  try {
    await makeRepo(root)
    const result = await searchRepositories({
      repos: [{ path: root, kind: 'git' }],
      query: 'NEEDLE_123',
      mode: 'content',
    })
    const paths = result.results.map(item => item.path).sort()
    assert.deepEqual(paths, ['src/app.js', 'src/untracked.js'])
    assert.ok(result.results.every(item => item.type === 'content' && item.line === 1))
    assert.ok(result.results.every(item => item.text.includes('NEEDLE_123')))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
