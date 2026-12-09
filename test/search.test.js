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
