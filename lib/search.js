import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, join, relative } from 'node:path'
import { DEFAULT_EXCLUDES } from './discover.js'
import { clampText, mapLimit, run, toPosix } from './util.js'

const MAX_RESULTS = 200
const MAX_SVN_FILES = 5_000
const MAX_TREE_FILES = 20_000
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

const REGEX_SYNTAX = /\.\*|\^|\$|\[|\]|\(|\)|\||\+|\\/
const GLOB_SYNTAX = /[*?]/

/**
 * `Control*Action` and `service/[a-z]+Action` are two different requests that
 * look almost the same. Bare `*` / `?` is a glob, the way every file dialog
 * treats it; anything with other regex syntax is a real regex, where `*` keeps
 * its own meaning. Mixing the two would turn `Control*Action` into "Contro" plus
 * zero or more "l", which matches nothing the user meant.
 */
function buildNameMatcher(query) {
  const text = String(query || '').trim()
  if (!text) return null
  const regexMode = REGEX_SYNTAX.test(text)
  if (!regexMode && !GLOB_SYNTAX.test(text)) return null
  let source = text
  if (!regexMode) {
    source = text
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*')
      .replace(/\?/g, '.')
  }
  let regex
  try {
    regex = new RegExp(source, 'i')
  } catch {
    return null
  }
  return path => {
    const name = basename(path)
    if (regex.test(name)) return 1
    if (regex.test(path)) return 3
    return 99
  }
}

function nameScore(path, query, matcher) {
  if (!matcher) return scoreName(path, query)
  return matcher(path)
}

/**
 * A request path such as `yichang/basicinfo_index/getbannernotice` is not a
 * filename, and no filename in the repository contains it: the endpoint lives in
 * annotations split across the class and the method. Anything with two or more
 * plain path segments is treated as a candidate; the caller only tries this
 * after the filename search came back empty, so `src/api` still means a folder.
 */
function endpointSegments(query) {
  const value = String(query || '').trim().replace(/^\/+|\/+$/g, '')
  if (!value.includes('/')) return []
  if (!/^[\w.\-/]+$/.test(value)) return []
  const segments = value.split('/').filter(Boolean)
  return segments.length >= 2 ? segments : []
}

function endpointResult(repo, path, lineNumber, text, score) {
  const snippet = clampText(text.replace(/\r$/, ''), 700).text
  return {
    type: 'content',
    endpoint: true,
    repo: repo.path,
    repoName: basename(repo.path) || repo.path,
    repoKind: repo.kind,
    path,
    name: basename(path),
    dir: path.split('/').slice(0, -1).join('/'),
    line: lineNumber,
    text: snippet,
    score,
  }
}

/** Every segment has to be in the file; the last one decides the reported line. */
function endpointLine(text, segments) {
  const lower = text.toLowerCase()
  for (const segment of segments) {
    if (!lower.includes(segment.toLowerCase())) return 0
  }
  const last = segments[segments.length - 1].toLowerCase()
  const full = segments.join('/').toLowerCase()
  const lines = text.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index].toLowerCase().includes(full)) return index + 1
  }
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index].toLowerCase().includes(last)) return index + 1
  }
  return 0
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
    const matcher = buildNameMatcher(query)
    const results = []
    for (const path of paths) {
      const score = nameScore(toPosix(path), query, matcher)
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
  const matcher = mode === 'name' ? buildNameMatcher(query) : null
  for await (const absolute of walkSvnFiles(repo.path)) {
    scanned += 1
    const path = toPosix(relative(repo.path, absolute))
    if (mode === 'name') {
      const score = nameScore(path, query, matcher)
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

async function searchEndpointGit(repo, segments, perRepoLimit) {
  const last = segments[segments.length - 1]
  let grep = await runGit(repo, ['grep', '--untracked', '-n', '-I', '-F', '--no-color', '-e', last])
  if (!grep.ok && /unknown option|unrecognized option/i.test(grep.stderr)) {
    grep = await runGit(repo, ['grep', '-n', '-I', '-F', '--no-color', '-e', last])
  }
  if (!grep.ok && grep.code !== 1) {
    return { results: [], warnings: [grep.stderr.trim() || 'Git 内容搜索失败。'], scanned: 0 }
  }
  // One candidate per file: the file is verified as a whole below, so extra grep
  // lines from the same file would only be duplicates.
  const paths = new Set()
  for (const line of grep.stdout.split('\n')) {
    const match = /^(.+?):(\d+):(.*)$/.exec(line)
    if (match) paths.add(toPosix(match[1]))
  }

  const full = segments.join('/').toLowerCase()
  const results = []
  let scanned = 0
  for (const path of paths) {
    scanned += 1
    const info = await stat(join(repo.path, path)).catch(() => null)
    if (!info || info.size > MAX_FILE_BYTES) continue
    const buffer = await readFile(join(repo.path, path)).catch(() => null)
    if (!buffer || buffer.includes(0)) continue
    const text = buffer.toString('utf8')
    const line = endpointLine(text, segments)
    if (!line) continue
    const score = text.toLowerCase().includes(full) ? 0 : 1
    const rows = text.split('\n')
    results.push(endpointResult(repo, path, line, rows[line - 1] || '', score))
    if (results.length >= perRepoLimit) break
  }
  results.sort((left, right) => left.score - right.score || left.path.localeCompare(right.path))
  return { results, warnings: [], scanned }
}

async function searchEndpointSvn(repo, segments, perRepoLimit) {
  const last = segments[segments.length - 1].toLowerCase()
  const full = segments.join('/').toLowerCase()
  const results = []
  let scanned = 0
  for await (const absolute of walkSvnFiles(repo.path)) {
    scanned += 1
    const info = await stat(absolute).catch(() => null)
    if (!info || info.size > MAX_FILE_BYTES) continue
    const buffer = await readFile(absolute).catch(() => null)
    if (!buffer || buffer.includes(0)) continue
    const text = buffer.toString('utf8')
    if (!text.toLowerCase().includes(last)) continue
    const line = endpointLine(text, segments)
    if (!line) continue
    const rows = text.split('\n')
    results.push(endpointResult(repo, toPosix(relative(repo.path, absolute)), line, rows[line - 1] || '', text.toLowerCase().includes(full) ? 0 : 1))
    if (results.length >= perRepoLimit) break
  }
  results.sort((left, right) => left.score - right.score || left.path.localeCompare(right.path))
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
      fallback: '',
      results: [],
      totalMatches: 0,
      truncated: false,
      warnings: [],
      searchedRepos: 0,
      elapsedMs: 0,
    }
  }
  const perRepoLimit = Math.max(20, limit)
  let batches = await mapLimit(repos, 3, repo => {
    if (signal?.aborted) return { results: [], warnings: [], scanned: 0 }
    return repo.kind === 'git'
      ? searchGit(repo, text, mode, perRepoLimit, signal)
      : searchSvn(repo, text, mode, perRepoLimit)
  })

  // No file has that name, but the query reads like a request path: look for the
  // controller the endpoint lives in. Only as a fallback, so that typing a folder
  // fragment such as `src/api` keeps meaning a folder.
  let fallback = ''
  const segments = mode === 'name' && batches.every(batch => batch.results.length === 0)
    ? endpointSegments(text)
    : []
  if (segments.length > 0) {
    fallback = 'endpoint'
    batches = await mapLimit(repos, 3, repo => {
      if (signal?.aborted) return { results: [], warnings: [], scanned: 0 }
      return repo.kind === 'git'
        ? searchEndpointGit(repo, segments, perRepoLimit)
        : searchEndpointSvn(repo, segments, perRepoLimit)
    })
  }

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
    fallback,
    results: all.slice(0, limit),
    totalMatches: all.length,
    truncated: all.length > limit,
    warnings,
    searchedRepos: repos.length,
    scannedFiles: batches.reduce((sum, batch) => sum + (batch.scanned || 0), 0),
    elapsedMs: Date.now() - started,
  }
}

/**
 * Every file in the repository, flat and sorted: the client turns it into a
 * tree. Git reuses the search's `ls-files` listing, so ignored build output
 * stays out for free; SVN walks the working copy with the same excludes.
 */
export async function listRepoFiles(repo, limit = MAX_TREE_FILES) {
  let paths = []
  let warning = null
  if (repo.kind === 'git') {
    const listing = await gitFileList(repo)
    warning = listing.warning
    paths = listing.paths
  } else {
    try {
      for await (const absolute of walkSvnFiles(repo.path)) {
        paths.push(toPosix(relative(repo.path, absolute)))
      }
    } catch (error) {
      warning = error?.message || '无法读取 SVN 文件列表。'
    }
    if (paths.length >= MAX_SVN_FILES) {
      warning = `只列出前 ${MAX_SVN_FILES} 个文件，目录太大。`
    }
  }
  const files = [...new Set(paths.map(item => toPosix(item)))].sort((left, right) => left.localeCompare(right))
  const listed = files.slice(0, limit)
  return {
    files: listed,
    modified: await collectModificationTimes(repo.path, listed),
    totalFiles: files.length,
    truncated: files.length > limit,
    warning,
  }
}

/**
 * Working-copy mtimes for the file tree, keyed by posix path. The tree colours
 * rows by recency, and git knows nothing about working-copy timestamps, so each
 * file needs a stat. 24 at a time keeps a 20k-file repo under a second; a failed
 * stat just means the file disappeared between listing and stat.
 */
async function collectModificationTimes(repoPath, files) {
  const times = {}
  await mapLimit(files, 24, async item => {
    try {
      const info = await stat(join(repoPath, item))
      times[item] = info.mtimeMs || 0
    } catch {
      times[item] = 0
    }
  })
  return times
}

export async function readTextFile(absolutePath) {
  const info = await stat(absolutePath)
  if (!info.isFile()) throw new Error('不是普通文件。')
  if (info.size > MAX_FILE_BYTES) {
    return {
      binary: false,
      tooLarge: true,
      content: '',
      lines: [],
      lineCount: 0,
      size: info.size,
      eol: '\n',
      finalNewline: true,
    }
  }
  const buffer = await readFile(absolutePath)
  if (buffer.includes(0)) {
    return {
      binary: true,
      tooLarge: false,
      content: '',
      lines: [],
      lineCount: 0,
      size: info.size,
      eol: '\n',
      finalNewline: true,
    }
  }
  const content = buffer.toString('utf8')
  // Windows files are CRLF, and an editor that writes LF over them turns one
  // changed line into a whole-file diff. Keep the original convention for the
  // save path, and strip the `\r` from the preview so line text matches what
  // search and the definition lookup see.
  const eol = content.includes('\r\n') ? '\r\n' : '\n'
  const lines = content.split('\n').map(line => (line.endsWith('\r') ? line.slice(0, -1) : line))
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  return {
    binary: false,
    tooLarge: false,
    content: clampText(content, MAX_FILE_BYTES).text,
    lines: lines.slice(0, 5_000),
    lineCount: lines.length,
    size: info.size,
    eol,
    finalNewline: content.endsWith('\n'),
  }
}
