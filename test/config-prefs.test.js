import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createConfigStore } from '../lib/config.js'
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

async function gitLogCount(repoDir) {
  const out = git(repoDir, 'log', '--oneline')
  return out ? out.split('\n').length : 0
}

async function waitFor(check, timeout = 20_000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (await check()) return true
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  return false
}

async function removeDir(path) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      await rm(path, { recursive: true, force: true })
      return
    } catch (error) {
      if (error?.code !== 'EBUSY' && error?.code !== 'EPERM') throw error
      await new Promise(resolve => setTimeout(resolve, 150))
    }
  }
  await rm(path, { recursive: true, force: true })
}

function serviceContext(workspace) {
  const workspaceRegistry = { list: () => [{ id: 'ws', title: 'Workspace', path: workspace }] }
  return {
    workspaceRegistry,
    get(key) { return key === 'workspaceRegistry' ? workspaceRegistry : undefined },
  }
}

async function makeRepo(root, name) {
  const repo = join(root, name)
  await mkdir(repo, { recursive: true })
  git(repo, 'init', '-b', 'main')
  git(repo, 'config', 'user.name', 'Code Commit Test')
  git(repo, 'config', 'user.email', 'codecommit@example.invalid')
  await writeFile(join(repo, 'README.md'), 'hello\n', 'utf8')
  git(repo, 'add', 'README.md')
  git(repo, 'commit', '-m', 'initial')
  return repo
}

test('config store keeps hidden repos and skip marks across saves', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-prefs-'))
  try {
    const configPath = join(root, 'config.json')
    const store = createConfigStore({ filePath: configPath, storagePath: join(root, 'storage.json') })
    const repoA = join(root, 'repo-a')
    const repoB = join(root, 'repo-b')

    const hidden = await store.setHiddenRepo(repoA, true)
    assert.deepEqual(hidden.hiddenRepos, [repoA])
    assert.deepEqual((await store.setHiddenRepo(repoA, true)).hiddenRepos, [repoA])

    assert.equal(await store.toggleSkip(repoB, 'ABCDEF1234567890', true), true)
    assert.equal((await store.skipsFor(repoB)).has('abcdef1234567890'), true)

    // Saving Maven settings rewrites the document but must not drop prefs.
    await store.save({
      global: { mavenCommand: 'mvn-custom' },
      workspaces: { [root]: { profiles: 'dev' } },
      workspace: root,
    })
    const raw = JSON.parse(await readFile(configPath, 'utf8'))
    assert.equal(raw.global.mavenCommand, 'mvn-custom')
    assert.deepEqual(raw.hiddenRepos, [repoA])
    assert.deepEqual(raw.skips[repoB], ['abcdef1234567890'])
    assert.deepEqual((await store.view(root)).hiddenRepos, [repoA])

    assert.equal(await store.toggleSkip(repoB, 'abcdef1234567890', false), false)
    assert.equal(Object.hasOwn((await store.readStore()).skips, repoB), false)
  } finally {
    await removeDir(root)
  }
})

test('hidden repos and skip marks sync to git only after the debounce delay', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-prefsync-'))
  try {
    const workspace = join(root, 'workspace')
    await mkdir(workspace, { recursive: true })
    const repo = await makeRepo(workspace, 'demo')
    const repoDir = join(root, 'config-repo')
    const service = createCodeCommitService({
      ctx: serviceContext(workspace),
      options: {
        configPath: join(root, 'local', 'config.json'),
        preferenceSyncDelayMs: 250,
      },
    })

    const saved = await service.saveConfig({
      workspace,
      global: { mavenCommand: 'mvn-from-git' },
      workspaces: {},
      storage: {
        mode: 'git',
        git: { dir: repoDir, branch: 'main', fileName: 'config.json', autoPush: false },
      },
    })
    assert.equal(saved.sync.changed, true)
    assert.equal(await gitLogCount(repoDir), 1)

    // Hide then immediately undo before the debounce timer fires: the file is
    // back to its committed content, so no commit is created.
    const hidden = await service.setRepoHidden({ repo, hidden: true })
    assert.equal(hidden.hidden, true)
    assert.deepEqual(hidden.repos, [repo])
    assert.equal(hidden.sync.pending, true)
    assert.equal(hidden.sync.mode, 'git')
    assert.equal(await gitLogCount(repoDir), 1)
    const written = JSON.parse(await readFile(join(repoDir, 'config.json'), 'utf8'))
    assert.deepEqual(written.hiddenRepos, [repo])

    const undone = await service.setRepoHidden({ repo, hidden: false })
    assert.equal(undone.hidden, false)
    assert.deepEqual(undone.repos, [])
    // Wait for the debounced sync attempt to finish: unchanged file => no commit.
    const storagePath = join(root, 'local', 'storage.json')
    assert.equal(await waitFor(async () => {
      const record = JSON.parse(await readFile(storagePath, 'utf8')).lastSync
      return record?.changed === false && /没有变化/.test(record?.message || '')
    }), true, 'undo sync should complete as a no-change check')
    assert.equal(await gitLogCount(repoDir), 1, 'undoing within 30s must not create a commit')

    // Real changes: one hide + one skip produce a single debounced commit.
    const hiddenAgain = await service.setRepoHidden({ repo, hidden: true })
    assert.equal(hiddenAgain.sync.pending, true)
    const skipped = await service.toggleSkip({ repo, hash: 'abcdef1234567890', skipped: true })
    assert.equal(skipped.skipped, true)
    assert.equal(skipped.sync.pending, true)
    assert.equal(await waitFor(async () => (await gitLogCount(repoDir)) === 2), true, 'debounced commit did not run')
    const committed = JSON.parse(await readFile(join(repoDir, 'config.json'), 'utf8'))
    assert.deepEqual(committed.hiddenRepos, [repo])
    assert.deepEqual(committed.skips[repo], ['abcdef1234567890'])
    const status = await service.hiddenRepos()
    assert.deepEqual(status.repos, [repo])
    assert.equal(status.sync.pending, false)
  } finally {
    await removeDir(root)
  }
})

test('legacy skips.json marks are imported into the shared document once', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-skipmigrate-'))
  try {
    const workspace = join(root, 'workspace')
    await mkdir(workspace, { recursive: true })
    const repo = await makeRepo(workspace, 'demo')
    const skipPath = join(root, 'skips.json')
    const configPath = join(root, 'config.json')
    const hash = 'abcdef1234567890'
    await writeFile(skipPath, JSON.stringify({ [repo]: [hash] }), 'utf8')
    const service = createCodeCommitService({
      ctx: serviceContext(workspace),
      options: { configPath, skipPath },
    })

    // Flipping an imported mark removes it; if migration had not happened the
    // toggle would have turned it ON instead.
    const result = await service.toggleSkip({ repo, hash })
    assert.equal(result.skipped, false)
    assert.equal(result.sync.pending, false)
    const raw = JSON.parse(await readFile(configPath, 'utf8'))
    assert.equal(raw.skips?.[repo]?.includes(hash) || false, false)
    await assert.rejects(readFile(skipPath, 'utf8'), /ENOENT/)
    await readFile(`${skipPath}.migrated`, 'utf8')
  } finally {
    await removeDir(root)
  }
})
