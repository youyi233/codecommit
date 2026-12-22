import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import { createCodeCommitService } from '../lib/service.js'
import { locateRar } from '../lib/package.js'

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

function fakeMavenRunner(status = 'success', log = '') {
  const jobs = new Map()
  const started = []
  return {
    started,
    start({ repo, config }) {
      // The regression this guards: the queue used to pass `undefined` here and
      // the real runner died with "Cannot read properties of undefined
      // (reading 'mavenCommand')" before Maven ever ran.
      assert.equal(typeof config, 'object')
      assert.notEqual(config, null)
      started.push({ path: repo.path, command: String(config.mavenCommand || 'mvn'), config })
      const id = `job-${started.length}`
      jobs.set(id, { id, repo: repo.path, status, log: log || `building ${repo.path}` })
      return { id }
    },
    status(id) {
      return jobs.get(id) || null
    },
    cancel(id) {
      const job = jobs.get(id)
      if (job) job.status = 'cancelled'
      return job || null
    },
    list() {
      return [...jobs.values()]
    },
  }
}

async function waitForBatch(service, id, timeout = 8000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    const batch = service.batchMavenStatus({ id })
    if (batch && batch.status !== 'running') return batch
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error('timeout waiting for batch maven')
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

test('service searches filenames and content, reads a preview, and ignores junk files', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-codecommit-search-service-'))
  try {
    const repo = join(workspace, 'app')
    await mkdir(join(repo, 'src'), { recursive: true })
    git(repo, 'init', '-b', 'main')
    git(repo, 'config', 'user.name', 'Code Commit Test')
    git(repo, 'config', 'user.email', 'codecommit@example.invalid')
    await writeFile(join(repo, 'src', 'service.js'), 'export const token = "SERVICE_NEEDLE"\n', 'utf8')
    git(repo, 'add', '--', 'src/service.js')
    git(repo, 'commit', '-m', 'initial')
    await writeFile(join(repo, 'junk.tmp'), 'temporary\n', 'utf8')

    const service = createCodeCommitService({ ctx: fakeContext(workspace, 'safe') })
    const byName = await service.search({ workspace, query: 'service', mode: 'name' })
    assert.equal(byName.results[0].path, 'src/service.js')

    const byContent = await service.search({ workspace, query: 'SERVICE_NEEDLE', mode: 'content' })
    assert.equal(byContent.results[0].path, 'src/service.js')
    assert.equal(byContent.results[0].line, 1)

    const preview = await service.readFile({ repo, path: 'src/service.js' })
    assert.equal(preview.binary, false)
    assert.match(preview.lines[0], /SERVICE_NEEDLE/)

    const ignored = await service.ignore({ repo, paths: ['junk.tmp'], scope: 'file' })
    assert.equal(ignored.added[0], '/junk.tmp')
    assert.equal(ignored.status.files.some(file => file.path === 'junk.tmp'), false)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('service can undo a stop-tracking deletion it produced earlier', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-codecommit-service-restore-'))
  try {
    const root = join(workspace, 'app')
    await mkdir(root, { recursive: true })
    git(root, 'init', '-b', 'main')
    git(root, 'config', 'user.name', 'Code Commit Test')
    git(root, 'config', 'user.email', 'codecommit@example.invalid')
    await writeFile(join(root, 'page.html'), '<html></html>\n', 'utf8')
    git(root, 'add', '-A')
    git(root, 'commit', '-m', 'initial')

    const service = createCodeCommitService({ ctx: fakeContext(workspace, '') })
    const ignored = await service.ignore({ repo: root, paths: ['page.html'], scope: 'file', untrack: true })
    assert.deepEqual(ignored.untracked, ['page.html'])
    // Exactly the state the user sees as "已暂存 删除": out of the index, still
    // on disk, and hidden from `git status` by the rule that was just written.
    assert.equal(ignored.status.files.find(file => file.path === 'page.html').index, 'D')

    const restored = await service.restore({ repo: root, paths: ['page.html'] })
    assert.deepEqual(restored.restored, ['page.html'])
    assert.equal(restored.status.files.some(file => file.path === 'page.html'), false)
    assert.match(await readFile(join(root, 'page.html'), 'utf8'), /<html>/)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('batch maven hands every queued repo its own resolved config', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-codecommit-batch-maven-'))
  try {
    const names = ['sh-mall', 'ztb-ecmall']
    const repos = []
    for (const name of names) {
      const root = join(workspace, name)
      await mkdir(root, { recursive: true })
      git(root, 'init', '-b', 'main')
      await writeFile(join(root, 'pom.xml'), '<project></project>\n', 'utf8')
      repos.push({ repo: root, name })
    }

    const runner = fakeMavenRunner()
    const service = createCodeCommitService({
      ctx: fakeContext(workspace, ''),
      options: {
        configPath: join(workspace, '.dsh-config.json'),
        skipPath: join(workspace, '.dsh-skip.json'),
        mavenRunner: runner,
      },
    })

    const batch = await service.startBatchMaven({ repos })
    const done = await waitForBatch(service, batch.id)

    // Every repo gets built, none of them fails on a missing config.
    assert.deepEqual(done.rows.map(row => row.status), ['done', 'done'])
    assert.deepEqual(done.rows.map(row => row.name), names)
    assert.deepEqual(runner.started.map(item => basename(item.path)), names)
    assert.ok(runner.started.every(item => item.command === 'mvn'))
    // Packing may still fail here (no target/ artifacts, or no Rar.exe on this
    // machine), but it has to get past repo resolution: the queue hands the
    // packer `{ path, name }`, which the packer once refused as "no repo".
    assert.doesNotMatch(done.error, /请选择一个仓库/)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('packing accepts a repo as { repo }, { path } or a bare path', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-codecommit-package-shape-'))
  try {
    const root = join(workspace, 'sh-mall')
    await mkdir(root, { recursive: true })
    git(root, 'init', '-b', 'main')
    const service = createCodeCommitService({
      ctx: fakeContext(workspace, ''),
      options: { configPath: join(workspace, '.dsh-config.json'), skipPath: join(workspace, '.dsh-skip.json') },
    })
    const directory = join(workspace, 'out')

    // Whatever happens next (empty target/ or missing Rar.exe), it must not be
    // the repo lookup that fails.
    const codes = []
    for (const item of [{ repo: root }, { path: root }, root]) {
      const error = await service.packageUpdate({ repos: [item], directory }).then(() => null, e => e)
      codes.push(error?.code || 'ok')
    }
    assert.deepEqual(codes.filter(code => code === 'NO_REPO'), [])
    assert.equal(new Set(codes).size, 1, `三种写法应当得到同一个结果：${codes.join(', ')}`)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('one repo through the batch queue builds and packs an update package', async t => {
  if (!locateRar()) {
    t.skip('没有安装 WinRAR，跳过真实打包')
    return
  }
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-codecommit-oneclick-'))
  try {
    const root = join(workspace, 'ztb-mall')
    await mkdir(join(root, 'mall-api', 'target'), { recursive: true })
    git(root, 'init', '-b', 'main')
    await writeFile(join(root, 'pom.xml'), '<project></project>\n', 'utf8')
    await writeFile(join(root, 'mall-api', 'target', 'mall-api.jar'), 'jar-bytes', 'utf8')

    const service = createCodeCommitService({
      ctx: fakeContext(workspace, ''),
      options: {
        configPath: join(workspace, '.dsh-config.json'),
        skipPath: join(workspace, '.dsh-skip.json'),
        mavenRunner: fakeMavenRunner(),
      },
    })

    // Exactly what the detail toolbar posts: a queue holding one repo. It runs
    // through the batch path so the archive comes out of the same packer the
    // multi-repo button uses, and closing the dialog cannot kill the build.
    const batch = await service.startBatchMaven({
      repos: [{ path: root, name: 'ztb-mall' }],
      directory: join(workspace, 'out'),
    })
    assert.equal(batch.rows.length, 1)
    const done = await waitForBatch(service, batch.id)

    assert.equal(done.rows[0].status, 'done')
    assert.equal(done.error, '', done.error)
    assert.ok(done.packed, `构建成功就必须有更新包：${done.error}`)
    assert.deepEqual(done.packed.files.map(file => file.path), ['mall-api.jar'])
    assert.match(done.packed.archive, /\.rar$/)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a failed one-click build can still hand over the jar it did produce', async t => {
  if (!locateRar()) {
    t.skip('没有安装 WinRAR，跳过真实打包')
    return
  }
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-codecommit-repack-'))
  try {
    const root = join(workspace, 'ztb-mall')
    // The action module failed to compile, but api and service did build and
    // left fresh jars behind — exactly the screenshot that started this.
    await mkdir(join(root, 'mall-api', 'target'), { recursive: true })
    git(root, 'init', '-b', 'main')
    await writeFile(join(root, 'pom.xml'), '<project></project>\n', 'utf8')
    await writeFile(join(root, 'mall-api', 'target', 'mall-api.jar'), 'jar-bytes', 'utf8')

    const service = createCodeCommitService({
      ctx: fakeContext(workspace, ''),
      options: {
        configPath: join(workspace, '.dsh-config.json'),
        skipPath: join(workspace, '.dsh-skip.json'),
        mavenRunner: fakeMavenRunner('failed'),
      },
    })

    const batch = await service.startBatchMaven({
      repos: [{ path: root, name: 'ztb-mall' }],
      directory: join(workspace, 'out'),
    })
    const failed = await waitForBatch(service, batch.id)
    assert.equal(failed.rows[0].status, 'failed')
    assert.equal(failed.packed, null)
    // Nobody has to guess why there is no package.
    assert.match(failed.error, /ztb-mall/)

    const packed = await service.batchMavenRepack({ id: batch.id })
    assert.ok(packed.packed, `用现有产物打包应当成功：${packed.error}`)
    assert.deepEqual(packed.packed.files.map(file => file.path), ['mall-api.jar'])
    assert.equal(packed.forcedPack, true)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a diagnosed fix reaches Maven as real arguments', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-codecommit-fix-'))
  try {
    const root = join(workspace, 'sh-mall')
    await mkdir(root, { recursive: true })
    git(root, 'init', '-b', 'main')
    await writeFile(join(root, 'pom.xml'), '<project></project>\n', 'utf8')

    const runner = fakeMavenRunner('success')
    const service = createCodeCommitService({
      ctx: fakeContext(workspace, ''),
      options: {
        configPath: join(workspace, '.dsh-config.json'),
        skipPath: join(workspace, '.dsh-skip.json'),
        mavenRunner: runner,
      },
    })

    const batch = await service.startBatchMaven({
      repos: [{ path: root, name: 'sh-mall', fix: { id: 'clean-rebuild' } }],
      directory: join(workspace, 'out'),
    })
    const done = await waitForBatch(service, batch.id)
    assert.equal(done.rows[0].status, 'done')

    // The fix id is mapped to arguments on the server; the client never sends
    // a goal string of its own.
    assert.equal(runner.started[0].config.mavenGoals, 'clean install')
    assert.match(runner.started[0].config.mavenArgs, /-U/)
    assert.equal(done.rows[0].fix.id, 'clean-rebuild')
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('purge-local removes the stale artifact before rebuilding', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-codecommit-purge-'))
  try {
    const root = join(workspace, 'sh-mall')
    await mkdir(root, { recursive: true })
    git(root, 'init', '-b', 'main')
    await writeFile(join(root, 'pom.xml'), '<project></project>\n', 'utf8')

    const localRepo = join(workspace, 'm2')
    const stale = join(localRepo, 'com', 'epoint', 'sh-mall-api', '1.0.1-SNAPSHOT')
    await mkdir(stale, { recursive: true })
    await writeFile(join(stale, 'sh-mall-api-1.0.1-SNAPSHOT.jar'), 'old', 'utf8')

    const runner = fakeMavenRunner('success')
    runner.buildPlan = () => ({ localRepository: localRepo })
    const service = createCodeCommitService({
      ctx: fakeContext(workspace, ''),
      options: {
        configPath: join(workspace, '.dsh-config.json'),
        skipPath: join(workspace, '.dsh-skip.json'),
        mavenRunner: runner,
      },
    })

    const batch = await service.startBatchMaven({
      repos: [{
        path: root,
        name: 'sh-mall',
        fix: { id: 'purge-local', artifact: { group: 'com.epoint', artifact: 'sh-mall-api', version: '1.0.1-SNAPSHOT' } },
      }],
      directory: join(workspace, 'out'),
    })
    const done = await waitForBatch(service, batch.id)
    assert.equal(done.rows[0].status, 'done')
    // Gone before Maven ran, so the next resolve has to download it again.
    await assert.rejects(readFile(join(stale, 'sh-mall-api-1.0.1-SNAPSHOT.jar')))
    assert.equal(done.rows[0].fix.purged, stale)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('rejects a fix id it does not implement', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-codecommit-fix-bad-'))
  try {
    const root = join(workspace, 'sh-mall')
    await mkdir(root, { recursive: true })
    git(root, 'init', '-b', 'main')
    await writeFile(join(root, 'pom.xml'), '<project></project>\n', 'utf8')

    const service = createCodeCommitService({
      ctx: fakeContext(workspace, ''),
      options: {
        configPath: join(workspace, '.dsh-config.json'),
        skipPath: join(workspace, '.dsh-skip.json'),
        mavenRunner: fakeMavenRunner('success'),
      },
    })

    const error = await service.startBatchMaven({
      repos: [{ path: root, fix: { id: 'rm -rf /' } }],
    }).then(() => null, issue => issue)
    assert.equal(error?.code, 'MAVEN_FIX_UNKNOWN')

    // purge-local without coordinates must not delete anything either.
    const second = await service.startBatchMaven({
      repos: [{ path: root, fix: { id: 'purge-local' } }],
    }).then(() => null, issue => issue)
    assert.equal(second?.code, 'MAVEN_FIX_NO_ARTIFACT')
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('diagnose explains a failed batch per repo', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-codecommit-diagnose-'))
  try {
    const root = join(workspace, 'sh-mall')
    await mkdir(root, { recursive: true })
    git(root, 'init', '-b', 'main')
    await writeFile(join(root, 'pom.xml'), '<project></project>\n', 'utf8')

    // A failing job's log is what the diagnosis reads.
    const runner = fakeMavenRunner('failed', [
      '[INFO] BUILD FAILURE',
      '[ERROR] Failed to execute goal org.apache.maven.plugins:maven-compiler-plugin:3.3:compile on project sh-mall-action: Compilation failure',
      '[ERROR] /repo/sh-mall-action/src/main/java/Demo.java:[7,9] 找不到符号',
      '[ERROR]   符号:   类 DemoDto',
    ].join('\n'))

    const service = createCodeCommitService({
      ctx: fakeContext(workspace, ''),
      options: {
        configPath: join(workspace, '.dsh-config.json'),
        skipPath: join(workspace, '.dsh-skip.json'),
        mavenRunner: runner,
      },
    })

    const batch = await service.startBatchMaven({ repos: [{ path: root, name: 'sh-mall' }] })
    await waitForBatch(service, batch.id)

    const result = await service.batchMavenDiagnose({ id: batch.id })
    assert.equal(result.rows.length, 1)
    const diagnosis = result.rows[0].diagnosis
    assert.equal(diagnosis.kind, 'compile')
    assert.deepEqual(diagnosis.symbols, ['DemoDto'])
    assert.ok(diagnosis.fixes.length >= 2)
    assert.equal(diagnosis.fixes.filter(fix => fix.recommended).length, 1)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('compile-module becomes -pl on the Maven command line', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-codecommit-compile-one-'))
  try {
    const root = join(workspace, 'sh-mall')
    await mkdir(root, { recursive: true })
    git(root, 'init', '-b', 'main')
    await writeFile(join(root, 'pom.xml'), '<project></project>\n', 'utf8')

    const runner = fakeMavenRunner('success')
    const service = createCodeCommitService({
      ctx: fakeContext(workspace, ''),
      options: {
        configPath: join(workspace, '.dsh-config.json'),
        skipPath: join(workspace, '.dsh-skip.json'),
        mavenRunner: runner,
      },
    })

    const batch = await service.startBatchMaven({
      repos: [{
        path: root,
        name: 'sh-mall',
        fix: { id: 'compile-module', module: 'sh-mall-action' },
      }],
    })
    const done = await waitForBatch(service, batch.id)
    assert.equal(done.rows[0].status, 'done')
    assert.equal(done.rows[0].fix.module, 'sh-mall-action')
    // The runner only sees config; the -pl mapping happens in buildPlan().
    assert.equal(runner.started[0].config.mavenModule, 'sh-mall-action')
    assert.equal(runner.started[0].config.mavenGoals, 'compile')
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a failed module name is refused instead of reaching mvn', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-codecommit-compile-bad-'))
  try {
    const root = join(workspace, 'sh-mall')
    await mkdir(root, { recursive: true })
    git(root, 'init', '-b', 'main')
    await writeFile(join(root, 'pom.xml'), '<project></project>\n', 'utf8')

    const service = createCodeCommitService({
      ctx: fakeContext(workspace, ''),
      options: {
        configPath: join(workspace, '.dsh-config.json'),
        skipPath: join(workspace, '.dsh-skip.json'),
        mavenRunner: fakeMavenRunner('success'),
      },
    })
    const error = await service.startBatchMaven({
      repos: [{ path: root, fix: { id: 'compile-module', module: '-Dfoo=bar' } }],
    }).then(() => null, issue => issue)
    assert.equal(error?.code, 'MAVEN_FIX_NO_MODULE')
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a class defined in another repo is reported as the upstream to build first', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-codecommit-upstream-'))
  try {
    const api = join(workspace, 'sh-mall-api')
    await mkdir(join(api, 'src/main/java/demo'), { recursive: true })
    git(api, 'init', '-b', 'main')
    await writeFile(join(api, 'pom.xml'), '<project></project>\n', 'utf8')
    await writeFile(join(api, 'src/main/java/demo/DemoDto.java'), 'package demo;\npublic class DemoDto {}\n', 'utf8')
    git(api, 'add', '-A')

    const action = join(workspace, 'sh-mall-action')
    await mkdir(join(action, 'src/main/java/demo'), { recursive: true })
    git(action, 'init', '-b', 'main')
    await writeFile(join(action, 'pom.xml'), '<project></project>\n', 'utf8')
    await writeFile(join(action, 'src/main/java/demo/Demo.java'), 'package demo;\nclass Demo { DemoDto dto; }\n', 'utf8')
    git(action, 'add', '-A')

    const brokenFile = join(action, 'src/main/java/demo/Demo.java').replace(/\\/g, '/')
    const runner = fakeMavenRunner('failed', [
      '[INFO] BUILD FAILURE',
      '[ERROR] Failed to execute goal org.apache.maven.plugins:maven-compiler-plugin:3.3:compile '
        + '(default-compile) on project sh-mall-action: Compilation failure',
      `[ERROR] ${brokenFile}:[2,20] 找不到符号`,
      '[ERROR]   符号:   类 DemoDto',
    ].join('\n'))

    const service = createCodeCommitService({
      ctx: fakeContext(workspace, ''),
      options: {
        configPath: join(workspace, '.dsh-config.json'),
        skipPath: join(workspace, '.dsh-skip.json'),
        mavenRunner: runner,
      },
    })

    const batch = await service.startBatchMaven({ repos: [{ path: action, name: 'sh-mall-action' }] })
    await waitForBatch(service, batch.id)

    const result = await service.batchMavenDiagnose({ id: batch.id })
    const diagnosis = result.rows[0].diagnosis
    // The path from javac is absolute and Windows-shaped; the UI needs it
    // relative to the repo it belongs to.
    assert.equal(diagnosis.issues[0].path, 'src/main/java/demo/Demo.java')
    assert.equal(diagnosis.issues[0].insideRepo, true)
    assert.equal(diagnosis.issues[0].line, 2)

    const fix = diagnosis.fixes[0]
    assert.equal(fix.id, 'build-upstream')
    assert.equal(fix.recommended, true)
    assert.equal(fix.upstreams[0].repo, api)
    assert.equal(fix.upstreams[0].symbol, 'DemoDto')
    assert.match(fix.detail, /sh-mall-api/)
    // Only one fix may be recommended.
    assert.equal(diagnosis.fixes.filter(item => item.recommended).length, 1)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a failed build is handed to a session as one prompt, without calling a model', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-codecommit-handoff-'))
  try {
    const root = join(workspace, 'sh-mall')
    await mkdir(join(root, 'src/main/java/demo'), { recursive: true })
    git(root, 'init', '-b', 'main')
    await writeFile(join(root, 'pom.xml'), '<project></project>\n', 'utf8')
    await writeFile(join(root, 'src/main/java/demo/Demo.java'), 'package demo;\nclass Demo { int x = missing; }\n', 'utf8')
    git(root, 'add', '-A')

    const broken = join(root, 'src/main/java/demo/Demo.java').replace(/\\/g, '/')
    const runner = fakeMavenRunner('failed', [
      '[INFO] BUILD FAILURE',
      '[ERROR] Failed to execute goal org.apache.maven.plugins:maven-compiler-plugin:3.3:compile on project sh-mall: Compilation failure',
      `[ERROR] ${broken}:[2,20] 找不到符号`,
      '[ERROR]   符号:   变量 missing',
    ].join('\n'))

    const ctx = fakeContext(workspace, '')
    const service = createCodeCommitService({
      ctx,
      options: {
        configPath: join(workspace, '.dsh-config.json'),
        skipPath: join(workspace, '.dsh-skip.json'),
        mavenRunner: runner,
      },
    })

    const batch = await service.startBatchMaven({ repos: [{ path: root, name: 'sh-mall' }] })
    await waitForBatch(service, batch.id)

    const handoff = await service.batchMavenHandoff({ id: batch.id })
    assert.equal(handoff.repo, root)
    assert.match(handoff.prompt, /sh-mall/)
    // The absolute file:line is what lets the session open the file without searching.
    assert.match(handoff.prompt, /Demo\.java:2/)
    assert.match(handoff.prompt, /找不到符号/)
    assert.match(handoff.prompt, /直接动手定位并修好/)
    // The UI opens the session in this workspace, so it must be the repo's own
    // one. `undefined` here is what used to land in an unrelated project.
    assert.equal(handoff.workspace.id, 'workspace-1')
    assert.equal(handoff.workspace.path, workspace)

    // Nested workspaces: the outer one is listed first, the repo is inside the
    // inner one, and the answer has to follow the repo.
    ctx.workspaceRegistry.list = () => [
      { id: 'outer', title: 'work', path: workspace },
      { id: 'inner', title: 'sh-mall', path: root },
    ]
    const nested = await service.batchMavenHandoff({ id: batch.id })
    assert.equal(nested.workspace.id, 'inner')
    assert.equal(nested.workspace.title, 'sh-mall')

    // Nothing contains the repo: the UI is told so instead of being handed a
    // workspace at random.
    ctx.workspaceRegistry.list = () => [{ id: 'elsewhere', title: 'elsewhere', path: join(workspace, 'nope') }]
    const orphan = await service.batchMavenHandoff({ id: batch.id })
    assert.equal(orphan.workspace, null)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('javac paths in POSIX or double-drive shape still resolve inside the repo', async () => {
  // Windows only: the shapes being normalised are Win32 drive prefixes.
  if (process.platform !== 'win32') return
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-codecommit-paths-'))
  try {
    const root = join(workspace, 'sh-mall')
    await mkdir(join(root, 'src/main/java/demo'), { recursive: true })
    git(root, 'init', '-b', 'main')
    await writeFile(join(root, 'pom.xml'), '<project></project>\n', 'utf8')
    await writeFile(join(root, 'src/main/java/demo/Demo.java'), 'package demo;\nclass Demo { int x = missing; }\n', 'utf8')
    git(root, 'add', '-A')

    const native = join(root, 'src/main/java/demo/Demo.java').replace(/\\/g, '/')
    const drive = /^([A-Za-z]):/.exec(native)[1]
    // What a Git Bash spawned Maven prints, and the residue a POSIX path leaves
    // when it gets resolved against the current drive.
    const posix = `/${native}`
    const doubled = native.replace(/^([A-Za-z]):/, `$1:/${drive}:`)

    const runner = fakeMavenRunner('failed', [
      '[INFO] BUILD FAILURE',
      '[ERROR] Failed to execute goal org.apache.maven.plugins:maven-compiler-plugin:3.3:compile on project sh-mall: Compilation failure',
      `[ERROR] ${posix}:[2,20] 找不到符号`,
      '[ERROR]   符号:   变量 missing',
      `[ERROR] ${doubled}:[2,29] 找不到符号`,
      '[ERROR]   符号:   变量 missing',
    ].join('\n'))

    const service = createCodeCommitService({
      ctx: fakeContext(workspace, ''),
      options: {
        configPath: join(workspace, '.dsh-config.json'),
        skipPath: join(workspace, '.dsh-skip.json'),
        mavenRunner: runner,
      },
    })

    const batch = await service.startBatchMaven({ repos: [{ path: root, name: 'sh-mall' }] })
    await waitForBatch(service, batch.id)
    const diagnosis = (await service.batchMavenDiagnose({ id: batch.id })).rows[0].diagnosis
    const paths = diagnosis.issues.map(issue => issue.path)
    assert.deepEqual(paths, ['src/main/java/demo/Demo.java', 'src/main/java/demo/Demo.java'])
    assert.ok(diagnosis.issues.every(issue => issue.insideRepo === true))
    // The polluted prefix must not leak into the link the user clicks.
    assert.ok(diagnosis.issues.every(issue => !/:\/[A-Za-z]:\//.test(issue.path)))
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a raised scan level makes repos outside the workspace operable', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-codecommit-updepth-repo-'))
  const workspace = join(base, 'parent', 'work')
  const sibling = join(base, 'parent', 'sibling')
  try {
    await mkdir(workspace, { recursive: true })
    git(workspace, 'init', '-b', 'main')
    git(workspace, 'config', 'user.name', 'Code Commit Test')
    git(workspace, 'config', 'user.email', 'codecommit@example.invalid')
    await writeFile(join(workspace, 'README.md'), 'inside\n', 'utf8')
    git(workspace, 'add', '--', 'README.md')
    git(workspace, 'commit', '-m', 'add readme')

    await mkdir(sibling, { recursive: true })
    git(sibling, 'init', '-b', 'main')
    git(sibling, 'config', 'user.name', 'Code Commit Test')
    git(sibling, 'config', 'user.email', 'codecommit@example.invalid')
    await writeFile(join(sibling, 'NingXiaPI.java'), 'class NingXiaPI {}\n', 'utf8')
    git(sibling, 'add', '--', 'NingXiaPI.java')
    git(sibling, 'commit', '-m', 'add api')

    const ctx = fakeContext(workspace, '')
    const service = createCodeCommitService({
      ctx,
      options: {
        configPath: join(workspace, '.dsh-config.json'),
        skipPath: join(workspace, '.dsh-skip.json'),
      },
    })

    // Flat scan: the sibling is invisible and refused, which is the old rule.
    await assert.rejects(
      () => service.readFile({ repo: sibling, path: 'NingXiaPI.java' }),
      error => error.code === 'REPO_FORBIDDEN',
    )

    const scan = await service.scan({ workspace, refresh: true, upDepth: 1 })
    assert.equal(scan.upDepth, 1)
    assert.ok(scan.repos.some(repo => repo.path === sibling))

    // Once scanned from the parent, opening a file in it must work instead of
    // failing with "只能操作 DSH 已登记工作区内的仓库".
    const file = await service.readFile({ repo: sibling, path: 'NingXiaPI.java' })
    assert.match(file.content, /NingXiaPI/)

    // "All repositories" search has to cover the same reach as the panel.
    const found = await service.search({ workspace, query: 'NingXiaPI', mode: 'content' })
    assert.ok(found.results.some(item => item.repo === sibling))

    // A path nobody scanned is still refused.
    const stranger = join(base, 'elsewhere', 'repo')
    await mkdir(join(stranger, '.git'), { recursive: true })
    await writeFile(join(stranger, 'x.txt'), 'x\n', 'utf8')
    await assert.rejects(
      () => service.readFile({ repo: stranger, path: 'x.txt' }),
      error => error.code === 'REPO_FORBIDDEN',
    )
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('batchBranch puts every selected repo on the same branch', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-codecommit-batch-branch-'))
  const outside = await mkdtemp(join(tmpdir(), 'dsh-codecommit-batch-outside-'))
  const init = async (root, extraBranch) => {
    await mkdir(root, { recursive: true })
    git(root, 'init', '-b', 'main')
    git(root, 'config', 'user.name', 'Code Commit Test')
    git(root, 'config', 'user.email', 'codecommit@example.invalid')
    await writeFile(join(root, 'a.txt'), `${basename(root)}\n`, 'utf8')
    git(root, 'add', '--', 'a.txt')
    git(root, 'commit', '-m', 'initial')
    if (extraBranch) git(root, 'branch', 'feature/x')
  }
  try {
    const first = join(workspace, 'module-a')
    const second = join(workspace, 'module-b')
    await init(first, true)
    await init(second, false)
    await init(join(outside, 'foreign'), true)

    const service = createCodeCommitService({ ctx: fakeContext(workspace) })
    const switched = await service.batchBranch({
      repos: [first, second, join(outside, 'foreign')],
      branch: 'feature/x',
      mode: 'switch',
    })
    const byName = new Map(switched.results.map(entry => [entry.name, entry]))
    // Already had the branch locally: just a checkout.
    assert.equal(byName.get('module-a').action, 'switched')
    assert.equal(git(first, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feature/x')
    // Missing everywhere: created from HEAD, then checked out, so the modules
    // do not end up half on one branch.
    assert.equal(byName.get('module-b').action, 'created')
    assert.equal(git(second, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feature/x')
    // Outside the registered workspace: reported, never touched.
    assert.equal(byName.get('foreign').action, 'failed')
    assert.match(byName.get('foreign').message, /只能操作/)

    const again = await service.batchBranch({ repos: [first, second], branch: 'feature/x', mode: 'switch' })
    assert.deepEqual(again.results.map(entry => entry.action), ['already', 'already'])

    const created = await service.batchBranch({ repos: [first, second], branch: 'feature/y', mode: 'create' })
    assert.deepEqual(created.results.map(entry => entry.action), ['created', 'created'])
    // create mode never moves HEAD.
    assert.equal(git(first, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feature/x')
    assert.equal(created.results[0].head, git(first, 'rev-parse', '--short', 'feature/y'))

    const existing = await service.batchBranch({ repos: [first, second], branch: 'feature/y', mode: 'create' })
    assert.deepEqual(existing.results.map(entry => entry.action), ['existed', 'existed'])
  } finally {
    await rm(workspace, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test('saveFile keeps the file CRLF convention and marks it modified', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-codecommit-save-'))
  const root = join(workspace, 'app')
  try {
    await mkdir(root, { recursive: true })
    git(root, 'init', '-b', 'main')
    git(root, 'config', 'user.name', 'Code Commit Test')
    git(root, 'config', 'user.email', 'codecommit@example.invalid')
    // CRLF and no trailing newline: the exact shape a careless save would
    // rewrite wholesale (every line shows up as changed in the diff).
    await writeFile(join(root, 'db.properties'), 'a=1\r\nb=2\r\nc=3', 'utf8')
    git(root, 'add', '--', 'db.properties')
    git(root, 'commit', '-m', 'initial')

    const service = createCodeCommitService({ ctx: fakeContext(workspace) })
    const preview = await service.readFile({ repo: root, path: 'db.properties' })
    assert.equal(preview.eol, '\r\n')
    assert.equal(preview.finalNewline, false)
    assert.deepEqual(preview.lines, ['a=1', 'b=2', 'c=3'])

    const saved = await service.saveFile({
      repo: root,
      path: 'db.properties',
      lines: ['a=1', 'b=2', 'c=4'],
      eol: preview.eol,
      finalNewline: preview.finalNewline,
    })
    assert.equal(saved.lineCount, 3)
    assert.equal(saved.finalNewline, false)
    const content = await readFile(join(root, 'db.properties'), 'utf8')
    assert.equal(content, 'a=1\r\nb=2\r\nc=4')

    const status = await service.scan({ workspace })
    const repoStatus = status.repos.find(item => item.path === root)
    assert.equal(repoStatus.files.find(file => file.path === 'db.properties').status, 'M')

    await assert.rejects(
      () => service.saveFile({ repo: root, path: 'db.properties', lines: ['x\ny'] }),
      /换行/,
    )
    await assert.rejects(
      () => service.saveFile({ repo: root, path: 'db.properties', lines: 'nope' }),
      /内容无效/,
    )
    await assert.rejects(
      () => service.saveFile({ repo: root, path: 'missing.properties', lines: ['x'] }),
      /文件不存在/,
    )
    // Untouched on every refusal.
    assert.equal(await readFile(join(root, 'db.properties'), 'utf8'), 'a=1\r\nb=2\r\nc=4')
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('saveFile refuses binary files instead of truncating them', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-codecommit-save-binary-'))
  const root = join(workspace, 'app')
  try {
    await mkdir(root, { recursive: true })
    git(root, 'init', '-b', 'main')
    git(root, 'config', 'user.name', 'Code Commit Test')
    git(root, 'config', 'user.email', 'codecommit@example.invalid')
    await writeFile(join(root, 'blob.bin'), Buffer.from([0x50, 0x4b, 0x00, 0x01]))
    git(root, 'add', '--', 'blob.bin')
    git(root, 'commit', '-m', 'initial')

    const service = createCodeCommitService({ ctx: fakeContext(workspace) })
    const preview = await service.readFile({ repo: root, path: 'blob.bin' })
    assert.equal(preview.binary, true)
    await assert.rejects(
      () => service.saveFile({ repo: root, path: 'blob.bin', lines: ['not binary'] }),
      /二进制/,
    )
    assert.deepEqual([...await readFile(join(root, 'blob.bin'))], [0x50, 0x4b, 0x00, 0x01])
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('service prechecks, amends and undoes an unpushed commit', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-codecommit-service-rewrite-'))
  try {
    const repo = join(workspace, 'app')
    await mkdir(join(repo, 'config'), { recursive: true })
    git(repo, 'init', '-b', 'main')
    git(repo, 'config', 'user.name', 'Code Commit Test')
    git(repo, 'config', 'user.email', 'codecommit@example.invalid')
    await writeFile(join(repo, 'app.txt'), 'one\n', 'utf8')
    await writeFile(join(repo, 'config/application.properties'), 'server.port=8080\n', 'utf8')
    git(repo, 'add', '--', 'app.txt', 'config/application.properties')
    git(repo, 'commit', '-m', 'initial')

    const service = createCodeCommitService({ ctx: fakeContext(workspace) })
    const scanned = await service.scan({ workspace, refresh: true })
    assert.equal(scanned.repos.length, 1)

    await writeFile(join(repo, 'config/application.properties'), 'server.port=8080\nspring.datasource.password=SuperSecret123\n', 'utf8')
    const checked = await service.precheck({ repo, paths: ['config/application.properties'] })
    assert.equal(checked.findings.length, 1)
    assert.equal(checked.findings[0].code, 'secret')
    assert.doesNotMatch(JSON.stringify(checked), /SuperSecret123/)

    const first = await service.commit({ repo, paths: ['config/application.properties'], message: 'add db config' })
    assert.equal(first.amended, false)
    await writeFile(join(repo, 'config/application.properties'), 'server.port=8080\nspring.datasource.password=AnotherSecret456\n', 'utf8')
    const amended = await service.commit({ repo, paths: ['config/application.properties'], message: 'add db config v2', amend: true })
    assert.equal(amended.amended, true)
    assert.equal(git(repo, 'rev-list', '--count', 'HEAD'), '2')
    assert.equal(git(repo, 'log', '-1', '--pretty=%s'), 'add db config v2')

    const undone = await service.undoLastCommit({ repo })
    assert.equal(undone.undone.subject, 'add db config v2')
    assert.equal(git(repo, 'rev-list', '--count', 'HEAD'), '1')
    assert.match(await readFile(join(repo, 'config/application.properties'), 'utf8'), /AnotherSecret456/)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})


test('service drafts a commit message from the selected diff and checks risks', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-codecommit-service-ai-'))
  try {
    const repo = join(workspace, 'app')
    await mkdir(repo, { recursive: true })
    git(repo, 'init', '-b', 'main')
    git(repo, 'config', 'user.name', 'Code Commit Test')
    git(repo, 'config', 'user.email', 'codecommit@example.invalid')
    await writeFile(join(repo, 'app.txt'), 'one\n', 'utf8')
    git(repo, 'add', '--', 'app.txt')
    git(repo, 'commit', '-m', 'initial')
    await writeFile(join(repo, 'app.txt'), 'one\ntwo\n', 'utf8')
    await writeFile(join(repo, 'fresh.txt'), 'hello new file\n', 'utf8')

    let prompt = ''
    const workspaceRegistry = { list: () => [{ id: 'workspace-1', title: 'Test workspace', path: workspace }] }
    const ctx = {
      workspaceRegistry,
      get(key) {
        if (key === 'workspaceRegistry') return workspaceRegistry
        if (key === 'llm') {
          return {
            async *stream(options) {
              prompt = options.messages[0].content[0].text
              yield { type: 'text-delta', text: '<message>补充 app.txt 的修改并新增 fresh.txt</message>\n<risks>\n- fresh.txt 尚未被 Git 跟踪\n</risks>' }
              yield { type: 'finish', reason: { kind: 'stop' } }
            },
          }
        }
        if (key === 'agentDefaultModel') {
          return { currentSelection: () => ({ provider: 'fake', model: 'fake-model' }) }
        }
        return undefined
      },
    }
    const service = createCodeCommitService({ ctx })
    await service.scan({ workspace, refresh: true })
    const result = await service.aiCommitMessage({ repo, paths: ['app.txt', 'fresh.txt'] })
    assert.equal(result.message, '补充 app.txt 的修改并新增 fresh.txt')
    assert.deepEqual(result.risks, ['fresh.txt 尚未被 Git 跟踪'])
    assert.match(prompt, /\+two/)
    assert.match(prompt, /未被 Git 跟踪的新文件/)
    assert.match(prompt, /hello new file/)
    assert.match(prompt, /- initial/)

    const blame = await service.blame({ repo, path: 'app.txt' })
    assert.equal(blame.lines.length, 2)
    assert.equal(blame.lines[0].summary, 'initial')
    assert.equal(blame.lines[1].uncommitted, true)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('repo status reports lastModifiedAt from old commits and fresh edits', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-codecommit-activity-'))
  const oldRepo = join(workspace, 'old')
  const emptyRepo = join(workspace, 'empty')
  try {
    await mkdir(oldRepo, { recursive: true })
    git(oldRepo, 'init', '-b', 'main')
    git(oldRepo, 'config', 'user.name', 'Code Commit Test')
    git(oldRepo, 'config', 'user.email', 'codecommit@example.invalid')
    await writeFile(join(oldRepo, 'app.txt'), 'hello\n', 'utf8')
    git(oldRepo, 'add', '--', 'app.txt')
    const oldSeconds = Math.floor((Date.now() - 3 * 24 * 60 * 60 * 1000) / 1000)
    const committed = spawnSync('git', ['commit', '-m', 'old commit'], {
      cwd: oldRepo,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: `@${oldSeconds} +0000`,
        GIT_COMMITTER_DATE: `@${oldSeconds} +0000`,
      },
    })
    assert.equal(committed.status, 0, committed.stderr || committed.stdout)
    // Checkout just stamped the file with "now"; make the working copy look
    // like it was really untouched for three days.
    const oldDate = new Date(oldSeconds * 1000)
    await utimes(join(oldRepo, 'app.txt'), oldDate, oldDate)

    await mkdir(emptyRepo, { recursive: true })
    git(emptyRepo, 'init', '-b', 'main')

    const service = createCodeCommitService({ ctx: fakeContext(workspace) })
    const stale = await service.status({ repo: oldRepo })
    assert.ok(stale.lastModifiedAt <= Date.now() - 2 * 24 * 60 * 60 * 1000, `expected an old timestamp, got ${stale.lastModifiedAt}`)
    assert.ok(stale.lastModifiedAt >= oldSeconds * 1000 - 2000)

    const empty = await service.status({ repo: emptyRepo })
    assert.equal(empty.lastModifiedAt, 0)

    // A brand-new uncommitted edit must surface immediately.
    await writeFile(join(oldRepo, 'app.txt'), 'hello\nchanged\n', 'utf8')
    const fresh = await service.status({ repo: oldRepo })
    assert.ok(fresh.lastModifiedAt >= Date.now() - 60 * 1000, `expected a fresh timestamp, got ${fresh.lastModifiedAt}`)

    const scan = await service.scan({ workspace, refresh: true })
    const scanned = scan.repos.find(item => item.path === oldRepo)
    assert.ok(scanned.lastModifiedAt >= Date.now() - 60 * 1000)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('service drafts one AI commit message for a multi-repo batch', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-codecommit-service-ai-batch-'))
  try {
    const repoA = join(workspace, 'ztb-mall-bizlogic')
    const repoB = join(workspace, 'nc-mall-commerce')
    for (const dir of [repoA, repoB]) {
      await mkdir(dir, { recursive: true })
      git(dir, 'init', '-b', 'main')
      git(dir, 'config', 'user.name', 'Code Commit Test')
      git(dir, 'config', 'user.email', 'codecommit@example.invalid')
      await writeFile(join(dir, 'app.txt'), 'one\n', 'utf8')
      git(dir, 'add', '--', 'app.txt')
      git(dir, 'commit', '-m', 'initial')
      await writeFile(join(dir, 'app.txt'), 'one\ntwo\n', 'utf8')
    }
    let prompt = ''
    const workspaceRegistry = { list: () => [{ id: 'workspace-1', title: 'Test workspace', path: workspace }] }
    const ctx = {
      workspaceRegistry,
      get(key) {
        if (key === 'workspaceRegistry') return workspaceRegistry
        if (key === 'llm') {
          return {
            async *stream(options) {
              prompt = options.messages[0].content[0].text
              yield { type: 'text-delta', text: '<message>修复多个模块的订单处理逻辑</message>' }
              yield { type: 'finish', reason: { kind: 'stop' } }
            },
          }
        }
        if (key === 'agentDefaultModel') {
          return { currentSelection: () => ({ provider: 'fake', model: 'fake-model' }) }
        }
        return undefined
      },
    }
    const service = createCodeCommitService({ ctx })
    await service.scan({ workspace, refresh: true })
    const result = await service.aiBatchCommitMessage({
      jobs: [{ repo: repoA, paths: ['app.txt'] }, { repo: repoB, paths: ['app.txt'] }],
    })
    assert.equal(result.message, '修复多个模块的订单处理逻辑')
    assert.equal(result.repoCount, 2)
    assert.equal(result.fileCount, 2)
    assert.match(prompt, /仓库 ztb-mall-bizlogic/)
    assert.match(prompt, /仓库 nc-mall-commerce/)
    assert.match(prompt, /\+two/)

    await assert.rejects(
      () => service.aiBatchCommitMessage({ jobs: [] }),
      error => error.code === 'NO_FILES',
    )
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})
