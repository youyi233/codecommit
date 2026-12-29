import { copyFile, lstat, mkdir, readFile as readFileFs, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import { homedir } from 'node:os'
import { resolveWithAi, suggestBatchCommit, suggestCommit } from './ai.js'
import { applyConflictChoices, conflictSummary, hasConflictMarkers, parseConflicts } from './conflict.js'
import { buildLineDiff, parsePatch, toSideBySide } from './diff.js'
import { discoverRepositories, normalizeUpDepth } from './discover.js'
import { applyGitIgnore, applySvnIgnore, gitDirPatterns, gitExtPatterns, isGitTracked } from './ignore.js'
import { findDefinitions } from './definition.js'
import { findJarDefinitions, localRepositoryFromSettings, readJarSource, resolveLocalRoots } from './jar-source.js'
import { createConfigStore } from './config.js'
import {
  analyzeTableDescriptions,
  normalizeTableEntry,
  scanWorkspaceEntities,
  tableKey,
} from './common-tables.js'
import {
  DB_TYPES,
  createDatabaseConfigStore,
  introspectSelectedTables,
  introspectTopTables,
  isDatabaseConfigured,
  normalizeDbConfig,
  publicDbConfig,
  testDatabaseConnection,
} from './database.js'
import { STORAGE_MODES, ensureRepo, normalizeStorageSettings, resolveConfigPath, syncRepo, testConnection } from './config-sync.js'
import { createBatchMavenRunner } from './batch-maven.js'
import { createMavenRunner } from './maven.js'
import { diagnoseMavenLog } from './maven-diagnose.js'
import { buildHandoffPrompt } from './maven-handoff.js'
import { buildBatchPlan } from './maven-graph.js'
import { findArtifacts, locateRar, openFilePath, packageArtifacts, revealPath } from './package.js'
import { precheckPaths } from './precheck.js'
import { generatePageSimMock } from './page-sim-ai.js'
import { buildAutoPageConfig, createPageSimServer, findWorkspaceRoutes, listMockPages, openPageSimUrl, readPageSimConfig, savePageSimConfig, searchPageSimPages, validatePageSimConfig } from './page-sim.js'
import { collectPoms, fetchRemoteVersions, packThirdPartyJars, pullLatestThirdPartyJar, resolveRemoteRepositories, saveThirdPartyRequirement, scanThirdPartyJars, searchLocalRepositoryArtifacts, searchRemoteThirdPartyDependencies } from './third-party-jars.js'
import { detectMavenSettings } from './detect.js'
import {
  gitBranchCompare,
  gitCherryPick,
  gitCommitDetail,
  gitCommitFiles,
  gitHistory,
  gitPendingCommits,
  svnCommitDetail,
  svnHistory,
} from './history.js'
import {
  gitBlame,
  gitBranches,
  gitRecentSubjects,
  gitReviewDiff,
  gitCheckoutSide,
  gitCheckout,
  gitCommit,
  gitCommitRollbackPlan,
  gitConflictSides,
  gitCreateBranch,
  gitDiff,
  gitLastCommitTime,
  gitPush,
  gitRestore,
  gitRestoreTo,
  gitStage,
  gitStatus,
  gitSyncBranches,
  gitRebaseAction,
  gitSequence,
  gitSequenceAction,
  gitUpdate,
  gitUpdateBranch,
  gitUndoLastCommit,
  gitVersion,
  gitRollbackCommit,
} from './git.js'
import { listRepoFiles, readTextFile, searchRepositories } from './search.js'
import { createSkipStore } from './skips.js'
import {
  svnCheckoutSide,
  svnCommit,
  svnDiff,
  svnRevert,
  svnResolve,
  svnStatus,
  svnUpdate,
  svnVersion,
} from './svn.js'
import {
  ScmError,
  clampText,
  deepestWorkspace,
  isDirectory,
  isInside,
  isoNow,
  mapLimit,
  normalizeRelativePath,
  safeRealpath,
  toPosix,
} from './util.js'

const MAX_CONFLICT_BYTES = 1_500_000
const MAX_CONFLICT_TEXT = 500_000
// Same ceiling the viewer uses to decide a file is too large to preview.
const MAX_EDIT_BYTES = 1_500_000
const SCAN_TTL_MS = 6_000

// Accepts `.xml`, `xml`, `*.xml` and drops anything that is not a plain
// extension, so a hand-typed value cannot turn into an ignore rule that swallows
// unrelated files.
function normalizeExtensions(list) {
  const input = Array.isArray(list) ? list : (typeof list === 'string' ? list.split(',') : [])
  const seen = new Set()
  const result = []
  for (const raw of input) {
    const value = String(raw ?? '').trim().replace(/^\*+/, '').replace(/^\.+/, '')
    if (!value || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) continue
    const key = value.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push(value)
  }
  return result.slice(0, 30)
}

function emptyStatus(kind, error) {
  return {
    ok: false,
    kind,
    branch: '',
    detached: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    hasCommits: false,
    clean: false,
    files: [],
    counts: { changed: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0 },
    lastModifiedAt: 0,
    error,
  }
}

function friendlyError(error, kind) {
  const message = String(error?.message || error || '未知错误')
  if (/ENOENT|not recognized|找不到/i.test(message)) {
    return kind === 'svn'
      ? '未安装 Subversion（svn），无法读取这个工作副本。安装并加入 PATH 后重试。'
      : '未安装 Git，无法读取这个仓库。安装 Git 并加入 PATH 后重试。'
  }
  return message
}

function validateMessage(message) {
  const text = String(message ?? '').trim()
  if (!text) throw new ScmError('提交说明不能为空。', 'EMPTY_MESSAGE')
  if (text.length > 5_000) throw new ScmError('提交说明过长（最多 5000 个字符）。', 'MESSAGE_TOO_LONG')
  return text
}

export function createCodeCommitService({ ctx, options = {} }) {
  const settings = {
    maxDepth: options.maxDepth ?? 8,
    maxRepos: options.maxRepos ?? 120,
    maxDirectories: options.maxDirectories ?? 30_000,
    exclude: Array.isArray(options.exclude) ? options.exclude : [],
  }
  const scanCache = new Map()
  // Starting directories a scan actually walked. A repo outside every
  // registered workspace is still legitimate when the user raised the scan
  // level (`upDepth`), so operating on it must not be refused as forbidden.
  const scanRoots = new Set()
  // The level each workspace was last scanned at, so the other read-only
  // callers (global search) cover the same repositories the panel listed.
  const scanDepth = new Map()
  const configStore = createConfigStore({ filePath: options.configPath, storagePath: options.storagePath })
  const skipStore = createSkipStore({ filePath: options.skipPath })
  // Per-project database credentials stay on this machine, never in Git.
  const databaseStore = createDatabaseConfigStore({ filePath: options.databasesPath || configStore.databasesPath })
  // Hidden repos and "无需优选" marks live in the same shared config document.
  // A change is written immediately but committed/pushed 30 seconds after the
  // last one, so an accidental click can be undone before anything reaches Git.
  const preferenceSyncDelayMs = Number.isFinite(Number(options.preferenceSyncDelayMs))
    ? Math.max(0, Number(options.preferenceSyncDelayMs))
    : 30_000
  let preferenceSyncTimer = null
  let preferenceSyncDueAt = 0
  let preferenceSyncChain = Promise.resolve()
  let legacySkipsMigrated = null
  const mavenRunner = options.mavenRunner || createMavenRunner()

  /**
   * The fixes `diagnoseMavenLog()` proposes are executed here, and their
   * arguments come from this table — never from the request. A client can pick
   * an id and hand over artifact coordinates; it cannot hand over `mvn` goals.
   */
  const MAVEN_FIX_ARGUMENTS = {
    'update-snapshots': { args: '-U' },
    'clean-rebuild': { goals: 'clean install', args: '-U' },
    'purge-local': { args: '-U' },
    // Fast feedback after an edit: compile one module, skip packaging entirely.
    'compile-module': { goals: 'compile', args: '-q' },
    // Build the sibling repos first (they were queued as extra rows), then this
    // repo; no extra arguments, the queue order is the whole trick.
    'build-upstream': {},
  }

  function safeCoordinate(value) {
    const text = String(value || '').trim()
    return /^[\w.+-]+$/.test(text) ? text : ''
  }

  function normalizeMavenFix(input) {
    const id = String(input?.id || '').trim()
    if (!id) return null
    const spec = MAVEN_FIX_ARGUMENTS[id]
    if (!spec) throw new ScmError(`未知的修复动作：${id}`, 'MAVEN_FIX_UNKNOWN', 400)
    let purge = null
    if (id === 'purge-local') {
      const group = safeCoordinate(input?.artifact?.group)
      const artifact = safeCoordinate(input?.artifact?.artifact)
      const version = safeCoordinate(input?.artifact?.version)
      if (!group || !artifact || !version) {
        throw new ScmError('清理本地依赖需要完整的 group:artifact:version。', 'MAVEN_FIX_NO_ARTIFACT', 400)
      }
      purge = { group, artifact, version }
    }
    let module = ''
    if (id === 'compile-module') {
      // -pl takes a module path or artifactId; anything with whitespace could
      // smuggle an extra Maven CLI argument, so only plain names are accepted.
      module = String(input?.module || '').trim()
      if (!/^[\w.\-]+$/.test(module)) {
        throw new ScmError('只编译模块需要模块名（artifactId）。', 'MAVEN_FIX_NO_MODULE', 400)
      }
    }
    return { id, ...spec, purge, module, label: String(input?.label || id) }
  }

  async function applyMavenFix({ repo, config, fix }) {
    if (!fix) return config
    const next = { ...config }
    if (fix.goals) next.mavenGoals = fix.goals
    if (fix.module) next.mavenModule = fix.module
    if (fix.args) next.mavenArgs = [config.mavenArgs, fix.args].filter(Boolean).join(' ')
    if (!fix.purge) return next

    // Deleting a directory under ~/.m2 is the only destructive step in this
    // feature: resolve the repository through buildPlan (so a custom
    // settings.xml localRepository is honoured) and keep the coordinates to
    // plain characters so nothing outside the repository can be removed.
    const plan = typeof mavenRunner.buildPlan === 'function'
      ? mavenRunner.buildPlan({ repo, config: next })
      : { localRepository: '' }
    const root = plan.localRepository || join(homedir(), '.m2', 'repository')
    const target = join(root, ...fix.purge.group.split('.'), fix.purge.artifact, fix.purge.version)
    await rm(target, { recursive: true, force: true }).catch(() => {})
    fix.purged = target
    return next
  }

  const batchMavenRunner = createBatchMavenRunner({
    mavenRunner,
    // A dependency row is pulled first: the whole point of building it is to
    // publish the newest upstream code into ~/.m2, and a stale checkout would
    // reproduce the failure it is supposed to fix.
    pull: async repoPath => {
      let gitRepo = false
      try {
        gitRepo = (await lstat(join(repoPath, '.git'))).isDirectory()
      } catch {
        gitRepo = false
      }
      if (!gitRepo) {
        const result = await svnUpdate(repoPath)
        return { message: result?.message || 'SVN 已更新到最新' }
      }
      const result = await gitUpdate(repoPath, 'ff')
      return {
        message: result?.message || (result?.upstream ? `已拉取 ${result.upstream}` : '已更新到最新'),
      }
    },
    // mavenContext() names the resolved settings `effective`; the batch runner
    // contract is `{ repo, config }`. Mapping it here (instead of passing the
    // context object straight through) is what keeps every queued repo from
    // starting Maven with an undefined config.
    prepare: async (repoPath, fix) => {
      const { repo, effective } = await mavenContext({ repo: repoPath })
      return { repo, config: await applyMavenFix({ repo, config: effective, fix }), fix }
    },
    pack: input => packageUpdate(input),
    onFinish: () => invalidate(),
  })
  let gitVersionCache
  let svnVersionCache

  const getLlm = () => (typeof ctx.get === 'function' ? ctx.get('llm') : ctx.llm)
  const getDefaultModelService = () => (typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : ctx.agentDefaultModel)
  const getDefaultModel = () => getDefaultModelService()?.currentSelection?.()
  const AI_FALLBACK_SESSION_ID = `codecommit-${process.pid.toString(36)}-${Date.now().toString(36)}`

  /**
   * The DeepSeek gateway rejects model calls that carry no session id
   * (`session_id_required`). Plugin AI calls are not inside a session turn, so
   * borrow the newest known session id; fall back to a stable plugin id when no
   * session has been opened yet.
   */
  function resolveAiSessionId() {
    try {
      const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : ctx.sessions
      const list = typeof sessions?.list === 'function' ? sessions.list() : []
      let best = null
      for (const session of Array.isArray(list) ? list : []) {
        const id = session?.id || session?.sessionId || session?.header?.id
        if (!id) continue
        const at = Number(session?.header?.createdAt ?? session?.createdAt ?? 0) || 0
        if (!best || at >= best.at) best = { id: String(id), at }
      }
      if (best?.id) return best.id
    } catch {
      // Session service is optional in tests and headless contexts.
    }
    return AI_FALLBACK_SESSION_ID
  }

  async function listWorkspaces() {
    const registry = typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : ctx.workspaceRegistry
    const entries = registry?.list?.() ?? []
    const workspaces = []
    for (const workspace of entries) {
      const path = workspace?.path
      if (!path) continue
      const real = await safeRealpath(path)
      if (!real || !(await isDirectory(real))) continue
      workspaces.push({
        id: workspace.id ?? real,
        title: workspace.title || basename(real) || real,
        path: real,
      })
    }
    workspaces.sort((left, right) => left.title.localeCompare(right.title, 'zh-CN'))
    return workspaces
  }

  async function allowedRoots() {
    return (await listWorkspaces()).map(workspace => workspace.path)
  }

  /**
   * A repo may be operated on when it lives inside a registered workspace or
   * inside a directory this session's scan actually walked. The second half is
   * what makes `upDepth` usable: the panel can list a sibling repo, and every
   * action on it would otherwise be refused as "outside the workspace".
   */
  async function canOperate(candidate) {
    const roots = await allowedRoots()
    return [...roots, ...scanRoots].some(root => isInside(root, candidate))
  }

  async function resolveWorkspace(input) {
    const roots = await allowedRoots()
    if (roots.length === 0) {
      throw new ScmError('DSH 还没有登记任何工作区。请先打开一个工作区。', 'NO_WORKSPACE', 409)
    }
    const candidate = input ? await safeRealpath(input) : roots[0]
    if (!candidate || !(await isDirectory(candidate))) {
      throw new ScmError('工作区目录不存在。', 'WORKSPACE_NOT_FOUND', 404)
    }
    const owner = roots.find(root => isInside(root, candidate))
    if (!owner) {
      throw new ScmError('只能扫描 DSH 已登记工作区内的目录。', 'WORKSPACE_FORBIDDEN', 403)
    }
    return candidate
  }

  async function hasMarker(directory, name) {
    try {
      const info = await stat(join(directory, name))
      return info.isDirectory() || info.isFile()
    } catch {
      return false
    }
  }

  async function resolveRepo(input) {
    if (!input) throw new ScmError('请选择一个仓库。', 'NO_REPO')
    const candidate = await safeRealpath(input)
    if (!candidate || !(await isDirectory(candidate))) {
      throw new ScmError('仓库目录不存在。', 'REPO_NOT_FOUND', 404)
    }
    const known = await canOperate(candidate)
    if (!known) {
      throw new ScmError('只能操作 DSH 工作区或已扫描到的目录里的仓库。先刷新一次扫描再试。', 'REPO_FORBIDDEN', 403)
    }
    if (await hasMarker(candidate, '.git')) return { path: candidate, kind: 'git' }
    if (await hasMarker(candidate, '.svn')) return { path: candidate, kind: 'svn' }
    throw new ScmError('这个目录不是 Git 或 SVN 工作副本。', 'NOT_A_REPO', 400)
  }

  function resolveRepoFile(repoPath, relativePath) {
    const rel = normalizeRelativePath(relativePath)
    const absolute = join(repoPath, rel)
    if (!isInside(repoPath, absolute)) {
      throw new ScmError('文件路径不能跳出仓库目录。', 'INVALID_PATH', 403)
    }
    return { rel, absolute, display: toPosix(rel) }
  }

  // Newest "code was touched" moment for the repo list badge: the latest
  // commit (or SVN revision) plus the mtimes of files with uncommitted edits.
  // Only status-listed files are stat'ed, so a huge clean repo stays cheap.
  async function repoLastModified(repo, status) {
    let latest = Number(status?.lastCommitAt) || 0
    if (repo.kind === 'git') {
      const committed = await gitLastCommitTime(repo.path).catch(() => 0)
      if (committed > latest) latest = committed
    }
    const files = (status?.files || []).slice(0, 200)
    const times = await mapLimit(files, 8, async file => {
      const info = await stat(join(repo.path, file.path)).catch(() => null)
      return Number(info?.mtimeMs) || 0
    })
    for (const time of times) {
      if (time > latest) latest = time
    }
    return latest || 0
  }

  async function readRepoStatus(repo) {
    try {
      const status = repo.kind === 'git' ? await gitStatus(repo.path) : await svnStatus(repo.path)
      return {
        ok: true,
        path: repo.path,
        name: basename(repo.path) || repo.path,
        kind: repo.kind,
        ...status,
        lastModifiedAt: await repoLastModified(repo, status),
      }
    } catch (error) {
      return {
        ...emptyStatus(repo.kind, friendlyError(error, repo.kind)),
        path: repo.path,
        name: basename(repo.path) || repo.path,
        code: error?.code || 'SCM_ERROR',
      }
    }
  }

  async function scan(input = {}) {
    const workspace = await resolveWorkspace(input.workspace)
    const upDepth = normalizeUpDepth(input.upDepth)
    const cacheKey = `${workspace}:${settings.maxDepth}:${upDepth}`
    const cached = scanCache.get(cacheKey)
    if (!input.refresh && cached && Date.now() - cached.at < SCAN_TTL_MS) {
      return { ...cached.value, cached: true }
    }

    const discovered = await discoverRepositories(workspace, { ...settings, upDepth })
    scanRoots.add(discovered.start)
    scanDepth.set(workspace, upDepth)
    const repos = await mapLimit(discovered.repos, 3, repo => readRepoStatus(repo))
    const value = {
      workspace,
      upDepth: discovered.climbed,
      requestedUpDepth: discovered.requestedUpDepth,
      scanRoot: discovered.start,
      repos,
      warnings: [...new Set(discovered.warnings)],
      truncated: discovered.truncated,
      scannedAt: isoNow(),
      cached: false,
      summary: repos.reduce((summary, repo) => {
        summary.repos += 1
        if (repo.kind === 'git') summary.git += 1
        if (repo.kind === 'svn') summary.svn += 1
        summary.changed += repo.counts?.changed || 0
        summary.conflicted += repo.counts?.conflicted || 0
        if ((repo.ahead || 0) > 0) summary.unpushed += 1
        return summary
      }, { repos: 0, git: 0, svn: 0, changed: 0, conflicted: 0, unpushed: 0 }),
    }
    scanCache.set(cacheKey, { at: Date.now(), value })
    return value
  }

  function invalidate(workspace) {
    for (const key of scanCache.keys()) {
      if (!workspace || key.startsWith(`${workspace}:`)) scanCache.delete(key)
    }
  }

  async function status(input = {}) {
    const repo = await resolveRepo(input.repo)
    return readRepoStatus(repo)
  }

  async function diff(input = {}) {
    const repo = await resolveRepo(input.repo)
    const file = resolveRepoFile(repo.path, input.path)
    const result = repo.kind === 'git'
      ? await gitDiff(repo.path, file.rel, Boolean(input.staged))
      : await svnDiff(repo.path, file.rel, Boolean(input.staged))
    // The row model is what the viewer renders; `diff` stays for tool calls and
    // for anything that still wants the raw patch.
    return { ...result, patch: parsePatch(result.diff), repo: repo.path, kind: repo.kind }
  }

  async function commit(input = {}) {
    const repo = await resolveRepo(input.repo)
    const message = validateMessage(input.message)
    const paths = [...new Set((Array.isArray(input.paths) ? input.paths : []).map(path => {
      return resolveRepoFile(repo.path, path).rel
    }))]
    if (paths.length === 0) throw new ScmError('请至少选择一个文件。', 'NO_FILES')

    const before = await readRepoStatus(repo)
    const conflicted = new Set((before.files || []).filter(file => file.conflicted).map(file => file.path))
    const blocked = paths.filter(path => conflicted.has(path))
    if (blocked.length > 0) {
      throw new ScmError(
        `还有 ${blocked.length} 个冲突文件没有解决：${blocked.slice(0, 5).join('、')}`,
        'CONFLICTS_UNRESOLVED',
        409,
      )
    }
    const amend = input.amend === true
    if (amend && repo.kind === 'svn') {
      throw new ScmError('SVN 的提交已经写进版本库，不能修改上次提交。', 'AMEND_UNSUPPORTED', 400)
    }
    let result
    if (repo.kind === 'git') {
      result = await gitCommit(repo.path, paths, message, { amend })
    } else {
      result = await svnCommit(repo.path, paths, message, before.files || [])
    }

    let push = null
    let pushError = null
    if (repo.kind === 'git' && input.push) {
      try {
        push = await gitPush(repo.path, { remote: input.remote || 'origin' })
      } catch (error) {
        pushError = error?.message || '推送失败。'
      }
    }

    invalidate()
    const after = await readRepoStatus(repo)
    return {
      repo: repo.path,
      kind: repo.kind,
      files: paths,
      message,
      commit: result,
      amended: Boolean(amend),
      mergeCommit: Boolean(result?.wholeIndex),
      ignoredDeletions: Number(result?.ignoredDeletions) || 0,
      committedDeletions: Number(result?.committedDeletions) || 0,
      push,
      pushError,
      status: after,
    }
  }

  /** Anything in the selected files worth a second look before committing. */
  async function precheck(input = {}) {
    const repo = await resolveRepo(input.repo)
    const paths = [...new Set((Array.isArray(input.paths) ? input.paths : []).map(path => {
      return resolveRepoFile(repo.path, path).rel
    }))]
    return {
      repo: repo.path,
      kind: repo.kind,
      paths,
      findings: await precheckPaths(repo.path, paths),
    }
  }

  /** Per-line last commit (Git blame) for the file viewer's annotation column. */
  async function blame(input = {}) {
    const repo = await resolveRepo(input.repo)
    const file = resolveRepoFile(repo.path, input.path)
    if (repo.kind === 'svn') {
      throw new ScmError('SVN 工作副本暂不支持行级标注。', 'BLAME_UNSUPPORTED', 400)
    }
    const result = await gitBlame(repo.path, file.rel)
    return { repo: repo.path, kind: 'git', path: file.display, ...result }
  }

  /** Undo the last commit, keeping every change in the working tree. */
  async function undoLastCommit(input = {}) {
    const repo = await resolveRepo(input.repo)
    if (repo.kind === 'svn') {
      throw new ScmError('SVN 的提交已经写进版本库，不能用面板撤销。', 'UNDO_UNSUPPORTED', 400)
    }
    const result = await gitUndoLastCommit(repo.path)
    invalidate()
    return {
      repo: repo.path,
      kind: 'git',
      ...result,
      status: await readRepoStatus(repo),
    }
  }

  /** Which rollback ways are safe for a commit right now. */
  async function rollbackPlan(input = {}) {
    const repo = await resolveRepo(input.repo)
    if (repo.kind === 'svn') {
      throw new ScmError('SVN 的提交已经写进版本库，不能在面板里回滚，请使用 SVN 客户端处理。', 'ROLLBACK_UNSUPPORTED', 400)
    }
    const plan = await gitCommitRollbackPlan(repo.path, input.hash)
    return { repo: repo.path, kind: 'git', ...plan }
  }

  /** Revert, undo or reset the branch to a commit, keeping code recoverable. */
  async function rollbackCommit(input = {}) {
    const repo = await resolveRepo(input.repo)
    if (repo.kind === 'svn') {
      throw new ScmError('SVN 的提交已经写进版本库，不能在面板里回滚，请使用 SVN 客户端处理。', 'ROLLBACK_UNSUPPORTED', 400)
    }
    const result = await gitRollbackCommit(repo.path, input.hash, input.action)
    invalidate()
    return {
      repo: repo.path,
      kind: 'git',
      ...result,
      status: await readRepoStatus(repo),
    }
  }

  async function push(input = {}) {
    const repo = await resolveRepo(input.repo)
    if (repo.kind === 'svn') {
      return {
        repo: repo.path,
        kind: 'svn',
        unsupported: true,
        message: 'SVN 在提交时直接写入服务器，没有独立的推送步骤。',
      }
    }
    const result = await gitPush(repo.path, { remote: input.remote || 'origin' })
    invalidate()
    return { repo: repo.path, kind: 'git', ...result, status: await readRepoStatus(repo) }
  }

  async function conflicts(input = {}) {
    const repo = await resolveRepo(input.repo)
    const state = await readRepoStatus(repo)
    return {
      repo: repo.path,
      kind: repo.kind,
      files: (state.files || []).filter(file => file.conflicted),
      status: state,
    }
  }

  async function readConflict(input = {}) {
    const repo = await resolveRepo(input.repo)
    const file = resolveRepoFile(repo.path, input.path)
    const info = await lstat(file.absolute).catch(() => null)
    if (!info || !info.isFile()) {
      if (info?.isSymbolicLink()) {
        throw new ScmError('冲突文件是符号链接，面板不会跟随它读取或写入。', 'SYMLINK_REFUSED', 409)
      }
      throw new ScmError('冲突文件不存在，可能已经被删除。', 'CONFLICT_FILE_MISSING', 404)
    }
    if (info.size > MAX_CONFLICT_BYTES) {
      throw new ScmError(
        `文件超过 ${Math.round(MAX_CONFLICT_BYTES / 1_000_000)}MB，无法在面板中读取。请使用命令行处理。`,
        'CONFLICT_FILE_TOO_LARGE',
        413,
      )
    }

    const buffer = await readFileFs(file.absolute)
    const binary = buffer.includes(0)
    let content = ''
    let blocks = []
    if (!binary) {
      const parsed = parseConflicts(buffer.toString('utf8'))
      content = clampText(parsed.text, MAX_CONFLICT_TEXT).text
      blocks = parsed.blocks
    }

    let sides = { base: null, ours: null, theirs: null }
    if (repo.kind === 'git') {
      sides = await gitConflictSides(repo.path, file.rel)
    }

    return {
      repo: repo.path,
      kind: repo.kind,
      path: file.display,
      binary,
      content,
      blocks,
      summary: conflictSummary({ blocks }),
      sides: {
        base: sides.base === null ? null : clampText(sides.base, MAX_CONFLICT_TEXT).text,
        ours: sides.ours === null ? null : clampText(sides.ours, MAX_CONFLICT_TEXT).text,
        theirs: sides.theirs === null ? null : clampText(sides.theirs, MAX_CONFLICT_TEXT).text,
      },
      tooLarge: buffer.length > MAX_CONFLICT_TEXT,
    }
  }

  async function resolveConflict(input = {}) {
    const repo = await resolveRepo(input.repo)
    const file = resolveRepoFile(repo.path, input.path)
    const linkInfo = await lstat(file.absolute).catch(() => null)
    if (linkInfo?.isSymbolicLink()) {
      throw new ScmError('冲突文件是符号链接，面板不会跟随它读取或写入。', 'SYMLINK_REFUSED', 409)
    }
    if (!linkInfo?.isFile()) {
      throw new ScmError('要解决的文件不存在，可能已经被删除。', 'CONFLICT_FILE_MISSING', 404)
    }
    let content
    let remainingMarkers = false

    if (typeof input.content === 'string') {
      content = input.content
      if (content.includes('\0')) {
        throw new ScmError('解决结果包含二进制内容，已拒绝写入。', 'BINARY_CONTENT_REFUSED', 409)
      }
      remainingMarkers = hasConflictMarkers(content)
      if (remainingMarkers && input.allowMarkers !== true) {
        throw new ScmError('解决结果里仍然包含冲突标记，已拒绝写入。', 'CONFLICT_MARKERS_REMAIN', 409)
      }
    } else {
      const parsed = parseConflicts(await readFileFs(file.absolute, 'utf8'))
      const applied = applyConflictChoices(parsed.text, input.choices, { requireAll: true })
      content = applied.content
      remainingMarkers = applied.remainingMarkers
      if (remainingMarkers) {
        throw new ScmError('解决结果里仍然包含冲突标记，已拒绝写入。', 'CONFLICT_MARKERS_REMAIN', 409)
      }
    }

    await writeFile(file.absolute, content, 'utf8')
    if (input.stage !== false) {
      if (repo.kind === 'git') {
        await gitStage(repo.path, [file.rel])
      } else {
        await svnResolve(repo.path, file.rel, 'working')
      }
    }
    invalidate()
    return {
      repo: repo.path,
      kind: repo.kind,
      path: file.display,
      written: true,
      staged: input.stage !== false,
      remainingMarkers,
      status: await readRepoStatus(repo),
    }
  }

  async function resolveWhole(input = {}) {
    const repo = await resolveRepo(input.repo)
    const file = resolveRepoFile(repo.path, input.path)
    const side = input.side === 'theirs' ? 'theirs' : 'ours'
    if (repo.kind === 'git') {
      const result = await gitCheckoutSide(repo.path, file.rel, side)
      invalidate()
      return { repo: repo.path, kind: 'git', path: file.display, side, ...result, status: await readRepoStatus(repo) }
    }
    const result = await svnCheckoutSide(repo.path, file.rel, side)
    invalidate()
    return { repo: repo.path, kind: 'svn', path: file.display, side, ...result, status: await readRepoStatus(repo) }
  }

  async function stage(input = {}) {
    const repo = await resolveRepo(input.repo)
    const file = resolveRepoFile(repo.path, input.path)
    if (repo.kind === 'git') {
      await gitStage(repo.path, [file.rel])
    } else {
      await svnResolve(repo.path, file.rel, 'working')
    }
    invalidate()
    return { repo: repo.path, kind: repo.kind, path: file.display, status: await readRepoStatus(repo) }
  }

  /**
   * Draft a commit subject plus a short risk list for the selected files.
   * Read-only: nothing is staged or committed, the user still edits and clicks
   * commit themselves. Only runs when the button is pressed.
   */
  async function aiCommitMessage(input = {}, signal) {
    const repo = await resolveRepo(input.repo)
    const paths = [...new Set((Array.isArray(input.paths) ? input.paths : []).map(path => {
      return resolveRepoFile(repo.path, path).rel
    }))]
    if (paths.length === 0) {
      throw new ScmError('先勾选要提交的文件，再让 AI 写提交说明。', 'NO_FILES', 400)
    }
    let diff = ''
    let truncated = false
    let history = []
    const untracked = []
    if (repo.kind === 'git') {
      const review = await gitReviewDiff(repo.path, paths)
      diff = review.diff
      truncated = review.truncated
      history = await gitRecentSubjects(repo.path, 12)
      for (const path of paths) {
        if (await isGitTracked(repo.path, path)) continue
        const info = await stat(join(repo.path, path)).catch(() => null)
        if (!info?.isFile() || info.size > 200_000) {
          untracked.push({ path, preview: info ? '（文件过大，未读取）' : '（文件不存在）' })
          continue
        }
        const text = await readFileFs(join(repo.path, path), 'utf8').catch(() => '')
        const lines = text.replace(/\r\n?/g, '\n').split('\n')
        untracked.push({
          path,
          preview: lines.slice(0, 80).join('\n').slice(0, 6_000) + (lines.length > 80 ? '\n…（已截断）' : ''),
        })
        if (untracked.length >= 6) break
      }
    } else {
      const chunks = []
      for (const path of paths.slice(0, 8)) {
        try {
          const result = await svnDiff(repo.path, path)
          if (result?.diff) chunks.push(result.diff)
        } catch {
          // Unversioned or binary files have no readable diff; the prompt still
          // carries the file list and whatever the others produced.
        }
      }
      diff = chunks.join('\n')
      if (diff.length > 60_000) {
        diff = diff.slice(0, 60_000)
        truncated = true
      }
    }
    const suggestion = await suggestCommit({
      getLlm,
      getModel: getDefaultModel,
      diff,
      paths,
      history,
      untracked,
      truncated,
      sessionId: resolveAiSessionId(),
      signal,
    })
    return { repo: repo.path, kind: repo.kind, paths, truncated, ...suggestion }
  }

  /**
   * One shared commit message for a multi-repo batch commit. Each selected repo
   * contributes its selected paths and a bounded slice of its diff; the model
   * sees all of them at once so the message describes the whole batch.
   */
  async function aiBatchCommitMessage(input = {}, signal) {
    const jobs = (Array.isArray(input.jobs) ? input.jobs : [])
      .map(job => ({
        repo: typeof job?.repo === 'string' ? job.repo.trim() : '',
        paths: Array.isArray(job?.paths) ? job.paths : [],
      }))
      .filter(job => job.repo)
    if (jobs.length === 0) {
      throw new ScmError('先勾选要提交的文件，再让 AI 写提交说明。', 'NO_FILES', 400)
    }
    const MAX_REPOS = 12
    const PER_REPO_DIFF = 3_500
    const TOTAL_DIFF = 28_000
    let budget = TOTAL_DIFF
    let truncated = jobs.length > MAX_REPOS
    let fileCount = 0
    const repos = []
    for (const job of jobs.slice(0, MAX_REPOS)) {
      const repo = await resolveRepo(job.repo)
      const paths = [...new Set(job.paths.map(path => resolveRepoFile(repo.path, path).rel))]
      if (paths.length === 0) continue
      fileCount += paths.length
      let diff = ''
      let repoTruncated = false
      if (repo.kind === 'git') {
        const review = await gitReviewDiff(repo.path, paths, { maxChars: PER_REPO_DIFF })
        diff = review.diff || ''
        repoTruncated = Boolean(review.truncated)
        if (diff.length > PER_REPO_DIFF) {
          diff = diff.slice(0, PER_REPO_DIFF)
          repoTruncated = true
        }
      } else {
        const chunks = []
        for (const path of paths.slice(0, 4)) {
          try {
            const result = await svnDiff(repo.path, path)
            if (result?.diff) chunks.push(result.diff)
          } catch {
            // Unversioned / binary files have no readable diff; the path list
            // still reaches the prompt.
          }
        }
        diff = chunks.join('\n').slice(0, PER_REPO_DIFF)
        repoTruncated = diff.length >= PER_REPO_DIFF
      }
      if (diff.length > budget) {
        diff = diff.slice(0, Math.max(0, budget))
        truncated = true
      }
      budget -= diff.length
      const history = repo.kind === 'git' ? await gitRecentSubjects(repo.path, 4) : []
      repos.push({
        name: basename(repo.path),
        paths,
        history,
        diff,
        truncated: repoTruncated,
      })
    }
    if (repos.length === 0) {
      throw new ScmError('勾选的仓库里没有可提交的改动文件。', 'NO_FILES', 400)
    }
    const suggestion = await suggestBatchCommit({
      getLlm,
      getModel: getDefaultModel,
      repos,
      truncated,
      sessionId: resolveAiSessionId(),
      signal,
    })
    return { repoCount: repos.length, fileCount, truncated, ...suggestion }
  }

  async function aiResolve(input = {}, signal) {
    const repo = await resolveRepo(input.repo)
    const file = resolveRepoFile(repo.path, input.path)
    const conflict = await readConflict(input)
    if (conflict.binary || conflict.blocks.length === 0) {
      throw new ScmError(
        '这个文件没有可解析的文本冲突块。请使用“整文件采用当前/传入”，或手动处理。',
        'AI_NO_TEXT_BLOCKS',
        409,
      )
    }
    const suggestion = await resolveWithAi({
      getLlm,
      getModel: getDefaultModel,
      path: file.display,
      kind: repo.kind,
      content: conflict.content,
      blocks: conflict.blocks,
      base: conflict.sides.base,
      ours: conflict.sides.ours,
      theirs: conflict.sides.theirs,
      sessionId: resolveAiSessionId(),
      signal,
    })
    const diff = buildLineDiff(conflict.content, suggestion.content)
    return {
      repo: repo.path,
      kind: repo.kind,
      path: file.display,
      ...suggestion,
      // The preview shows the whole merged file; without a diff the user cannot
      // tell which lines the model actually decided. `conflict.content` still
      // carries the markers, so the removed rows include them - that is the
      // honest picture of what the merge replaced.
      diff,
      // Same rows, arranged the way the panel draws every other diff.
      side: toSideBySide(diff.rows),
    }
  }

  async function search(input = {}, signal) {
    const workspace = await resolveWorkspace(input.workspace)
    let repos
    if (input.repo) {
      const selected = await resolveRepo(input.repo)
      repos = [selected]
    } else {
      // Same reach as the panel: a raised scan level has to apply to the
      // "all repositories" search too, or the listed sibling repos would be
      // silently skipped.
      const discovered = await discoverRepositories(workspace, { ...settings, upDepth: scanDepth.get(workspace) || 0 })
      scanRoots.add(discovered.start)
      repos = discovered.repos
    }
    const result = await searchRepositories({
      repos,
      query: input.query,
      mode: input.mode === 'content' ? 'content' : 'name',
      limit: Number.isInteger(input.limit) ? Math.min(Math.max(input.limit, 10), 500) : 200,
      signal,
    })
    return { workspace, ...result }
  }

  async function readFile(input = {}) {
    const repo = await resolveRepo(input.repo)
    const file = resolveRepoFile(repo.path, input.path)
    const info = await lstat(file.absolute).catch(() => null)
    if (info?.isSymbolicLink()) {
      throw new ScmError('这个路径是符号链接，面板不会跟随它读取文件。', 'SYMLINK_REFUSED', 409)
    }
    if (!info?.isFile()) {
      throw new ScmError('文件不存在。', 'FILE_NOT_FOUND', 404)
    }
    const preview = await readTextFile(file.absolute)
    return {
      repo: repo.path,
      kind: repo.kind,
      path: file.display,
      name: basename(file.absolute),
      ...preview,
    }
  }

  /**
   * Save the preview back to disk.
   *
   * Only the lines arrive, never a raw blob: joining them here keeps the file's
   * own EOL and trailing-newline convention, so editing one line of a CRLF file
   * does not rewrite every line. Anything the viewer refused to show (binary,
   * oversized, truncated preview) is refused here too — writing a preview would
   * silently cut the file off.
   */
  async function saveFile(input = {}) {
    const repo = await resolveRepo(input.repo)
    const file = resolveRepoFile(repo.path, input.path)
    const lines = Array.isArray(input.lines) ? input.lines : null
    if (!lines || lines.some(line => typeof line !== 'string')) {
      throw new ScmError('要保存的内容无效。', 'INVALID_CONTENT', 400)
    }
    if (lines.some(line => /[\r\n]/.test(line))) {
      throw new ScmError('每一行不能自带换行符。', 'INVALID_CONTENT', 400)
    }
    const info = await lstat(file.absolute).catch(() => null)
    if (info?.isSymbolicLink()) {
      throw new ScmError('这个路径是符号链接，面板不会写入它。', 'SYMLINK_REFUSED', 409)
    }
    if (!info?.isFile()) {
      throw new ScmError('文件不存在，无法保存。', 'FILE_NOT_FOUND', 404)
    }
    const current = await readFileFs(file.absolute)
    if (current.includes(0)) {
      throw new ScmError('二进制文件不支持在面板里编辑。', 'BINARY_EDIT_REFUSED', 409)
    }
    const eol = input.eol === '\r\n' ? '\r\n' : '\n'
    const content = lines.join(eol) + (input.finalNewline === false ? '' : eol)
    if (Buffer.byteLength(content) > MAX_EDIT_BYTES) {
      throw new ScmError('内容超过 1.5MB，面板不保存这么大的文件。', 'FILE_TOO_LARGE', 413)
    }
    await writeFile(file.absolute, content, 'utf8')
    invalidate()
    return {
      repo: repo.path,
      kind: repo.kind,
      path: file.display,
      bytes: Buffer.byteLength(content),
      lineCount: lines.length,
      eol,
      finalNewline: input.finalNewline !== false,
    }
  }

  /**
   * Flat file list for the repository tree. Cheap on purpose: `git ls-files`
   * once, no per-file stat.
   */
  async function listFiles(input = {}) {
    const repo = await resolveRepo(input.repo)
    return {
      repo: repo.path,
      kind: repo.kind,
      ...await listRepoFiles(repo),
    }
  }

  function packStamp(date) {
    const pad = value => String(value).padStart(2, '0')
    return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`
  }

  async function nextPackDirectory(baseDirectory, date) {
    const stamp = packStamp(date)
    for (let index = 1; index <= 50; index += 1) {
      const name = index === 1 ? `前端_${stamp}` : `前端_${stamp}-${index}`
      const directory = join(baseDirectory, name)
      try {
        await mkdir(directory)
        return { directory, name }
      } catch (error) {
        if (error?.code === 'EEXIST') continue
        // BASE_DIR_MISSING happens before mkdir creates parents; handled below.
        if (error?.code === 'ENOENT') {
          await mkdir(baseDirectory, { recursive: true })
          break
        }
        throw new ScmError(`无法创建前端打包目录：${error.message}`, 'PACK_FILES_MKDIR_FAILED', 500)
      }
    }
    await mkdir(baseDirectory, { recursive: true })
    for (let index = 1; index <= 50; index += 1) {
      const name = index === 1 ? `前端_${stamp}` : `前端_${stamp}-${index}`
      const directory = join(baseDirectory, name)
      try {
        await mkdir(directory)
        return { directory, name }
      } catch (error) {
        if (error?.code === 'EEXIST') continue
        throw new ScmError(`无法创建前端打包目录：${error.message}`, 'PACK_FILES_MKDIR_FAILED', 500)
      }
    }
    throw new ScmError('同名的前端打包目录太多，请稍后重试。', 'PACK_FILES_DIR_BUSY', 409)
  }

  /**
   * Copy the checked files whose modification time is inside `[since, until]`
   * (either bound may be omitted for "全部打包") into `Desktop/前端_<stamp>/`,
   * keeping each file's repository-relative path.
   */
  async function packFiles(input = {}) {
    const repo = await resolveRepo(input.repo)
    const raw = Array.isArray(input.paths) ? input.paths : []
    const paths = [...new Set(raw
      .filter(item => typeof item === 'string')
      .map(item => item.trim())
      .filter(Boolean))]
    if (paths.length === 0) {
      throw new ScmError('请先勾选要打包的文件。', 'PACK_FILES_EMPTY', 400)
    }
    if (paths.length > 20_000) {
      throw new ScmError('一次最多打包 20000 个文件，请缩小勾选范围。', 'PACK_FILES_TOO_MANY', 400)
    }
    const parseBound = (value, label) => {
      if (value === undefined || value === null || value === '') return null
      const number = Number(value)
      if (!Number.isFinite(number) || number < 0) {
        throw new ScmError(`${label}无效。`, 'PACK_FILES_BAD_RANGE', 400)
      }
      return number
    }
    const since = parseBound(input.since, '开始时间')
    const until = parseBound(input.until, '结束时间')
    if (since !== null && until !== null && since > until) {
      throw new ScmError('开始时间不能晚于结束时间。', 'PACK_FILES_BAD_RANGE', 400)
    }
    const baseDirectory = input.directory
      ? (isAbsolute(String(input.directory)) ? String(input.directory) : join(homedir(), String(input.directory)))
      : join(homedir(), 'Desktop')
    const now = Date.now()
    const { directory, name } = await nextPackDirectory(baseDirectory, new Date(now))
    const missing = []
    let copied = 0
    let filteredOut = 0
    let bytes = 0

    await mapLimit(paths, 16, async item => {
      let file
      try {
        file = resolveRepoFile(repo.path, item)
      } catch {
        missing.push(item)
        return
      }
      const info = await stat(file.absolute).catch(() => null)
      if (!info || !info.isFile()) {
        missing.push(item)
        return
      }
      // Range is about modification time, not the copy/commit time. A file
      // whose mtime is unknown only passes an unrestricted (全部) package.
      if (since !== null || until !== null) {
        const mtime = Number(info.mtimeMs) || 0
        if (!mtime || (since !== null && mtime < since) || (until !== null && mtime > until)) {
          filteredOut += 1
          return
        }
      }
      const destination = join(directory, file.rel)
      try {
        await mkdir(dirname(destination), { recursive: true })
        await copyFile(file.absolute, destination)
        await utimes(destination, info.atime, info.mtime)
      } catch {
        missing.push(item)
        return
      }
      copied += 1
      bytes += info.size
    })

    if (copied === 0) {
      // Leave no empty folder behind when nothing matched.
      await rm(directory, { recursive: true, force: true }).catch(() => {})
      if (filteredOut > 0) {
        throw new ScmError(
          missing.length === 0
            ? '勾选的文件修改时间都不在所选时间段内，换个范围再试。'
            : `所选时间段内没有可打包的文件（另有 ${missing.length} 个文件不存在）。`,
          'PACK_FILES_OUT_OF_RANGE',
          409,
        )
      }
      throw new ScmError(
        `勾选的文件都不存在或无法复制：${missing.slice(0, 3).join('、')}`,
        'PACK_FILES_NONE',
        409,
      )
    }
    return {
      repo: repo.path,
      directory,
      name,
      base: baseDirectory,
      count: copied,
      bytes,
      since,
      until,
      filteredOut,
      missing: missing.slice(0, 50),
      missingCount: missing.length,
    }
  }

  /**
   * Extra Maven local repositories to try when the configured one misses a
   * class (commonly an unconfigured workspace whose project settings.xml
   * points at another repository than ~/.m2/repository).
   */
  async function collectExtraLocalRoots(repoPath, effective, workspace) {
    const roots = []
    const add = value => {
      const text = String(value || '').trim()
      if (text && !roots.includes(text)) roots.push(text)
    }
    const dirs = new Set()
    let dir = repoPath
    for (let depth = 0; depth < 8 && dir; depth += 1) {
      const parent = dirname(dir)
      if (dirs.has(dir)) break
      dirs.add(dir)
      for (const candidate of [
        join(dir, 'settings.xml'),
        join(dir, '.mvn', 'settings.xml'),
        join(dir, 'mall-git-tool', 'settings.xml'),
        join(dir, '4.0', 'mall-git-tool', 'settings.xml'),
      ]) {
        add(await localRepositoryFromSettings(candidate))
      }
      if (parent === dir) break
      dir = parent
    }
    if (effective?.mavenSettings) add(await localRepositoryFromSettings(effective.mavenSettings))
    try {
      const view = await configStore.view(workspace || '')
      if (effective?.localRepository) add(effective.localRepository)
      for (const config of Object.values(view?.workspaces || {})) {
        if (config.mavenSettings) add(await localRepositoryFromSettings(config.mavenSettings))
        if (config.localRepository) add(config.localRepository)
      }
    } catch {
      // Config lookup is only an optimisation; explicit roots still apply.
    }
    return roots
  }

  /**
   * Local repository roots that may hold the third-party jars a workspace
   * needs. Combines Maven settings found from the workspace/repos upward with
   * every workspace's configured localRepository and ~/.m2/repository.
   */
  async function collectThirdPartyRoots(workspace, repoPaths, effective) {
    const extras = []
    const add = value => {
      const text = String(value || '').trim()
      if (text && !extras.includes(text)) extras.push(text)
    }
    const dirs = new Set()
    const scanUp = async start => {
      let dir = start
      for (let depth = 0; depth < 8 && dir; depth += 1) {
        if (dirs.has(dir)) break
        dirs.add(dir)
        for (const candidate of [
          join(dir, 'settings.xml'),
          join(dir, '.mvn', 'settings.xml'),
          join(dir, 'mall-git-tool', 'settings.xml'),
          join(dir, '4.0', 'mall-git-tool', 'settings.xml'),
        ]) {
          add(await localRepositoryFromSettings(candidate))
        }
        const parent = dirname(dir)
        if (parent === dir) break
        dir = parent
      }
    }
    await scanUp(workspace)
    for (const repoPath of (repoPaths || []).slice(0, 80)) await scanUp(repoPath)
    if (effective?.mavenSettings) add(await localRepositoryFromSettings(effective.mavenSettings))
    if (effective?.localRepository) add(effective.localRepository)
    try {
      const view = await configStore.view(workspace || '')
      for (const config of Object.values(view?.workspaces || {})) {
        if (config.mavenSettings) add(await localRepositoryFromSettings(config.mavenSettings))
        if (config.localRepository) add(config.localRepository)
      }
    } catch {
      // Config lookup is optional; explicit settings roots still apply.
    }
    return resolveLocalRoots(effective?.localRepository || '', extras)
  }

  /** settings.xml files reachable from the workspace/repos/config, for remote repositories. */
  async function collectThirdPartySettings(workspace, repoPaths, effective) {
    const files = []
    const add = value => {
      const text = String(value || '').trim()
      if (text && !files.includes(text)) files.push(text)
    }
    const dirs = new Set()
    const scanUp = start => {
      let dir = start
      for (let depth = 0; depth < 8 && dir; depth += 1) {
        if (dirs.has(dir)) break
        dirs.add(dir)
        for (const candidate of [
          join(dir, 'settings.xml'),
          join(dir, '.mvn', 'settings.xml'),
          join(dir, 'mall-git-tool', 'settings.xml'),
          join(dir, '4.0', 'mall-git-tool', 'settings.xml'),
        ]) add(candidate)
        const parent = dirname(dir)
        if (parent === dir) break
        dir = parent
      }
    }
    scanUp(workspace)
    for (const repoPath of (repoPaths || []).slice(0, 80)) scanUp(repoPath)
    add(effective?.mavenSettings)
    add(join(homedir(), '.m2', 'settings.xml'))
    try {
      const view = await configStore.view(workspace || '')
      for (const config of Object.values(view?.workspaces || {})) add(config.mavenSettings)
    } catch {
      // Config lookup is optional; detected settings files still apply.
    }
    return files
  }

  async function thirdPartyRemoteRepositories(context) {
    const settingsFiles = await collectThirdPartySettings(context.workspace, context.repoPaths, context.effective)
    const { poms } = await collectPoms(context.workspace)
    return resolveRemoteRepositories({
      settingsFiles,
      pomFiles: poms.map(item => item.file),
    })
  }

  async function thirdPartyContext(input = {}) {
    const workspace = await resolveWorkspace(input.workspace)
    const effective = await configStore.effective(workspace)
    const discovered = await discoverRepositories(workspace, { ...effective, upDepth: normalizeUpDepth(input.upDepth) })
    const repoPaths = discovered.repos.map(item => item.path)
    const roots = await collectThirdPartyRoots(workspace, repoPaths, effective)
    return { workspace, effective, repos: discovered.repos, repoPaths, roots }
  }

  async function thirdPartyJars(input = {}) {
    const context = await thirdPartyContext(input)
    return scanThirdPartyJars({
      workspace: context.workspace,
      repos: context.repos,
      roots: context.roots,
    })
  }

  async function packThirdParty(input = {}) {
    const context = await thirdPartyContext(input)
    return packThirdPartyJars({
      items: input.items,
      roots: context.roots,
      directory: input.directory,
    })
  }

  async function thirdPartyVersions(input = {}) {
    const context = await thirdPartyContext(input)
    const repositories = await thirdPartyRemoteRepositories(context)
    return fetchRemoteVersions({
      groupId: input.groupId,
      artifactId: input.artifactId,
      series: input.series,
      repositories,
    })
  }

  async function thirdPartySearch(input = {}) {
    const context = await thirdPartyContext(input)
    const repositories = await thirdPartyRemoteRepositories(context)
    const localTask = searchLocalRepositoryArtifacts({
      query: input.query,
      roots: context.roots,
    }).catch(() => ({ query: '', coordinate: '', total: 0, matches: [], truncated: false, repositories: [] }))
    if (repositories.length === 0) {
      const local = await localTask
      return {
        query: String(input.query || '').trim(),
        coordinate: '',
        total: 0,
        matches: [],
        truncated: false,
        repositories: [],
        warnings: ['没有找到可用的远程 Maven 仓库（请在 settings.xml 或 pom.xml 里配置 repositories）。'],
        localMatches: local.matches,
        localTotal: local.total,
        localTruncated: local.truncated,
        localRepositories: local.repositories,
      }
    }
    const [remote, local] = await Promise.all([
      searchRemoteThirdPartyDependencies({
        query: input.query,
        repositories,
        roots: context.roots,
      }),
      localTask,
    ])
    return {
      ...remote,
      localMatches: local.matches,
      localTotal: local.total,
      localTruncated: local.truncated,
      localRepositories: local.repositories,
    }
  }

  async function pullThirdParty(input = {}) {
    const context = await thirdPartyContext(input)
    const repositories = await thirdPartyRemoteRepositories(context)
    return pullLatestThirdPartyJar({
      groupId: input.groupId,
      artifactId: input.artifactId,
      version: input.version,
      series: input.series,
      global: input.global === true,
      preferLatest: input.preferLatest !== false,
      fileName: input.fileName,
      roots: context.roots,
      repositories,
    })
  }

  async function thirdPartyRequirements(input = {}) {
    const requirements = await saveThirdPartyRequirement({
      groupId: input.groupId,
      artifactId: input.artifactId,
      minVersion: input.minVersion,
      minBuiltAt: input.minBuiltAt,
      note: input.note,
      remove: input.remove === true,
    })
    return { requirements }
  }

  // ---- page simulator ("页面模拟" tab) ---------------------------------------
  // One local mock server per plugin process; it survives renderer reloads
  // (so a window refresh keeps the preview alive) and is stopped explicitly.
  let pageSimRuntime = null

  async function pageSimStatus() {
    const config = await readPageSimConfig()
    let pages = []
    let pagesError = ''
    if (config.pagesDir) {
      try {
        pages = (await listMockPages(config.pagesDir)).pages
      } catch (error) {
        pagesError = error?.message || '页面目录无法读取。'
      }
    }
    const state = pageSimRuntime ? pageSimRuntime.status() : null
    return {
      config,
      running: Boolean(state?.running),
      state: state || { running: false, pages: [], logs: [] },
      pages: state?.running ? state.pages : pages,
      pagesError,
    }
  }

  async function savePageSim(input = {}) {
    const config = await savePageSimConfig(input.config || input)
    return { config }
  }

  async function startPageSim(input = {}) {
    const config = input.config
      ? await savePageSimConfig(input.config)
      : await readPageSimConfig()
    validatePageSimConfig(config)
    if (pageSimRuntime) {
      await pageSimRuntime.stop()
      pageSimRuntime = null
    }
    const runtime = createPageSimServer(config)
    try {
      await runtime.start()
    } catch (error) {
      await runtime.stop().catch(() => {})
      throw error
    }
    pageSimRuntime = runtime
    return pageSimStatus()
  }

  async function stopPageSim() {
    if (pageSimRuntime) {
      await pageSimRuntime.stop()
      pageSimRuntime = null
    }
    return pageSimStatus()
  }

  async function scanPageSimPages(input = {}) {
    const pagesDir = String(input.pagesDir || '').trim() || (await readPageSimConfig()).pagesDir
    return listMockPages(pagesDir)
  }

  async function searchPageSim(input = {}) {
    const existing = await readPageSimConfig()
    let workspace = ''
    if (input.workspace) {
      try {
        workspace = await resolveWorkspace(input.workspace)
      } catch {
        workspace = String(input.workspace)
      }
    }
    const result = await searchPageSimPages({
      workspace,
      pagesDir: input.pagesDir,
      extraDir: existing.pagesDir,
      query: input.query,
      limit: input.limit,
      includeWorkspace: input.includeWorkspace === true,
      existing,
    })
    // Workspace-level detection: routes come from the project's own
    // epointframe.properties (prefix order) and every module's
    // META-INF/resources folder, so the UI can show what will be used.
    let routes = null
    if (workspace) {
      try {
        const found = await findWorkspaceRoutes({ workspace })
        routes = {
          routePrefixes: found.routePrefixes,
          routeSource: found.routeSource,
          resourcesCount: found.resourcesDirs.length,
          resourcesDirs: found.resourcesDirs,
        }
      } catch { /* detection is best-effort */ }
    }
    return {
      ...result,
      routes,
      existing: {
        pagesDir: existing.pagesDir,
        basePath: existing.basePath,
        upstream: existing.upstream,
      },
      running: Boolean(pageSimRuntime?.status().running),
    }
  }

  /**
   * Foolproof flow: search result -> one click. Derives pagesDir / URL prefix
   * / mock rules from the HTML path (reusing the saved mock when applicable),
   * saves the config and starts the server, stepping to the next port when the
   * preferred one is taken.
   */
  async function startPageSimPlan(plan) {
    if (pageSimRuntime) {
      await pageSimRuntime.stop()
      pageSimRuntime = null
    }
    const basePort = plan.config.port
    let lastError = null
    for (let offset = 0; offset <= 12; offset += 1) {
      const port = basePort === 0 ? 0 : basePort + offset
      const config = await savePageSimConfig({ ...plan.config, port })
      const runtime = createPageSimServer(config)
      try {
        await runtime.start()
        pageSimRuntime = runtime
        const status = await pageSimStatus()
        const encodedFile = plan.page.file.split('/').map(encodeURIComponent).join('/')
        const pageUrl = `${status.state.origin}${config.basePath}/${encodedFile}`
        return { ...status, selected: plan.page, reusedMock: plan.reusedMock, pageUrl }
      } catch (error) {
        await runtime.stop().catch(() => {})
        if (error?.code === 'PAGESIM_PORT_IN_USE' && basePort !== 0 && offset < 12) {
          lastError = error
          continue
        }
        throw error
      }
    }
    throw lastError || new ScmError('模拟服务启动失败：没有可用端口。', 'PAGESIM_START_FAILED', 409)
  }

  async function quickStartPageSim(input = {}) {
    const existing = await readPageSimConfig()
    const plan = await buildAutoPageConfig({ absPath: input.absPath, existing, workspace: input.workspace || '' })
    return startPageSimPlan(plan)
  }

  /**
   * AI mock data: derive the page config exactly like quick-start, ask the
   * current DSH model for rows matching the page's datagrid columns, replace
   * dataset contents (actions untouched), save and start the preview.
   */
  async function aiPageSimMock(input = {}, signal) {
    const existing = await readPageSimConfig()
    const plan = await buildAutoPageConfig({ absPath: input.absPath, existing, workspace: input.workspace || '' })
    const generated = await generatePageSimMock({
      getLlm,
      getModel: getDefaultModel,
      config: plan.config,
      absPath: input.absPath,
      sessionId: resolveAiSessionId(),
      signal,
    })
    if (generated.rowCount === 0) {
      throw new ScmError('AI 没有生成模拟数据，请重试。', 'PAGESIM_AI_EMPTY', 502)
    }
    const nextPlan = {
      ...plan,
      config: { ...plan.config, mock: generated.mock },
      reusedMock: false,
    }
    const started = await startPageSimPlan(nextPlan)
    return {
      ...started,
      ai: {
        rowCount: generated.rowCount,
        generated: generated.generated,
        columns: generated.columns,
        warnings: generated.warnings,
        truncated: generated.truncated,
        provider: generated.provider,
        model: generated.model,
        label: generated.label,
      },
    }
  }

  async function openPageSim(input = {}) {
    if (!pageSimRuntime || !pageSimRuntime.status().running) {
      throw new ScmError('模拟服务还没有启动。', 'PAGESIM_NOT_RUNNING', 409)
    }
    return openPageSimUrl(input.url, pageSimRuntime.status().origin)
  }

  async function findDefinition(input = {}) {
    const repo = await resolveRepo(input.repo)
    const line = Number(input.line)
    if (!Number.isInteger(line) || line < 1 || line > 2_000_000) {
      throw new ScmError('行号无效。', 'INVALID_LINE', 400)
    }
    // Clicking a symbol inside a decompiled jar source passes a virtual path:
    // there is no file on disk to resolve, but the workspace search and jar
    // fallback must still work with the repo as context.
    const virtualPath = typeof input.virtualPath === 'string' ? input.virtualPath.trim().slice(0, 500) : ''
    const file = virtualPath ? { display: virtualPath, absolute: '' } : resolveRepoFile(repo.path, input.path)
    const workspaces = await listWorkspaces()
    // Definition lookup wants every repo reachable from the same root, so use
    // the deepest root that contains this repo (a raised scan level makes the
    // repo's own workspace invisible).
    const start = [...workspaces.map(workspace => workspace.path), ...scanRoots]
      .filter(root => isInside(root, repo.path))
      .sort((left, right) => right.length - left.length)[0]
    if (!start) {
      throw new ScmError('仓库不在已扫描到的目录内。', 'REPO_FORBIDDEN', 403)
    }
    const discovered = await discoverRepositories(start, settings)
    const result = await findDefinitions({
      repos: discovered.repos,
      currentRepo: repo.path,
      currentPath: file.display,
      line,
      word: input.word,
    })
    if ((result.definitions || []).length > 0) {
      return {
        repo: repo.path,
        path: file.display,
        line,
        ...result,
      }
    }
    // No declaration in workspace sources: the symbol may live in a dependency
    // jar. Resolve it there and decompile the class so the viewer can show the
    // real source (and jump to the method line).
    let fileText = ''
    if (file.absolute) {
      const preview = await readTextFile(file.absolute).catch(() => null)
      if (preview && !preview.binary && !preview.tooLarge) fileText = (preview.lines || []).join('\n')
    }
    const workspace = await workspaceForRepo(repo.path)
    const effective = await configStore.effective(workspace || start || '')
    const jarPath = typeof input.jar === 'string' ? input.jar.trim() : ''
    const jarEntry = typeof input.jarEntry === 'string' ? input.jarEntry.trim().slice(0, 500) : ''
    if (!fileText && jarPath && jarEntry) {
      // Ctrl+clicking inside a decompiled class: read its source back so the
      // receiver-type inference can resolve `this.foo()` / `foo()` calls there.
      const source = await readJarSourceView({ jar: jarPath, entry: jarEntry }).catch(() => null)
      if (source?.text) fileText = source.text
    }
    const extraRoots = await collectExtraLocalRoots(repo.path, effective, workspace).catch(() => [])
    const jarResult = await findJarDefinitions({
      word: input.word,
      repoPath: repo.path,
      currentPath: file.display,
      line,
      fileText,
      lineText: typeof input.lineText === 'string' ? input.lineText : '',
      localRepository: effective.localRepository,
      extraRoots,
      jarEntry,
    }).catch(error => ({ definitions: [], warning: error?.message || '第三方 jar 查找失败。' }))
    return {
      repo: repo.path,
      path: file.display,
      line,
      ...result,
      definitions: jarResult.definitions || [],
      scope: (jarResult.definitions || []).length > 0 ? 'jar' : result.scope,
      warnings: [...new Set([...(result.warnings || []), ...(jarResult.warning ? [jarResult.warning] : [])])],
      jarWarning: jarResult.warning || '',
    }
  }

  async function readJarSourceView(input = {}) {
    return readJarSource({
      jar: input.jar,
      entry: input.entry,
    })
  }

  async function ignore(input = {}) {
    const repo = await resolveRepo(input.repo)
    const scope = ['file', 'dir', 'ext'].includes(input.scope) ? input.scope : 'file'
    const extensions = normalizeExtensions(input.extensions)
    const presets = Array.isArray(input.presets)
      ? [...new Set(input.presets.map(id => String(id || '').trim()).filter(Boolean))]
      : []
    const paths = [...new Set((Array.isArray(input.paths) ? input.paths : []).map(path => {
      return resolveRepoFile(repo.path, path).rel
    }))]
    if (scope === 'ext' && extensions.length === 0 && presets.length === 0) {
      throw new ScmError('请选择要忽略的文件后缀。', 'NO_EXTENSIONS', 400)
    }
    if (scope !== 'ext' && paths.length === 0 && presets.length === 0) {
      throw new ScmError('请选择要忽略的文件。', 'NO_FILES')
    }
    if (paths.includes('.gitignore')) {
      throw new ScmError('不能忽略 .gitignore 本身。', 'IGNORE_GITIGNORE', 400)
    }
    // A directory scope over a loose selection writes the *directories* of the
    // selected files, which is what makes "tick a folder's files, ignore the
    // folder" possible. Root-level files have no directory to ignore.
    const patterns = scope === 'ext'
      ? gitExtPatterns(extensions)
      : scope === 'dir'
        ? gitDirPatterns(paths)
        : paths.map(path => `/${path}`)
    if (scope === 'dir' && patterns.length === 0 && presets.length === 0) {
      throw new ScmError('选中的都是顶层文件，没有可忽略的目录。', 'IGNORE_ROOT_DIR', 400)
    }
    const before = await readRepoStatus(repo)
    const byPath = new Map((before.files || []).map(file => [file.path, file]))
    const conflicted = paths.filter(path => byPath.get(path)?.conflicted)
    if (conflicted.length > 0) {
      throw new ScmError('冲突文件不能直接忽略，请先解决冲突。', 'IGNORE_CONFLICTED', 409)
    }

    const tracked = []
    for (const path of paths) {
      const file = byPath.get(path)
      if (file && !file.untracked) {
        tracked.push(path)
      } else if (!file && repo.kind === 'git' && await isGitTracked(repo.path, path)) {
        tracked.push(path)
      }
    }

    const result = repo.kind === 'git'
      ? await applyGitIgnore({
        repo: repo.path,
        paths,
        scope,
        extensions,
        patterns,
        presets,
        untrack: input.untrack === true,
        trackedPaths: tracked,
      })
      : await applySvnIgnore({
        repo: repo.path,
        paths,
        scope,
        extensions,
        presets,
        untrack: input.untrack === true,
        trackedPaths: tracked,
      })
    invalidate()
    return {
      repo: repo.path,
      paths,
      scope,
      extensions,
      presets,
      patterns,
      tracked,
      ...result,
      status: await readRepoStatus(repo),
    }
  }

  // An ignore rule can never hide a path Git already tracks: the file has to go
  // back to its `HEAD` state first. This is what the ignore dialog runs for
  // tracked files, and it is also the only way to drop a pending deletion that
  // "stop tracking" left behind in the index.
  async function restore(input = {}) {
    const repo = await resolveRepo(input.repo)
    const paths = [...new Set((Array.isArray(input.paths) ? input.paths : []).map(path => {
      return resolveRepoFile(repo.path, path).rel
    }))]
    if (paths.length === 0) throw new ScmError('请选择要撤销改动的文件。', 'NO_FILES')
    const before = await readRepoStatus(repo)
    const byPath = new Map((before.files || []).map(file => [file.path, file]))
    const conflicted = paths.filter(path => byPath.get(path)?.conflicted)
    if (conflicted.length > 0) {
      throw new ScmError(
        `冲突文件请先解决冲突再撤销：${conflicted.slice(0, 3).join('、')}`,
        'RESTORE_CONFLICTED',
        409,
      )
    }
    const source = input.source === 'upstream' ? 'upstream' : 'head'
    const result = repo.kind === 'git' && source === 'upstream'
      ? await gitRestoreTo(repo.path, paths, { source })
      : repo.kind === 'git'
        ? await gitRestore(repo.path, paths)
        : { reverted: paths, restored: paths, unstaged: [], headless: false, ...await svnRevert(repo.path, paths) }
    invalidate()
    return {
      repo: repo.path,
      kind: repo.kind,
      source,
      paths,
      restored: result.restored || paths,
      removed: result.removed || [],
      rev: result.rev || null,
      label: result.label || '',
      unstaged: result.unstaged || [],
      status: await readRepoStatus(repo),
    }
  }

  async function history(input = {}) {
    const repo = await resolveRepo(input.repo)
    const result = repo.kind === 'git'
      ? await gitHistory(repo.path, {
        limit: input.limit,
        skip: input.skip,
        branch: input.branch,
        query: input.query,
      })
      : await svnHistory(repo.path, { limit: input.limit })
    return { repo: repo.path, kind: repo.kind, ...result }
  }

  async function commitDetail(input = {}) {
    const repo = await resolveRepo(input.repo)
    const detail = repo.kind === 'git'
      ? await gitCommitDetail(repo.path, input.hash)
      : await svnCommitDetail(repo.path, input.revision || input.hash)
    return { repo: repo.path, kind: repo.kind, ...detail, patch: parsePatch(detail.diff || '') }
  }

  async function commitFiles(input = {}) {
    const repo = await resolveRepo(input.repo)
    if (repo.kind !== 'git') {
      throw new ScmError('提交文件清单只适用于 Git 仓库。', 'FILES_UNSUPPORTED', 400)
    }
    return { repo: repo.path, kind: 'git', ...await gitCommitFiles(repo.path, input.hash) }
  }

  async function pendingCommits(input = {}) {
    const repo = await resolveRepo(input.repo)
    if (repo.kind !== 'git') {
      return { repo: repo.path, kind: 'svn', branch: '', upstream: '', firstPush: false, total: 0, commits: [] }
    }
    return { repo: repo.path, kind: 'git', ...await gitPendingCommits(repo.path, { limit: input.limit }) }
  }

  async function compareBranch(input = {}) {
    const repo = await resolveRepo(input.repo)
    if (repo.kind !== 'git') {
      throw new ScmError('分支对比只适用于 Git 仓库。', 'COMPARE_UNSUPPORTED', 400)
    }
    const compare = await gitBranchCompare(repo.path, input.branch, { since: input.since })
    await migrateLegacySkips()
    const skipped = await configStore.skipsFor(repo.path).catch(() => new Set())
    return {
      repo: repo.path,
      kind: 'git',
      ...compare,
      commits: (compare.commits || []).map(commit => ({
        ...commit,
        skipped: skipped.has(commit.hash),
      })),
    }
  }

  async function toggleSkip(input = {}) {
    const repo = await resolveRepo(input.repo)
    const hash = String(input.hash || '').trim().toLowerCase()
    if (!/^[0-9a-f]{7,40}$/.test(hash)) {
      throw new ScmError('提交哈希无效。', 'INVALID_HASH')
    }
    await migrateLegacySkips()
    const skipped = await configStore.toggleSkip(
      repo.path,
      hash,
      typeof input.skipped === 'boolean' ? input.skipped : undefined,
    )
    const sync = await notePreferenceChange()
    return { repo: repo.path, hash, skipped, sync }
  }

  async function cherryPick(input = {}) {
    const repo = await resolveRepo(input.repo)
    if (repo.kind !== 'git') {
      throw new ScmError('提交优选只适用于 Git 仓库。', 'CHERRY_PICK_UNSUPPORTED', 400)
    }
    const result = await gitCherryPick(repo.path, input.commits)
    invalidate()
    return { repo: repo.path, kind: 'git', ...result, status: await readRepoStatus(repo) }
  }

  async function detectMaven(input = {}) {
    const workspace = await resolveWorkspace(input.workspace)
    const result = await detectMavenSettings(workspace)
    const candidates = [...result.candidates]
    for (const name of ['mvnw.cmd', 'mvnw']) {
      const file = join(workspace, name)
      const info = await stat(file).catch(() => null)
      if (info?.isFile()) {
        candidates.push({
          path: file,
          relativePath: name,
          mavenCommand: file,
          localRepository: '',
          remoteRepository: '',
          repositoryId: '',
          mirrorAll: false,
          kind: 'maven-wrapper',
          score: 80,
        })
      }
    }
    candidates.sort((left, right) => right.score - left.score)
    return { workspace, ...result, candidates: candidates.slice(0, 20) }
  }

  async function workspaceForRepo(repoPath) {
    const workspaces = await listWorkspaces()
    const workspace = workspaces.find(item => isInside(item.path, repoPath))
    if (workspace) return workspace.path
    // A repo surfaced by a raised scan level has no workspace of its own. Its
    // Maven settings still have to live somewhere, so fall back to the first
    // registered workspace instead of refusing the build.
    const fallback = workspaces[0]?.path
    if (!fallback) {
      throw new ScmError('仓库不在已登记的工作区内。', 'REPO_FORBIDDEN', 403)
    }
    return fallback
  }

  function preferenceSyncInfo(storage) {
    return {
      mode: storage?.mode || 'local',
      delayMs: preferenceSyncDelayMs,
      pending: Boolean(preferenceSyncTimer),
      dueAt: preferenceSyncTimer ? new Date(preferenceSyncDueAt).toISOString() : '',
    }
  }

  function cancelPreferenceSync() {
    if (preferenceSyncTimer) clearTimeout(preferenceSyncTimer)
    preferenceSyncTimer = null
    preferenceSyncDueAt = 0
  }

  function enqueuePreferenceSync(task) {
    const run = preferenceSyncChain.then(task, task)
    preferenceSyncChain = run.then(() => undefined, () => undefined)
    return run
  }

  async function runPreferenceSync() {
    return enqueuePreferenceSync(async () => {
      const storage = await configStore.readStorage()
      if (storage.mode !== 'git') {
        return { ok: true, changed: false, pushed: false, commit: '', branch: '', message: '本地配置不启用 Git 同步' }
      }
      let sync
      try {
        sync = await syncRepo(storage, storage.git.message)
      } catch (error) {
        sync = {
          ok: false,
          changed: false,
          pushed: false,
          commit: '',
          branch: storage.git.branch,
          message: error?.message || '同步失败',
        }
      }
      const record = {
        at: new Date().toISOString(),
        ok: sync.ok === true,
        changed: sync.changed === true,
        pushed: sync.pushed === true,
        commit: sync.commit || '',
        branch: sync.branch || '',
        message: sync.message || '',
      }
      await configStore.updateSyncResult(storage, record)
      return sync
    })
  }

  function schedulePreferenceSync() {
    if (preferenceSyncTimer) clearTimeout(preferenceSyncTimer)
    preferenceSyncDueAt = Date.now() + preferenceSyncDelayMs
    preferenceSyncTimer = setTimeout(() => {
      preferenceSyncTimer = null
      preferenceSyncDueAt = 0
      void runPreferenceSync().catch(() => {})
    }, preferenceSyncDelayMs)
    preferenceSyncTimer.unref?.()
  }

  async function notePreferenceChange() {
    const storage = await configStore.readStorage()
    if (storage.mode === 'git') schedulePreferenceSync()
    return preferenceSyncInfo(storage)
  }

  async function migrateLegacySkips() {
    if (!legacySkipsMigrated) {
      legacySkipsMigrated = (async () => {
        const legacy = await skipStore.readAll().catch(() => ({}))
        if (!legacy || Object.keys(legacy).length === 0) return
        const changed = await configStore.importSkips(legacy)
        if (!changed) return
        // Keep a future restart from re-importing marks the user later removed.
        await rename(skipStore.filePath, `${skipStore.filePath}.migrated`).catch(() => {})
        const storage = await configStore.readStorage().catch(() => null)
        if (storage?.mode === 'git') schedulePreferenceSync()
      })().catch(() => {})
    }
    return legacySkipsMigrated
  }

  async function config(input = {}) {
    const workspace = input.workspace
      ? await resolveWorkspace(input.workspace)
      : (await listWorkspaces())[0]?.path || ''
    const storage = await configStore.readStorage()
    const view = await configStore.view(workspace, storage)
    return { ...view, preferenceSync: preferenceSyncInfo(storage) }
  }

  async function hiddenRepos() {
    const storage = await configStore.readStorage()
    return { repos: await configStore.hiddenRepos(storage), sync: preferenceSyncInfo(storage) }
  }

  async function setRepoHidden(input = {}) {
    const repo = await resolveRepo(input.repo)
    const hidden = typeof input.hidden === 'boolean' ? input.hidden : undefined
    const result = await configStore.setHiddenRepo(repo.path, hidden)
    const sync = await notePreferenceChange()
    return { repo: repo.path, hidden: result.hidden, repos: result.hiddenRepos, sync }
  }

  async function saveConfig(input = {}) {
    const previous = await configStore.readStorage()
    // A pending 30s preference sync belongs to the storage currently in use;
    // flush it before the save may switch the active storage file/repository.
    if (preferenceSyncTimer) {
      cancelPreferenceSync()
      await runPreferenceSync().catch(() => {})
    }
    let storage = previous
    if (input.storage && typeof input.storage === 'object') {
      const incoming = input.storage
      const incomingGit = incoming.git && typeof incoming.git === 'object' ? incoming.git : {}
      storage = normalizeStorageSettings({
        mode: STORAGE_MODES.includes(incoming.mode) ? incoming.mode : storage.mode,
        git: { ...storage.git, ...incomingGit },
        lastSync: storage.lastSync,
      })
      // Switching into git mode creates/clones the repo before the config is
      // written; a remote/dir mistake leaves the existing local config alone.
      if (storage.mode === 'git') await ensureRepo(storage)
      storage = await configStore.writeStorage(storage)
    } else if (storage.mode === 'git') {
      await ensureRepo(storage)
    }
    const configPath = resolveConfigPath(storage, configStore.filePath)
    const switchingIntoGit = storage.mode === 'git'
      && (previous.mode !== 'git'
        || resolveConfigPath(previous, configStore.filePath) !== configPath)
    if (switchingIntoGit && await stat(configPath).then(info => info.isFile()).catch(() => false)) {
      // Another machine already shared a config in this repo: adopt it instead
      // of overwriting the shared file with this machine's local (often default)
      // settings. The UI reloads the returned config right away.
      let sync = {
        ok: true,
        changed: false,
        pushed: false,
        commit: '',
        branch: storage.git.branch,
        message: '已使用仓库现有配置',
      }
      try {
        const result = await syncRepo(storage, storage.git.message)
        if (result.changed) sync = result
      } catch (error) {
        sync = {
          ok: false,
          changed: false,
          pushed: false,
          commit: '',
          branch: storage.git.branch,
          message: error?.message || '同步失败',
        }
      }
      const record = {
        at: new Date().toISOString(),
        ok: sync.ok === true,
        changed: sync.changed === true,
        pushed: sync.pushed === true,
        commit: sync.commit || '',
        branch: sync.branch || '',
        message: sync.message || '',
      }
      storage = await configStore.updateSyncResult(storage, record)
      const view = await configStore.view(input.workspace, storage)
      return { ...view, sync, configPath }
    }
    await configStore.save({
      global: input.global || {},
      workspaces: input.workspaces || {},
      workspace: input.workspace,
    }, storage)
    if (storage.mode !== 'git') {
      return configStore.view(input.workspace, storage)
    }
    let sync
    try {
      sync = await syncRepo(storage, storage.git.message)
    } catch (error) {
      // The config file is already written and committed at best; keep it and
      // report the push/commit failure instead of discarding the user's edit.
      sync = {
        ok: false,
        changed: false,
        pushed: false,
        commit: '',
        branch: storage.git.branch,
        message: error?.message || '同步失败',
      }
    }
    const record = {
      at: new Date().toISOString(),
      ok: sync.ok === true,
      changed: sync.changed === true,
      pushed: sync.pushed === true,
      commit: sync.commit || '',
      branch: sync.branch || '',
      message: sync.message || '',
    }
    storage = await configStore.updateSyncResult(storage, record)
    const view = await configStore.view(input.workspace, storage)
    return { ...view, sync, configPath }
  }

  /** Test the draft storage settings without touching the filesystem. */
  async function testConfigStorage(input = {}) {
    const previous = await configStore.readStorage()
    if (!input.storage || typeof input.storage !== 'object') return testConnection(previous)
    const incoming = input.storage
    const incomingGit = incoming.git && typeof incoming.git === 'object' ? incoming.git : {}
    const draft = normalizeStorageSettings({
      mode: incoming.mode || previous.mode,
      git: { ...previous.git, ...incomingGit },
      lastSync: previous.lastSync,
    })
    return testConnection(draft)
  }

  /** Commit and (optionally) push the shared config right now. */
  async function syncConfig(input = {}) {
    cancelPreferenceSync()
    const storage = await configStore.readStorage()
    if (storage.mode !== 'git') {
      throw new ScmError('当前配置保存在本地文件，未启用 Git 同步。先在设置里切到「Git 仓库」。', 'STORAGE_LOCAL', 409)
    }
    let sync
    try {
      sync = await syncRepo(storage, storage.git.message)
    } catch (error) {
      sync = {
        ok: false,
        changed: false,
        pushed: false,
        commit: '',
        branch: storage.git.branch,
        message: error?.message || '同步失败',
      }
    }
    const record = {
      at: new Date().toISOString(),
      ok: sync.ok === true,
      changed: sync.changed === true,
      pushed: sync.pushed === true,
      commit: sync.commit || '',
      branch: sync.branch || '',
      message: sync.message || '',
    }
    const saved = await configStore.updateSyncResult(storage, record)
    return { ...(await configStore.view(input.workspace, saved)), sync }
  }

  // ---- common tables ("常用表维护" tab) --------------------------------------

  async function commonTables(input = {}) {
    const workspace = await resolveWorkspace(input.workspace)
    const storage = await configStore.readStorage()
    const [tables, db] = await Promise.all([
      configStore.readCommonTables(workspace, storage),
      databaseStore.get(workspace),
    ])
    return {
      workspace,
      name: basename(workspace) || workspace,
      tables: tables.tables,
      updatedAt: tables.updatedAt,
      workspaces: tables.workspaces,
      path: tables.path,
      sync: preferenceSyncInfo(storage),
      database: publicDbConfig(db),
      databasePath: databaseStore.filePath,
      dbTypes: DB_TYPES,
    }
  }

  async function saveCommonTable(input = {}) {
    const workspace = await resolveWorkspace(input.workspace)
    const raw = input.table && typeof input.table === 'object' ? input.table : input
    const originalName = String(input.originalName || '').trim()
    const originalSchema = String(input.originalSchema || '').trim()
    const previous = (await configStore.readCommonTables(workspace)).tables
    const originalKey = originalName ? tableKey({ name: originalName, schema: originalSchema }) : ''
    const existing = originalKey ? previous.find(entry => tableKey(entry) === originalKey) : null
    const entry = normalizeTableEntry({
      ...raw,
      source: existing?.source || raw.source || 'manual',
      updatedAt: new Date().toISOString(),
    })
    if (!entry || !entry.name) {
      throw new ScmError('表名不能为空。', 'INVALID_TABLE_NAME', 400)
    }
    const nextKey = tableKey(entry)
    if (previous.some(item => tableKey(item) === nextKey && tableKey(item) !== originalKey)) {
      throw new ScmError(`表「${entry.name}」已经在常用表里了。`, 'TABLE_EXISTS', 409)
    }
    const tables = previous.filter(item => tableKey(item) !== originalKey && tableKey(item) !== nextKey)
    tables.push(entry)
    tables.sort((left, right) => String(left.name).localeCompare(String(right.name), 'zh-CN'))
    const saved = await configStore.saveCommonTables(workspace, tables)
    const sync = await notePreferenceChange()
    return { workspace, tables: saved.tables, updatedAt: saved.updatedAt, path: saved.path, sync }
  }

  async function deleteCommonTable(input = {}) {
    const workspace = await resolveWorkspace(input.workspace)
    const key = tableKey({ name: input.name, schema: input.schema })
    if (!key) throw new ScmError('缺少要删除的表名。', 'INVALID_TABLE_NAME', 400)
    const previous = (await configStore.readCommonTables(workspace)).tables
    const tables = previous.filter(item => tableKey(item) !== key)
    const saved = await configStore.saveCommonTables(workspace, tables)
    const sync = await notePreferenceChange()
    return { workspace, tables: saved.tables, updatedAt: saved.updatedAt, path: saved.path, sync }
  }

  async function analyzeWithAi(workspace, tables, signal) {
    const descriptions = await analyzeTableDescriptions({
      getLlm,
      getModel: getDefaultModel,
      workspaceName: basename(workspace) || workspace,
      tables,
      sessionId: resolveAiSessionId(),
      signal,
    }).catch(error => {
      if (error?.name === 'AbortError' || error?.code === 'AI_ABORTED') throw error
      return { error }
    })
    return descriptions
  }

  async function linkDatabaseTables(input = {}, signal) {
    const workspace = await resolveWorkspace(input.workspace)
    const dbConfig = input.config
      ? normalizeDbConfig(input.config, { previous: await databaseStore.get(workspace) })
      : await databaseStore.get(workspace)
    if (!isDatabaseConfigured(dbConfig)) {
      throw new ScmError('还没有为当前项目配置数据库连接，先填写并保存数据库连接。', 'DB_NOT_CONFIGURED', 400)
    }
    const introspected = await introspectTopTables(dbConfig)
    if (introspected.tables.length === 0) {
      throw new ScmError(`数据库 ${dbConfig.database} 里没有取到用户表。`, 'DB_NO_TABLES', 404)
    }
    let descriptionMap = new Map()
    let aiWarning = ''
    const analyzed = await analyzeWithAi(workspace, introspected.tables, signal)
    if (analyzed instanceof Map) descriptionMap = analyzed
    else aiWarning = analyzed?.error?.message || 'AI 分析不可用，已只保存数据库表结构。'
    const enriched = introspected.tables.map(table => {
      const name = String(table.name || '').toLowerCase()
      const qualified = `${String(table.schema || '').toLowerCase()}.${name}`
      return {
        ...table,
        aiDescription: descriptionMap.get(qualified) || descriptionMap.get(name) || table.aiDescription || '',
      }
    })
    const merged = await configStore.mergeCommonTables(workspace, enriched, 'database')
    const sync = await notePreferenceChange()
    return {
      workspace,
      dbLabel: introspected.dbLabel,
      warning: introspected.warning || '',
      aiWarning,
      aiAnalyzed: descriptionMap.size,
      summary: merged.summary,
      tables: merged.tables,
      updatedAt: merged.updatedAt,
      path: merged.path,
      sync,
    }
  }

  async function scanCodeTables(input = {}, signal) {
    const workspace = await resolveWorkspace(input.workspace)
    const scanned = await scanWorkspaceEntities(workspace)
    if (scanned.tables.length === 0) {
      throw new ScmError('项目里没有找到实体类（@Entity / @TableName / @Table）。', 'NO_ENTITIES', 404)
    }
    const merged = await configStore.mergeCommonTables(workspace, scanned.tables, 'code')
    const sync = await notePreferenceChange()
    return {
      workspace,
      stats: scanned.stats,
      summary: merged.summary,
      tables: merged.tables,
      updatedAt: merged.updatedAt,
      path: merged.path,
      sync,
    }
  }

  async function refreshCommonTables(input = {}) {
    const workspace = await resolveWorkspace(input.workspace)
    const dbConfig = await databaseStore.get(workspace)
    if (!isDatabaseConfigured(dbConfig)) {
      throw new ScmError('还没有为当前项目配置数据库连接，先填写并保存数据库连接。', 'DB_NOT_CONFIGURED', 400)
    }
    const requested = Array.isArray(input.tables) ? input.tables : []
    const targets = requested
      .map(item => ({ name: String(item?.name || '').trim(), schema: String(item?.schema || '').trim() }))
      .filter(item => item.name)
    if (targets.length === 0) {
      throw new ScmError('先选择要查库更新的表。', 'NO_TABLES_SELECTED', 400)
    }
    const introspected = await introspectSelectedTables(dbConfig, targets)
    if (introspected.tables.length === 0) {
      throw new ScmError(
        `数据库里没有找到所选表：${introspected.missing.join('、')}。请检查表名、Schema 与数据库连接配置。`,
        'DB_TABLE_NOT_FOUND',
        404,
      )
    }
    const previous = (await configStore.readCommonTables(workspace)).tables
    const previousByKey = new Map(previous.map(entry => [tableKey(entry), entry]))
    const now = new Date().toISOString()
    const incoming = introspected.tables.map(entry => {
      const before = previousByKey.get(tableKey(entry))
      return normalizeTableEntry({
        ...entry,
        comment: entry.comment || before?.comment || '',
        aiDescription: before?.aiDescription || '',
        source: 'database',
        updatedAt: now,
      })
    }).filter(Boolean)
    const incomingByKey = new Map(incoming.map(entry => [tableKey(entry), entry]))
    const next = []
    let updated = 0
    for (const entry of previous) {
      const fresh = incomingByKey.get(tableKey(entry))
      if (fresh) {
        next.push(fresh)
        updated += 1
      } else {
        next.push(entry)
      }
    }
    let added = 0
    for (const entry of incoming) {
      if (previousByKey.has(tableKey(entry))) continue
      next.push(entry)
      added += 1
    }
    next.sort((left, right) => String(left.name).localeCompare(String(right.name), 'zh-CN'))
    const saved = await configStore.saveCommonTables(workspace, next)
    const sync = await notePreferenceChange()
    return {
      workspace,
      dbLabel: introspected.dbLabel,
      summary: {
        requested: targets.length,
        refreshed: updated,
        added,
        missing: introspected.missing,
        total: saved.tables.length,
      },
      missing: introspected.missing,
      tables: saved.tables,
      updatedAt: saved.updatedAt,
      path: saved.path,
      sync,
    }
  }

  async function databaseConfig(input = {}) {
    const workspace = await resolveWorkspace(input.workspace)
    const config = await databaseStore.get(workspace)
    return {
      workspace,
      config: publicDbConfig(config),
      dbTypes: DB_TYPES,
      path: databaseStore.filePath,
    }
  }

  async function saveProjectDatabase(input = {}) {
    const workspace = await resolveWorkspace(input.workspace)
    const saved = await databaseStore.save(workspace, input.config || {})
    return { workspace, config: publicDbConfig(saved), path: databaseStore.filePath }
  }

  async function testProjectDatabase(input = {}) {
    const workspace = await resolveWorkspace(input.workspace)
    const stored = await databaseStore.get(workspace)
    const draft = normalizeDbConfig(input.config || {}, { previous: stored })
    const result = await testDatabaseConnection(draft)
    return { workspace, ...result }
  }

  async function mavenContext(input = {}) {
    const repo = await resolveRepo(input.repo)
    const workspace = await workspaceForRepo(repo.path)
    const effective = await configStore.effective(workspace)
    return { repo, workspace, effective }
  }

  async function mavenPlan(input = {}) {
    const { repo, workspace, effective } = await mavenContext(input)
    const plan = mavenRunner.buildPlan({ repo, config: effective })
    // A job started from another window (or before the dialog was closed) must
    // be pickable again, otherwise reopening the dialog looks idle while Maven
    // is still building.
    const running = mavenRunner.list().find(job => job.repo === repo.path && job.status === 'running')
    return { repo: repo.path, workspace, config: effective, plan, job: running || null }
  }

  async function startMaven(input = {}) {
    const { repo, workspace, effective } = await mavenContext(input)
    const running = mavenRunner.list().find(job => job.repo === repo.path && job.status === 'running')
    if (running) {
      throw new ScmError('这个仓库已经有一个 Maven 任务在运行。', 'MAVEN_ALREADY_RUNNING', 409)
    }
    return {
      repo: repo.path,
      workspace,
      config: effective,
      job: mavenRunner.start({ repo, config: effective }),
    }
  }

  function mavenStatus(input = {}) {
    const job = mavenRunner.status(input.job || input.id)
    if (!job) throw new ScmError('没有找到这个 Maven 任务。', 'MAVEN_JOB_NOT_FOUND', 404)
    return job
  }

  function mavenCancel(input = {}) {
    const job = mavenRunner.cancel(input.job || input.id)
    if (!job) throw new ScmError('没有找到这个 Maven 任务。', 'MAVEN_JOB_NOT_FOUND', 404)
    return job
  }

  async function startBatchMaven(input = {}) {
    const list = Array.isArray(input.repos) ? input.repos : []
    if (list.length === 0) {
      throw new ScmError('请至少选择一个仓库再构建。', 'BATCH_MAVEN_NO_REPOS', 400)
    }
    const checked = []
    for (const item of list) {
      const repoPath = typeof item === 'string' ? item : item?.repo || item?.path
      const repo = await resolveRepo(repoPath)
      const name = (typeof item === 'object' && item?.name) || basename(repo.path)
      const fix = typeof item === 'object' ? normalizeMavenFix(item?.fix) : null
      // Dependency rows: update the checkout, install it, but leave it out of
      // the update package — its jar only has to reach ~/.m2.
      const pull = typeof item === 'object' && item?.pull === true
      const pack = !(typeof item === 'object' && item?.pack === false)
      checked.push({ path: repo.path, name, fix, pull, pack })
    }
    // The queue is a dependency order, not the order the checkboxes were ticked:
    // a child repo compiles against its parent's jar, so a parent installed after
    // it leaves ~/.m2 holding the old code and the build fails on symbols that
    // clearly exist. A plan failure must not block the build.
    let queued = checked
    let plan = null
    try {
      plan = await buildBatchPlan(checked.map(item => ({ path: item.path, name: item.name })))
      const byPath = new Map(checked.map(item => [item.path, item]))
      const ordered = plan.order.map(path => byPath.get(path)).filter(Boolean)
      for (const item of checked) {
        if (!ordered.includes(item)) ordered.push(item)
      }
      queued = ordered
    } catch {
      plan = null
    }
    return batchMavenRunner.start({
      repos: queued,
      directory: input.directory,
      name: input.name,
      plan,
    })
  }

  /**
   * Preview only: what order will these repos build in, and which one is whose
   * parent. The dialog calls this before starting so the user sees the chain
   * instead of discovering it in a failure log.
   */
  async function batchMavenPlan(input = {}) {
    const list = Array.isArray(input.repos) ? input.repos : []
    const entries = []
    for (const item of list) {
      const repoPath = typeof item === 'string' ? item : item?.repo || item?.path
      const repo = await resolveRepo(repoPath)
      const name = (typeof item === 'object' && item?.name) || basename(repo.path)
      entries.push({ path: repo.path, name })
    }
    return buildBatchPlan(entries)
  }

  function batchMavenStatus(input = {}) {
    const batch = batchMavenRunner.status(input.id || input.batch)
    if (!batch && (input.id || input.batch)) {
      throw new ScmError('没有找到这个批量构建任务。', 'BATCH_MAVEN_NOT_FOUND', 404)
    }
    return batch
  }

  function batchMavenCancel(input = {}) {
    const batch = batchMavenRunner.cancel(input.id || input.batch)
    if (!batch) throw new ScmError('没有找到这个批量构建任务。', 'BATCH_MAVEN_NOT_FOUND', 404)
    return batch
  }

  /**
   * Pack a finished batch without building again — the escape hatch for a
   * failed install: the modules that compiled have fresh jars, and shipping
   * them beats rebuilding a repo whose broken module is not the one you need.
   */
  async function batchMavenRepack(input = {}) {
    const batch = await batchMavenRunner.repack(input.id || input.batch, {
      includeFailed: input.includeFailed !== false,
    })
    if (!batch) throw new ScmError('没有找到这个批量构建任务。', 'BATCH_MAVEN_NOT_FOUND', 404)
    return batch
  }

  /**
   * Turn the absolute path javac printed into a path inside the repo. When the
   * file is not under this repo (the log came from a dependency build) keep the
   * `src/...` tail and the module name so the UI can still say where it broke.
   *
   * The path arrives in whichever shape the JVM that ran javac happened to use:
   * `D:/proj/src/Foo.java`, `/D:/proj/src/Foo.java`, and even
   * `C:/D:/proj/src/Foo.java` when a POSIX-looking path was resolved against
   * the current drive. `path.relative()` answers the last one with an absolute
   * path, and the old "not `..`" guard accepted it as inside the repo — the
   * panel then offered a link that `/file` rejected with "文件路径必须是仓库内
   * 的相对路径". So the drive prefix is normalised first, and an absolute
   * answer is always treated as outside.
   */
  function normalizeLogPath(value) {
    let text = String(value || '').trim().replace(/^["']|["']$/g, '').replace(/\\/g, '/')
    // `/D:/x` is how a Git Bash launched Maven prints a Windows path.
    text = text.replace(/^\/([A-Za-z]:\/)/, '$1')
    // `C:/D:/x`: the second drive carries the real path, the first is residue.
    text = text.replace(/^[A-Za-z]:\/(?=[A-Za-z]:\/)/, '')
    return text
  }

  function locateIssue(repoPath, issue) {
    const absolute = normalizeLogPath(issue.file)
    const rel = toPosix(relative(repoPath, absolute))
    const inside = Boolean(rel) && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('../')
    if (inside) {
      return { ...issue, file: absolute, path: rel, insideRepo: true, module: '' }
    }
    const match = /(?:^|\/)([^/]+)\/src\/(.+)$/.exec(absolute)
    if (match) {
      return { ...issue, file: absolute, path: `src/${match[2]}`, module: match[1], insideRepo: false }
    }
    return { ...issue, file: absolute, path: basename(absolute), module: '', insideRepo: false }
  }

  /**
   * Where do the missing symbols actually live? A compile error that names a
   * class from a sibling repository is not a bug in this repo: that repo has to
   * be updated and installed first, otherwise the jar in ~/.m2 stays old.
   */
  async function findUpstreams({ row, diagnosis, repos }) {
    const empty = { external: [], internal: [] }
    if (diagnosis.kind !== 'compile' || repos.length === 0) return empty
    const words = [...new Set(diagnosis.symbols || [])].slice(0, 3)
    if (words.length === 0) return empty
    const internal = []
    const external = []
    const seen = new Set()
    for (const word of words) {
      // A missing field (`变量 iframeConfigService`) is a source problem in this
      // repo: matching that name in another repo would be a coincidence, and
      // rebuilding an unrelated module helps nobody. Only class-like names
      // (capitalised) are worth a cross-repo lookup.
      const allowExternal = /^[A-Z]/.test(word)
      let result
      try {
        result = await findDefinitions({
          repos,
          currentRepo: row.path,
          currentPath: '',
          line: 1,
          word,
        })
      } catch {
        continue
      }
      for (const definition of result.definitions || []) {
        const item = {
          symbol: word,
          repo: definition.repo,
          name: definition.repoName || basename(definition.repo),
          path: definition.path,
          line: definition.line,
          kind: definition.kind,
          preview: definition.preview || '',
        }
        if (definition.repo === row.path) {
          internal.push(item)
          continue
        }
        if (!allowExternal || seen.has(definition.repo)) continue
        seen.add(definition.repo)
        external.push(item)
      }
    }
    return { external: external.slice(0, 3), internal }
  }

  /**
   * A cross-repo dependency outranks every mechanical fix: no amount of clean
   * or -U helps when the publisher of the missing jar was never rebuilt. The fix
   * carries the repos to build first; the queue builds them in order.
   */
  function attachUpstreamFix(diagnosis, { external, internal }) {
    if (external.length === 0) {
      if (internal.length > 0) {
        const modules = [...new Set(internal.map(item => item.path.split('/').slice(0, 2).join('/')))]
        diagnosis.detail += ` 符号定义在本仓库（${modules.slice(0, 2).join('、')}），`
          + '但装进本地仓库的 jar 是旧的：先构建定义它的模块。'
      }
      return diagnosis
    }
    const sources = external
      .map(item => `${item.symbol} → ${item.name}/${item.path}:${item.line}`)
      .join('；')
    diagnosis.fixes = [{
      id: 'build-upstream',
      label: `先更新并构建 ${[...new Set(external.map(item => item.name))].join('、')}，再重试`,
      detail: `${sources}。缺的符号在另一个仓库里：先 git pull 最新代码并 mvn install，`
        + '把它装进本地仓库，再回来构建本仓库；不先做这一步，装进去的还是旧 jar。',
      recommended: true,
      upstreams: external.map(item => ({
        repo: item.repo,
        name: item.name,
        symbol: item.symbol,
        path: item.path,
        line: item.line,
      })),
    }, ...diagnosis.fixes.map(fix => ({ ...fix, recommended: false }))]
    return diagnosis
  }

  /**
   * Why the queue failed, and what to try next. Every failed repo gets its own
   * diagnosis — one repo missing an artifact and another with a compile error
   * are not the same problem. The first failure also gets symbol resolution:
   * eight repositories do not need eight workspace-wide greps.
   */
  async function batchMavenDiagnose(input = {}) {
    const batch = batchMavenRunner.status(input.id || input.batch)
    if (!batch) throw new ScmError('没有找到这个批量构建任务。', 'BATCH_MAVEN_NOT_FOUND', 404)
    const failed = (batch.rows || []).filter(row => row.status === 'failed')
    let repos = []
    if (failed.length > 0) {
      try {
        const workspaces = await listWorkspaces()
        const owner = workspaces.find(workspace => isInside(workspace.path, failed[0].path))
        if (owner) repos = (await discoverRepositories(owner.path, settings)).repos
      } catch {
        repos = []
      }
    }

    const rows = []
    for (const row of failed) {
      const diagnosis = diagnoseMavenLog(row.log, { name: row.name })
      diagnosis.issues = (diagnosis.issues || []).map(issue => locateIssue(row.path, issue))
      if (rows.length === 0) {
        attachUpstreamFix(diagnosis, await findUpstreams({ row, diagnosis, repos }))
      }
      rows.push({
        path: row.path,
        name: row.name,
        note: row.note,
        fix: row.fix || null,
        diagnosis,
      })
    }
    return { id: batch.id, status: batch.status, rows }
  }

  /**
   * Hand the failure to the DSH conversation instead of calling a model here.
   *
   * A model invoked from this plugin has no tools: it can read the log, guess,
   * and nothing else. The session the prompt lands in can open the files, run
   * mvn, and edit the code. The plugin's job is to package the facts — repo
   * path, failing module, error lines, absolute file:line — into one message.
   */
  async function batchMavenHandoff(input = {}) {
    const batch = batchMavenRunner.status(input.id || input.batch)
    if (!batch) throw new ScmError('没有找到这个批量构建任务。', 'BATCH_MAVEN_NOT_FOUND', 404)
    const rows = batch.rows || []
    const row = rows.find(item => item.status === 'failed')
      || rows.find(item => item.log)
    if (!row) throw new ScmError('这个任务还没有构建日志，先跑一次构建。', 'BATCH_MAVEN_NO_ROWS', 409)

    const diagnosis = diagnoseMavenLog(row.log, { name: row.name })
    diagnosis.issues = (diagnosis.issues || []).map(issue => locateIssue(row.path, issue))
    // The prompt names upstream repos when the diagnosis found them, so the
    // session starts from "build this one first" instead of rediscovering it.
    let repos = []
    let workspace = null
    try {
      const workspaces = await listWorkspaces()
      // Nested workspaces are common; only the deepest one is the repo's home.
      workspace = deepestWorkspace(workspaces, row.path)
      if (workspace) repos = (await discoverRepositories(workspace.path, settings)).repos
    } catch {
      repos = []
    }
    if (repos.length > 0) {
      try {
        attachUpstreamFix(diagnosis, await findUpstreams({ row, diagnosis, repos }))
      } catch {
        // A failed lookup just leaves the mechanical fixes in place.
      }
    }

    return {
      id: batch.id,
      repo: row.path,
      name: row.name,
      // The session has to open in the workspace that owns the repo. `null`
      // means the repo is not registered anywhere and the UI should register
      // it instead of falling back to whatever workspace happens to be active.
      workspace: workspace
        ? { id: workspace.id, title: workspace.title, path: workspace.path }
        : null,
      prompt: buildHandoffPrompt({
        repoPath: row.path,
        repoName: row.name,
        diagnosis,
        log: row.log,
      }),
    }
  }

  /** One poll feeds the floating task bar: running single-repo jobs plus the latest batch. */
  function tasks() {
    const owned = new Set(batchMavenRunner.activeJobs())
    return {
      maven: mavenRunner.list()
        .filter(job => job.status === 'running' && !owned.has(job.id))
        .map(job => ({ id: job.id, repo: job.repo, status: job.status, startedAt: job.startedAt })),
      batch: batchMavenRunner.status(),
    }
  }

  async function artifacts(input = {}) {
    const repo = await resolveRepo(input.repo)
    const files = await findArtifacts(repo.path)
    return { repo: repo.path, files, rar: locateRar() }
  }

  /**
   * Build the desktop update package from the target folders of several repos.
   * The archive name defaults to 更新包-<timestamp> and lands in Desktop/更新包.
   */
  async function packageUpdate(input = {}) {
    const list = Array.isArray(input.repos) ? input.repos : []
    if (list.length === 0) {
      throw new ScmError('请至少选择一个仓库再打包。', 'PACKAGE_NO_REPOS', 400)
    }
    const repos = []
    for (const item of list) {
      // Three callers, two shapes: the dialog and the tool send `{ repo }` or a
      // bare path, the batch Maven queue sends `{ path, name }`. Reading only
      // one of them made a finished build fail at the pack step with
      // "请选择一个仓库".
      const repoPath = typeof item === 'string' ? item : (item?.repo || item?.path)
      const repo = await resolveRepo(repoPath)
      const name = (typeof item === 'object' && item?.name) || basename(repo.path)
      repos.push({ path: repo.path, name })
    }
    const result = await packageArtifacts({ repos, directory: input.directory, name: input.name })
    return { ...result, repos: repos.map(repo => repo.path) }
  }

  async function reveal(input = {}) {
    return revealPath(input.path)
  }

  /** Open a repo file with the OS default program (not the diff viewer). */
  async function openFile(input = {}) {
    const repo = await resolveRepo(input.repo)
    const target = resolveRepoFile(repo.path, input.path)
    const info = await stat(target.absolute).catch(() => null)
    if (!info || !info.isFile()) {
      throw new ScmError('文件不存在或已被删除。', 'FILE_NOT_FOUND', 404)
    }
    return openFilePath(target.absolute)
  }

  async function update(input = {}) {
    const repo = await resolveRepo(input.repo)
    const result = repo.kind === 'git'
      ? await gitUpdate(repo.path, input.strategy)
      : await svnUpdate(repo.path)
    invalidate()
    return { repo: repo.path, kind: repo.kind, ...result, status: await readRepoStatus(repo) }
  }

  async function rebaseAction(input = {}) {
    const repo = await resolveRepo(input.repo)
    if (repo.kind === 'svn') {
      throw new ScmError('SVN 工作副本没有变基流程。', 'REBASE_UNSUPPORTED', 400)
    }
    const result = await gitRebaseAction(repo.path, input.action)
    invalidate()
    return { repo: repo.path, kind: repo.kind, ...result, status: await readRepoStatus(repo) }
  }

  /**
   * One entry point for every half-finished multi-step operation. A preferred
   * commit (cherry-pick) that stopped on a conflict is not a rebase, but the
   * panel used to offer only 继续变基 - which git rejects.
   */
  async function sequenceAction(input = {}) {
    const repo = await resolveRepo(input.repo)
    if (repo.kind === 'svn') {
      throw new ScmError('SVN 工作副本没有优选或变基流程。', 'SEQUENCE_UNSUPPORTED', 400)
    }
    const operation = await gitSequence(repo.path)
    const result = await gitSequenceAction(repo.path, input.action)
    invalidate()
    const status = await readRepoStatus(repo)
    // Finishing a cherry-pick creates the commit itself; tell the caller how
    // many commits are now waiting to be pushed so it can offer 推送 right away.
    return {
      repo: repo.path,
      kind: repo.kind,
      ...result,
      operation,
      pendingPush: repo.kind === 'git' ? status.ahead || 0 : 0,
      status,
    }
  }

  async function branches(input = {}) {
    const repo = await resolveRepo(input.repo)
    if (repo.kind === 'svn') {
      return { repo: repo.path, kind: 'svn', unsupported: true, message: 'SVN 工作副本不支持 Git 分支列表。' }
    }
    return { repo: repo.path, kind: 'git', ...await gitBranches(repo.path) }
  }

  async function checkout(input = {}) {
    const repo = await resolveRepo(input.repo)
    if (repo.kind === 'svn') {
      throw new ScmError('SVN 工作副本不支持 Git 分支切换。', 'CHECKOUT_UNSUPPORTED', 400)
    }
    const result = await gitCheckout(repo.path, input.branch, {
      stash: input.stash === true,
      stashMessage: `codecommit: 切换到 ${input.branch} 前自动暂存`,
    })
    invalidate()
    return { repo: repo.path, kind: 'git', ...result, status: await readRepoStatus(repo) }
  }

  /**
   * Create a branch (from another branch when the dialog is opened on one) so a
   * new line of work does not need a terminal next to the diff panel.
   */
  async function createBranch(input = {}) {
    const repo = await resolveRepo(input.repo)
    if (repo.kind === 'svn') {
      throw new ScmError('SVN 工作副本不支持 Git 分支创建。', 'BRANCH_CREATE_UNSUPPORTED', 400)
    }
    const result = await gitCreateBranch(repo.path, {
      name: input.name,
      from: input.from,
      checkout: input.checkout === true,
    })
    invalidate()
    return { repo: repo.path, kind: 'git', ...result, status: await readRepoStatus(repo) }
  }

  /**
   * Fast-forward one local branch without switching to it, so a cherry-pick can
   * start from the newest code on that branch.
   */
  async function updateBranch(input = {}) {
    const repo = await resolveRepo(input.repo)
    if (repo.kind === 'svn') {
      throw new ScmError('SVN 工作副本不支持 Git 分支更新。', 'BRANCH_UPDATE_UNSUPPORTED', 400)
    }
    const result = await gitUpdateBranch(repo.path, input.branch)
    invalidate()
    return { repo: repo.path, kind: 'git', ...result }
  }

  /**
   * Fetch once and fast-forward every behind local branch of the repo (or the
   * listed ones) so syncing `main` + `sh-main` is one action, not two
   * right-clicks. Ahead/diverged branches are left untouched.
   */
  async function syncBranches(input = {}) {
    const repo = await resolveRepo(input.repo)
    if (repo.kind === 'svn') {
      throw new ScmError('SVN 工作副本不支持 Git 分支同步。', 'BRANCH_SYNC_UNSUPPORTED', 400)
    }
    const result = await gitSyncBranches(repo.path, {
      branches: Array.isArray(input.branches) ? input.branches : undefined,
    })
    if ((result.counts?.updated || 0) > 0) invalidate()
    return { repo: repo.path, kind: 'git', ...result }
  }

  // ---- branch progress jobs (update / sync) --------------------------------
  // Branch update/sync can take several seconds (credential probe + fetch), and
  // the panel shows every step live: credential search, verification, fetch,
  // fast-forward. Jobs live in memory; finished ones are pruned after 10 min.
  const branchJobs = new Map()
  let branchJobSeq = 0

  function pruneBranchJobs() {
    const now = Date.now()
    for (const [id, job] of branchJobs) {
      if (job.status !== 'running' && now - (job.finishedAt || job.startedAt) > 10 * 60_000) branchJobs.delete(id)
    }
    while (branchJobs.size >= 60) {
      const oldest = [...branchJobs.entries()].find(([, job]) => job.status !== 'running')
      if (!oldest) break
      branchJobs.delete(oldest[0])
    }
  }

  function startBranchJob(kind, repoPath, work) {
    pruneBranchJobs()
    const id = `bj-${Date.now().toString(36)}-${++branchJobSeq}`
    const job = {
      id,
      kind,
      repo: repoPath,
      status: 'running',
      steps: [],
      startedAt: Date.now(),
      finishedAt: 0,
      error: '',
      errorCode: '',
      errorDetail: null,
      result: null,
    }
    branchJobs.set(id, job)
    const report = event => {
      if (!event?.key) return
      const step = {
        key: event.key,
        label: String(event.label || ''),
        state: event.state || 'running',
        ...(event.detail ? { detail: String(event.detail) } : {}),
      }
      const index = job.steps.findIndex(item => item.key === step.key)
      if (index >= 0) job.steps[index] = { ...job.steps[index], ...step }
      else job.steps.push(step)
    }
    Promise.resolve()
      .then(() => work(report))
      .then(result => {
        job.status = 'done'
        job.result = result
      })
      .catch(error => {
        job.status = 'failed'
        job.error = error?.message || '操作失败'
        job.errorCode = error?.code || ''
        job.errorDetail = error?.detail ?? null
        // Steps still spinning when the job dies belong to the failure.
        for (const step of job.steps) {
          if (step.state !== 'running') continue
          step.state = 'failed'
          if (!step.detail) step.detail = job.error
        }
        if (job.steps.length === 0) {
          job.steps.push({ key: 'error', label: job.error, state: 'failed' })
        }
      })
      .finally(() => { job.finishedAt = Date.now() })
    return { id, kind, repo: repoPath }
  }

  function startBranchUpdate(input = {}) {
    const repoPath = String(input.repo || '')
    const branch = String(input.branch || '')
    return startBranchJob('update', repoPath, async report => {
      const repo = await resolveRepo(repoPath)
      if (repo.kind === 'svn') {
        throw new ScmError('SVN 工作副本不支持 Git 分支更新。', 'BRANCH_UPDATE_UNSUPPORTED', 400)
      }
      const result = await gitUpdateBranch(repo.path, branch, { onProgress: report })
      invalidate()
      return { repo: repo.path, kind: 'git', ...result }
    })
  }

  function startBranchSync(input = {}) {
    const repoPath = String(input.repo || '')
    return startBranchJob('sync', repoPath, async report => {
      const repo = await resolveRepo(repoPath)
      if (repo.kind === 'svn') {
        throw new ScmError('SVN 工作副本不支持 Git 分支同步。', 'BRANCH_SYNC_UNSUPPORTED', 400)
      }
      const result = await gitSyncBranches(repo.path, {
        branches: Array.isArray(input.branches) ? input.branches : undefined,
        onProgress: report,
      })
      if ((result.counts?.updated || 0) > 0) invalidate()
      return { repo: repo.path, kind: 'git', ...result }
    })
  }

  function branchJobStatus(input = {}) {
    const id = String(input.id || input.job || '')
    const job = branchJobs.get(id)
    if (!job) throw new ScmError('没有找到这个分支任务（可能已过期），请重试。', 'BRANCH_JOB_NOT_FOUND', 404)
    return { ...job, steps: job.steps.map(step => ({ ...step })) }
  }

  /**
   * Put a whole selection of repos on the same branch in one call.
   *
   * Multi-module projects drift: each repo stays on whatever branch it was last
   * switched to, and checking out one by one is the only way the panel offers.
   * `switch` also *creates* the branch where it is missing (from that repo's
   * current HEAD, tracking `origin/<name>` when that exists), because the goal
   * is every selected repo ending up on `<name>`. `create` only fills the gaps
   * and never moves HEAD. Failures are per repo: a dirty tree in one module
   * must not leave the rest untouched.
   */
  async function batchBranch(input = {}) {
    const branch = String(input.branch || '').trim()
    if (!branch) throw new ScmError('请填写要统一切换或新建的分支名。', 'NO_BRANCH_NAME', 400)
    const mode = input.mode === 'create' ? 'create' : 'switch'
    const stash = input.stash === true
    const requested = Array.isArray(input.repos) ? input.repos : []
    const repos = [...new Set(requested.map(path => String(path || '')).filter(Boolean))]
    if (repos.length === 0) throw new ScmError('请先选择要处理的仓库。', 'NO_REPOS', 400)

    const results = []
    for (const repoPath of repos) {
      const entry = { repo: repoPath, name: basename(repoPath) || repoPath }
      try {
        const repo = await resolveRepo(repoPath)
        entry.repo = repo.path
        entry.name = basename(repo.path) || repo.path
        if (repo.kind === 'svn') {
          results.push({ ...entry, action: 'skipped', message: 'SVN 工作副本没有 Git 分支。' })
          continue
        }
        const data = await gitBranches(repo.path)
        entry.from = data.current
        const hasLocal = data.local.includes(branch)
        const hasOrigin = data.remote.includes(`origin/${branch}`)
          || data.remote.some(ref => ref.endsWith(`/${branch}`))

        if (mode === 'create') {
          if (hasLocal || data.current === branch) {
            results.push({ ...entry, action: 'existed', message: '已有同名分支，跳过。' })
            continue
          }
          const created = await gitCreateBranch(repo.path, { name: branch, from: data.current })
          results.push({
            ...entry,
            action: 'created',
            head: created.head,
            message: `已从 ${data.current || 'HEAD'} 新建。`,
          })
          continue
        }

        if (data.current === branch) {
          results.push({ ...entry, action: 'already', message: '已经在这个分支上。' })
          continue
        }
        if (hasLocal || hasOrigin) {
          const switched = await gitCheckout(repo.path, branch, {
            stash,
            stashMessage: `codecommit: 批量切换到 ${branch} 前自动暂存`,
          })
          const base = switched.createdFromRemote ? '按远程同名分支建出并切换。' : '已切换。'
          results.push({
            ...entry,
            action: 'switched',
            tracked: switched.createdFromRemote,
            stashed: switched.stashed,
            stashConflict: switched.stashConflict,
            message: !switched.stashed
              ? base
              : switched.stashConflict
                ? `${base}之前的改动已暂存，但恢复时发生冲突，请解决冲突（改动仍保存在 stash）。`
                : `${base}之前的改动已暂存并在切换后恢复。`,
          })
          continue
        }
        const created = await gitCreateBranch(repo.path, { name: branch, from: data.current, checkout: true })
        results.push({
          ...entry,
          action: 'created',
          head: created.head,
          warning: created.warning,
          message: created.warning
            ? `已从 ${data.current || 'HEAD'} 新建，但没切过去：${created.warning}`
            : `已从 ${data.current || 'HEAD'} 新建并切换。`,
        })
      } catch (error) {
        results.push({
          ...entry,
          action: 'failed',
          message: error?.message || '这个仓库处理失败了。',
          code: error?.code || '',
        })
      }
    }
    invalidate()
    return {
      branch,
      mode,
      results,
      counts: results.reduce((acc, item) => {
        acc[item.action] = (acc[item.action] || 0) + 1
        return acc
      }, {}),
    }
  }

  /**
   * Catalogue of every provider/model DSH exposes to plugins, plus the default
   * selection this plugin's AI calls (commit messages, conflict resolution,
   * page-sim mock data) currently use. Providers that fail to list models are
   * still returned with an `error` so the settings page can explain why.
   */
  async function aiModelCatalog() {
    const llm = getLlm()
    const raw = getDefaultModel() || null
    const current = raw && String(raw.provider || '').trim() && String(raw.model || '').trim()
      ? { ...raw }
      : null
    const providers = []
    if (llm?.listProviders) {
      let raw = []
      try {
        raw = await llm.listProviders()
      } catch (error) {
        raw = []
      }
      for (const provider of Array.isArray(raw) ? raw : []) {
        const id = String(provider?.id || provider?.name || '').trim()
        if (!id) continue
        let models = []
        let error = ''
        if (llm.listModels) {
          try {
            const listed = await llm.listModels(id)
            models = (Array.isArray(listed) ? listed : [])
              .map(model => {
                const modelId = String(typeof model === 'string' ? model : (model?.id || model?.model || '')).trim()
                if (!modelId) return null
                const label = String(model?.displayName || model?.label || model?.name || modelId)
                return { id: modelId, label }
              })
              .filter(Boolean)
          } catch (listError) {
            error = String(listError?.message || listError)
          }
        }
        providers.push({
          id,
          label: String(provider?.displayName || provider?.title || provider?.name || id),
          models,
          ...(error ? { error } : {}),
        })
      }
    }
    return {
      ai: Boolean(llm?.stream && current?.provider && current?.model),
      current: current
        ? {
          provider: String(current.provider),
          model: String(current.model),
          ...(current.reasoningEffort ? { reasoningEffort: String(current.reasoningEffort) } : {}),
        }
        : null,
      providers,
    }
  }

  /**
   * Switch the default model DSH hands to new agents. This plugin reads the
   * same `agentDefaultModel` selection, so AI features follow immediately.
   */
  async function setAiModel(input = {}) {
    const provider = String(input.provider || '').trim()
    const model = String(input.model || '').trim()
    if (!provider || !model) {
      throw new ScmError('请选择模型提供方和模型。', 'AI_MODEL_INVALID', 400)
    }
    const service = getDefaultModelService()
    if (!service?.saveSelection) {
      throw new ScmError('当前 DSH 环境不支持在插件里切换默认模型（缺少 agentDefaultModel 服务）。', 'AI_MODEL_UNSUPPORTED', 409)
    }
    const catalog = await aiModelCatalog()
    const providerEntry = catalog.providers.find(item => item.id === provider)
    if (catalog.providers.length > 0 && !providerEntry) {
      throw new ScmError(`未找到模型提供方：${provider}`, 'AI_MODEL_NOT_FOUND', 404)
    }
    if (providerEntry && providerEntry.models.length > 0 && !providerEntry.models.some(item => item.id === model)) {
      throw new ScmError(`提供方 ${provider} 下没有模型：${model}`, 'AI_MODEL_NOT_FOUND', 404)
    }
    try {
      await service.saveSelection({ provider, model })
    } catch (error) {
      throw new ScmError(`保存模型选择失败：${error?.message || error}`, 'AI_MODEL_SAVE_FAILED', 500)
    }
    const after = getDefaultModel()
    if (!after || after.provider !== provider || after.model !== model) {
      throw new ScmError('默认模型保存后没有变化，当前部署可能不允许这样修改（缺少配置编辑器或只读配置）。', 'AI_MODEL_NOT_SAVED', 409)
    }
    return { ok: true, ...(await aiModelCatalog()) }
  }

  async function health() {
    if (gitVersionCache === undefined) {
      gitVersionCache = await gitVersion().catch(() => null)
    }
    if (svnVersionCache === undefined) {
      svnVersionCache = await svnVersion().catch(() => null)
    }
    const workspaces = await listWorkspaces()
    const model = getDefaultModel()
    return {
      git: gitVersionCache,
      svn: svnVersionCache,
      ai: Boolean(getLlm()?.stream && model?.provider && model?.model),
      model: model ? `${model.provider}/${model.model}` : null,
      workspaces: workspaces.length,
    }
  }

  async function sessionWorkspace(agentId) {
    const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : ctx.sessions
    const cwd = sessions?.get?.(agentId)?.header?.cwd
    return resolveWorkspace(cwd || undefined)
  }

  return {
    listWorkspaces,
    scan,
    status,
    diff,
    commit,
    precheck,
    undoLastCommit,
    rollbackPlan,
    rollbackCommit,
    push,
    conflicts,
    readConflict,
    resolveConflict,
    resolveWhole,
    stage,
    aiResolve,
    aiBatchCommitMessage,
    aiCommitMessage,
    search,
    readFile,
    blame,
    saveFile,
    listFiles,
    packFiles,
    thirdPartyJars,
    packThirdParty,
    pullThirdParty,
    thirdPartyVersions,
    thirdPartySearch,
    thirdPartyRequirements,
    pageSimStatus,
    savePageSim,
    startPageSim,
    stopPageSim,
    scanPageSimPages,
    searchPageSim,
    quickStartPageSim,
    aiPageSimMock,
    openPageSim,
    findDefinition,
    readJarSource: readJarSourceView,
    ignore,
    restore,
    history,
    commitDetail,
    commitFiles,
    pendingCommits,
    compareBranch,
    cherryPick,
    toggleSkip,
    hiddenRepos,
    setRepoHidden,
    detectMaven,
    config,
    saveConfig,
    testConfigStorage,
    syncConfig,
    commonTables,
    saveCommonTable,
    deleteCommonTable,
    linkDatabaseTables,
    scanCodeTables,
    refreshCommonTables,
    databaseConfig,
    saveProjectDatabase,
    testProjectDatabase,
    mavenPlan,
    startMaven,
    mavenStatus,
    mavenCancel,
  startBatchMaven,
  batchMavenPlan,
  batchMavenStatus,
    batchMavenCancel,
    batchMavenRepack,
    batchMavenDiagnose,
    batchMavenHandoff,
    tasks,
    artifacts,
    packageUpdate,
    reveal,
    openFile,
    update,
    rebaseAction,
    sequenceAction,
    branches,
    checkout,
    createBranch,
    batchBranch,
    updateBranch,
    syncBranches,
    startBranchUpdate,
    startBranchSync,
    branchJobStatus,
    aiModelCatalog,
    setAiModel,
    health,
    sessionWorkspace,
    settings,
  }
}
