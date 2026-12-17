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

test('packFiles copies checked files in the requested modification-time range', async () => {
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

    const paths = [
      'web/mobile/index.html',
      'web/desktop/app.js',
      'web/mobile/old.js',
      'web/missing.js',
      'web/mobile/index.html',
    ]

    // 3 小时内：5 分钟前和 2 小时前的文件入选，3 天前的文件被时间段过滤掉。
    const within = await service.packFiles({ repo, directory: outRoot, paths, since: now - 3 * 60 * 60 * 1000 })
    assert.equal(within.count, 2)
    assert.equal(within.filteredOut, 1)
    assert.equal(within.missingCount, 1)
    assert.deepEqual(within.missing, ['web/missing.js'])
    assert.match(basename(within.directory), /^前端_\d{8}-\d{4}(?:-\d+)?$/)
    assert.equal(await readFile(join(within.directory, 'web', 'mobile', 'index.html'), 'utf8'), 'mobile\n')
    assert.equal(await readFile(join(within.directory, 'web', 'desktop', 'app.js'), 'utf8'), 'desktop\n')
    await assert.rejects(() => stat(join(within.directory, 'web', 'mobile', 'old.js')), error => error.code === 'ENOENT')

    // 复制保留原修改时间，方便在资源管理器里继续按时间排序。
    const copied = await stat(join(within.directory, 'web', 'mobile', 'index.html'))
    assert.ok(Math.abs(copied.mtimeMs - recent.getTime()) < 2000)

    // 全部打包：不限时间段，3 个存在的文件全部入选；同分钟再次打包自动加后缀。
    const all = await service.packFiles({ repo, directory: outRoot, paths })
    assert.equal(all.count, 3)
    assert.equal(all.filteredOut, 0)
    assert.notEqual(all.directory, within.directory)
    assert.equal(all.since, null)
    assert.equal(all.until, null)
    assert.equal(await readFile(join(all.directory, 'web', 'mobile', 'old.js'), 'utf8'), 'old\n')

    // 任意时间段：只取 [4 小时前, 1 小时前]，只剩 2 小时前的 app.js。
    const windowed = await service.packFiles({
      repo,
      directory: outRoot,
      paths,
      since: now - 4 * 60 * 60 * 1000,
      until: now - 60 * 60 * 1000,
    })
    assert.equal(windowed.count, 1)
    assert.equal(windowed.filteredOut, 2)
    assert.equal(await readFile(join(windowed.directory, 'web', 'desktop', 'app.js'), 'utf8'), 'desktop\n')

    // 时间段内没有文件：不留下空文件夹，返回明确错误。
    const before = (await readdir(outRoot)).length
    await assert.rejects(
      () => service.packFiles({ repo, directory: outRoot, paths, since: now - 60 * 1000 }),
      error => error.code === 'PACK_FILES_OUT_OF_RANGE',
    )
    assert.equal((await readdir(outRoot)).length, before)

    await assert.rejects(
      () => service.packFiles({ repo, directory: outRoot, paths: [] }),
      error => error.code === 'PACK_FILES_EMPTY',
    )
    await assert.rejects(
      () => service.packFiles({ repo, directory: outRoot, paths, since: now, until: now - 1000 }),
      error => error.code === 'PACK_FILES_BAD_RANGE',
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
    assert.equal(await readFile(join(packed.directory, 'web', 'mobile', 'index.html'), 'utf8'), 'mobile\n')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
