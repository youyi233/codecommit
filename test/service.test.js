import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createCodeCommitService } from '../lib/service.js'

function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd,
    encoding: 'utf8',
  })
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout || result.error}`)
  }
  return result.stdout.trim()
}

async function makeConflictRepo(root) {
  await mkdir(root, { recursive: true })
  git(root, 'init', '-b', 'main')
  git(root, 'config', 'user.name', 'Code Commit Test')
  git(root, 'config', 'user.email', 'codecommit@example.invalid')
  await writeFile(join(root, 'demo.txt'), 'header\nvalue = 1\nfooter\n', 'utf8')
  git(root, 'add', '--', 'demo.txt')
  git(root, 'commit', '-m', 'initial')
  git(root, 'checkout', '-b', 'feature')
  await writeFile(join(root, 'demo.txt'), 'header\nvalue = 2\nfooter\n', 'utf8')
  git(root, 'commit', '-am', 'feature')
  git(root, 'checkout', 'main')
  await writeFile(join(root, 'demo.txt'), 'header\nvalue = 3\nfooter\n', 'utf8')
  git(root, 'commit', '-am', 'main')
  const merge = spawnSync('git', ['merge', 'feature'], { cwd: root, encoding: 'utf8' })
  assert.notEqual(merge.status, 0)
}

function fakeContext(workspace, aiContent) {
  const workspaceRegistry = {
    list: () => [{ id: 'workspace-1', title: 'Test workspace', path: workspace }],
  }
  const llm = {
    async *stream(options) {
      assert.equal(options.provider, 'fake-provider')
      assert.equal(options.model, 'fake-model')
      assert.match(options.messages[0].content[0].text, /demo\.txt/)
      yield { type: 'text-delta', text: `<resolved_file>\n${aiContent}\n</resolved_file>\n<summary>保留两边的数值</summary>` }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  return {
    workspaceRegistry,
    get(key) {
      if (key === 'workspaceRegistry') return workspaceRegistry
      if (key === 'llm') return llm
      if (key === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'fake-provider', model: 'fake-model' }) }
      return undefined
    },
  }
}

test('service scans, resolves a real conflict, commits, and pushes', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-codecommit-service-'))
  const remote = await mkdtemp(join(tmpdir(), 'dsh-codecommit-service-remote-'))
  try {
    await makeConflictRepo(join(workspace, 'app'))
    git(remote, 'init', '--bare')
    git(join(workspace, 'app'), 'remote', 'add', 'origin', remote)

    const ctx = fakeContext(workspace, 'header\nvalue = 2\nfooter')
    const service = createCodeCommitService({ ctx })

    const scan = await service.scan({ workspace, refresh: true })
    assert.equal(scan.repos.length, 1)
    const repo = scan.repos[0]
    assert.equal(repo.kind, 'git')
    assert.equal(repo.counts.conflicted, 1)
    assert.equal(repo.files[0].path, 'demo.txt')

    const detail = await service.readConflict({ repo: repo.path, path: 'demo.txt' })
    assert.equal(detail.blocks.length, 1)
    assert.match(detail.content, /<<<<<<< HEAD/)

    const resolved = await service.resolveConflict({
      repo: repo.path,
      path: 'demo.txt',
      choices: [{ index: 0, choice: 'both' }],
      stage: true,
    })
    assert.equal(resolved.written, true)
    const content = await readFile(join(repo.path, 'demo.txt'), 'utf8')
    assert.match(content, /value = 3/)
    assert.match(content, /value = 2/)
    assert.doesNotMatch(content, /<<<<<<<|>>>>>>>/)

    const commit = await service.commit({
      repo: repo.path,
      paths: ['demo.txt'],
      message: 'resolve demo conflict',
      push: true,
    })
    assert.equal(commit.push?.setUpstream, true)
    assert.equal(commit.status.counts.conflicted, 0)

    const status = await service.status({ repo: repo.path })
    assert.equal(status.clean, true)
    assert.equal(status.ahead, 0)
  } finally {
    await rm(workspace, { recursive: true, force: true })
    await rm(remote, { recursive: true, force: true })
  }
})

test('service rejects paths outside the registered workspace and traversal', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-codecommit-safety-'))
  const outside = await mkdtemp(join(tmpdir(), 'dsh-codecommit-outside-'))
  try {
    await makeConflictRepo(join(workspace, 'app'))
    const service = createCodeCommitService({ ctx: fakeContext(workspace, 'safe') })
    await assert.rejects(
      () => service.scan({ workspace: outside }),
      error => error.code === 'WORKSPACE_FORBIDDEN',
    )
    await assert.rejects(
      () => service.resolveConflict({
        repo: join(workspace, 'app'),
        path: '../outside.txt',
        content: 'x',
      }),
      error => error.code === 'INVALID_PATH',
    )
  } finally {
    await rm(workspace, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test('service asks the selected model for a complete file and applies the suggestion', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-codecommit-ai-'))
  try {
    await makeConflictRepo(join(workspace, 'app'))
    const ctx = fakeContext(workspace, 'header\nvalue = 9\nfooter')
    const service = createCodeCommitService({ ctx })
    const repo = (await service.scan({ workspace, refresh: true })).repos[0]

    const suggestion = await service.aiResolve({ repo: repo.path, path: 'demo.txt' })
    assert.equal(suggestion.provider, 'fake-provider')
    assert.equal(suggestion.model, 'fake-model')
    assert.match(suggestion.summary, /保留两边/)
    assert.match(suggestion.content, /value = 9/)

    await service.resolveConflict({
      repo: repo.path,
      path: 'demo.txt',
      content: suggestion.content,
      stage: true,
    })
    const status = await service.status({ repo: repo.path })
    assert.equal(status.counts.conflicted, 0)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})
