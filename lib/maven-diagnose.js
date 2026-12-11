/**
 * Turn a failed Maven log into a cause and the concrete fixes worth trying.
 *
 * The common failure on this kind of multi-module reactor is not "the code is
 * wrong": it is a stale sibling module. Either the up-stream module was never
 * installed into the local repository, or Maven cached a failed download and
 * refuses to retry it (`was cached in the local repository, resolution will not
 * be reattempted`), or the snapshot in ~/.m2 predates the source. All three look
 * identical to the user — "action 编译失败" — and all three are fixed by
 * cleaning, forcing an update, or deleting the stale artifact.
 *
 * Everything here is a pure function over the log text so it can be tested
 * against real Maven output without running Maven.
 */

const DEPENDENCY = /Could not (?:find|resolve|transfer|read) (?:artifact|dependencies|artifact descriptor)|Non-resolvable|was cached in the local repository|Failed to collect dependencies|Could not update|Plugin .* could not be resolved|Cannot access .* in (?:offline|central)/i
const COMPILE = /Compilation failure|maven-compiler-plugin|compilation error|compile error/i
const PLUGIN = /Failed to execute goal ([^\s:]+):([^\s:]+)(?::([^\s:]+))?/i
const ARTIFACT = /(?:Could not find artifact|Could not resolve artifact|Missing artifact|Cannot access|could not be resolved)\s*\(?([\w.-]+):([\w.-]+)(?::[\w.-]+)*:([\w.\-+]+)/i
const PROJECT = /on project ([^:]+):/
const SYMBOL_EN = /symbol:\s+(?:class|variable|method|interface|enum|field)\s+([A-Za-z_$][\w$]*)/i
// 中文输出（`符号: 变量 foo` / `符号: 类 Bar`）在老日志里可能是乱码，所以两种写法都试。
const SYMBOL_CN = /[符符]\s*号[:：]\s*(?:[类類]型?|变量|方法|字段|接口|枚举)\s+([A-Za-z_$][\w$]*)/
const PACKAGE_CN = /(?:程序包|软件包)\s+([\w.]+)\s+(?:不存在|没有)/
// `[ERROR] /D:/proj/src/Foo.java:[26,35] 找不到符号`
const SOURCE_LINE = /^\[ERROR\]\s+(.+?\.[A-Za-z0-9]+):\[(\d+),(\d+)\]\s*(.*)$/
/** Lines javac prints *after* the location: the symbol and the enclosing class. */
const SYMBOL_ANY = /symbol:\s+\S+\s+([A-Za-z_$][\w$]*)|符号[:：]\s*\S+\s+([A-Za-z_$][\w$]*)/
const LOCATION_ANY = /(?:location:|位置[:：])\s*(.+)$/

function firstMatch(list, pattern) {
  for (const line of list) {
    const match = pattern.exec(line)
    if (match) return match
  }
  return null
}

function unique(list) {
  return [...new Set(list.filter(Boolean))]
}

function basenameOf(file) {
  const parts = String(file || '').split('/')
  return parts[parts.length - 1] || String(file || '')
}

function symbolsOf(errors) {
  const found = []
  for (const line of errors) {
    const match = SYMBOL_EN.exec(line) || SYMBOL_CN.exec(line)
    if (match) found.push(match[1])
  }
  return unique(found)
}

function packagesOf(errors) {
  const found = []
  for (const line of errors) {
    const match = PACKAGE_CN.exec(line)
    if (match) found.push(match[1])
  }
  return unique(found)
}

function artifactOf(lines) {
  // Maven wraps long messages, so the coordinates can land on the line after
  // the [ERROR] prefix — search the whole log, not just the prefixed lines.
  const match = firstMatch(lines, ARTIFACT)
  if (!match) return null
  return { group: match[1], artifact: match[2], version: match[3] }
}

const SOURCE_EXTENSIONS = /\.(?:java|kt|kts|scala|groovy|js|jsx|ts|tsx|vue|xml|properties|yml|yaml)$/i

/**
 * One entry per javac complaint, with the file and 1-based position. The rest of
 * the Maven line is the message; javac then prints `符号:` / `位置:` on the two
 * following lines, so they are folded into the same entry. Without this the UI
 * can only show the raw multi-line log, and the user has to find the file by
 * hand among a few hundred [INFO] lines.
 */
export function issuesOf(lines) {
  const issues = []
  for (let index = 0; index < lines.length; index += 1) {
    const match = SOURCE_LINE.exec(String(lines[index]).trim())
    if (!match) continue
    const [, file, lineText, columnText, rest] = match
    if (!SOURCE_EXTENSIONS.test(file) && !/[/\\]/.test(file)) continue
    const issue = {
      file: file.replace(/\\/g, '/'),
      line: Number(lineText),
      column: Number(columnText),
      message: String(rest || '').trim(),
      symbol: '',
      location: '',
    }
    // javac puts the detail on the next one or two lines, still under [ERROR].
    for (let look = index + 1; look <= index + 2 && look < lines.length; look += 1) {
      const text = String(lines[look])
      if (!/^\s*\[ERROR\]/.test(text)) break
      const detail = text.replace(/^\s*\[ERROR\]\s?/, '').trim()
      if (!detail || SOURCE_LINE.test(`[ERROR] ${detail}`)) break
      const symbol = SYMBOL_ANY.exec(detail)
      const location = LOCATION_ANY.exec(detail)
      if (symbol) issue.symbol = issue.symbol || (symbol[1] || symbol[2] || '')
      else if (location) issue.location = issue.location || location[1].trim()
      else if (!issue.message) issue.message = detail
    }
    if (!issue.message && !issue.symbol) continue
    issues.push(issue)
  }
  // A file can repeat for every reference to the same missing class; the first
  // location is the useful one.
  const seen = new Set()
  return issues.filter(issue => {
    const key = `${issue.file}:${issue.line}:${issue.column}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** Fix descriptions the UI renders as buttons; ids are stable API. */
function buildFixes({ kind, artifact, symbols, packages, module }) {
  const fixes = []
  const forced = {
    id: 'update-snapshots',
    label: '强制更新快照（-U）',
    detail: 'Maven 会重新检查远程仓库里的 SNAPSHOT；本地缓存了失败记录时只能靠这一步翻篇。',
    args: '-U',
  }
  const clean = {
    id: 'clean-rebuild',
    label: '清理重编（clean install -U）',
    detail: '先删掉 target 里的旧 class，再整仓重编并刷新快照。改过源码但产物是旧的最常见。',
    goals: 'clean install',
    args: '-U',
  }

  if (artifact) {
    fixes.push({
      id: 'purge-local',
      label: `删掉本地仓库里的 ${artifact.artifact} 再重试`,
      detail: `删除 ${artifact.group}:${artifact.artifact}:${artifact.version} 的本地目录后重新构建；`
        + '本地 jar 损坏、或 Maven 记住了上次解析失败时，只有删掉才会重新下载。',
      args: '-U',
      purge: artifact,
    })
  }

  // Compiling one module is the cheapest way to answer "did my fix work?" when
  // the repo has a dozen modules and only one of them is broken.
  if (kind === 'compile' && module && !/[\s/\\]/.test(module)) {
    fixes.push({
      id: 'compile-module',
      label: `只编译 ${module}（快速验证）`,
      detail: `执行 mvn -pl ${module} compile -q：跳过其它模块和打包，只回答“改完还报不报错”。`
        + '编译通过后，再点“清理重编”出正式产物。',
      goals: 'compile',
      args: '-q',
      module,
    })
  }

  if (kind === 'compile') fixes.push(clean)
  else if (kind === 'dependency') fixes.push(forced)
  else fixes.push(forced)

  if (!fixes.some(fix => fix.id === 'clean-rebuild')) fixes.push(clean)
  if (!fixes.some(fix => fix.id === 'update-snapshots')) fixes.push(forced)

  if (symbols.length > 0 || packages.length > 0) {
    // A symbol that lives in a sibling module means that module's jar in ~/.m2
    // is older than the source anyone is compiling against.
    for (const fix of fixes) {
      if (fix.id === 'clean-rebuild') {
        fix.detail += `若 ${[...symbols, ...packages].slice(0, 3).join('、')} 来自你们自己的模块，`
          + '说明那个模块没有重新 install，先单独构建它再回来。'
      }
    }
  }

  return fixes.map((fix, index) => ({ ...fix, recommended: index === 0 }))
}

/**
 * @param {string} log raw Maven output
 * @param {{ name?: string }} [meta] repo display name, used in the wording only
 */
export function diagnoseMavenLog(log, meta = {}) {
  const text = String(log || '')
  const lines = text.split('\n')
  const errors = lines.filter(line => /\[ERROR\]|\[FATAL\]/.test(line))
  const name = String(meta.name || '').trim()

  const project = firstMatch(errors, PROJECT)?.[1] || ''
  const artifact = artifactOf(lines)
  const symbols = symbolsOf(errors)
  const packages = packagesOf(errors)
  const issues = issuesOf(lines)
  const plugin = firstMatch(errors, PLUGIN)
  const staleCache = /was cached in the local repository|resolution will not be reattempted/i.test(text)
  const failedModules = unique(lines
    .map(line => /^\[INFO\]\s+(\S+)\s+\.{3,}\s+FAILURE/.exec(line)?.[1]))
  const module = project || failedModules[0] || ''

  let kind = 'unknown'
  if (DEPENDENCY.test(text)) kind = 'dependency'
  else if (COMPILE.test(text)) kind = 'compile'
  else if (plugin) kind = 'plugin'
  else if (/BUILD FAILURE/.test(text)) kind = 'unknown'

  const subject = [name, module].filter(Boolean).join(' · ') || '这个仓库'
  let title = `${subject} 构建失败`
  let detail = '日志里没有认出明确的原因，先看下面的 [ERROR] 行。'

  if (kind === 'dependency') {
    title = artifact
      ? `依赖解析失败：${artifact.group}:${artifact.artifact}:${artifact.version}`
      : '依赖解析失败'
    detail = staleCache
      ? 'Maven 本地缓存了上次解析失败的结果，不会自动重试——要么加 -U，要么删掉那个构件的本地目录。'
      : '本地仓库里没有这个构件，或者只下了一半。先强制更新一次，再考虑删掉它的本地目录。'
  } else if (kind === 'compile') {
    const missing = symbols.length > 0
      ? `找不到符号 ${symbols.slice(0, 3).join('、')}`
      : (packages.length > 0 ? `程序包 ${packages.slice(0, 3).join('、')} 不存在` : '编译错误')
    title = `${subject} 编译失败：${missing}`
    const first = issues[0]
    const where = first ? `${basenameOf(first.file)}:${first.line}` : ''
    detail = where
      ? `编译在 ${where} 报错。先看下面的问题代码：本仓库里字段/方法没声明就改源码；`
        + '缺的是别的模块里的类，就先把那个模块 install 到本地仓库再回来。'
      : `多模块工程里这多半不是源码错：${symbols[0] || packages[0] || '那个类'} 所在的模块`
        + '没有重新 install，或者本地仓库里还是旧版快照。先清理重编，仍失败就单独构建那个模块。'
  } else if (kind === 'plugin') {
    title = `${subject} 插件执行失败`
    detail = plugin
      ? `失败目标：${plugin[1]}:${plugin[2]}${plugin[3] ? `:${plugin[3]}` : ''}。先看它后面的 [ERROR] 行。`
      : '先看 [ERROR] 行。'
  }

  return {
    kind,
    title,
    detail,
    module,
    symbols,
    packages,
    artifact,
    staleCache,
    failedModules,
    // File:line for every javac complaint — the UI turns these into links that
    // open the editor at the failing line instead of making the user hunt.
    issues,
    fixes: buildFixes({ kind, artifact, symbols, packages, module }),
    errorLines: errors.slice(-12),
  }
}
