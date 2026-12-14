import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { listRepoFiles } from '../lib/search.js'

function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'core.quotepath=false', ...args], { cwd, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(result.stderr || result.stdout)
  return result.stdout.trim()
}

async function makeRepo() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-tree-'))
  await mkdir(join(root, 'Html', 'css'), { recursive: true })
  await mkdir(join(root, 'node_modules', 'left-pad'), { recursive: true })
  git(root, 'init', '-b', 'main')
  git(root, 'config', 'user.name', 'Code Commit Test')
  git(root, 'config', 'user.email', 'codecommit@example.invalid')
  await writeFile(join(root, 'Html', 'index.html'), '<html></html>\n', 'utf8')
  await writeFile(join(root, 'Html', 'css', 'site.css'), 'body{}\n', 'utf8')
  await writeFile(join(root, 'node_modules', 'left-pad', 'index.js'), 'module.exports = 1\n', 'utf8')
  await writeFile(join(root, '.gitignore'), 'node_modules/\n', 'utf8')
  git(root, 'add', '--', '.gitignore', 'Html')
  git(root, 'commit', '-m', 'initial')
  await writeFile(join(root, 'Html', 'extra.js'), 'void 0\n', 'utf8')
  return root
}

test('lists tracked and untracked files without the ignored ones', async () => {
  const root = await makeRepo()
  try {
    const result = await listRepoFiles({ path: root, kind: 'git' })
    assert.deepEqual(result.files, ['.gitignore', 'Html/css/site.css', 'Html/extra.js', 'Html/index.html'])
    assert.equal(result.totalFiles, 4)
    assert.equal(result.truncated, false)
    assert.equal(result.warning, null)
    // The tree colours rows by recency, so every listed file carries an mtime.
    assert.deepEqual(Object.keys(result.modified).sort(), [...result.files].sort())
    const stamp = result.modified['Html/index.html']
    assert.ok(stamp > Date.now() - 5 * 60 * 1000, 'mtime should be a recent epoch ms value')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('sorts with plain string order so the client can cut folders without guessing', async () => {
  const root = await makeRepo()
  try {
    const { files } = await listRepoFiles({ path: root, kind: 'git' })
    // `Html/css/site.css` sorts before `Html/extra.js` because `c` < `e`; a
    // locale-aware sort would be free to order `Html-css` differently.
    assert.deepEqual([...files], [...files].sort((left, right) => left.localeCompare(right)))
    assert.ok(files.every(file => file === file.replace(/\\/g, '/')))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('honours the limit and reports truncation', async () => {
  const root = await makeRepo()
  try {
    const result = await listRepoFiles({ path: root, kind: 'git' }, 2)
    assert.equal(result.files.length, 2)
    assert.equal(result.totalFiles, 4)
    assert.equal(result.truncated, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('walks an SVN working copy and skips default excludes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-tree-svn-'))
  try {
    await mkdir(join(root, '.svn'), { recursive: true })
    await mkdir(join(root, 'src'), { recursive: true })
    await mkdir(join(root, 'target'), { recursive: true })
    await writeFile(join(root, 'src', 'App.java'), 'class App {}\n', 'utf8')
    await writeFile(join(root, 'target', 'App.class'), 'x\n', 'utf8')
    const result = await listRepoFiles({ path: root, kind: 'svn' })
    assert.deepEqual(result.files, ['src/App.java'])
    assert.equal(result.totalFiles, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
