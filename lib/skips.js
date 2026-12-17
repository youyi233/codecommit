import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { ScmError } from './util.js'

const MAX_HASHES = 10_000
const HASH_PATTERN = /^[0-9a-f]{7,40}$/i

/**
 * Persistent "no need to cherry-pick" marks, keyed by repository path.
 *
 * Kept in its own file instead of `config.json` so that trimming marks or
 * editing Maven settings never rewrites the same document.
 */
export function createSkipStore(options = {}) {
  const filePath = options.filePath
    || process.env.DSH_CODECOMMIT_SKIPS
    || join(homedir(), '.dsh-codecommit', 'skips.json')

  async function readStore() {
    let raw
    try {
      raw = await readFile(filePath, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return {}
      throw new ScmError(`无法读取「无需优选」标记：${error.message}`, 'SKIP_READ_FAILED', 500)
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new ScmError('「无需优选」标记文件不是有效的 JSON。', 'SKIP_INVALID_JSON', 500)
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const store = {}
    for (const [repo, list] of Object.entries(parsed)) {
      if (!repo || !Array.isArray(list)) continue
      const hashes = [...new Set(list.filter(hash => typeof hash === 'string' && HASH_PATTERN.test(hash)))]
      if (hashes.length > 0) store[repo] = hashes.slice(0, MAX_HASHES)
    }
    return store
  }

  async function writeStore(store) {
    await mkdir(dirname(filePath), { recursive: true })
    const temporary = `${filePath}.${process.pid}.tmp`
    await writeFile(temporary, `${JSON.stringify(store, null, 2)}\n`, 'utf8')
    await rename(temporary, filePath)
  }

  /** Everything in the legacy standalone file, for one-time migration. */
  async function readAll() {
    return readStore()
  }

  /** Set of skipped hashes for one repository. Missing file means nothing marked. */
  async function list(repo) {
    const store = await readStore()
    return new Set(store[repo] || [])
  }

  /** Flip a mark, or force it with `skipped`. Returns the resulting state. */
  async function toggle(repo, hash, skipped) {
    const store = await readStore()
    const hashes = new Set(store[repo] || [])
    const next = typeof skipped === 'boolean' ? skipped : !hashes.has(hash)
    if (next) hashes.add(hash)
    else hashes.delete(hash)
    if (hashes.size > 0) store[repo] = [...hashes]
    else delete store[repo]
    await writeStore(store)
    return next
  }

  return { filePath, readAll, list, toggle }
}
