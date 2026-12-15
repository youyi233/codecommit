import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  gitBranchCompare,
  gitCherryPick,
  gitCommitDetail,
  gitCommitFiles,
  gitHistory,
  gitPendingCommits,
} from '../lib/history.js'
import { detectMavenSettings } from '../lib/detect.js'

function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'core.quotepath=false', ...args], { cwd, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(result.stderr || result.stdout)
  return result.stdout.trim()
}

test('reads history, commit detail, branch comparison, and cherry-picks a commit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-history-'))
  try {
    git(root, 'init', '-b', 'main')
    git(root, 'config', 'user.name', 'Code Commit Test')
    git(root, 'config', 'user.email', 'codecommit@example.invalid')
    await writeFile(join(root, 'a.txt'), 'one\n', 'utf8')
    git(root, 'add', '--', 'a.txt')
    git(root, 'commit', '-m', 'initial')
    git(root, 'checkout', '-b', 'feature')
    await writeFile(join(root, 'b.txt'), 'two\n', 'utf8')
    git(root, 'add', '--', 'b.txt')
    git(root, 'commit', '-m', 'feature commit')
    const featureHash = git(root, 'rev-parse', 'HEAD')
    git(root, 'checkout', 'main')

    const history = await gitHistory(root, { limit: 10 })
    assert.equal(history.commits.length, 1)
    assert.equal(history.commits[0].subject, 'initial')

    const detail = await gitCommitDetail(root, history.commits[0].hash)
    assert.equal(detail.files[0].path, 'a.txt')
    assert.match(detail.diff, /\+one/)

    const compact = await gitCommitFiles(root, history.commits[0].hash)
    assert.equal(compact.total, 1)
    assert.equal(compact.files[0].path, 'a.txt')
    assert.equal(compact.files[0].status, 'A')
    assert.equal(compact.added, 1)
    assert.equal(compact.removed, 0)

    const compare = await gitBranchCompare(root, 'feature')
    assert.equal(compare.current, 'main')
    assert.equal(compare.target, 'feature')
    assert.equal(compare.commits.length, 1)
    assert.equal(compare.commits[0].hash, featureHash)

    const picked = await gitCherryPick(root, [featureHash])
    assert.equal(picked.ok, true)
    assert.equal(picked.conflicted, false)
    assert.equal(git(root, 'log', '-1', '--pretty=%s'), 'feature commit')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('marks a pick that bundles an extra file as likely picked', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-likely-'))
  try {
    git(root, 'init', '-b', 'main')
    git(root, 'config', 'user.name', 'louhuan')
    git(root, 'config', 'user.email', 'louhuan@example.invalid')
    for (const name of ['a.txt', 'b.txt', 'c.txt']) {
      await writeFile(join(root, name), 'base\n', 'utf8')
    }
    git(root, 'add', '-A')
    git(root, 'commit', '-m', 'base')

    const subject = '【全流程问题处理20261012】 商品审核问题处理2'
    git(root, 'checkout', '-b', 'feature')
    await writeFile(join(root, 'a.txt'), 'base\nfix\n', 'utf8')
    await writeFile(join(root, 'b.txt'), 'base\nfix\n', 'utf8')
    git(root, 'add', '-A')
    git(root, 'commit', '-m', subject)
    const sourceHash = git(root, 'rev-parse', 'HEAD')

    git(root, 'checkout', 'main')
    // Same author, same subject, same two files, plus an unrelated third file.
    await writeFile(join(root, 'a.txt'), 'base\nfix\n', 'utf8')
    await writeFile(join(root, 'b.txt'), 'base\nfix\n', 'utf8')
    await writeFile(join(root, 'c.txt'), 'base\nunrelated\n', 'utf8')
    git(root, 'add', '-A')
    git(root, 'commit', '-m', subject)

    const compare = await gitBranchCompare(root, 'feature')
    const commit = compare.commits.find(item => item.hash === sourceHash)
    assert.equal(commit.picked, false)
    assert.equal(commit.likelyPicked, true)
    assert.equal(commit.isMerge, false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('does not mark a same-titled commit with different content as picked', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-nolikely-'))
  try {
    git(root, 'init', '-b', 'main')
    git(root, 'config', 'user.name', 'louhuan')
    git(root, 'config', 'user.email', 'louhuan@example.invalid')
    await writeFile(join(root, 'a.txt'), 'base\n', 'utf8')
    git(root, 'add', '-A')
    git(root, 'commit', '-m', 'base')

    const subject = '同名提交'
    git(root, 'checkout', '-b', 'feature')
    await writeFile(join(root, 'a.txt'), 'base\n我改的内容\n', 'utf8')
    git(root, 'add', '-A')
    git(root, 'commit', '-m', subject)
    const sourceHash = git(root, 'rev-parse', 'HEAD')

    git(root, 'checkout', 'main')
    await writeFile(join(root, 'a.txt'), 'base\n完全不同的内容\n', 'utf8')
    git(root, 'add', '-A')
    git(root, 'commit', '-m', subject)

    const compare = await gitBranchCompare(root, 'feature')
    const commit = compare.commits.find(item => item.hash === sourceHash)
    assert.equal(commit.picked, false)
    assert.equal(commit.likelyPicked, false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('marks a pick that carries only part of the commit as likely picked', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-partial-'))
  try {
    git(root, 'init', '-b', 'main')
    git(root, 'config', 'user.name', 'louhuan')
    git(root, 'config', 'user.email', 'louhuan@example.invalid')
    await writeFile(join(root, 'a.txt'), 'base\n', 'utf8')
    git(root, 'add', '-A')
    git(root, 'commit', '-m', 'base')

    const subject = '【全流程问题处理20260925】 部分优选'
    const block = Array.from({ length: 40 }, (_, index) => `cache line ${index}\n`).join('')
    const rest = Array.from({ length: 400 }, (_, index) => `unrelated ${index}\n`).join('')
    git(root, 'checkout', '-b', 'feature')
    await writeFile(join(root, 'a.txt'), `base\n${block}`, 'utf8')
    await writeFile(join(root, 'big.txt'), rest, 'utf8')
    git(root, 'add', '-A')
    git(root, 'commit', '-m', subject)
    const sourceHash = git(root, 'rev-parse', 'HEAD')

    // Only the small file was picked, yet the shared block is identical.
    git(root, 'checkout', 'main')
    await writeFile(join(root, 'a.txt'), `base\n${block}`, 'utf8')
    git(root, 'add', '-A')
    git(root, 'commit', '-m', subject)

    const compare = await gitBranchCompare(root, 'feature')
    const commit = compare.commits.find(item => item.hash === sourceHash)
    assert.equal(commit.picked, false)
    assert.equal(commit.likelyPicked, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('marks content applied by a differently titled commit as likely picked', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-applied-'))
  try {
    git(root, 'init', '-b', 'main')
    git(root, 'config', 'user.name', 'louhuan')
    git(root, 'config', 'user.email', 'louhuan@example.invalid')
    await writeFile(join(root, 'a.txt'), 'base\n', 'utf8')
    await writeFile(join(root, 'b.txt'), 'base\n', 'utf8')
    git(root, 'add', '-A')
    git(root, 'commit', '-m', 'base')

    git(root, 'checkout', '-b', 'feature')
    await writeFile(join(root, 'a.txt'), 'base\nfix a\n', 'utf8')
    await writeFile(join(root, 'b.txt'), 'base\nfix b\n', 'utf8')
    git(root, 'add', '-A')
    git(root, 'commit', '-m', '【全流程问题处理】 商品发布退回问题处理3')
    const sourceHash = git(root, 'rev-parse', 'HEAD')

    // The two halves of the commit land on main as two commits with other
    // messages, so the patch id never matches and a later commit edits a.txt
    // again so the branch tip no longer equals the source post-image.
    git(root, 'checkout', 'main')
    await writeFile(join(root, 'a.txt'), 'base\nfix a\n', 'utf8')
    git(root, 'add', '-A')
    git(root, 'commit', '-m', '【全流程问题处理】 其他调整')
    await writeFile(join(root, 'b.txt'), 'base\nfix b\n', 'utf8')
    git(root, 'add', '-A')
    git(root, 'commit', '-m', '【全流程问题处理】 福利商城发布刷新缓存和索引')
    await writeFile(join(root, 'a.txt'), 'base\nfix one\nfix two\nlater\n', 'utf8')
    git(root, 'add', '-A')
    git(root, 'commit', '-m', '【上线后功能调整】后续调整')

    const compare = await gitBranchCompare(root, 'feature')
    const commit = compare.commits.find(item => item.hash === sourceHash)
    assert.equal(commit.picked, false)
    assert.equal(commit.likelyPicked, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('lists the commits a push would send, with or without an upstream', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-pending-'))
  const remote = await mkdtemp(join(tmpdir(), 'dsh-codecommit-pending-remote-'))
  try {
    git(remote, 'init', '--bare', '-b', 'main')
    git(root, 'init', '-b', 'main')
    git(root, 'config', 'user.name', 'Code Commit Test')
    git(root, 'config', 'user.email', 'codecommit@example.invalid')
    await writeFile(join(root, 'a.txt'), 'one\n', 'utf8')
    git(root, 'add', '--', 'a.txt')
    git(root, 'commit', '-m', 'first')

    // No upstream yet: everything is waiting for the first push.
    const before = await gitPendingCommits(root)
    assert.equal(before.branch, 'main')
    assert.equal(before.upstream, '')
    assert.equal(before.firstPush, true)
    assert.equal(before.total, 1)
    assert.equal(before.commits[0].subject, 'first')

    git(root, 'remote', 'add', 'origin', remote)
    git(root, 'push', '-u', 'origin', 'main')
    const synced = await gitPendingCommits(root)
    assert.equal(synced.firstPush, false)
    assert.equal(synced.upstream, 'origin/main')
    assert.equal(synced.total, 0)
    assert.equal(synced.commits.length, 0)

    await writeFile(join(root, 'a.txt'), 'one\ntwo\n', 'utf8')
    git(root, 'add', '--', 'a.txt')
    git(root, 'commit', '-m', 'second')
    await writeFile(join(root, 'a.txt'), 'one\ntwo\nthree\n', 'utf8')
    git(root, 'add', '--', 'a.txt')
    git(root, 'commit', '-m', 'third')

    const ahead = await gitPendingCommits(root)
    assert.equal(ahead.total, 2)
    assert.equal(ahead.commits.length, 2)
    assert.equal(ahead.commits[0].subject, 'third')
    assert.equal(ahead.commits[1].subject, 'second')

    const limited = await gitPendingCommits(root, { limit: 1 })
    assert.equal(limited.commits.length, 1)
    assert.equal(limited.total, 2)
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(remote, { recursive: true, force: true })
  }
})

// A branch cut from a pushed branch has no upstream either, but nothing in its
// history is new to the remote. Listing the whole log made a freshly switched
// branch look like a hundred pending commits.
test('first push only counts commits no remote branch already has', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-fresh-'))
  const remote = await mkdtemp(join(tmpdir(), 'dsh-codecommit-fresh-remote-'))
  try {
    git(remote, 'init', '--bare', '-b', 'main')
    git(root, 'init', '-b', 'main')
    git(root, 'config', 'user.name', 'Code Commit Test')
    git(root, 'config', 'user.email', 'codecommit@example.invalid')
    await writeFile(join(root, 'a.txt'), 'one\n', 'utf8')
    git(root, 'add', '--', 'a.txt')
    git(root, 'commit', '-m', 'first')
    git(root, 'remote', 'add', 'origin', remote)
    git(root, 'push', '-u', 'origin', 'main')

    // Cut from main after the push: no upstream, yet everything is on origin.
    git(root, 'checkout', '-b', 'qdcq_main')
    const fresh = await gitPendingCommits(root)
    assert.equal(fresh.branch, 'qdcq_main')
    assert.equal(fresh.upstream, '')
    assert.equal(fresh.firstPush, true)
    assert.equal(fresh.total, 0)
    assert.equal(fresh.commits.length, 0)

    await writeFile(join(root, 'a.txt'), 'one\ntwo\n', 'utf8')
    git(root, 'add', '--', 'a.txt')
    git(root, 'commit', '-m', 'local only')

    const pending = await gitPendingCommits(root)
    assert.equal(pending.total, 1)
    assert.equal(pending.commits.length, 1)
    assert.equal(pending.commits[0].subject, 'local only')
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(remote, { recursive: true, force: true })
  }
})

test('detects nested Maven settings files and repository values', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-detect-'))
  try {
    await mkdir(join(root, '4.0', 'mall-git-tool'), { recursive: true })
    await writeFile(join(root, '4.0', 'mall-git-tool', 'settings.xml'), [
      '<settings>',
      '  <!-- <localRepository>C:\\path\\to\\local\\repo</localRepository> -->',
      '  <!-- <localRepository>/path/to/local/repo</localRepository> -->',
      '  <localRepository>D:/m2/repository</localRepository>',
      '  <mirrors>',
      '    <mirror>',
      '      <id>nexus</id>',
      '      <mirrorOf>*</mirrorOf>',
      '      <url>https://nexus.example.com/repository/maven-public/</url>',
      '    </mirror>',
      '  </mirrors>',
      '</settings>',
    ].join('\n'), 'utf8')
    const result = await detectMavenSettings(root)
    assert.equal(result.candidates.length, 1)
    assert.equal(result.candidates[0].path, join(root, '4.0', 'mall-git-tool', 'settings.xml'))
    assert.equal(result.candidates[0].localRepository, 'D:/m2/repository')
    assert.equal(result.candidates[0].remoteRepository, 'https://nexus.example.com/repository/maven-public/')
    assert.equal(result.candidates[0].mirrorAll, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

/**
 * `ztb-szcg` handed 365 pathspecs to one `git rev-list` — 37 KB of command line,
 * past the Windows limit — so the process never started and the dialog showed a
 * bare `spawn ENAMETOOLONG`. Wide commits have to be compared in chunks.
 */
test('compares a branch whose commits touch hundreds of long paths', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-wide-'))
  try {
    git(root, 'init', '-b', 'main')
    git(root, 'config', 'user.name', 'Code Commit Test')
    git(root, 'config', 'user.email', 'codecommit@example.invalid')
    await writeFile(join(root, 'seed.txt'), 'seed\n', 'utf8')
    git(root, 'add', '--', 'seed.txt')
    git(root, 'commit', '-m', 'initial')
    git(root, 'checkout', '-b', 'release')

    let pathspecBytes = 0
    for (let moduleIndex = 0; moduleIndex < 10; moduleIndex += 1) {
      const directory = join(root, 'src', 'main', 'java', 'com', 'shenhuo', 'fuli', `module${moduleIndex}`, 'processor', 'handler')
      await mkdir(directory, { recursive: true })
      for (let file = 0; file < 45; file += 1) {
        // Long names on purpose: the point is the total argv size, not the count.
        const name = `VeryLongComponentRequestHandlerNumber${file}.java`
        await writeFile(join(directory, name), `// ${moduleIndex}-${file}\n`, 'utf8')
        pathspecBytes += `src/main/java/com/shenhuo/fuli/module${moduleIndex}/processor/handler/${name}`.length + 1
      }
      git(root, 'add', '-A')
      git(root, 'commit', '-m', `wide commit ${moduleIndex}`)
    }
    assert.ok(pathspecBytes > 32_767, `pathspec bytes ${pathspecBytes} must overflow a Windows command line`)

    git(root, 'checkout', 'main')
    const compare = await gitBranchCompare(root, 'release')
    assert.equal(compare.commits.length, 10)
    assert.equal(compare.commits.some(commit => commit.picked || commit.likelyPicked), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('limits the returned commits to a date window but keeps the branch counts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-window-'))
  try {
    git(root, 'init', '-b', 'main')
    git(root, 'config', 'user.name', 'Code Commit Test')
    git(root, 'config', 'user.email', 'codecommit@example.invalid')
    await writeFile(join(root, 'a.txt'), 'one\n', 'utf8')
    git(root, 'add', '--', 'a.txt')
    git(root, 'commit', '-m', 'initial')
    git(root, 'checkout', '-b', 'feature')
    await writeFile(join(root, 'b.txt'), 'two\n', 'utf8')
    git(root, 'add', '--', 'b.txt')
    git(root, 'commit', '-m', 'feature commit')
    git(root, 'checkout', 'main')

    const all = await gitBranchCompare(root, 'feature')
    assert.equal(all.commits.length, 1)
    assert.equal(all.since, '')

    // A window that starts after every commit must empty the list but leave the
    // "target branch is ahead" count alone - the header shows how much is hidden.
    const future = await gitBranchCompare(root, 'feature', { since: '2030-01-01' })
    assert.equal(future.commits.length, 0)
    assert.equal(future.behind, 1)
    assert.equal(future.since, '2030-01-01')

    // An invalid value is ignored instead of breaking the call.
    const junk = await gitBranchCompare(root, 'feature', { since: 'yesterday' })
    assert.equal(junk.commits.length, 1)
    assert.equal(junk.since, '')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('history pages with skip, searches the whole history, and filters by branch', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-history-page-'))
  try {
    git(root, 'init', '-b', 'main')
    git(root, 'config', 'user.name', 'Base Author')
    git(root, 'config', 'user.email', 'base@example.invalid')
    await writeFile(join(root, 'a.txt'), '0\n', 'utf8')
    git(root, 'add', '--', 'a.txt')
    git(root, 'commit', '-m', 'initial')
    for (let index = 1; index <= 5; index += 1) {
      await writeFile(join(root, 'a.txt'), `${index}\n`, 'utf8')
      git(root, '-c', `user.name=${index % 2 ? 'Alice Wu' : 'Bob Li'}`, 'commit', '-am', `change ${index}`)
    }
    await writeFile(join(root, 'b.txt'), 'tricky\n', 'utf8')
    git(root, 'add', '--', 'b.txt')
    git(root, 'commit', '-m', 'fix regex a{b and c++ literal')
    const headHash = git(root, 'rev-parse', 'HEAD')
    git(root, 'checkout', '-b', 'side')
    await writeFile(join(root, 'c.txt'), 'side\n', 'utf8')
    git(root, 'add', '--', 'c.txt')
    git(root, 'commit', '-m', 'side work')
    git(root, 'checkout', 'main')

    const first = await gitHistory(root, { limit: 2 })
    assert.equal(first.commits.length, 2)
    assert.equal(first.hasMore, true)
    const second = await gitHistory(root, { limit: 2, skip: 2 })
    assert.equal(second.commits.length, 2)
    assert.equal(second.hasMore, true)
    assert.equal(second.commits.some(commit => commit.hash === first.commits[0].hash), false)
    const last = await gitHistory(root, { limit: 20, skip: 6 })
    assert.equal(last.commits.length, 1)
    assert.equal(last.hasMore, false)
    assert.equal(last.commits[0].subject, 'initial')

    // Literal terms: regex syntax must neither error out nor match wrongly.
    const literal = await gitHistory(root, { limit: 10, query: 'a{b' })
    assert.equal(literal.commits.length, 1)
    assert.equal(literal.commits[0].hash, headHash)
    const plus = await gitHistory(root, { limit: 10, query: 'c++' })
    assert.equal(plus.commits.length, 1)

    const byAuthor = await gitHistory(root, { limit: 10, query: 'alice' })
    assert.ok(byAuthor.commits.length >= 2)
    assert.ok(byAuthor.commits.every(commit => /alice/i.test(commit.author)))
    assert.equal(byAuthor.total, byAuthor.commits.length)

    const byHash = await gitHistory(root, { limit: 10, query: headHash.slice(0, 8) })
    assert.ok(byHash.commits.some(commit => commit.hash === headHash))

    const byBranch = await gitHistory(root, { limit: 10, branch: 'side' })
    assert.equal(byBranch.branch, 'side')
    assert.equal(byBranch.commits[0].subject, 'side work')
    assert.equal(byBranch.commits.some(commit => commit.subject === 'initial'), true)

    // Search paging keeps stable order and does not repeat a commit that
    // matched both the subject and the author predicates.
    const page1 = await gitHistory(root, { limit: 2, query: 'e' })
    const page2 = await gitHistory(root, { limit: 2, skip: 2, query: 'e' })
    const seen = new Set(page1.commits.map(commit => commit.hash))
    assert.equal(page2.commits.some(commit => seen.has(commit.hash)), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
