import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { climbUp, discoverRepositories, normalizeUpDepth } from '../lib/discover.js'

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

test('upDepth scans from an ancestor so sibling repos show up', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-codecommit-up-'))
  try {
    const work = join(base, 'parent', 'work')
    await mkdir(join(work, '.git'), { recursive: true })
    await mkdir(join(base, 'parent', 'sibling', '.git'), { recursive: true })

    const flat = await discoverRepositories(work, { maxDepth: 4 })
    assert.deepEqual(flat.repos.map(repo => repo.name), ['work'])
    assert.equal(flat.climbed, 0)

    const climbed = await discoverRepositories(work, { maxDepth: 4, upDepth: 1 })
    assert.deepEqual(climbed.repos.map(repo => repo.name).sort(), ['sibling', 'work'])
    assert.equal(climbed.climbed, 1)
    assert.equal(climbed.start, join(base, 'parent'))
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('upDepth does not shrink the depth budget for the workspace itself', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-codecommit-up-depth-'))
  try {
    const work = join(base, 'parent', 'work')
    await mkdir(join(work, 'a', 'b', '.git'), { recursive: true })

    // depth 2 from the workspace reaches a/b; climbing one level must still
    // reach it instead of turning the budget into depth 1.
    const result = await discoverRepositories(work, { maxDepth: 2, upDepth: 1 })
    assert.deepEqual(result.repos.map(repo => repo.name), ['b'])
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('climbUp stops at the filesystem root and reports the real distance', () => {
  assert.deepEqual(normalizeUpDepth(-2), 0)
  assert.deepEqual(normalizeUpDepth('3'), 3)
  assert.deepEqual(normalizeUpDepth(99), 5)
  assert.deepEqual(normalizeUpDepth(undefined), 0)

  const shallow = climbUp('/one', 5)
  assert.equal(shallow.start, '/')
  assert.equal(shallow.climbed, 1)
})
