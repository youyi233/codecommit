import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { createConfigStore } from '../lib/config.js'
import { createCodeCommitService } from '../lib/service.js'
import {
  createStorageStore,
  defaultStorageSettings,
  ensureRepo,
  normalizeStorageSettings,
  resolveConfigPath,
  syncRepo,
  testConnection,
} from '../lib/config-sync.js'

const exec = promisify(execFile)

async function git(args, cwd) {
  const { stdout } = await exec('git', ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', ...args], {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
  return stdout.trim()
}

test('storage settings normalize defaults and reject unsafe values', () => {
  const defaults = normalizeStorageSettings({})
  assert.equal(defaults.mode, 'local')
  assert.equal(defaults.git.branch, 'main')
  assert.equal(defaults.git.fileName, 'config.json')
  assert.equal(defaults.git.autoPush, true)

  const git = normalizeStorageSettings({
    mode: 'git',
    git: { dir: '~/repo', branch: 'config', fileName: 'maven.json', remote: 'https://example.com/a.git' },
  })
  assert.equal(git.mode, 'git')
  assert.equal(git.git.branch, 'config')
  assert.equal(git.git.remote, 'https://example.com/a.git')

  assert.throws(() => normalizeStorageSettings({ git: { dir: 'relative/path' } }), /绝对路径/)
  assert.throws(() => normalizeStorageSettings({ git: { fileName: '../x.json' } }), /\.json/)
  assert.throws(() => normalizeStorageSettings({ git: { branch: '-bad' } }), /分支名/)
  assert.equal(defaultStorageSettings().git.remote, '')
})

test('config store writes and reads through the git-mode data path', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-storage-'))
  try {
    const localPath = join(root, 'config.json')
    const storagePath = join(root, 'storage.json')
    const repoDir = join(root, 'repo')
    const store = createConfigStore({ filePath: localPath, storagePath })
    const storage = normalizeStorageSettings({
      mode: 'git',
      git: { dir: repoDir, branch: 'main', fileName: 'shared.json' },
    })
    await store.writeStorage(storage)

    assert.equal(resolveConfigPath(storage, localPath), join(repoDir, 'shared.json'))
    const saved = await store.save({
      global: { mavenCommand: 'mvn-custom' },
      workspaces: { 'D:\\proj': { localRepository: 'D:\\m2' } },
      workspace: 'D:\\proj',
    }, storage)
    assert.equal(saved.configPath, join(repoDir, 'shared.json'))
    assert.equal(saved.effective.localRepository, 'D:\\m2')
    assert.equal(saved.effective.mavenCommand, 'mvn-custom')

    const raw = JSON.parse(await readFile(join(repoDir, 'shared.json'), 'utf8'))
    assert.equal(raw.global.mavenCommand, 'mvn-custom')
    assert.equal(raw.workspaces['D:\\proj'].localRepository, 'D:\\m2')

    // Switching back to local writes the same data to the local path again.
    const local = normalizeStorageSettings({ mode: 'local', git: { dir: repoDir } })
    await store.writeStorage(local)
    await store.save({ global: { mavenCommand: 'mvn-local' }, workspaces: {} }, local)
    const localRaw = JSON.parse(await readFile(localPath, 'utf8'))
    assert.equal(localRaw.global.mavenCommand, 'mvn-local')

    const reloaded = await store.readStorage()
    assert.equal(reloaded.mode, 'local')
    assert.equal((await store.view()).storage.settings.mode, 'local')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('git storage initializes, commits config changes, and skips unchanged commits', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-storage-git-'))
  try {
    const storagePath = join(root, 'storage.json')
    const store = createStorageStore({ filePath: storagePath })
    const settings = normalizeStorageSettings({
      mode: 'git',
      git: {
        dir: join(root, 'repo'),
        branch: 'main',
        fileName: 'config.json',
        autoPush: true,
      },
    })
    const repo = await ensureRepo(settings)
    assert.equal(repo.created, 'init')
    assert.equal(repo.branch, 'main')

    await writeFile(join(settings.git.dir, 'config.json'), '{"global":{}}\n', 'utf8')
    const first = await syncRepo(settings, settings.git.message)
    assert.equal(first.ok, true)
    assert.equal(first.changed, true)
    assert.equal(first.pushed, false)
    assert.equal(first.message.includes('未配置远端'), true)
    assert.match(first.commit, /^[0-9a-f]{7,}$/)

    const second = await syncRepo(settings, settings.git.message)
    assert.equal(second.ok, true)
    assert.equal(second.changed, false)
    assert.equal(second.message.includes('没有变化'), true)

    const log = await git(['log', '--oneline'], settings.git.dir)
    assert.equal(log.split('\n').length, 1)

    const test = await testConnection(settings)
    assert.equal(test.ok, true)
    assert.equal(test.remoteOk, null)
    assert.equal(test.isRepo, true)

    // Commit result is persisted on the local storage file, not the data file.
    const record = { at: '2026-12-17T03:00:00.000Z', ok: true, changed: true, pushed: false, commit: first.commit, branch: 'main', message: first.message }
    await store.write({ ...settings, lastSync: record })
    const saved = await store.reload()
    assert.equal(saved.lastSync.commit, first.commit)
    assert.equal(await readFile(storagePath, 'utf8').then(text => JSON.parse(text).lastSync.ok), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('git storage pushes to a bare remote when one is configured', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-storage-remote-'))
  try {
    const remoteDir = join(root, 'remote.git')
    await git(['init', '--bare', remoteDir], root)
    const settings = normalizeStorageSettings({
      mode: 'git',
      git: {
        remote: remoteDir,
        dir: join(root, 'repo'),
        branch: 'main',
        autoPush: true,
      },
    })
    const repo = await ensureRepo(settings)
    assert.equal(repo.created, 'init')
    await writeFile(join(settings.git.dir, 'config.json'), '{"global":{"mavenCommand":"mvn"}}\n', 'utf8')
    const result = await syncRepo(settings, settings.git.message)
    assert.equal(result.ok, true)
    assert.equal(result.changed, true)
    assert.equal(result.pushed, true)
    assert.match(result.commit, /^[0-9a-f]{7,}$/)

    const remoteLog = await exec('git', ['--git-dir', remoteDir, 'log', '--oneline', 'main'])
    assert.match(remoteLog.stdout.trim(), new RegExp(`^${result.commit}`))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('service saves config into git mode, syncs, and switches back to local', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-service-storage-'))
  try {
    const configPath = join(root, 'local', 'config.json')
    const service = createCodeCommitService({
      ctx: {
        workspaceRegistry: { list: () => [{ id: 'ws', title: 'Workspace', path: root }] },
        get(key) { return key === 'workspaceRegistry' ? this.workspaceRegistry : undefined },
      },
      options: { configPath },
    })
    const repoDir = join(root, 'config-repo')
    const storage = { mode: 'git', git: { dir: repoDir, branch: 'main', fileName: 'config.json', autoPush: true } }

    const tested = await service.testConfigStorage({ storage })
    assert.equal(tested.ok, true)
    assert.equal(tested.isRepo, false)

    const saved = await service.saveConfig({
      workspace: root,
      global: { mavenCommand: 'mvn-from-git' },
      workspaces: { [root]: { localRepository: 'D:////m2-shared' } },
      storage,
    })
    assert.equal(saved.sync.ok, true)
    assert.equal(saved.sync.changed, true)
    assert.equal(saved.sync.pushed, false)
    assert.equal(saved.storage.settings.mode, 'git')
    assert.equal(saved.storage.settings.lastSync.ok, true)
    assert.equal(saved.configPath, join(repoDir, 'config.json'))
    assert.equal(saved.effective.localRepository, 'D:////m2-shared')
    const shared = JSON.parse(await readFile(join(repoDir, 'config.json'), 'utf8'))
    assert.equal(shared.global.mavenCommand, 'mvn-from-git')

    const synced = await service.syncConfig({ workspace: root })
    assert.equal(synced.sync.ok, true)
    assert.equal(synced.sync.changed, false)

    const local = await service.saveConfig({
      workspace: root,
      global: { mavenCommand: 'mvn-local-again' },
      workspaces: {},
      storage: { mode: 'local', git: { dir: repoDir } },
    })
    assert.equal(local.storage.settings.mode, 'local')
    assert.equal(local.configPath, configPath)
    assert.equal(local.global.mavenCommand, 'mvn-local-again')

    // A second machine joining the same repo adopts the shared config instead
    // of overwriting it with its own local defaults.
    const machine2 = join(root, 'machine2')
    await mkdir(machine2)
    const service2 = createCodeCommitService({
      ctx: {
        workspaceRegistry: { list: () => [{ id: 'ws2', title: 'Workspace 2', path: machine2 }] },
        get(key) { return key === 'workspaceRegistry' ? this.workspaceRegistry : undefined },
      },
      options: { configPath: join(machine2, 'config.json') },
    })
    const adopted = await service2.saveConfig({
      workspace: machine2,
      global: { mavenCommand: 'mvn-second-machine' },
      workspaces: {},
      storage: { mode: 'git', git: { dir: repoDir, branch: 'main', fileName: 'config.json' } },
    })
    assert.equal(adopted.sync.ok, true)
    assert.equal(adopted.sync.changed, false)
    assert.equal(adopted.sync.message, '已使用仓库现有配置')
    assert.equal(adopted.global.mavenCommand, 'mvn-from-git')
    const sharedAgain = JSON.parse(await readFile(join(repoDir, 'config.json'), 'utf8'))
    assert.equal(sharedAgain.global.mavenCommand, 'mvn-from-git')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
