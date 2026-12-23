import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

// Repo sorting is UI state in client.js; pull the pure helper region out and
// exercise it against fake scan entries.
const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
const start = source.indexOf('// #region repo-sort')
const end = source.indexOf('// #endregion repo-sort')
const region = source.slice(start, end)
const { sortReposByRecency, repoModifiedAt, repoChangedCount } = new Function(`${region}; return { sortReposByRecency, repoModifiedAt, repoChangedCount }`)()

const NOW = 1_800_000_000_000
const MIN = 60_000

test('repos sort by lastModifiedAt descending so the freshest work is on top', () => {
  const repos = [
    { name: 'mall-git-tool', lastModifiedAt: 0, counts: { changed: 0 } },
    { name: 'full-mall-ex', lastModifiedAt: NOW - 200 * MIN, counts: { changed: 0 } },
    { name: 'nc-mall-commerce', lastModifiedAt: NOW - 45 * MIN, counts: { changed: 3 } },
    { name: 'sh-mall', lastModifiedAt: NOW - 5 * MIN, counts: { changed: 36 } },
    { name: 'ztb-ecmall', lastModifiedAt: NOW - 10 * MIN, counts: { changed: 2 } },
    { name: 'ztb-mall', lastModifiedAt: NOW - 20 * MIN, counts: { changed: 1 } },
    { name: 'ztb-mall-bizlogic', lastModifiedAt: NOW - 20 * 60 * MIN, counts: {} },
    { name: 'ztb-mall-consumer', lastModifiedAt: NOW - 90 * MIN, counts: { changed: 0 } },
  ]
  assert.deepEqual(sortReposByRecency(repos).map(item => item.name), [
    'sh-mall',
    'ztb-ecmall',
    'ztb-mall',
    'nc-mall-commerce',
    'ztb-mall-consumer',
    'full-mall-ex',
    'ztb-mall-bizlogic',
    'mall-git-tool',
  ])
})

test('same timestamp falls back to more changed files, then scan order', () => {
  const repos = [
    { name: 'clean', lastModifiedAt: NOW, counts: { changed: 0 } },
    { name: 'small', lastModifiedAt: NOW, counts: { changed: 1 } },
    { name: 'big', lastModifiedAt: NOW, counts: { changed: 4 } },
    { name: 'conflict', lastModifiedAt: NOW, counts: { changed: 0, conflicted: 2 } },
  ]
  assert.deepEqual(sortReposByRecency(repos).map(item => item.name), ['big', 'conflict', 'small', 'clean'])
})

test('helpers tolerate missing values and never mutate input', () => {
  assert.equal(repoModifiedAt({}), 0)
  assert.equal(repoModifiedAt({ lastModifiedAt: 'abc' }), 0)
  assert.equal(repoChangedCount({}), 0)
  assert.equal(repoChangedCount({ counts: { changed: 4, conflicted: 1 } }), 5)
  const repos = [{ name: 'b', lastModifiedAt: 1 }, { name: 'a', lastModifiedAt: 2 }]
  const sorted = sortReposByRecency(repos)
  assert.deepEqual(repos.map(item => item.name), ['b', 'a'])
  assert.deepEqual(sorted.map(item => item.name), ['a', 'b'])
  assert.equal(sortReposByRecency(null).length, 0)
})
