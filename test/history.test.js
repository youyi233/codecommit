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
