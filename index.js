import { createCodeCommitService } from './lib/service.js'
import { ScmError } from './lib/util.js'

export const name = 'dsh-codecommit'
// `connection` is the only hard dependency: without its fetch route the panel
// has nothing to talk to. `workspaceRegistry` is resolved lazily through
// `ctx.get` (which reads the store without an inject requirement), so a host
// that renames or drops that service leaves us with an empty workspace list
// instead of a plugin that never applies.
export const inject = ['connection']

const API = '/api/codecommit'
const MAX_BODY_BYTES = 4 * 1024 * 1024

function json(body, status = 200) {
  return Response.json(body, {
    status,
    headers: {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}

// Tool calls hand the model the patch text; the row model is for the viewer and
// would only bloat the answer.
function patchStats(patch) {
  return {
    files: (patch?.files || []).length,
    added: patch?.added ?? 0,
    removed: patch?.removed ?? 0,
    ...(patch?.truncated ? { truncated: true } : {}),
  }
}

async function readJson(request) {
  const declared = Number(request.headers.get('content-length') || 0)
  if (declared > MAX_BODY_BYTES) {
    throw new ScmError('请求内容过大。', 'BODY_TOO_LARGE', 413)
  }
  const text = await request.text()
  if (text.length > MAX_BODY_BYTES) {
    throw new ScmError('请求内容过大。', 'BODY_TOO_LARGE', 413)
  }
  if (!text.trim()) return {}
  try {
    return JSON.parse(text)
  } catch {
    throw new ScmError('请求内容不是有效的 JSON。', 'INVALID_JSON', 400)
  }
}

function failure(error) {
  const status = Number.isInteger(error?.status) ? error.status : 500
  const detail = error?.detail
  // A few failures carry structured numbers (ahead/behind, upstream, the git
  // sentence) so the panel can offer 变基 / 合并 without parsing English text.
  const meta = detail && typeof detail === 'object' && !Array.isArray(detail)
    && JSON.stringify(detail).length <= 2_000
    ? detail
    : undefined
  return json({
    error: error?.message || '操作失败。',
    code: error?.code || 'INTERNAL_ERROR',
    detail: typeof detail === 'string' ? detail.slice(0, 8_000) : undefined,
    meta,
  }, status)
}

function installTools(ctx, service) {
  const output = {
    schema: { type: 'object', additionalProperties: true },
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
  }
  const properties = {
    action: {
      type: 'string',
      enum: ['scan', 'status', 'diff', 'commit', 'push', 'conflicts', 'conflict', 'resolve', 'search', 'readfile', 'definition', 'ignore', 'restore', 'update', 'rebase', 'sequence', 'branches', 'checkout', 'branchupdate', 'branchsync', 'branchcreate', 'branchbatch', 'history', 'commitdetail', 'compare', 'cherrypick', 'maven', 'mavenstatus', 'mavenbatch', 'batchstatus', 'batchrepack', 'batchdiagnose', 'batchhandoff', 'detectmaven', 'package'],
      description: 'scan: 扫描工作区；status: 仓库状态；diff: 文件差异；commit: 提交；push: 推送；conflicts: 冲突列表；conflict: 读取冲突详情；resolve: 应用解决结果；search: 搜索文件名或内容；readfile: 读取文件预览；definition: 查找代码标识符的定义；ignore: 写入忽略规则；restore: 撤销改动并把文件恢复到上次提交；update: 更新仓库；branches: 分支列表；checkout: 切换分支；branchupdate: 不切换分支、把某个本地分支快进到它的上游（便于优选前先更新）；branchsync: fetch 一次并把仓库里所有落后的本地分支快进到上游；history: 提交记录；commitdetail: 提交详情；compare: 对比分支；cherrypick: 优选提交；rebase: 变基冲突后的处理；sequence: 冲突解决后继续/中止优选（cherry-pick）、变基或回滚提交；maven: 启动 Maven install；mavenstatus: 查询 Maven 任务；mavenbatch: 按 pom 识别出的依赖顺序依次构建多个仓库并打包 .rar 更新包；batchstatus: 查询批量构建进度；batchrepack: 构建失败后不重新构建、直接用 target 里现有产物打包；batchdiagnose: 诊断批量构建失败的原因、报错文件行与跨仓库依赖，并给出修复动作；batchhandoff: 把失败日志、报错文件行和候选修复拼成一段排查提示词，可直接在新会话里交给 AI 处理；detectmaven: 自动识别 Maven 配置；package: 把多个仓库的 target 产物打成 .rar 更新包。',
    },
    workspaceDir: { type: 'string', description: '工作区绝对目录，省略时使用当前会话工作目录。' },
    upDepth: { type: 'integer', minimum: 0, maximum: 5, description: '扫描时从工作区向上几层找仓库，默认 0（只扫工作区）。' },
    repoDir: { type: 'string', description: 'Git 或 SVN 工作副本绝对目录。' },
    paths: { type: 'array', items: { type: 'string' }, description: '要提交的仓库相对路径。' },
    message: { type: 'string', description: '提交说明。' },
    push: { type: 'boolean', description: '提交后是否立即推送。' },
    file: { type: 'string', description: '仓库内文件相对路径。' },
    side: { type: 'string', enum: ['ours', 'theirs'], description: '整文件采用当前或传入版本。' },
    choices: {
      type: 'array',
      description: '逐冲突块的处理方式，每项 {index, choice: ours|theirs|both|custom, text?}。',
      items: { type: 'object', additionalProperties: true },
    },
    content: { type: 'string', description: '已经解决好的完整文件内容。' },
    stage: { type: 'boolean', description: '写入后是否标记为已解决。' },
    query: { type: 'string', description: '搜索关键词。' },
    mode: { type: 'string', enum: ['name', 'content'], description: '按文件名或文件内容搜索。' },
    scope: { type: 'string', enum: ['file', 'dir', 'ext'], description: '忽略单个文件、忽略它们所在的目录，或按后缀忽略（需要 extensions）。' },
    extensions: { type: 'array', items: { type: 'string' }, description: '要忽略的文件后缀，例如 xml、patch，会自动写成 *.xml 规则。' },
    untrack: { type: 'boolean', description: '忽略已跟踪文件时，是否同时停止跟踪并保留本地文件。' },
    line: { type: 'integer', description: '当前代码行的行号。' },
    word: { type: 'string', description: '要跳转定义的标识符。' },
    branch: { type: 'string', description: '要切换到的 Git 分支；branchcreate 时要创建的分支名。' },
    branchFrom: { type: 'string', description: 'branchcreate 的起点分支，默认当前分支。' },
    branchMode: { type: 'string', enum: ['switch', 'create'], description: 'branchbatch 的模式：switch 统一切过去（缺就从当前分支建），create 只补建不切换。' },
    branches: { type: 'array', items: { type: 'string' }, description: 'branchsync 要同步的分支列表，省略时同步全部本地分支。' },
    repos: { type: 'array', items: { type: 'string' }, description: 'branchbatch 要处理的仓库目录。' },
    job: { type: 'string', description: 'Maven 任务 ID。' },
    strategy: { type: 'string', enum: ['ff', 'rebase', 'merge'], description: '更新策略：ff 只允许快进；rebase 把本地提交变基到远端；merge 生成合并提交。' },
    rebaseAction: { type: 'string', enum: ['continue', 'abort', 'skip'], description: '变基冲突后的处理：continue 继续、abort 中止并回到原状态、skip 跳过当前提交。' },
    restoreSource: { type: 'string', enum: ['head', 'upstream'], description: '撤销改动回到哪个版本：head 上次提交（默认），upstream 远端分支（远端没有的文件会被删除）。' },
    hash: { type: 'string', description: '提交哈希或 SVN 版本号。' },
    commits: { type: 'array', items: { type: 'string' }, description: '要优选（cherry-pick）的提交哈希。' },
    repoDirs: { type: 'array', items: { type: 'string' }, description: '多个仓库目录，package 时一起收集 target 产物。' },
    packageName: { type: 'string', description: '更新包文件名（不含 .rar），省略时按时间命名。' },
    packageDir: { type: 'string', description: '更新包输出目录，默认是桌面的「更新包」文件夹。' },
  }

  ctx.effect(() => ctx.tools.register({
    name: 'codecommit',
    description: '查看和操作当前工作区内的 Git/SVN 仓库：扫描修改、读取差异和冲突、提交选定文件、推送，或应用冲突解决结果。提交和推送会直接修改本地仓库及远程分支。',
    output,
    parameters: {
      type: 'object',
      required: ['action'],
      additionalProperties: false,
      properties,
    },
    async execute(args = {}, exec = {}) {
      const sessionWorkspace = exec.agent?.id ? await service.sessionWorkspace(exec.agent.id) : null
      const workspace = args.workspaceDir || sessionWorkspace

      switch (args.action) {
        case 'scan':
          return service.scan({ workspace, upDepth: args.upDepth, refresh: true })
        case 'status':
          return service.status({ repo: args.repoDir })
        case 'diff': {
          // The tool answers a model, not the viewer: send the patch plus a
          // summary, not the parsed row model.
          const { patch, ...rest } = await service.diff({ repo: args.repoDir, path: args.file })
          return { ...rest, changes: patchStats(patch) }
        }
        case 'commit':
          return service.commit({
            repo: args.repoDir,
            paths: args.paths,
            message: args.message,
            push: args.push === true,
          })
        case 'push':
          return service.push({ repo: args.repoDir })
        case 'conflicts':
          return service.conflicts({ repo: args.repoDir })
        case 'conflict':
          return service.readConflict({ repo: args.repoDir, path: args.file })
        case 'resolve': {
          if (args.side) {
            return service.resolveWhole({ repo: args.repoDir, path: args.file, side: args.side })
          }
          return service.resolveConflict({
            repo: args.repoDir,
            path: args.file,
            choices: args.choices,
            content: args.content,
            stage: args.stage !== false,
          })
        }
        case 'search':
          return service.search({
            workspace,
            repo: args.repoDir,
            query: args.query,
            mode: args.mode,
          }, exec.signal)
        case 'readfile':
          return service.readFile({ repo: args.repoDir, path: args.file })
        case 'definition':
          return service.findDefinition({
            repo: args.repoDir,
            path: args.file,
            line: args.line,
            word: args.word,
          })
        case 'ignore':
          return service.ignore({
            repo: args.repoDir,
            paths: args.paths,
            scope: args.scope,
            extensions: args.extensions,
            untrack: args.untrack === true,
          })
        case 'restore':
          return service.restore({
            repo: args.repoDir,
            paths: args.paths,
            source: args.restoreSource,
          })
        case 'update':
          return service.update({ repo: args.repoDir, strategy: args.strategy })
        case 'rebase':
          return service.rebaseAction({ repo: args.repoDir, action: args.rebaseAction })
        case 'sequence':
          return service.sequenceAction({ repo: args.repoDir, action: args.rebaseAction })
        case 'branches':
          return service.branches({ repo: args.repoDir })
        case 'checkout':
          return service.checkout({ repo: args.repoDir, branch: args.branch })
        case 'branchupdate':
          return service.updateBranch({ repo: args.repoDir, branch: args.branch })
        case 'branchsync':
          return service.syncBranches({ repo: args.repoDir, branches: args.branches })
        case 'branchcreate':
          return service.createBranch({ repo: args.repoDir, name: args.branch, from: args.branchFrom })
        case 'branchbatch':
          return service.batchBranch({ repos: args.repos, branch: args.branch, mode: args.branchMode })
        case 'history':
          return service.history({ repo: args.repoDir, limit: 50 })
        case 'commitdetail': {
          const detail = await service.commitDetail({ repo: args.repoDir, hash: args.hash, revision: args.hash })
          const { patch, ...rest } = detail
          return { ...rest, changes: patchStats(patch) }
        }
        case 'compare':
          return service.compareBranch({ repo: args.repoDir, branch: args.branch, since: args.since })
        case 'cherrypick':
          return service.cherryPick({ repo: args.repoDir, commits: args.commits })
        case 'detectmaven':
          return service.detectMaven({ workspace })
        case 'maven':
          return service.startMaven({ repo: args.repoDir })
        case 'mavenstatus':
          return service.mavenStatus({ job: args.job })
        case 'mavenbatch':
          return service.startBatchMaven({
            repos: (args.repoDirs || []).map(repo => ({ repo })),
            directory: args.packageDir,
            name: args.packageName,
          })
        case 'batchstatus':
          return service.batchMavenStatus({ id: args.job })
        case 'batchrepack':
          return service.batchMavenRepack({ id: args.job })
        case 'batchdiagnose':
          return service.batchMavenDiagnose({ id: args.job })
        case 'batchhandoff':
          return service.batchMavenHandoff({ id: args.job })
        case 'package':
          return service.packageUpdate({
            repos: args.repoDirs,
            directory: args.packageDir,
            name: args.packageName,
          })
        default:
          throw new ScmError(`未知操作：${args.action}`, 'UNKNOWN_ACTION')
      }
    },
  }))
}

export function apply(ctx, config = {}) {
  const service = createCodeCommitService({ ctx, options: config })

  function route(path, methods, handler) {
    ctx.effect(() => ctx.connection.fetch.register({
      path: API + path,
      methods: Array.isArray(methods) ? methods : [methods],
      requestBody: 'buffered',
      async fetch(request) {
        try {
          if (request.method !== 'GET' && request.headers.get('X-CodeCommit-Action') !== '1') {
            return json({ error: '无效的操作请求。', code: 'ACTION_HEADER_REQUIRED' }, 403)
          }
          return await handler(request)
        } catch (error) {
          return failure(error)
        }
      },
    }))
  }

  route('/health', 'GET', async () => json(await service.health()))

  route('/ai/models', 'GET', async () => json(await service.aiModelCatalog()))

  route('/ai/model', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.setAiModel({ provider: body.provider, model: body.model }))
  })

  route('/workspaces', 'GET', async () => json({
    workspaces: await service.listWorkspaces(),
  }))

  route('/scan', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.scan({
      workspace: body.workspace,
      upDepth: body.upDepth,
      refresh: body.refresh === true,
    }))
  })

  route('/status', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.status({ repo: body.repo }))
  })

  route('/diff', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.diff({ repo: body.repo, path: body.path, staged: body.staged === true }))
  })

  route('/commit', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.commit({
      repo: body.repo,
      paths: body.paths,
      message: body.message,
      push: body.push === true,
      amend: body.amend === true,
      remote: body.remote,
    }))
  })

  route('/precheck', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.precheck({ repo: body.repo, paths: body.paths }))
  })

  route('/undo-commit', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.undoLastCommit({ repo: body.repo }))
  })

  route('/commit-rollback/plan', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.rollbackPlan({ repo: body.repo, hash: body.hash }))
  })

  route('/commit-rollback', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.rollbackCommit({
      repo: body.repo,
      hash: body.hash,
      action: body.action,
    }))
  })

  route('/push', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.push({ repo: body.repo, remote: body.remote }))
  })

  route('/conflicts', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.conflicts({ repo: body.repo }))
  })

  route('/conflict', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.readConflict({ repo: body.repo, path: body.path }))
  })

  route('/resolve', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.resolveConflict({
      repo: body.repo,
      path: body.path,
      choices: body.choices,
      content: body.content,
      stage: body.stage !== false,
      allowMarkers: body.allowMarkers === true,
    }))
  })

  route('/resolve-whole', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.resolveWhole({
      repo: body.repo,
      path: body.path,
      side: body.side,
    }))
  })

  route('/stage', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.stage({ repo: body.repo, path: body.path }))
  })

  route('/ai-resolve', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.aiResolve({ repo: body.repo, path: body.path }, request.signal))
  })

  route('/ai/commit-message', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.aiCommitMessage({ repo: body.repo, paths: body.paths }, request.signal))
  })

  route('/ai/batch-commit-message', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.aiBatchCommitMessage({ jobs: body.jobs }, request.signal))
  })

  route('/config', ['GET', 'POST'], async request => {
    if (request.method === 'GET') {
      const workspace = new URL(request.url, 'http://localhost').searchParams.get('workspace') || ''
      return json(await service.config({ workspace }))
    }
    const body = await readJson(request)
    return json(await service.saveConfig(body))
  })

  route('/config/test', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.testConfigStorage(body))
  })

  route('/config/sync', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.syncConfig(body))
  })

  route('/common-tables', 'GET', async request => {
    const workspace = new URL(request.url, 'http://localhost').searchParams.get('workspace') || ''
    return json(await service.commonTables({ workspace }))
  })

  route('/common-tables/save-table', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.saveCommonTable({
      workspace: body.workspace,
      table: body.table,
      originalName: body.originalName,
      originalSchema: body.originalSchema,
    }))
  })

  route('/common-tables/delete-table', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.deleteCommonTable({
      workspace: body.workspace,
      name: body.name,
      schema: body.schema,
    }))
  })

  route('/common-tables/link-db', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.linkDatabaseTables({
      workspace: body.workspace,
      config: body.config,
    }, request.signal))
  })

  route('/common-tables/scan-code', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.scanCodeTables({ workspace: body.workspace }, request.signal))
  })

  route('/common-tables/refresh', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.refreshCommonTables({
      workspace: body.workspace,
      tables: body.tables,
    }))
  })

  route('/common-tables/database', 'GET', async request => {
    const workspace = new URL(request.url, 'http://localhost').searchParams.get('workspace') || ''
    return json(await service.databaseConfig({ workspace }))
  })

  route('/common-tables/database/save', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.saveProjectDatabase({
      workspace: body.workspace,
      config: body.config,
    }))
  })

  route('/common-tables/database/test', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.testProjectDatabase({
      workspace: body.workspace,
      config: body.config,
    }))
  })

  route('/update', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.update({ repo: body.repo, strategy: body.strategy }))
  })

  route('/rebase', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.rebaseAction({ repo: body.repo, action: body.action }))
  })

  route('/sequence', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.sequenceAction({ repo: body.repo, action: body.action }))
  })

  route('/branches', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.branches({ repo: body.repo }))
  })

  route('/checkout', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.checkout({ repo: body.repo, branch: body.branch, stash: body.stash === true }))
  })

  route('/branch/create', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.createBranch({
      repo: body.repo,
      name: body.name,
      from: body.from,
      checkout: body.checkout === true,
    }))
  })

  route('/branch/batch', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.batchBranch({
      repos: body.repos,
      branch: body.branch,
      mode: body.mode,
      stash: body.stash === true,
    }))
  })

  route('/branch/update', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.updateBranch({ repo: body.repo, branch: body.branch }))
  })

  route('/branch/sync', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.syncBranches({ repo: body.repo, branches: body.branches }))
  })

  // Progress-tracked variants: start returns a job id, the panel polls
  // /branch/job to show each step (credential lookup, fetch, fast-forward).
  route('/branch/update/start', 'POST', async request => {
    const body = await readJson(request)
    return json(service.startBranchUpdate({ repo: body.repo, branch: body.branch }))
  })

  route('/branch/sync/start', 'POST', async request => {
    const body = await readJson(request)
    return json(service.startBranchSync({ repo: body.repo, branches: body.branches }))
  })

  route('/branch/job', 'POST', async request => {
    const body = await readJson(request)
    return json(service.branchJobStatus({ id: body.id }))
  })

  route('/history', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.history({
      repo: body.repo,
      limit: body.limit,
      skip: body.skip,
      branch: body.branch,
      query: body.query,
    }))
  })

  route('/commit-detail', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.commitDetail({
      repo: body.repo,
      hash: body.hash,
      revision: body.revision,
    }))
  })

  route('/commit-files', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.commitFiles({ repo: body.repo, hash: body.hash }))
  })

  route('/pending', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.pendingCommits({ repo: body.repo, limit: body.limit }))
  })

  route('/branch/compare', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.compareBranch({ repo: body.repo, branch: body.branch, since: body.since }))
  })

  route('/skip-commit', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.toggleSkip({
      repo: body.repo,
      hash: body.hash,
      skipped: typeof body.skipped === 'boolean' ? body.skipped : undefined,
    }))
  })

  route('/hidden-repos', ['GET', 'POST'], async request => {
    if (request.method === 'GET') return json(await service.hiddenRepos())
    const body = await readJson(request)
    return json(await service.setRepoHidden({
      repo: body.repo,
      hidden: typeof body.hidden === 'boolean' ? body.hidden : undefined,
    }))
  })

  route('/cherry-pick', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.cherryPick({ repo: body.repo, commits: body.commits }))
  })

  route('/maven/detect', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.detectMaven({ workspace: body.workspace }))
  })

  route('/maven/plan', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.mavenPlan({ repo: body.repo }))
  })

  route('/maven/start', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.startMaven({ repo: body.repo }))
  })

  route('/maven/status', 'POST', async request => {
    const body = await readJson(request)
    return json(service.mavenStatus({ job: body.job }))
  })

  route('/maven/cancel', 'POST', async request => {
    const body = await readJson(request)
    return json(service.mavenCancel({ job: body.job }))
  })

  route('/tasks', 'POST', async () => json(service.tasks()))

  route('/batch/maven/plan', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.batchMavenPlan({ repos: body.repos }))
  })

  route('/batch/maven/start', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.startBatchMaven({
      repos: body.repos,
      directory: body.directory,
      name: body.name,
    }))
  })

  route('/batch/maven/status', 'POST', async request => {
    const body = await readJson(request)
    return json(service.batchMavenStatus({ id: body.id }))
  })

  route('/batch/maven/cancel', 'POST', async request => {
    const body = await readJson(request)
    return json(service.batchMavenCancel({ id: body.id }))
  })

  route('/batch/maven/repack', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.batchMavenRepack({
      id: body.id,
      includeFailed: body.includeFailed,
    }))
  })

  route('/batch/maven/diagnose', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.batchMavenDiagnose({ id: body.id }))
  })

  route('/batch/maven/handoff', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.batchMavenHandoff({ id: body.id }))
  })

  route('/artifacts', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.artifacts({ repo: body.repo }))
  })

  route('/package', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.packageUpdate({
      repos: body.repos,
      directory: body.directory,
      name: body.name,
    }))
  })

  route('/reveal', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.reveal({ path: body.path }))
  })

  route('/open-file', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.openFile({ repo: body.repo, path: body.path }))
  })

  route('/search', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.search({
      workspace: body.workspace,
      repo: body.repo,
      query: body.query,
      mode: body.mode,
      limit: body.limit,
    }, request.signal))
  })

  route('/file', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.readFile({ repo: body.repo, path: body.path }))
  })

  route('/file/save', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.saveFile({
      repo: body.repo,
      path: body.path,
      lines: body.lines,
      eol: body.eol,
      finalNewline: body.finalNewline,
    }))
  })

  route('/blame', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.blame({ repo: body.repo, path: body.path }))
  })

  route('/files', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.listFiles({ repo: body.repo }))
  })

  route('/files/pack', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.packFiles({
      repo: body.repo,
      paths: body.paths,
      since: body.since,
      until: body.until,
      directory: body.directory,
    }))
  })

  route('/thirdparty-jars', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.thirdPartyJars({
      workspace: body.workspace,
      upDepth: body.upDepth,
    }))
  })

  route('/thirdparty-jars/pack', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.packThirdParty({
      workspace: body.workspace,
      items: body.items,
      directory: body.directory,
    }))
  })

  route('/thirdparty-jars/pull', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.pullThirdParty({
      workspace: body.workspace,
      upDepth: body.upDepth,
      groupId: body.groupId,
      artifactId: body.artifactId,
      version: body.version,
      series: body.series,
      global: body.global === true,
      preferLatest: body.preferLatest,
      fileName: body.fileName,
    }))
  })

  route('/thirdparty-jars/search', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.thirdPartySearch({
      workspace: body.workspace,
      upDepth: body.upDepth,
      query: body.query,
    }))
  })

  route('/thirdparty-jars/versions', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.thirdPartyVersions({
      workspace: body.workspace,
      upDepth: body.upDepth,
      groupId: body.groupId,
      artifactId: body.artifactId,
      series: body.series,
    }))
  })

  route('/page-sim/status', 'POST', async () => json(await service.pageSimStatus()))

  route('/page-sim/save', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.savePageSim({ config: body.config }))
  })

  route('/page-sim/start', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.startPageSim({ config: body.config }))
  })

  route('/page-sim/stop', 'POST', async () => json(await service.stopPageSim()))

  route('/page-sim/pages', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.scanPageSimPages({ pagesDir: body.pagesDir }))
  })

  route('/page-sim/search', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.searchPageSim({
      workspace: body.workspace,
      pagesDir: body.pagesDir,
      query: body.query,
      limit: body.limit,
      includeWorkspace: Boolean(body.includeWorkspace),
    }))
  })

  route('/page-sim/quick-start', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.quickStartPageSim({ absPath: body.absPath, workspace: body.workspace }))
  })

  route('/page-sim/ai-mock', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.aiPageSimMock({ absPath: body.absPath, workspace: body.workspace }, request.signal))
  })

  route('/page-sim/open', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.openPageSim({ url: body.url }))
  })

  route('/thirdparty-jars/requirements', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.thirdPartyRequirements({
      groupId: body.groupId,
      artifactId: body.artifactId,
      minVersion: body.minVersion,
      minBuiltAt: body.minBuiltAt,
      note: body.note,
      remove: body.remove === true,
    }))
  })

  route('/definition', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.findDefinition({
      repo: body.repo,
      path: body.path,
      virtualPath: body.virtualPath,
      jar: body.jar,
      jarEntry: body.jarEntry,
      line: body.line,
      word: body.word,
      lineText: body.lineText,
    }))
  })

  route('/jar/source', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.readJarSource({
      jar: body.jar,
      entry: body.entry,
    }))
  })

  route('/ignore', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.ignore({
      repo: body.repo,
      paths: body.paths,
      scope: body.scope,
      extensions: body.extensions,
      presets: body.presets,
      untrack: body.untrack === true,
    }))
  })

  route('/restore', 'POST', async request => {
    const body = await readJson(request)
    return json(await service.restore({
      repo: body.repo,
      paths: body.paths,
      source: body.source,
    }))
  })

  if (typeof ctx.inject === 'function') {
    ctx.inject(['tools'], toolCtx => installTools(toolCtx, service))
  } else if (ctx.tools?.register) {
    installTools(ctx, service)
  }
}
