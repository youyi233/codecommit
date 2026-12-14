import { readdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { toPosix } from './util.js'

/** How many levels above the workspace the scan may start. */
export const MAX_UP_DEPTH = 5

export function normalizeUpDepth(value) {
  const depth = Number(value)
  if (!Number.isInteger(depth) || depth < 0) return 0
  return Math.min(depth, MAX_UP_DEPTH)
}

/**
 * Walk up `depth` levels from `root`, never past the filesystem root.
 * Returns the directory the scan should start from plus how far it actually
 * climbed (a workspace two levels below `D:\` cannot honour `upDepth: 5`).
 */
export function climbUp(root, depth) {
  let start = root
  let climbed = 0
  for (let index = 0; index < normalizeUpDepth(depth); index += 1) {
    const parent = dirname(start)
    if (!parent || parent === start) break
    start = parent
    climbed += 1
  }
  return { start, climbed }
}

export const DEFAULT_EXCLUDES = new Set([
  'node_modules',
  '.git',
  '.svn',
  '.hg',
  '.next',
  '.nuxt',
  '.cache',
  '.idea',
  '.vscode',
  '.venv',
  'venv',
  '__pycache__',
  '.gradle',
  '.m2',
  'dist',
  'build',
  'out',
  'target',
  'coverage',
  'vendor',
  'Pods',
  'DerivedData',
  'bin',
  'obj',
  'tmp',
  'temp',
])

/**
 * Breadth-first scan for Git and SVN working-copy roots.
 * Every discovered root is independent, so nested repositories are included.
 */
export async function discoverRepositories(root, options = {}) {
  const maxDepth = Number.isInteger(options.maxDepth) ? options.maxDepth : 8
  const maxRepos = Number.isInteger(options.maxRepos) ? options.maxRepos : 120
  const maxDirectories = Number.isInteger(options.maxDirectories) ? options.maxDirectories : 30_000
  const excludes = new Set([
    ...DEFAULT_EXCLUDES,
    ...(Array.isArray(options.exclude) ? options.exclude : []),
  ])

  // Scanning from an ancestor keeps the workspace itself in range, but the
  // depth budget has to grow by the same amount or the original tree would be
  // cut short (up 2 levels + depth 8 would otherwise only reach depth 6 below
  // the workspace).
  const { start, climbed } = climbUp(root, options.upDepth)
  const depthLimit = climbed > 0 ? maxDepth + climbed : maxDepth

  const repos = []
  const warnings = []
  let visited = 0
  let truncated = false
  const queue = [{ directory: start, depth: 0 }]

  while (queue.length > 0) {
    const current = queue.shift()
    visited += 1
    if (visited > maxDirectories) {
      truncated = true
      warnings.push(`目录数量超过 ${maxDirectories}，扫描已停止。`)
      break
    }
    if (repos.length >= maxRepos) {
      truncated = true
      warnings.push(`仓库数量超过 ${maxRepos}，扫描已停止。`)
      break
    }

    let entries
    try {
      entries = await readdir(current.directory, { withFileTypes: true })
    } catch (error) {
      if (current.depth === 0) throw error
      warnings.push(`无法读取 ${toPosix(current.directory)}：${error.message}`)
      continue
    }

    const names = new Set(entries.map(entry => entry.name))
    if (names.has('.git')) {
      repos.push({
        path: current.directory,
        name: basename(current.directory) || current.directory,
        kind: 'git',
        depth: current.depth,
      })
    } else if (names.has('.svn')) {
      repos.push({
        path: current.directory,
        name: basename(current.directory) || current.directory,
        kind: 'svn',
        depth: current.depth,
      })
    }

    if (current.depth >= depthLimit) {
      if (entries.some(entry => entry.isDirectory() && !excludes.has(entry.name))) {
        truncated = true
      }
      continue
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (excludes.has(entry.name)) continue
      queue.push({ directory: join(current.directory, entry.name), depth: current.depth + 1 })
    }
  }

  repos.sort((left, right) => left.path.localeCompare(right.path))
  const requestedUpDepth = normalizeUpDepth(options.upDepth)
  if (requestedUpDepth > climbed) {
    warnings.push(`已经到 ${toPosix(start)}，只能向上 ${climbed} 层。`)
  }
  return { repos, warnings, truncated, visited, start, climbed, requestedUpDepth }
}
