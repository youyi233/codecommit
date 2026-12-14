import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { ScmError } from './util.js'

const MAX_ROW_LOG = 80_000
const KEEP_FINISHED = 5
const DEFAULT_POLL = 900

function tail(text) {
  const value = String(text || '')
  return value.length > MAX_ROW_LOG ? value.slice(-MAX_ROW_LOG) : value
}

function sleep(ms) {
  return new Promise(resolve => { setTimeout(resolve, ms).unref?.() })
}

/**
 * A batch Maven run lives in the host process, not in the dialog that started
 * it: closing the panel must not stop the queue or the update package. The UI
 * only polls this snapshot, so it can reattach minutes later.
 */
export function createBatchMavenRunner({ mavenRunner, prepare, pull, pack, onFinish, pollMs = DEFAULT_POLL }) {
  const batches = new Map()

  function snapshot(batch) {
    const rows = batch.rows.map(row => ({
      path: row.path,
      name: row.name,
      status: row.status,
      note: row.note,
      log: row.log,
      // Present when the row was queued as a retry with a diagnosis fix.
      fix: row.fix || null,
      // A dependency row is pulled and built but not packaged; the UI says so.
      pack: row.pack !== false,
      pullNote: row.pullNote || '',
    }))
    const done = rows.filter(row => row.status === 'done' || row.status === 'failed').length
    return {
      id: batch.id,
      status: batch.status,
      startedAt: batch.startedAt,
      endedAt: batch.endedAt,
      directory: batch.directory,
      name: batch.name,
      rows,
      done,
      total: rows.length,
      current: rows.find(row => row.status === 'running')?.name || '',
      note: batch.note || '',
      packed: batch.packed,
      // Dependency order worked out from the poms before the queue started, so
      // the dialog can show the chain instead of only the resulting row order.
      plan: batch.plan || null,
      // True when the package was assembled from whatever artifacts happened to
      // exist, i.e. after a failed install. The UI says so instead of pretending
      // this is a clean build.
      forcedPack: Boolean(batch.forcedPack),
      error: batch.error,
    }
  }

  function collect(batch) {
    const finished = [...batches.values()].filter(item => item.status !== 'running')
    finished.sort((left, right) => (right.endedAt || 0) - (left.endedAt || 0))
    for (const item of finished.slice(KEEP_FINISHED)) batches.delete(item.id)
  }

  async function run(batch) {
    const succeeded = []
    for (const row of batch.rows) {
      if (batch.status !== 'running') return
      row.status = 'running'
      row.note = '启动 Maven…'
      // A dependency row must be at the newest upstream commit before it is
      // installed, otherwise the jar it publishes is the old code and the repo
      // that depends on it fails exactly as before. A pull that cannot fast
      // forward (local edits, diverged branch) must not block the build: the
      // note records it and the queue continues with the current tree.
      if (row.pull && typeof pull === 'function') {
        row.note = '拉取最新代码…'
        try {
          const result = await pull(row.path)
          row.pullNote = result?.message || '已更新到最新'
        } catch (pullError) {
          row.pullNote = `拉取失败，用当前代码继续：${pullError.message}`
        }
        row.note = '启动 Maven…'
      }
      let job
      try {
        const context = await prepare(row.path, row.fix || null)
        if (!context?.config || typeof context.config !== 'object') {
          // prepare() must resolve the effective settings; an undefined config
          // used to surface as "Cannot read properties of undefined" from deep
          // inside the Maven plan, which told the user nothing.
          throw new ScmError('读取这个仓库的 Maven 配置失败。', 'BATCH_MAVEN_NO_CONFIG')
        }
        job = mavenRunner.start({ repo: context.repo, config: context.config })
        row.job = job.id
      } catch (error) {
        row.status = 'failed'
        row.note = error.message || '启动失败'
        continue
      }

      while (batch.status === 'running') {
        await sleep(pollMs)
        if (batch.status !== 'running') break
        const next = mavenRunner.status(job.id)
        if (next) {
          row.log = tail(next.log)
          row.note = next.status === 'running' ? '构建中…' : row.note
        }
        if (!next || next.status !== 'running') {
          if (next?.status === 'success') {
            row.status = 'done'
            row.note = '构建成功'
            succeeded.push({ path: row.path, name: row.name, pack: row.pack !== false })
          } else {
            row.status = 'failed'
            row.note = next?.error || '构建失败'
          }
          break
        }
      }

      if (batch.status !== 'running') {
        if (job?.id) mavenRunner.cancel(job.id)
        return
      }
    }

    if (batch.status !== 'running') return

    if (succeeded.length === 0) {
      // "Nothing was packed" is not the whole story: the module that failed may
      // be one of five, and the other four just compiled. Name the failure so
      // the next step is obvious instead of leaving a generic dead end.
      const first = batch.rows.find(row => row.status === 'failed')
      batch.error = first
        ? `构建失败：${first.name} · ${first.note || '失败'}。修完可以重新构建，或用现有产物打包。`
        : '所有仓库都构建失败，没有可打包的产物。'
    } else {
      // Dependency rows exist only to refresh the local repository; putting
      // their jars in the update package would ship modules nobody asked for.
      const shippable = succeeded.filter(item => item.pack !== false)
      if (shippable.length === 0) {
        batch.error = '依赖模块构建成功，但没有需要打包的仓库。'
      } else {
        batch.note = '打包中…'
        try {
          batch.packed = await pack({
            repos: shippable.map(item => ({ path: item.path, name: item.name })),
            directory: batch.directory,
            name: batch.name,
          })
          batch.note = ''
        } catch (packError) {
          batch.note = ''
          batch.error = `构建已完成，但打包失败：${packError.message}`
        }
      }
    }

    batch.status = 'done'
    batch.endedAt = Date.now()
    collect(batch)
    try {
      onFinish?.(snapshot(batch))
    } catch {
      // A failing refresh hook must not rewrite the batch result.
    }
  }

  function start(input = {}) {
    const list = Array.isArray(input.repos) ? input.repos : []
    if (list.length === 0) {
      throw new ScmError('请至少选择一个仓库再构建。', 'BATCH_MAVEN_NO_REPOS', 400)
    }
    for (const item of batches.values()) {
      if (item.status === 'running') {
        throw new ScmError('已经有一个批量构建在运行，先等它结束。', 'BATCH_MAVEN_BUSY', 409)
      }
    }
    const batch = {
      id: randomUUID(),
      status: 'running',
      startedAt: Date.now(),
      endedAt: null,
      directory: String(input.directory || '').trim(),
      name: String(input.name || '').trim(),
      rows: list.map(item => {
        const path = typeof item === 'string' ? item : item?.repo || item?.path
        if (!path) throw new ScmError('批量构建缺少仓库路径。', 'BATCH_MAVEN_NO_REPOS', 400)
        return {
          path,
          name: (typeof item === 'object' && item?.name) || basename(String(path)),
          status: 'idle',
          note: '等待',
          log: '',
          job: '',
          fix: (typeof item === 'object' && item?.fix) || null,
          // fetch upstream before installing (dependency rows only)
          pull: Boolean(typeof item === 'object' && item?.pull),
          // dependency rows build but do not ship
          pack: !(typeof item === 'object' && item?.pack === false),
          pullNote: '',
        }
      }),
      packed: null,
      error: '',
      note: '',
      plan: input.plan || null,
    }
    batches.set(batch.id, batch)
    void run(batch)
    return snapshot(batch)
  }

  function status(id) {
    if (id) {
      const batch = batches.get(id)
      return batch ? snapshot(batch) : null
    }
    const all = [...batches.values()]
    all.sort((left, right) => {
      if (left.status === 'running' && right.status !== 'running') return -1
      if (right.status === 'running' && left.status !== 'running') return 1
      return (right.startedAt || 0) - (left.startedAt || 0)
    })
    return all[0] ? snapshot(all[0]) : null
  }

  function cancel(id) {
    const batch = batches.get(id)
    if (!batch) return null
    if (batch.status === 'running') {
      batch.status = 'cancelled'
      batch.endedAt = Date.now()
      batch.error = '用户取消了批量构建。'
      for (const row of batch.rows) {
        if (row.status === 'running' && row.job) mavenRunner.cancel(row.job)
        if (row.status === 'idle' || row.status === 'running') {
          row.status = 'failed'
          row.note = '已取消'
        }
      }
      collect(batch)
    }
    return snapshot(batch)
  }

  /**
   * Pack what the rows already produced, without building again. A failed
   * install still leaves every module that compiled with fresh jars in its
   * target/ folder; when the broken module is not the one you need to ship,
   * rebuilding the whole repo just to get a package is wasted time.
   *
   * This is always explicit. The failed module's own jar is whatever the last
   * successful build left behind, so packing on failure must never be silent.
   */
  async function repack(id, options = {}) {
    const batch = batches.get(id)
    if (!batch) return null
    if (batch.status === 'running') {
      throw new ScmError('构建还在运行，等它结束再打包。', 'BATCH_MAVEN_BUSY', 409)
    }
    const includeFailed = options.includeFailed !== false
    const targets = batch.rows
      // Dependency rows never ship, even when the user asks to pack the rest.
      .filter(row => row.pack !== false && (row.status === 'done' || includeFailed))
      .map(row => ({ path: row.path, name: row.name }))
    if (targets.length === 0) {
      throw new ScmError('没有可打包的仓库。', 'BATCH_MAVEN_NO_REPOS', 400)
    }

    // Flip back to running so the dialog's poller keeps ticking until the pack
    // finishes; a finished snapshot would freeze the UI mid-request.
    batch.status = 'running'
    batch.note = '打包中…'
    batch.error = ''
    batch.forcedPack = includeFailed
    try {
      batch.packed = await pack({ repos: targets, directory: batch.directory, name: batch.name })
      batch.note = ''
    } catch (packError) {
      batch.note = ''
      batch.error = `打包失败：${packError.message}`
    }
    batch.status = 'done'
    batch.endedAt = Date.now()
    collect(batch)
    try {
      onFinish?.(snapshot(batch))
    } catch {
      // A failing refresh hook must not rewrite the batch result.
    }
    return snapshot(batch)
  }

  function running() {
    return [...batches.values()].filter(item => item.status === 'running').map(snapshot)
  }

  /** Job ids owned by a batch: the bar must not list them a second time. */
  function activeJobs() {
    const ids = []
    for (const batch of batches.values()) {
      if (batch.status !== 'running') continue
      for (const row of batch.rows) {
        if (row.status === 'running' && row.job) ids.push(row.job)
      }
    }
    return ids
  }

  return { start, status, cancel, repack, running, activeJobs }
}
