/**
 * Turn a failed Maven run into a prompt for the DSH conversation.
 *
 * The panel used to call the model itself (`batchMavenAi`). That was the wrong
 * shape for the job: a model with no tools can only guess, and a thinking model
 * can burn the whole completion budget before writing anything. The DSH session
 * it hands the prompt to *does* have tools — read, grep, run mvn, edit — so the
 * prompt only has to carry the facts it cannot cheaply rediscover: which repo,
 * which module, which lines javac complained about, and what was already tried.
 *
 * Everything here is a pure function over the log and the diagnosis so the
 * wording can be tested without a provider or a workspace.
 */

const MAX_LOG_LINES = 80
const MAX_ISSUES = 8
const MAX_FIXES = 4

/**
 * Keep the lines that explain the failure: several hundred `[INFO]` lines can
 * sit between the cause and the `[ERROR]` that reports it.
 */
export function pickFailedLog(log, limit = MAX_LOG_LINES) {
  const lines = String(log ?? '').split('\n')
  const picked = lines.filter(line => /\[ERROR\]|\[FATAL\]|BUILD FAILURE/i.test(line))
  if (picked.length === 0) return lines.slice(-limit).join('\n')
  const tail = picked.slice(-limit)
  return tail.length < picked.length
    ? `（前面还有 ${picked.length - tail.length} 行错误，已省略）\n${tail.join('\n')}`
    : tail.join('\n')
}

function issueLine(issue) {
  const where = issue.file || issue.path
  const column = issue.column ? `:${issue.column}` : ''
  const message = issue.message || (issue.symbol ? `找不到符号 ${issue.symbol}` : '编译错误')
  return `- ${where}:${issue.line}${column} ${message}`
}

function fixLine(fix) {
  const detail = String(fix.detail || '').replace(/\s+/g, ' ').trim()
  return `- ${fix.label}${detail ? `：${detail}` : ''}`
}

/**
 * @param {object} input
 * @param {string} input.repoPath absolute path of the repo that failed
 * @param {string} [input.repoName] display name of the repo
 * @param {object} [input.diagnosis] result of diagnoseMavenLog(), already located
 * @param {string} [input.log] raw Maven output
 */
export function buildHandoffPrompt({ repoPath, repoName, diagnosis, log }) {
  const name = String(repoName || '').trim() || String(repoPath || '').split(/[\\/]/).pop()
  const path = String(repoPath || '').replace(/\\/g, '/')
  const issues = (diagnosis?.issues || []).slice(0, MAX_ISSUES)
  const fixes = (diagnosis?.fixes || []).slice(0, MAX_FIXES)
  const module = String(diagnosis?.module || '').trim()

  const symptom = [
    diagnosis?.kind === 'dependency' ? '依赖解析失败' : '',
    diagnosis?.kind === 'compile' ? '编译失败' : '',
    diagnosis?.kind === 'plugin' ? '插件执行失败' : '',
    diagnosis?.symbols?.length ? `找不到符号 ${diagnosis.symbols.slice(0, 5).join('、')}` : '',
    diagnosis?.packages?.length ? `程序包不存在 ${diagnosis.packages.slice(0, 3).join('、')}` : '',
    diagnosis?.artifact
      ? `缺失构件 ${diagnosis.artifact.group}:${diagnosis.artifact.artifact}:${diagnosis.artifact.version}`
      : '',
  ].filter(Boolean).join('；')

  const blocks = [
    `Maven 构建失败了，请直接动手定位并修好，不要只给建议。`,
    '',
    '## 仓库',
    `名称：${name}`,
    `路径：${path}`,
    module ? `失败模块：${module}` : '',
    '',
    '## 现象',
    symptom || diagnosis?.title || '构建失败，具体情况见下面的错误行。',
    diagnosis?.detail ? `插件判断：${diagnosis.detail}` : '',
    '',
    '## 错误行（mvn install 日志节选）',
    '```',
    pickFailedLog(log),
    '```',
    '',
    issues.length > 0
      ? `## 报错位置（绝对路径:行）\n${issues.map(issueLine).join('\n')}`
      : '',
    '',
    fixes.length > 0
      ? `## 插件给出的候选修复（仅供参考，先验证再照做）\n${fixes.map(fixLine).join('\n')}`
      : '',
    '',
    '## 要求',
    '1. 先读上面列出的文件，确认是源码里真缺东西，还是某个上游模块装进本地仓库的 jar 过期。',
    '2. 缺的类或方法在别的模块/仓库时，先在那个仓库 `git pull` 再 `mvn install`，然后回到本仓库构建；只在本仓库 `mvn clean` 不会修好它。',
    module
      ? `3. 改完先用 \`mvn -pl ${module} -am compile\` 快速验证，通过了再 \`mvn clean install -U\`。`
      : '3. 改完先 `mvn -pl <改动模块> -am compile` 快速验证，通过了再 `mvn clean install -U`。',
    `4. 命令的 cwd 用上面的仓库路径；不要改与本错误无关的文件。`,
    '5. 结束时说清楚：根因是什么、改了哪些文件、还剩什么需要我确认。',
  ]
  return blocks.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}
