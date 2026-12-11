import assert from 'node:assert/strict'
import test from 'node:test'
import { createBatchMavenRunner } from '../lib/batch-maven.js'

function fakeMaven(statuses) {
  const jobs = new Map()
  return {
    jobs,
    start({ repo }) {
      const id = `job-${repo.path}`
      jobs.set(id, {
        id,
        repo: repo.path,
        status: statuses[repo.path] ?? 'success',
        log: `building ${repo.path}`,
      })
      return { id }
    },
    status(id) {
      return jobs.get(id) || null
    },
    cancel(id) {
      const job = jobs.get(id)
      if (job && job.status === 'running') job.status = 'cancelled'
      return job || null
    },
    list() {
      return [...jobs.values()]
    },
  }
}

function asRepo(path) {
  return { path, config: {} }
}

function prepare(repoPath) {
  // prepare() receives the raw path and must hand back the resolved repo.
  return Promise.resolve({ repo: asRepo(repoPath), config: {} })
}

async function waitFor(predicate, timeout = 4000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    const value = predicate()
    if (value) return value
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error('timeout waiting for batch state')
}

test('builds every repo in order and packs only the successful ones', async () => {
  const runner = fakeMaven({ '/repo/a': 'success', '/repo/b': 'failed', '/repo/c': 'success' })
  const packed = []
  const batchRunner = createBatchMavenRunner({
    mavenRunner: runner,
    prepare,
    pack: async input => {
      packed.push(input)
      return { archive: '/desktop/更新包/x.rar', files: [{ repo: 'a' }], empty: [] }
    },
    pollMs: 2,
  })

  const started = batchRunner.start({ repos: [{ repo: '/repo/a', name: 'a' }, { repo: '/repo/b', name: 'b' }, { repo: '/repo/c', name: 'c' }] })
  assert.equal(started.status, 'running')
  assert.equal(started.total, 3)
  // The first repo starts immediately; the rest keep waiting in line.
  assert.equal(started.rows[0].status, 'running')
  assert.deepEqual(started.rows.slice(1).map(row => row.status), ['idle', 'idle'])

  const done = await waitFor(() => {
    const current = batchRunner.status(started.id)
    return current.status === 'done' ? current : null
  })

  assert.deepEqual(done.rows.map(row => row.status), ['done', 'failed', 'done'])
  assert.equal(done.done, 3)
  assert.equal(packed.length, 1)
  assert.deepEqual(packed[0].repos.map(item => item.name), ['a', 'c'])
  assert.equal(done.packed.archive, '/desktop/更新包/x.rar')
  assert.equal(done.error, '')
})

test('keeps building after the caller stops polling', async () => {
  // The regression this guards: the dialog used to drive the queue, so closing
  // it stopped everything after the running repo.
  const runner = fakeMaven({ '/repo/a': 'success', '/repo/b': 'success' })
  const batchRunner = createBatchMavenRunner({
    mavenRunner: runner,
    prepare,
    pack: async () => ({ archive: '/x.rar', files: [], empty: [] }),
    pollMs: 2,
  })

  const started = batchRunner.start({ repos: [{ repo: '/repo/a' }, { repo: '/repo/b' }] })
  // No status() calls at all: the run has to finish on its own.
  const done = await waitFor(() => {
    const current = batchRunner.status(started.id)
    return current.status === 'done' ? current : null
  })
  assert.deepEqual(done.rows.map(row => row.status), ['done', 'done'])
  assert.equal(runner.jobs.size, 2)
})

test('reports the repo that is currently building and hides its job from the bar', async () => {
  const runner = fakeMaven({ '/repo/a': 'success', '/repo/b': 'running' })
  const batchRunner = createBatchMavenRunner({
    mavenRunner: runner,
    prepare,
    pack: async () => ({ archive: '/x.rar', files: [], empty: [] }),
    pollMs: 2,
  })

  const started = batchRunner.start({ repos: [{ repo: '/repo/a', name: 'a' }, { repo: '/repo/b', name: 'b' }] })
  const midway = await waitFor(() => {
    const current = batchRunner.status(started.id)
    return current.rows[1].status === 'running' ? current : null
  })
  assert.equal(midway.current, 'b')
  assert.equal(midway.done, 1)
  assert.deepEqual(batchRunner.activeJobs(), ['job-/repo/b'])

  batchRunner.cancel(started.id)
  assert.equal(runner.jobs.get('job-/repo/b').status, 'cancelled')
})

test('cancelling stops the queue and marks untouched repos', async () => {
  const runner = fakeMaven({ '/repo/a': 'running', '/repo/b': 'success' })
  const batchRunner = createBatchMavenRunner({
    mavenRunner: runner,
    prepare,
    pack: async () => {
      throw new Error('should not pack after cancel')
    },
    pollMs: 2,
  })

  const started = batchRunner.start({ repos: [{ repo: '/repo/a' }, { repo: '/repo/b' }] })
  await waitFor(() => batchRunner.status(started.id).rows[0].status === 'running')
  const cancelled = batchRunner.cancel(started.id)

  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.rows[0].note, '已取消')
  assert.equal(cancelled.rows[1].status, 'failed')
  assert.equal(cancelled.packed, null)
  // Give the worker a tick to notice the cancellation.
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(runner.jobs.has('job-/repo/b'), false)
})

test('refuses a second batch while one is running', async () => {
  const runner = fakeMaven({ '/repo/a': 'running' })
  const batchRunner = createBatchMavenRunner({
    mavenRunner: runner,
    prepare,
    pack: async () => ({ archive: '/x.rar', files: [], empty: [] }),
    pollMs: 2,
  })
  const started = batchRunner.start({ repos: [{ repo: '/repo/a' }] })
  await waitFor(() => batchRunner.status(started.id).rows[0].status === 'running')
  assert.throws(() => batchRunner.start({ repos: [{ repo: '/repo/b' }] }), /批量构建在运行/)
  batchRunner.cancel(started.id)
})

test('reports a missing config instead of dying inside the Maven plan', async () => {
  // prepare() must hand back the resolved settings as `config`. Handing back
  // something else (this is how the wiring broke once) has to fail on the row
  // with a readable message, not with a TypeError from buildPlan().
  const runner = fakeMaven({})
  const batchRunner = createBatchMavenRunner({
    mavenRunner: runner,
    prepare: repoPath => Promise.resolve({ repo: asRepo(repoPath), effective: {} }),
    pack: async () => ({ archive: '/x.rar', files: [], empty: [] }),
    pollMs: 2,
  })

  const started = batchRunner.start({ repos: [{ repo: '/repo/a' }] })
  const done = await waitFor(() => {
    const current = batchRunner.status(started.id)
    return current.status === 'done' ? current : null
  })
  assert.equal(done.rows[0].status, 'failed')
  assert.match(done.rows[0].note, /Maven 配置/)
  assert.equal(runner.jobs.size, 0)
})

test('marks a repo failed when maven cannot start', async () => {
  const runner = fakeMaven({})
  const batchRunner = createBatchMavenRunner({
    mavenRunner: runner,
    prepare: repoPath => {
      if (repoPath === '/repo/bad') return Promise.reject(new Error('不是 Maven 项目'))
      return Promise.resolve({ repo: asRepo(repoPath), config: {} })
    },
    pack: async () => ({ archive: '/x.rar', files: [], empty: [] }),
    pollMs: 2,
  })

  const started = batchRunner.start({ repos: [{ repo: '/repo/bad' }, { repo: '/repo/ok' }] })
  const done = await waitFor(() => {
    const current = batchRunner.status(started.id)
    return current.status === 'done' ? current : null
  })
  assert.equal(done.rows[0].status, 'failed')
  assert.equal(done.rows[0].note, '不是 Maven 项目')
  assert.equal(done.rows[1].status, 'done')
})

test('latest status prefers the running batch over a finished one', async () => {
  const runner = fakeMaven({ '/repo/a': 'success', '/repo/b': 'running' })
  const batchRunner = createBatchMavenRunner({
    mavenRunner: runner,
    prepare,
    pack: async () => ({ archive: '/x.rar', files: [], empty: [] }),
    pollMs: 2,
  })

  const first = batchRunner.start({ repos: [{ repo: '/repo/a' }] })
  await waitFor(() => batchRunner.status(first.id).status === 'done')
  const second = batchRunner.start({ repos: [{ repo: '/repo/b' }] })
  await waitFor(() => batchRunner.status(second.id).rows[0].status === 'running')

  assert.equal(batchRunner.status().id, second.id)
  batchRunner.cancel(second.id)
})

test('a failed install names the failing repo instead of a dead end', async () => {
  const runner = fakeMaven({ '/repo/a': 'failed' })
  const batchRunner = createBatchMavenRunner({
    mavenRunner: runner,
    prepare,
    pack: async () => {
      throw new Error('a failed build must not pack on its own')
    },
    pollMs: 2,
  })

  const started = batchRunner.start({ repos: [{ repo: '/repo/a', name: 'ztb-mall' }] })
  const done = await waitFor(() => {
    const current = batchRunner.status(started.id)
    return current.status === 'done' ? current : null
  })

  assert.equal(done.packed, null)
  assert.match(done.error, /ztb-mall/)
  // The point of the message: the next step is obvious from the dialog.
  assert.match(done.error, /重新构建|现有产物/)
})

test('repacks the artifacts a failed install already produced', async () => {
  const runner = fakeMaven({ '/repo/a': 'failed' })
  const calls = []
  const batchRunner = createBatchMavenRunner({
    mavenRunner: runner,
    prepare,
    pack: async input => {
      calls.push(input)
      return { archive: '/out/x.rar', files: [{ path: 'api.jar' }], empty: [] }
    },
    pollMs: 2,
  })

  const started = batchRunner.start({ repos: [{ repo: '/repo/a', name: 'a' }] })
  await waitFor(() => batchRunner.status(started.id).status === 'done')
  // Failure never packs by itself; the user has to ask for it.
  assert.equal(calls.length, 0)

  const packed = await batchRunner.repack(started.id)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].repos, [{ path: '/repo/a', name: 'a' }])
  assert.equal(packed.packed.archive, '/out/x.rar')
  assert.equal(packed.error, '')
  // Flagged so the dialog can admit the failed module's jar may be stale.
  assert.equal(packed.forcedPack, true)
})

test('repack can stay limited to the repos that built', async () => {
  const runner = fakeMaven({ '/repo/a': 'success', '/repo/b': 'failed' })
  const calls = []
  const batchRunner = createBatchMavenRunner({
    mavenRunner: runner,
    prepare,
    pack: async input => {
      calls.push(input)
      return { archive: '/out/y.rar', files: [{ path: 'a.jar' }], empty: [] }
    },
    pollMs: 2,
  })

  const started = batchRunner.start({ repos: [{ repo: '/repo/a', name: 'a' }, { repo: '/repo/b', name: 'b' }] })
  await waitFor(() => batchRunner.status(started.id).status === 'done')
  const packed = await batchRunner.repack(started.id, { includeFailed: false })
  assert.deepEqual(calls[0].repos.map(repo => repo.name), ['a'])
  assert.equal(packed.forcedPack, false)
})

test('repack reports a packing failure without losing the batch', async () => {
  const runner = fakeMaven({ '/repo/a': 'failed' })
  const batchRunner = createBatchMavenRunner({
    mavenRunner: runner,
    prepare,
    pack: async () => {
      throw new Error('这些仓库的 target 目录里没有 jar / war / zip 产物')
    },
    pollMs: 2,
  })

  const started = batchRunner.start({ repos: [{ repo: '/repo/a', name: 'a' }] })
  await waitFor(() => batchRunner.status(started.id).status === 'done')
  const packed = await batchRunner.repack(started.id)
  assert.equal(packed.packed, null)
  assert.match(packed.error, /打包失败/)
  assert.match(packed.error, /没有 jar/)
  // Still a finished batch, so the dialog can offer another attempt.
  assert.equal(packed.status, 'done')
})

test('repack refuses while the queue is still building', async () => {
  const runner = fakeMaven({ '/repo/a': 'running' })
  const batchRunner = createBatchMavenRunner({
    mavenRunner: runner,
    prepare,
    pack: async () => ({ archive: '/x.rar', files: [], empty: [] }),
    pollMs: 2,
  })
  const started = batchRunner.start({ repos: [{ repo: '/repo/a' }] })
  await waitFor(() => batchRunner.status(started.id).rows[0].status === 'running')
  await assert.rejects(batchRunner.repack(started.id), /还在运行/)
  batchRunner.cancel(started.id)
})

test('repack of an unknown batch returns null', async () => {
  const batchRunner = createBatchMavenRunner({
    mavenRunner: fakeMaven({}),
    prepare,
    pack: async () => ({ archive: '/x.rar', files: [], empty: [] }),
    pollMs: 2,
  })
  assert.equal(await batchRunner.repack('missing'), null)
})

test('a dependency row is pulled before it is installed', async () => {
  const pulled = []
  const runner = fakeMaven({ '/repo/upstream': 'success', '/repo/current': 'success' })
  const batchRunner = createBatchMavenRunner({
    mavenRunner: runner,
    prepare,
    pull: async path => {
      pulled.push(path)
      return { message: '已拉取 origin/main' }
    },
    pack: async input => ({ archive: '/out/x.rar', files: input.repos.map(repo => ({ path: `${repo.name}.jar` })), empty: [] }),
    pollMs: 2,
  })

  const started = batchRunner.start({
    repos: [
      // The repo that publishes the missing jar: update it, build it, but do
      // not put its jar in the update package.
      { repo: '/repo/upstream', name: 'sh-mall-api', pull: true, pack: false },
      { repo: '/repo/current', name: 'sh-mall-action' },
    ],
  })
  const done = await waitFor(() => {
    const current = batchRunner.status(started.id)
    return current.status === 'done' ? current : null
  })

  assert.deepEqual(pulled, ['/repo/upstream'])
  assert.match(done.rows[0].pullNote, /已拉取/)
  assert.equal(done.rows[0].pack, false)
  // Only the repo the user actually ships ends up in the rar.
  assert.deepEqual(done.packed.files.map(file => file.path), ['sh-mall-action.jar'])
})

test('a pull that cannot fast-forward does not stop the build', async () => {
  const runner = fakeMaven({ '/repo/upstream': 'success' })
  const batchRunner = createBatchMavenRunner({
    mavenRunner: runner,
    prepare,
    pull: async () => {
      throw new Error('工作区有未提交的改动')
    },
    pack: async () => ({ archive: '/x.rar', files: [], empty: [] }),
    pollMs: 2,
  })

  const started = batchRunner.start({ repos: [{ repo: '/repo/upstream', name: 'api', pull: true }] })
  const done = await waitFor(() => {
    const current = batchRunner.status(started.id)
    return current.status === 'done' ? current : null
  })
  // Local edits are normal; the note records the skip instead of failing the
  // repo before Maven ever runs.
  assert.equal(done.rows[0].status, 'done')
  assert.match(done.rows[0].pullNote, /拉取失败/)
  assert.match(done.rows[0].pullNote, /未提交/)
})
