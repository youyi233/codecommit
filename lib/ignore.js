import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { ScmError, run, toPosix } from './util.js'

function escapeGitignore(value) {
  let path = toPosix(value)
  path = path.replace(/([\\*?[\]])/g, '\\$1')
  if (path.startsWith('#') || path.startsWith('!')) path = `\\${path}`
  path = path.replace(/ +$/g, match => match.replace(/ /g, '\\ '))
  return path
}

export function gitIgnorePattern(path, scope = 'file') {
  if (scope === 'dir') {
    const directory = dirname(path)
    if (!directory || directory === '.') {
      throw new ScmError('顶层文件没有可单独忽略的上级目录，请只忽略这个文件。', 'IGNORE_ROOT_DIR', 400)
    }
    return `/${escapeGitignore(directory)}/`
  }
  return `/${escapeGitignore(path)}`
}

// `*.ext` has no leading slash, so it matches that extension in every
// directory of the worktree instead of only at the repository root.
function cleanExtensions(extensions = []) {
  return [...new Set(extensions)]
    .map(ext => String(ext ?? '').replace(/^\*+/, '').replace(/^\.+/, '').trim())
    .filter(Boolean)
}
export function gitExtPatterns(extensions = []) {
  return cleanExtensions(extensions).map(ext => `*.${escapeGitignore(ext)}`)
}

/**
 * Whole-file presets for the ignore dialog. Writing `target/` + `*.class` +
 * `.idea/` by hand for every Maven module is the kind of thing nobody does
 * until a 4 MB build output is already staged; these are one tick each.
 */
export const IGNORE_PRESETS = {
  maven: {
    label: 'Java / Maven 构建产物',
    patterns: ['/target/', '*.class', '*.jar', '*.war', '*.ear', '*.log', '/logs/'],
  },
  ide: {
    label: 'IDE 与系统杂项',
    patterns: ['/.idea/', '*.iml', '/.settings/', '.classpath', '.project', '/.vscode/', '.DS_Store', 'Thumbs.db'],
  },
  node: {
    label: '前端依赖与产物',
    patterns: ['/node_modules/', '/dist/'],
  },
}

export function resolveIgnorePresets(ids = []) {
  const list = [...new Set((Array.isArray(ids) ? ids : []).map(id => String(id || '').trim()).filter(Boolean))]
  const patterns = []
  const labels = []
  for (const id of list) {
    const preset = IGNORE_PRESETS[id]
    if (!preset) {
      throw new ScmError(`未知的忽略模板：${id}`, 'UNKNOWN_IGNORE_PRESET', 400)
    }
    labels.push(preset.label)
    patterns.push(...preset.patterns)
  }
  return { labels, patterns: [...new Set(patterns)] }
}

// `/src/a/b` already covers `/src/a`, so nested directories are folded into
// their shortest ancestor: a multi-file selection writes one rule per top
// folder instead of one per file.
export function gitDirPatterns(paths = []) {
  const dirs = []
  for (const path of paths) {
    const directory = dirname(toPosix(String(path || '')))
    if (!directory || directory === '.' || directory === '/') continue
    if (!dirs.includes(directory)) dirs.push(directory)
  }
  const kept = []
  for (const directory of dirs.sort((left, right) => left.length - right.length)) {
    if (kept.some(parent => directory === parent || directory.startsWith(`${parent}/`))) continue
    kept.push(directory)
  }
  return kept.map(directory => `/${escapeGitignore(directory)}/`)
}

async function readIgnoreFile(file) {
  const info = await lstat(file).catch(() => null)
  if (info?.isSymbolicLink()) {
    throw new ScmError('.gitignore 是符号链接，已拒绝通过它写入规则。', 'IGNORE_SYMLINK', 409)
  }
  if (!info) return ''
  return readFile(file, 'utf8')
}

async function appendPatterns(file, patterns) {
  const content = await readIgnoreFile(file)
  const existing = new Set(content.split(/\r?\n/).map(line => line.trim()).filter(Boolean))
  const added = [...new Set(patterns)].filter(pattern => !existing.has(pattern))
  if (added.length === 0) {
    return { added: [], content }
  }
  const newline = content.length > 0 && !content.endsWith('\n') ? '\n' : ''
  const next = `${content}${newline}${added.join('\n')}\n`
  await writeFile(file, next, 'utf8')
  return { added, content: next }
}

async function gitCheckIgnore(repo, paths) {
  const result = await run('git', [
    '-C', repo,
    'check-ignore',
    '-v',
    '--no-index',
    '--',
    ...paths.slice(0, 20),
  ], { cwd: repo, timeout: 30_000 })
  if (!result.ok) return null
  const first = result.stdout.split('\n').find(Boolean)
  if (!first) return null
  const tab = first.indexOf('\t')
  return tab === -1 ? first : first.slice(0, tab)
}

async function removeFromGitIndex(repo, paths) {
  if (paths.length === 0) return
  const input = `${paths.join('\0')}\0`
  const result = await run('git', [
    '-C', repo,
    'update-index',
    '--force-remove',
    '-z',
    '--stdin',
  ], {
    cwd: repo,
    input,
    timeout: 60_000,
  })
  if (!result.ok) {
    throw new ScmError(
      result.stderr.trim() || '无法把文件从 Git 索引中移除。',
      'GIT_UNTRACK_FAILED',
      409,
      result.stderr,
    )
  }
}

export async function isGitTracked(repo, path) {
  const result = await run('git', ['-C', repo, 'ls-files', '--error-unmatch', '--', path], {
    cwd: repo,
    timeout: 20_000,
  })
  return result.ok
}

export async function applyGitIgnore({
  repo,
  paths = [],
  scope = 'file',
  extensions = [],
  patterns: explicit = null,
  presets = [],
  untrack = false,
  trackedPaths = [],
}) {
  const file = join(repo, '.gitignore')
  const preset = resolveIgnorePresets(presets)
  const selected = Array.isArray(explicit) && explicit.length > 0
    ? [...new Set(explicit)]
    : (scope === 'ext'
      ? gitExtPatterns(extensions)
      : (scope === 'dir' ? gitDirPatterns(paths) : paths.map(path => gitIgnorePattern(path, scope))))
  const patterns = [...new Set([...preset.patterns, ...selected])]
  if (patterns.length === 0) {
    throw new ScmError('没有可写入的忽略规则。', 'NO_IGNORE_PATTERN', 400)
  }
  const { added } = await appendPatterns(file, patterns)
  const untracked = untrack ? [...new Set(trackedPaths)] : []
  const warnings = []
  if (untracked.length > 0) {
    try {
      await removeFromGitIndex(repo, untracked)
    } catch (error) {
      warnings.push(error.message)
    }
  }
  const rule = paths.length > 0 ? await gitCheckIgnore(repo, paths) : null
  return {
    kind: 'git',
    ignoreFile: '.gitignore',
    patterns,
    presetPatterns: preset.patterns,
    added,
    untracked,
    rule,
    warnings,
  }
}

function svnTarget(path, scope) {
  if (scope === 'dir') {
    const target = dirname(path)
    if (!target || target === '.') {
      throw new ScmError('顶层文件没有可单独忽略的上级目录，请只忽略这个文件。', 'IGNORE_ROOT_DIR', 400)
    }
    return { parent: dirname(target), pattern: basename(target) }
  }
  return { parent: dirname(path) || '.', pattern: basename(path) }
}
async function svnPropget(repo, parent, prop = 'svn:ignore') {
  const result = await run('svn', [
    'propget',
    prop,
    '--non-interactive',
    '--no-auth-cache',
    '--',
    parent,
  ], { cwd: repo, timeout: 30_000 })
  if (result.ok) return result.stdout.replace(/\r/g, '')
  if (/not found|no such|does not exist|property .* not set/i.test(result.stderr)) return ''
  if (/E200009|is not under version control/i.test(result.stderr)) return ''
  throw new ScmError(
    result.stderr.trim() || `无法读取 ${prop}。`,
    'SVN_IGNORE_READ_FAILED',
    409,
    result.stderr,
  )
}

async function svnPropset(repo, parent, value, prop = 'svn:ignore') {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-codecommit-ignore-'))
  const file = join(directory, 'ignore.txt')
  try {
    await writeFile(file, `${value}\n`, 'utf8')
    const result = await run('svn', [
      'propset',
      prop,
      '-F',
      file,
      '--non-interactive',
      '--no-auth-cache',
      '--',
      parent,
    ], { cwd: repo, timeout: 60_000 })
    if (!result.ok) {
      throw new ScmError(
        result.stderr.trim() || `无法写入 ${prop}。`,
        'SVN_IGNORE_WRITE_FAILED',
        409,
        result.stderr,
      )
    }
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => {})
  }
}

async function svnDeleteKeepLocal(repo, paths) {
  const warnings = []
  for (const path of paths) {
    const result = await run('svn', [
      'delete',
      '--keep-local',
      '--non-interactive',
      '--no-auth-cache',
      '--',
      path,
    ], { cwd: repo, timeout: 60_000 })
    if (!result.ok) warnings.push(result.stderr.trim() || `无法停止跟踪 ${path}`)
  }
  return warnings
}

export async function applySvnIgnore({
  repo,
  paths = [],
  scope = 'file',
  extensions = [],
  presets = [],
  untrack = false,
  trackedPaths = [],
}) {
  if (Array.isArray(presets) && presets.length > 0) {
    throw new ScmError(
      'SVN 不支持整套忽略模板：svn:ignore 是按目录写的属性，请用「按后缀忽略」或逐个忽略文件。',
      'IGNORE_PRESET_UNSUPPORTED',
      400,
    )
  }
  // `svn:ignore` only covers one directory, so an extension rule has to live in
  // `svn:global-ignores`, which is inherited by every subdirectory.
  if (scope === 'ext') {
    const patterns = cleanExtensions(extensions).map(ext => `*.${escapeGitignore(ext)}`)
    if (patterns.length === 0) {
      throw new ScmError('没有可写入的忽略规则。', 'NO_IGNORE_PATTERN', 400)
    }
    const current = await svnPropget(repo, '.', 'svn:global-ignores')
    const existing = new Set(current.split(/\r?\n/).map(line => line.trim()).filter(Boolean))
    const missing = patterns.filter(pattern => !existing.has(pattern))
    if (missing.length > 0) {
      await svnPropset(repo, '.', [...existing, ...missing].join('\n'), 'svn:global-ignores')
    }
    const warnings = []
    let untracked = []
    if (untrack && trackedPaths.length > 0) {
      untracked = [...new Set(trackedPaths)]
      warnings.push(...await svnDeleteKeepLocal(repo, untracked))
    }
    return {
      kind: 'svn',
      ignoreFile: 'svn:global-ignores',
      patterns,
      added: missing,
      untracked,
      rule: null,
      warnings,
    }
  }
  const groups = new Map()
  for (const path of paths) {
    const target = svnTarget(path, scope)
    if (!groups.has(target.parent)) groups.set(target.parent, new Set())
    groups.get(target.parent).add(target.pattern)
  }
  const added = []
  for (const [parent, patterns] of groups) {
    const current = await svnPropget(repo, parent)
    const existing = new Set(current.split(/\r?\n/).map(line => line.trim()).filter(Boolean))
    const missing = [...patterns].filter(pattern => !existing.has(pattern))
    if (missing.length === 0) continue
    const next = [...existing, ...missing].join('\n')
    await svnPropset(repo, parent, next)
    for (const pattern of missing) added.push(`${parent === '.' ? '' : `${toPosix(parent)}/`}${pattern}`)
  }
  const warnings = []
  let untracked = []
  if (untrack && trackedPaths.length > 0) {
    untracked = [...new Set(trackedPaths)]
    warnings.push(...await svnDeleteKeepLocal(repo, untracked))
  }
  return {
    kind: 'svn',
    ignoreFile: 'svn:ignore',
    patterns: [...groups].map(([parent, patterns]) => `${parent}: ${[...patterns].join(', ')}`),
    added,
    untracked,
    rule: null,
    warnings,
  }
}
