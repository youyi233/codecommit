import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

// Repo sorting is UI state in client.js; pull the pure helper region out and
// exercise it against fake scan entries.
const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
const start = source.indexOf('// #region repo-sort')
const end = source.indexOf('// #endregion repo-sort')
const region = source.slice(start, end)
const { sortReposByChanges, repoChangedCount } = new Function(`${region}; return { sortReposByChanges, repoChangedCount }`)()

test('repos with changes sort first, most changed first, ties keep scan order', () => {
  const repos = [
    { name: 'mall-git-tool', counts: { changed: 0 } },
    { name: 'full-mall-ex', counts: { changed: 0 } },
    { name: 'nc-mall-commerce', counts: { changed: 3 } },
    { name: 'sh-mall', counts: { changed: 36 } },
    { name: 'ztb-ecmall', counts: { changed: 2 } },
    { name: 'ztb-mall', counts: { changed: 1 } },
    { name: 'ztb-mall-bizlogic', counts: {} },
    { name: 'conflicted-repo', counts: { changed: 0, conflicted: 2 } },
  ]
  assert.deepEqual(sortReposByChanges(repos).map(item => item.name), [
    'sh-mall',
    'nc-mall-commerce',
    'ztb-ecmall',
    'conflicted-repo',
    'ztb-mall',
    'mall-git-tool',
    'full-mall-ex',
    'ztb-mall-bizlogic',
  ])
})

test('repoChangedCount tolerates missing counts and does not mutate input', () => {
  assert.equal(repoChangedCount({}), 0)
  assert.equal(repoChangedCount({ counts: { changed: 4, conflicted: 1 } }), 5)
  const repos = [{ name: 'b', counts: { changed: 0 } }, { name: 'a', counts: { changed: 1 } }]
  const sorted = sortReposByChanges(repos)
  assert.deepEqual(repos.map(item => item.name), ['b', 'a'])
  assert.deepEqual(sorted.map(item => item.name), ['a', 'b'])
  assert.equal(sortReposByChanges(null).length, 0)
})
