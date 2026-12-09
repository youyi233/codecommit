import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, join, relative } from 'node:path'
import { DEFAULT_EXCLUDES } from './discover.js'
import { clampText, mapLimit, run, toPosix } from './util.js'

const MAX_RESULTS = 200
const MAX_SVN_FILES = 5_000
const MAX_FILE_BYTES = 1_500_000
const MAX_GREP_BUFFER = 8 * 1024 * 1024

function scoreName(path, query) {
  const name = basename(path).toLowerCase()
  const lowerPath = path.toLowerCase()
  const q = query.toLowerCase()
  if (name === q) return 0
  if (name.startsWith(q)) return 1
  if (name.includes(q)) return 2
  if (lowerPath.includes(q)) return 3
  return 99
}

function contentResult(repo, path, lineNumber, text, query) {
  const snippet = clampText(text.replace(/\r$/, ''), 700).text
  const index = snippet.toLowerCase().indexOf(query.toLowerCase())
  return {
    type: 'content',
    repo: repo.path,
    repoName: basename(repo.path) || repo.path,
    repoKind: repo.kind,
    path,
    name: basename(path),
    dir: path.split('/').slice(0, -1).join('/'),
    line: lineNumber,
    text: snippet,
    matchStart: index,
    matchLength: index >= 0 ? query.length : 0,
  }
}

async function gitFileList(repo) {
  const result = await runGit(repo, [
    'ls-files',
    '-z',
    '--cached',
    '--others',
    '--exclude-standard',
  ])
  if (!result.ok) {
    return { paths: [], warning: result.stderr.trim() || '无法读取 Git 文件列表。' }
  }
  const unique = new Set()
  for (const item of result.stdout.split('\0')) {
    if (item) unique.add(item)
  }
  return { paths: [...unique], warning: null }
}

async function runGit(repo, args) {
  return run('git', ['-C', repo.path, '-c', 'core.quotepath=false', '-c', 'color.ui=false', ...args], {
    cwd: repo.path,
    timeout: 60_000,
    maxBuffer: MAX_GREP_BUFFER,
    env: { GIT_OPTIONAL_LOCKS: '0' },
  })
}

async function searchGit(repo, query, mode, perRepoLimit, signal) {
  if (signal?.aborted) return { results: [], warnings: [], scanned: 0 }
  if (mode === 'name') {
    const { paths, warning } = await gitFileList(repo)
    const results = []
    for (const path of paths) {
      const score = scoreName(path, query)
      if (score >= 99) continue
      results.push({
        type: 'file',
        repo: repo.path,
        repoName: basename(repo.path) || repo.path,
        repoKind: 'git',
        path: toPosix(path),
        name: basename(path),
        dir: toPosix(path).split('/').slice(0, -1).join('/'),
        score,
      })
      if (results.length >= perRepoLimit) break
    }
    results.sort((left, right) => left.score - right.score || left.path.localeCompare(right.path))
    return { results, warnings: warning ? [warning] : [], scanned: paths.length }
  }

  let grep = await runGit(repo, [
    'grep',
    '--untracked',
    '-n',
    '-I',
    '-F',
    '--no-color',
    '-e',
    query,
  ])
  if (!grep.ok && /unknown option|unrecognized option/i.test(grep.stderr)) {
    grep = await runGit(repo, ['grep', '-n', '-I', '-F', '--no-color', '-e', query])
  }
  if (!grep.ok && grep.code !== 1) {
    return {
      results: [],
      warnings: [grep.stderr.trim() || 'Git 内容搜索失败。'],
      scanned: 0,
    }
  }
  const results = []
  const lines = grep.stdout.split('\n')
  for (const line of lines) {
    if (!line) continue
    const match = /^(.+?):(\d+):(.*)$/.exec(line)
    if (!match) continue
    const [, path, lineNumber, text] = match
    results.push(contentResult(repo, toPosix(path), Number(lineNumber), text, query))
    if (results.length >= perRepoLimit) break
  }
  return { results, warnings: [], scanned: lines.length }
}

async function* walkSvnFiles(root) {
  const stack = [root]
  let visited = 0
  while (stack.length > 0) {
    const directory = stack.pop()
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (DEFAULT_EXCLUDES.has(entry.name)) continue
        stack.push(join(directory, entry.name))
        continue
      }
      if (!entry.isFile()) continue
      visited += 1
      if (visited > MAX_SVN_FILES) return
      yield join(directory, entry.name)
    }
  }
}

async function searchSvn(repo, query, mode, perRepoLimit) {
  const results = []
  let scanned = 0
  for await (const absolute of walkSvnFiles(repo.path)) {
    scanned += 1
    const path = toPosix(relative(repo.path, absolute))
    if (mode === 'name') {
      const score = scoreName(path, query)
      if (score < 99) {
        results.push({
          type: 'file',
          repo: repo.path,
          repoName: basename(repo.path) || repo.path,
          repoKind: 'svn',
          path,
          name: basename(path),
          dir: path.split('/').slice(0, -1).join('/'),
          score,
        })
      }
    } else {
      const info = await stat(absolute).catch(() => null)
      if (!info || info.size > MAX_FILE_BYTES) continue
      const buffer = await readFile(absolute).catch(() => null)
      if (!buffer || buffer.includes(0)) continue
      const text = buffer.toString('utf8')
      const lower = query.toLowerCase()
      const lines = text.split('\n')
      for (let index = 0; index < lines.length; index += 1) {
        if (lines[index].toLowerCase().includes(lower)) {
          results.push(contentResult(repo, path, index + 1, lines[index], query))
          if (results.length >= perRepoLimit) break
        }
      }
    }
    if (results.length >= perRepoLimit) break
  }
  if (mode === 'name') {
    results.sort((left, right) => left.score - right.score || left.path.localeCompare(right.path))
  }
  return { results, warnings: [], scanned }
}

/**
 * Filename or content search over already-validated repository roots.
 * Git uses `git grep`, so ignored build output never appears in results.
 */
export async function searchRepositories({ repos, query, mode = 'name', limit = MAX_RESULTS, signal }) {
  const started = Date.now()
  const text = String(query ?? '').trim()
  if (!text) {
    return {
      mode,
      query: text,
      results: [],
      totalMatches: 0,
      truncated: false,
      warnings: [],
      searchedRepos: 0,
      elapsedMs: 0,
    }
  }
  const perRepoLimit = Math.max(20, limit)
  const batches = await mapLimit(repos, 3, repo => {
    if (signal?.aborted) return { results: [], warnings: [], scanned: 0 }
    return repo.kind === 'git'
      ? searchGit(repo, text, mode, perRepoLimit, signal)
      : searchSvn(repo, text, mode, perRepoLimit)
  })

  const warnings = [...new Set(batches.flatMap(batch => batch.warnings))]
  const all = batches.flatMap(batch => batch.results)
  all.sort((left, right) => {
    if (mode === 'name') {
      const score = (left.score ?? 99) - (right.score ?? 99)
      if (score !== 0) return score
    }
    return left.repo.localeCompare(right.repo)
      || left.path.localeCompare(right.path)
      || (left.line ?? 0) - (right.line ?? 0)
  })

  return {
    mode,
    query: text,
    results: all.slice(0, limit),
    totalMatches: all.length,
    truncated: all.length > limit,
    warnings,
    searchedRepos: repos.length,
    scannedFiles: batches.reduce((sum, batch) => sum + (batch.scanned || 0), 0),
    elapsedMs: Date.now() - started,
  }
}

export async function readTextFile(absolutePath) {
  const info = await stat(absolutePath)
  if (!info.isFile()) throw new Error('不是普通文件。')
  if (info.size > MAX_FILE_BYTES) {
    return { binary: false, tooLarge: true, content: '', lines: [], lineCount: 0, size: info.size }
  }
  const buffer = await readFile(absolutePath)
  if (buffer.includes(0)) {
    return { binary: true, tooLarge: false, content: '', lines: [], lineCount: 0, size: info.size }
  }
  const content = buffer.toString('utf8')
  const lines = content.split('\n')
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  return {
    binary: false,
    tooLarge: false,
    content: clampText(content, MAX_FILE_BYTES).text,
    lines: lines.slice(0, 5_000),
    lineCount: lines.length,
    size: info.size,
  }
}
