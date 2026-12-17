import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import { createCodeCommitService } from '../lib/service.js'

function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout || result.error}`)
  }
  return result.stdout.trim()
}

async function makeRepo(root, name) {
  const repo = join(root, name)
  await mkdir(join(repo, 'web', 'mobile'), { recursive: true })
  await mkdir(join(repo, 'web', 'desktop'), { recursive: true })
  await writeFile(join(repo, 'web', 'mobile', 'index.html'), 'mobile\n', 'utf8')
  await writeFile(join(repo, 'web', 'mobile', 'old.js'), 'old\n', 'utf8')
  await writeFile(join(repo, 'web', 'desktop', 'app.js'), 'desktop\n', 'utf8')
  git(repo, 'init', '-b', 'main')
  git(repo, 'config', 'user.name', 'Code Commit Test')
  git(repo, 'config', 'user.email', 'codecommit@example.invalid')
  git(repo, 'add', '.')
  git(repo, 'commit', '-m', 'initial')
  return repo
}

function serviceContext(workspace) {
  const workspaceRegistry = { list: () => [{ id: 'ws', title: 'Workspace', path: workspace }] }
  return {
    workspaceRegistry,
    get(key) { return key === 'workspaceRegistry' ? workspaceRegistry : undefined },
  }
}

test('packFiles copies checked files into a timestamped desktop folder by mtime bucket', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-filespack-'))
  try {
    const workspace = join(root, 'workspace')
    await mkdir(workspace, { recursive: true })
    const repo = await makeRepo(workspace, 'tpweb-mall')
    const outRoot = join(root, 'desktop')
    const service = createCodeCommitService({
      ctx: serviceContext(workspace),
      options: {
        configPath: join(root, 'config.json'),
        storagePath: join(root, 'storage.json'),
        skipPath: join(root, 'skips.json'),
      },
    })

    const now = Date.now()
    const recent = new Date(now - 5 * 60 * 1000)
    const warm = new Date(now - 2 * 60 * 60 * 1000)
    const old = new Date(now - 3 * 24 * 60 * 60 * 1000)
    await utimes(join(repo, 'web', 'mobile', 'index.html'), recent, recent)
    await utimes(join(repo, 'web', 'desktop', 'app.js'), warm, warm)
    await utimes(join(repo, 'web', 'mobile', 'old.js'), old, old)

    const packed = await service.packFiles({
      repo,
      directory: outRoot,
      paths: [
        'web/mobile/index.html',
        'web/desktop/app.js',
        'web/mobile/old.js',
        'web/missing.js',
        'web/mobile/index.html',
      ],
    })
    assert.equal(packed.count, 3)
    assert.equal(packed.missingCount, 1)
    assert.deepEqual(packed.missing, ['web/missing.js'])
    assert.equal(packed.groupMtime, true)
    assert.match(basename(packed.directory), /^前端_\d{8}-\d{4}(?:-\d+)?$/)
    assert.equal(packed.buckets['半小时内'], 1)
    assert.equal(packed.buckets['4小时内'], 1)
    assert.equal(packed.buckets['一日外'], 1)

    const hotCopy = join(packed.directory, '半小时内', 'web', 'mobile', 'index.html')
    const warmCopy = join(packed.directory, '4小时内', 'web', 'desktop', 'app.js')
    const oldCopy = join(packed.directory, '一日外', 'web', 'mobile', 'old.js')
    assert.equal(await readFile(hotCopy, 'utf8'), 'mobile\n')
    assert.equal(await readFile(warmCopy, 'utf8'), 'desktop\n')
    assert.equal(await readFile(oldCopy, 'utf8'), 'old\n')

    // Copy keeps the modification time so the packaged tree still reads as
    // "newest files first" in the file manager.
    const hotInfo = await stat(join(packed.directory, '半小时内', 'web', 'mobile', 'index.html'))
    assert.ok(Math.abs(hotInfo.mtimeMs - recent.getTime()) < 2000)
    const oldInfo = await stat(join(packed.directory, '一日外', 'web', 'mobile', 'old.js'))
    assert.ok(Math.abs(oldInfo.mtimeMs - old.getTime()) < 2000)

    // Second run in the same minute must not overwrite the first folder.
    const flat = await service.packFiles({
      repo,
      directory: outRoot,
      groupMtime: false,
      paths: ['web/mobile/index.html'],
    })
    assert.notEqual(flat.directory, packed.directory)
    assert.equal(flat.groupMtime, false)
    assert.equal(await readFile(join(flat.directory, 'web', 'mobile', 'index.html'), 'utf8'), 'mobile\n')
    const names = await readdir(outRoot)
    assert.equal(names.length, 2)

    await assert.rejects(
      () => service.packFiles({ repo, directory: outRoot, paths: [] }),
      error => error.code === 'PACK_FILES_EMPTY',
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('packFiles skips paths escaping the repository', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-filespack-'))
  try {
    const workspace = join(root, 'workspace')
    await mkdir(workspace, { recursive: true })
    const repo = await makeRepo(workspace, 'demo')
    await writeFile(join(root, 'secret.txt'), 'secret\n', 'utf8')
    const outRoot = join(root, 'desktop')
    const service = createCodeCommitService({
      ctx: serviceContext(workspace),
      options: {
        configPath: join(root, 'config.json'),
        storagePath: join(root, 'storage.json'),
        skipPath: join(root, 'skips.json'),
      },
    })
    await assert.rejects(
      () => service.packFiles({ repo, directory: outRoot, paths: ['../secret.txt'] }),
      error => error.code === 'PACK_FILES_NONE',
    )
    const packed = await service.packFiles({
      repo,
      directory: outRoot,
      paths: ['../secret.txt', 'web/mobile/index.html'],
    })
    assert.equal(packed.count, 1)
    assert.deepEqual(packed.missing, ['../secret.txt'])
    assert.equal(await readFile(join(packed.directory, '半小时内', 'web', 'mobile', 'index.html'), 'utf8'), 'mobile\n')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
