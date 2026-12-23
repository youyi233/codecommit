import { basename } from 'node:path'
import { searchRepositories } from './search.js'
import { ScmError, clampText, mapLimit, run, toPosix } from './util.js'

const MAX_DEFINITIONS = 20
const MAX_PER_REPO = 40
const MAX_GREP_BUFFER = 4 * 1024 * 1024

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function grepPatterns(word) {
  const w = escapeRegex(word)
  const boundaryBefore = '(^|[^A-Za-z0-9_$])'
  const boundaryAfter = '([^A-Za-z0-9_$]|$)'
  return [
    `${boundaryBefore}(class|interface|enum|record|struct|trait)[[:space:]]+${w}${boundaryAfter}`,
    `${boundaryBefore}(def|function|fn|func)[[:space:]]+${w}[[:space:]]*\\(`,
    `${boundaryBefore}(const|let|var|val)[[:space:]]+${w}[[:space:]]*[:=]`,
    `^[[:space:]]*#define[[:space:]]+${w}${boundaryAfter}`,
    `${boundaryBefore}(public|private|protected|static|final|abstract|synchronized|native|transient|volatile|readonly|async)[^;{}]{0,140}${w}[[:space:]]*[\\(=;]`,
    `${boundaryBefore}${w}[[:space:]]*[:=][^=]`,
    // POSIX bracket expressions treat `\]` as the end of the class, so the
    // escaped form `[A-Za-z0-9_$.<>\[\],?]` does not match generic/array return
    // types at all; put `]` first to keep both brackets literal.
    `^[[:space:]]*(<[^>]+>[[:space:]]+)?([A-Za-z_$][][A-Za-z0-9_$.<>,?]*[[:space:]]+)+${w}[[:space:]]*\\([^;{}]*\\)[[:space:]]*(throws[^{};]+)?[;{]`,
  ]
}

function classify(word, text) {
  const w = escapeRegex(word)
  const line = String(text)
  const classRe = new RegExp(`\\b(class|interface|enum|record|struct|trait)\\s+${w}\\b`)
  const functionRe = new RegExp(`\\b(def|function|fn|func)\\s+${w}\\s*\\(`)
  const defineRe = new RegExp(`^\\s*#define\\s+${w}\\b`)
  const variableRe = new RegExp(`\\b(const|let|var|val)\\s+${w}\\s*[:=]`)
  const methodRe = new RegExp(
    `(?:^|[\\s;{}])(?:(?:public|private|protected|static|final|abstract|synchronized|native|default|async|readonly)\\s+)+(?:<[^>]+>\\s*)?(?:[\\w$<>\\[\\],.?]+\\s+)?${w}\\s*\\(`,
  )
  const looseMethodRe = new RegExp(
    `^\\s*(?:<[^>]+>\\s+)?(?:[A-Za-z_$][\\w$.<>\\[\\],?]*\\s+)+${w}\\s*\\([^{};]*\\)\\s*(?:throws\\s+[\\w.,\\s]+)?(?:\\{|;)\\s*$`,
  )
  const fieldRe = new RegExp(
    `(?:^|[\\s;{}])(?:(?:public|private|protected|static|final|readonly|const|volatile|transient)\\s+)+(?:[\\w$<>\\[\\],.?]+\\s+)?${w}\\s*(?:=|;)`,
  )
  const assignmentRe = new RegExp(`(?:^|[\\s;{}])${w}\\s*[:=](?!=)`)

  if (classRe.test(line)) return { kind: 'class', re: classRe }
  if (functionRe.test(line)) return { kind: 'function', re: functionRe }
  if (defineRe.test(line)) return { kind: 'define', re: defineRe }
  if (variableRe.test(line)) return { kind: 'variable', re: variableRe }
  if (methodRe.test(line)) return { kind: 'method', re: methodRe }
  if (looseMethodRe.test(line) && !/^\s*(?:return|new|throw|if|for|while|switch|catch|else|do|case|super|this)\b/.test(line)) {
    return { kind: 'method', re: looseMethodRe }
  }
  if (fieldRe.test(line)) return { kind: 'field', re: fieldRe }
  if (assignmentRe.test(line)) return { kind: 'variable', re: assignmentRe }
  return null
}

function wordColumn(word, text, declaration) {
  const match = declaration.re.exec(text)
  if (!match) return Math.max(0, text.indexOf(word)) + 1
  const index = text.indexOf(word, match.index)
  return (index >= 0 ? index : Math.max(0, text.indexOf(word))) + 1
}

function resultFor(repo, currentRepo, currentPath, currentLine, path, line, text, word, declaration) {
  const sameRepo = repo.path === currentRepo
  const sameFile = sameRepo && toPosix(path) === toPosix(currentPath)
  const kindScore = declaration.kind === 'class' ? 9
    : declaration.kind === 'function' || declaration.kind === 'method' ? 7
      : declaration.kind === 'field' ? 5
        : declaration.kind === 'variable' ? 3 : 1
  const score = (sameFile ? 100 : 0) + (sameRepo ? 20 : 0) + kindScore
    + Math.max(0, 10 - Math.abs(Number(line) - Number(currentLine || 1)) / 80)
  return {
    repo: repo.path,
    repoName: basename(repo.path) || repo.path,
    path: toPosix(path),
    name: basename(path),
    line: Number(line),
    column: wordColumn(word, text, declaration),
    kind: declaration.kind,
    preview: clampText(String(text).trim(), 360).text,
    score,
  }
}

async function gitFiles(repo) {
  const result = await run('git', ['-C', repo.path, '-c', 'core.quotepath=false', 'ls-files', '-z'], {
    cwd: repo.path,
    timeout: 30_000,
    maxBuffer: MAX_GREP_BUFFER,
  })
  if (!result.ok) return []
  return result.stdout.split('\0').filter(Boolean).map(toPosix)
}

async function searchGitRepo(repo, word, context) {
  const patterns = grepPatterns(word)
  const args = [
    '-C', repo.path,
    '-c', 'core.quotepath=false',
    '-c', 'color.ui=false',
    'grep',
    '--untracked',
    '-n',
    '-I',
    '-E',
    '--no-color',
  ]
  for (const pattern of patterns) args.push('-e', pattern)
  const grep = await run('git', args, {
    cwd: repo.path,
    timeout: 30_000,
    maxBuffer: MAX_GREP_BUFFER,
    env: { GIT_OPTIONAL_LOCKS: '0' },
  })
  if (!grep.ok && grep.code !== 1) {
    return { results: [], warning: grep.stderr.trim() || `${repo.path} 的定义搜索失败。` }
  }

  const results = []
  const seen = new Set()
  for (const rawLine of grep.stdout.split('\n')) {
    // CRLF working copies come out of `git grep` with a trailing `\r`; `.` in
    // the parse regex does not match it, so every match would be dropped.
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (!line) continue
    const match = /^(.+?):(\d+):(.*)$/.exec(line)
    if (!match) continue
    const [, path, lineNumber, text] = match
    const declaration = classify(word, text)
    if (!declaration) continue
    const key = `${path}:${lineNumber}:${declaration.kind}`
    if (seen.has(key)) continue
    seen.add(key)
    results.push(resultFor(
      repo,
      context.currentRepo,
      context.currentPath,
      context.line,
      path,
      lineNumber,
      text,
      word,
      declaration,
    ))
    if (results.length >= MAX_PER_REPO) break
  }

  if (results.length === 0) {
    const files = await gitFiles(repo)
    const lower = word.toLowerCase()
    for (const path of files) {
      const name = basename(path).toLowerCase()
      if (name === lower || name.startsWith(`${lower}.`) || name.startsWith(`${lower}-`)) {
        results.push({
          repo: repo.path,
          repoName: basename(repo.path) || repo.path,
          path,
          name: basename(path),
          line: 1,
          column: 1,
          kind: 'file',
          preview: path,
          score: repo.path === context.currentRepo ? 12 : 2,
        })
        if (results.length >= MAX_PER_REPO) break
      }
    }
  }
  return { results, warning: null }
}

async function searchSvnRepo(repo, word, context) {
  const found = await searchRepositories({
    repos: [repo],
    query: word,
    mode: 'content',
    limit: 200,
  })
  const results = []
  for (const item of found.results) {
    const declaration = classify(word, item.text)
    if (!declaration) continue
    results.push(resultFor(
      repo,
      context.currentRepo,
      context.currentPath,
      context.line,
      item.path,
      item.line,
      item.text,
      word,
      declaration,
    ))
    if (results.length >= MAX_PER_REPO) break
  }
  return { results, warning: null }
}

function dedupe(results) {
  const seen = new Set()
  return results.filter(item => {
    const key = `${item.repo}:${item.path}:${item.line}:${item.kind}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/**
 * Resolve an identifier to probable declarations. The current repository is
 * searched first; other workspace repositories are fallback for imports and
 * cross-module classes.
 */
export async function findDefinitions({ repos, currentRepo, currentPath, line, word }) {
  const identifier = String(word ?? '').trim()
  if (!/^[A-Za-z_$][A-Za-z0-9_$]{0,119}$/.test(identifier)) {
    throw new ScmError('请选择一个有效的代码标识符。', 'INVALID_IDENTIFIER')
  }
  const ordered = [...repos].sort((left, right) => {
    const leftCurrent = left.path === currentRepo ? 0 : 1
    const rightCurrent = right.path === currentRepo ? 0 : 1
    return leftCurrent - rightCurrent || left.path.localeCompare(right.path)
  })
  const context = { currentRepo, currentPath, line }
  const warnings = []

  // Fast path: the definition is usually in the same repository.
  if (currentRepo) {
    const current = ordered.find(repo => repo.path === currentRepo)
    if (current) {
      const batch = current.kind === 'git'
        ? await searchGitRepo(current, identifier, context)
        : await searchSvnRepo(current, identifier, context)
      if (batch.warning) warnings.push(batch.warning)
      if (batch.results.length > 0) {
        const definitions = dedupe(batch.results)
          .sort((left, right) => right.score - left.score)
          .slice(0, MAX_DEFINITIONS)
        return {
          word: identifier,
          scope: 'repo',
          definitions,
          warnings,
          searchedRepos: 1,
        }
      }
    }
  }

  const rest = ordered.filter(repo => repo.path !== currentRepo)
  const batches = await mapLimit(rest, 3, repo => (
    repo.kind === 'git' ? searchGitRepo(repo, identifier, context) : searchSvnRepo(repo, identifier, context)
  ))
  for (const batch of batches) {
    if (batch.warning) warnings.push(batch.warning)
  }
  const definitions = dedupe(batches.flatMap(batch => batch.results))
    .sort((left, right) => right.score - left.score)
    .slice(0, MAX_DEFINITIONS)
  return {
    word: identifier,
    scope: 'workspace',
    definitions,
    warnings: [...new Set(warnings)].slice(0, 5),
    searchedRepos: ordered.length,
  }
}

export const definitionInternals = {
  classify,
  wordColumn,
}
