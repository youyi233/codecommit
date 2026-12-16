import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ScmError, clampText, normalizeRelativePath, run, xmlDecode } from './util.js'

async function svn(root, args, options = {}) {
  return run('svn', args, {
    cwd: root,
    timeout: options.timeout ?? 60_000,
    maxBuffer: options.maxBuffer,
    env: { ...(options.env || {}) },
  })
}

async function svnOk(root, args, options = {}) {
  const result = await svn(root, args, options)
  if (!result.ok) {
    throw new ScmError(
      result.stderr.trim() || result.stdout.trim() || `SVN 命令失败（退出码 ${result.code}）`,
      'SVN_FAILED',
      409,
      `${result.stdout}\n${result.stderr}`.trim(),
    )
  }
  return result
}

function itemLetter(item) {
  switch (item) {
    case 'added': return 'A'
    case 'deleted': return 'D'
    case 'conflicted': return 'U'
    case 'replaced': return 'R'
    case 'unversioned': return '?'
    case 'missing':
    case 'obstructed': return '!'
    case 'merged':
    case 'modified': return 'M'
    default: return ''
  }
}

export function parseStatusXml(xml) {
  const files = []
  const entryRe = /<entry\s+path="([^"]*)"[^>]*>([\s\S]*?)<\/entry>/g
  let match
  while ((match = entryRe.exec(xml))) {
    const path = xmlDecode(match[1])
    const body = match[2]
    const wc = /<wc-status\b([^>]*?)\/?>/.exec(body)
    if (!wc) continue
    const attributes = wc[1]
    const item = /\bitem="([^"]*)"/.exec(attributes)?.[1] || ''
    const revision = /\brevision="([^"]*)"/.exec(attributes)?.[1] || ''
    const props = /\bprops="([^"]*)"/.exec(attributes)?.[1] || ''
    if (!item || item === 'normal' || item === 'external') continue
    const conflicted = item === 'conflicted'
    files.push({
      path,
      origPath: null,
      index: itemLetter(item),
      worktree: item,
      item,
      props,
      revision,
      status: itemLetter(item) || 'M',
      staged: false,
      unstaged: true,
      conflicted,
      untracked: item === 'unversioned',
    })
  }
  return files
}

export function parseInfoXml(xml) {
  const read = tag => {
    const match = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`).exec(xml)
    return match ? xmlDecode(match[1]) : ''
  }
  const entry = /<entry\b([^>]*)>/.exec(xml)?.[1] || ''
  return {
    url: read('url'),
    relativeUrl: read('relative-url'),
    repositoryRoot: /<repository>[\s\S]*?<root>([\s\S]*?)<\/root>/.exec(xml)?.[1] || '',
    revision: /\brevision="([^"]*)"/.exec(entry)?.[1] || '',
    kind: /\bkind="([^"]*)"/.exec(entry)?.[1] || '',
    date: read('date'),
  }
}

export async function svnStatus(root) {
  const [statusResult, infoResult] = await Promise.all([
    svn(root, ['status', '--xml', '--non-interactive', '--no-auth-cache']),
    svn(root, ['info', '--xml', '--non-interactive', '--no-auth-cache']),
  ])
  if (!statusResult.ok) {
    throw new ScmError(
      statusResult.stderr.trim() || '无法读取 SVN 状态。',
      'SVN_STATUS_FAILED',
      409,
      statusResult.stderr,
    )
  }
  const files = parseStatusXml(statusResult.stdout)
  files.sort((left, right) => left.path.localeCompare(right.path))
  const info = infoResult.ok ? parseInfoXml(infoResult.stdout) : {
    url: '', relativeUrl: '', repositoryRoot: '', revision: '', kind: '',
  }
  const relative = info.relativeUrl || ''
  const branch = relative
    ? decodeURIComponent(relative.split('/').filter(Boolean).pop() || relative)
    : ''
  return {
    kind: 'svn',
    branch,
    detached: false,
    upstream: info.repositoryRoot ? info.repositoryRoot : info.url,
    ahead: 0,
    behind: 0,
    hasCommits: true,
    clean: files.length === 0,
    files,
    lastCommitAt: Date.parse(info.date || '') || 0,
    counts: {
      changed: files.length,
      staged: 0,
      unstaged: files.length,
      untracked: files.filter(file => file.untracked).length,
      conflicted: files.filter(file => file.conflicted).length,
    },
    svn: {
      url: info.url,
      relativeUrl: relative,
      repositoryRoot: info.repositoryRoot,
      revision: info.revision,
      pushMode: 'commit',
    },
  }
}

function addedFileDiff(path, text) {
  const lines = text.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  const body = lines.map(line => `+${line}`).join('\n')
  return [
    `Index: ${path}`,
    '===================================================================',
    `--- ${path}\t(revision 0)`,
    `+++ ${path}\t(working copy)`,
    `@@ -0,0 +1,${lines.length} @@`,
    body,
    '',
  ].join('\n')
}

export async function svnDiff(root, relativePath, staged = false) {
  const rel = normalizeRelativePath(relativePath)
  const result = await svn(root, ['diff', '--non-interactive', '--no-auth-cache', '--', rel])
  if (!result.ok) {
    throw new ScmError(result.stderr.trim() || '无法读取 SVN 差异。', 'SVN_DIFF_FAILED', 409, result.stderr)
  }
  let text = result.stdout
  if (!text.trim()) {
    const buffer = await readFile(join(root, rel)).catch(() => null)
    if (buffer) {
      if (buffer.includes(0)) return { diff: '', binary: true, path: rel, staged: false }
      text = addedFileDiff(rel, buffer.toString('utf8'))
    }
  }
  return { diff: clampText(text, 300_000).text, binary: false, path: rel, staged: Boolean(staged) }
}

export async function svnStage(root, paths, statuses = []) {
  const byPath = new Map(statuses.map(file => [file.path, file]))
  for (const rel of paths) {
    const status = byPath.get(rel)
    if (status?.item === 'unversioned') {
      await svnOk(root, ['add', '--parents', '--force', '--non-interactive', '--', rel], {
        timeout: 90_000,
      })
    } else if (status?.item === 'missing') {
      await svn(root, ['delete', '--force', '--non-interactive', '--', rel], { timeout: 90_000 })
    }
  }
}

export async function svnCommit(root, paths, message, statuses = []) {
  if (!paths.length) throw new ScmError('请至少选择一个文件。', 'NO_FILES')
  if (!message.trim()) throw new ScmError('提交说明不能为空。', 'EMPTY_MESSAGE')
  await svnStage(root, paths, statuses)

  const directory = await mkdtemp(join(tmpdir(), 'dsh-codecommit-svn-'))
  const targetFile = join(directory, 'targets.txt')
  try {
    await writeFile(targetFile, `${paths.join('\n')}\n`, 'utf8')
    const result = await svnOk(
      root,
      ['commit', '--non-interactive', '--no-auth-cache', '--encoding', 'UTF-8', '-m', message, '--targets', targetFile],
      { timeout: 300_000 },
    )
    return { output: `${result.stdout}${result.stderr}`.trim() }
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => {})
  }
}

export async function svnResolve(root, relativePath, accept = 'working') {
  const rel = normalizeRelativePath(relativePath)
  const allowed = new Set(['working', 'mine-full', 'theirs-full', 'base'])
  const mode = allowed.has(accept) ? accept : 'working'
  const result = await svnOk(
    root,
    ['resolve', '--non-interactive', '--no-auth-cache', '--accept', mode, '--', rel],
    { timeout: 90_000 },
  )
  return { output: `${result.stdout}${result.stderr}`.trim(), accept: mode }
}

export async function svnCheckoutSide(root, relativePath, side) {
  const accept = side === 'theirs' ? 'theirs-full' : 'mine-full'
  const rel = normalizeRelativePath(relativePath)
  await svnOk(root, ['resolve', '--non-interactive', '--no-auth-cache', '--accept', accept, '--', rel], {
    timeout: 90_000,
  })
  return { content: await readFile(join(root, rel), 'utf8').catch(() => ''), side }
}

/**
 * Throw away the local changes of the given paths: modified files go back to
 * their base revision, deleted files come back, and a scheduled add is
 * un-scheduled (the file then shows up as unversioned).
 */
export async function svnRevert(root, paths) {
  if (!paths.length) return { reverted: [] }
  const options = ['revert', '--depth', 'infinity', '--non-interactive', '--no-auth-cache']
  if (paths.length > 80) {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-codecommit-revert-'))
    const targetFile = join(directory, 'targets.txt')
    try {
      await writeFile(targetFile, `${paths.join('\n')}\n`, 'utf8')
      await svnOk(root, [...options, '--targets', targetFile], { timeout: 300_000 })
    } finally {
      await rm(directory, { recursive: true, force: true }).catch(() => {})
    }
    return { reverted: paths }
  }
  await svnOk(root, [...options, '--', ...paths], { timeout: 180_000 })
  return { reverted: paths }
}

export async function svnVersion() {
  const result = await run('svn', ['--version', '--quiet'], { timeout: 10_000 })
  return result.ok ? result.stdout.trim() : null
}

export async function svnUpdate(root) {
  const result = await svnOk(root, ['update', '--non-interactive', '--no-auth-cache'], {
    timeout: 300_000,
  })
  return { output: `${result.stdout}${result.stderr}`.trim() }
}
