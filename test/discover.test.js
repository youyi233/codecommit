import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { discoverRepositories } from '../lib/discover.js'

test('discovers Git and SVN roots, including nested repositories', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-discover-'))
  try {
    await mkdir(join(root, 'alpha', '.git'), { recursive: true })
    await mkdir(join(root, 'beta', '.svn'), { recursive: true })
    await mkdir(join(root, 'group', 'nested', '.git'), { recursive: true })
    await mkdir(join(root, 'node_modules', 'ignored', '.git'), { recursive: true })
    await writeFile(join(root, 'group', 'nested', '.git', 'HEAD'), 'ref: refs/heads/main\n')

    const result = await discoverRepositories(root, { maxDepth: 6 })
    const names = result.repos.map(repo => repo.name).sort()
    assert.deepEqual(names, ['alpha', 'beta', 'nested'])
    assert.equal(result.repos.find(repo => repo.name === 'alpha').kind, 'git')
    assert.equal(result.repos.find(repo => repo.name === 'beta').kind, 'svn')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('honors maxDepth and reports truncation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-depth-'))
  try {
    await mkdir(join(root, 'one', 'two', 'three', '.git'), { recursive: true })
    const result = await discoverRepositories(root, { maxDepth: 1 })
    assert.equal(result.repos.length, 0)
    assert.equal(result.truncated, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
