import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, open as openFile, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { ScmError, clampText, mapLimit, run } from './util.js'

const MAX_DEFINITIONS = 4
const ENTRY_SUFFIXES = ['.class']

/** Expand a leading `~` in a configured path. */
export function expandHome(value, home = homedir()) {
  const raw = String(value || '').trim()
  if (!raw) return ''
  if (raw === '~') return home
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return join(home, raw.slice(2))
  return raw
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// ---------------------------------------------------------------------------
// Minimal ZIP reader
// ---------------------------------------------------------------------------
// A jar is a zip; reading only the end-of-central-directory + central directory
// lets the lookup check hundreds of jars in ~/.m2 without loading them whole.
// ZIP64 archives are skipped (Maven jars in practice stay under 4GB).

async function readRange(handle, position, length) {
  const size = Math.max(0, Number(length) || 0)
  const buffer = Buffer.alloc(size)
  let offset = 0
  while (offset < size) {
    const { bytesRead } = await handle.read(buffer, offset, size - offset, position + offset)
    if (!bytesRead) break
    offset += bytesRead
  }
  return offset === size ? buffer : buffer.subarray(0, offset)
}

/**
 * Parse a zip central directory and return `name -> { method, compSize, localOffset }`
 * for entries ending with one of `suffixes`.
 */
export async function readZipIndex(jarPath, suffixes = ENTRY_SUFFIXES) {
  const handle = await openFile(jarPath, 'r')
  try {
    const { size } = await handle.stat()
    if (size < 22) return new Map()
    const tailSize = Math.min(size, 65_557)
    const tail = await readRange(handle, size - tailSize, tailSize)
    let eocd = -1
    for (let i = tail.length - 22; i >= 0; i -= 1) {
      if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
    }
    if (eocd < 0) return new Map()
    const cdSize = tail.readUInt32LE(eocd + 12)
    const cdOffset = tail.readUInt32LE(eocd + 16)
    if (cdSize === 0xFFFFFFFF || cdOffset === 0xFFFFFFFF) return new Map()
    const cd = await readRange(handle, cdOffset, cdSize)
    const entries = new Map()
    let at = 0
    while (at + 46 <= cd.length) {
      if (cd.readUInt32LE(at) !== 0x02014b50) break
      const method = cd.readUInt16LE(at + 10)
      const modTime = cd.readUInt16LE(at + 12)
      const modDate = cd.readUInt16LE(at + 14)
      const compSize = cd.readUInt32LE(at + 20)
      const nameLen = cd.readUInt16LE(at + 28)
      const extraLen = cd.readUInt16LE(at + 30)
      const commentLen = cd.readUInt16LE(at + 32)
      const localOffset = cd.readUInt32LE(at + 42)
      const name = cd.toString('utf8', at + 46, at + 46 + nameLen)
      at += 46 + nameLen + extraLen + commentLen
      if (!suffixes.some(suffix => name.endsWith(suffix))) continue
      entries.set(name, { method, compSize, localOffset, modTime, modDate })
    }
    return entries
  } finally {
    await handle.close()
  }
}

/** Extract one entry from a jar (method 0 stored or 8 deflated). */
export async function readZipEntry(jarPath, entry) {
  const handle = await openFile(jarPath, 'r')
  try {
    const head = await readRange(handle, entry.localOffset, 30)
    if (head.length < 30 || head.readUInt32LE(0) !== 0x04034b50) {
      throw new ScmError('jar 文件头无效，无法读取这个类。', 'JAR_INVALID', 409)
    }
    const nameLen = head.readUInt16LE(26)
    const extraLen = head.readUInt16LE(28)
    const dataStart = entry.localOffset + 30 + nameLen + extraLen
    const raw = await readRange(handle, dataStart, entry.compSize)
    if (entry.method === 0) return raw
    if (entry.method === 8) return inflateRawSync(raw)
    throw new ScmError(`这个 jar 使用了不支持的压缩方式（${entry.method}）。`, 'JAR_UNSUPPORTED', 409)
  } finally {
    await handle.close()
  }
}

// ---------------------------------------------------------------------------
// Locating jars under the local Maven repository
// ---------------------------------------------------------------------------

const indexCache = new Map() // `${jar}|${suffixes}` -> { mtimeMs, size, entries }
const jarListCache = new Map() // root -> { at, jars }

async function indexOf(jarPath, suffixes = ENTRY_SUFFIXES) {
  const key = `${jarPath}|${suffixes.join(',')}`
  const cached = indexCache.get(key)
  // Trust an index for a short window: stat-ing every jar in a 4000-jar
  // repository on every click costs more than the lookup itself.
  if (cached && Date.now() - cached.checkedAt < 30_000) return cached.entries
  const info = await stat(jarPath).catch(() => null)
  if (!info?.isFile()) return new Map()
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
    cached.checkedAt = Date.now()
    return cached.entries
  }
  const entries = await readZipIndex(jarPath, suffixes).catch(() => new Map())
  // Bound the cache: entries maps are small, but a long-running host can open
  // a lot of jars over time.
  if (indexCache.size > 6_000) indexCache.clear()
  indexCache.set(key, { mtimeMs: info.mtimeMs, size: info.size, entries, checkedAt: Date.now() })
  return entries
}

async function listJars(root) {
  const cached = jarListCache.get(root)
  if (cached && Date.now() - cached.at < 30_000) return cached.jars
  const jars = []
  async function walk(dir, depth) {
    if (depth > 16) return
    let items
    try {
      items = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const item of items) {
      const full = join(dir, item.name)
      if (item.isDirectory()) {
        await walk(full, depth + 1)
      } else if (item.isFile() && item.name.endsWith('.jar') && !/-(?:sources|javadoc|tests)\.jar$/i.test(item.name)) {
        jars.push(full)
      }
    }
  }
  await walk(root, 0)
  jarListCache.set(root, { at: Date.now(), jars })
  return jars
}

/**
 * Maven's local repository root(s): explicit config, `~/.m2/settings.xml`
 * `<localRepository>`, and the default `~/.m2/repository`.
 */
export async function localRepositoryFromSettings(filePath) {
  if (!filePath) return ''
  try {
    const settings = await readFile(filePath, 'utf8')
    const match = /<localRepository>\s*([^<]+?)\s*<\/localRepository>/i.exec(settings)
    if (!match) return ''
    return match[1].replace(/\$\{user\.home\}/gi, homedir()).trim()
  } catch {
    return ''
  }
}

export async function resolveLocalRoots(configured = '', extraRoots = []) {
  const roots = []
  const add = value => {
    const expanded = expandHome(value)
    if (expanded && !roots.includes(expanded)) roots.push(expanded)
  }
  add(configured)
  for (const extra of extraRoots) add(extra)
  add(await localRepositoryFromSettings(join(homedir(), '.m2', 'settings.xml')))
  add(join(homedir(), '.m2', 'repository'))
  return roots
}

// Reading a central directory is one open + two small reads; doing thousands
// of jars serially is what made a cold lookup take a minute on a fat ~/.m2.
const JAR_SCAN_CONCURRENCY = 32

async function findClassEntries(candidate, roots, limit = MAX_DEFINITIONS) {
  const { simple, fqcn } = candidate
  const exactPath = fqcn ? `${fqcn.replace(/\./g, '/')}.class` : ''
  const simplePath = `${simple}.class`
  for (const root of roots) {
    const jars = await listJars(root)
    if (jars.length === 0) continue
    const found = await mapLimit(jars, JAR_SCAN_CONCURRENCY, async jar => {
      const entries = await indexOf(jar)
      if (entries.size === 0) return null
      const match = exactPath
        ? (entries.has(exactPath) ? exactPath : '')
        : entries.has(simplePath) ? simplePath
          : [...entries.keys()].find(name => name.endsWith(`/${simplePath}`)) || ''
      if (!match) return null
      return {
        jar,
        entry: match,
        fqcn: match.slice(0, -'.class'.length).replace(/\//g, '.'),
        simple,
      }
    })
    const hits = found.filter(Boolean)
    // Keep the first repository that has the class: other local repos are
    // fallbacks (an unconfigured workspace next to a configured project, etc.),
    // not extra versions that should slow the lookup or crowd the result list.
    if (hits.length > 0) return hits.slice(0, limit)
  }
  return []
}

// ---------------------------------------------------------------------------
// Decompiler discovery
// ---------------------------------------------------------------------------

let decompilerMemo = { key: '', value: null }

function javaUnderRoot(root) {
  const candidates = process.platform === 'win32'
    ? [join(root, 'jbr', 'bin', 'java.exe'), join(root, 'jbr', 'bin', 'java'), join(root, 'bin', 'java.exe'), join(root, 'bin', 'java')]
    : [
      join(root, 'jbr', 'bin', 'java'),
      join(root, 'Contents', 'jbr', 'Contents', 'Home', 'bin', 'java'),
      join(root, 'bin', 'java'),
    ]
  return candidates.find(path => existsSync(path)) || ''
}

function defaultJava() {
  const home = expandHome(process.env.JAVA_HOME || '')
  if (home) {
    const name = process.platform === 'win32' ? 'java.exe' : 'java'
    const candidate = join(home, 'bin', name)
    if (existsSync(candidate)) return candidate
  }
  return 'java'
}

function defaultJavap() {
  const home = expandHome(process.env.JAVA_HOME || '')
  if (home) {
    const name = process.platform === 'win32' ? 'javap.exe' : 'javap'
    const candidate = join(home, 'bin', name)
    if (existsSync(candidate)) return candidate
  }
  return 'javap'
}

function decompilerJarIn(product) {
  const candidates = [
    join(product, 'plugins', 'java-decompiler', 'lib', 'java-decompiler.jar'),
    join(product, 'Contents', 'plugins', 'java-decompiler', 'lib', 'java-decompiler.jar'),
  ]
  return candidates.find(path => existsSync(path)) || ''
}

async function readSubdirs(dir) {
  try {
    return (await readdir(dir, { withFileTypes: true })).filter(item => item.isDirectory()).map(item => join(dir, item.name))
  } catch {
    return []
  }
}

/**
 * IntelliJ IDEA ships Fernflower (`plugins/java-decompiler/lib/java-decompiler.jar`)
 * with a matching JBR, so it is the usual decompiler on a Java developer's
 * machine. Look in the common install locations without walking the disk.
 */
async function findIdeaDecompilerJar() {
  const products = []
  if (process.platform === 'win32') {
    for (const env of ['ProgramFiles', 'ProgramFiles(x86)']) {
      const base = process.env[env]
      if (base) {
        for (const product of await readSubdirs(join(base, 'JetBrains'))) products.push(product)
      }
    }
    const local = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
    const programs = await readSubdirs(join(local, 'Programs'))
    for (const dir of programs) {
      if (/idea|intellij/i.test(basename(dir))) products.push(dir)
    }
    const toolbox = join(local, 'JetBrains', 'Toolbox', 'apps')
    for (const product of await readSubdirs(toolbox)) {
      for (const channel of await readSubdirs(product)) {
        if (!/^ch-/i.test(basename(channel))) continue
        for (const build of await readSubdirs(channel)) products.push(build)
      }
    }
  } else if (process.platform === 'darwin') {
    for (const product of await readSubdirs('/Applications')) {
      if (/intellij|idea/i.test(basename(product))) products.push(product)
    }
  } else {
    for (const base of ['/opt', '/usr/local']) {
      for (const product of await readSubdirs(base)) {
        if (/idea|intellij/i.test(basename(product))) products.push(product)
      }
    }
    const toolbox = join(homedir(), '.local', 'share', 'JetBrains', 'Toolbox', 'apps')
    for (const product of await readSubdirs(toolbox)) {
      for (const channel of await readSubdirs(product)) {
        if (!/^ch-/i.test(basename(channel))) continue
        for (const build of await readSubdirs(channel)) products.push(build)
      }
    }
  }
  for (const product of products) {
    const jar = decompilerJarIn(product)
    if (jar) return { jar, java: javaUnderRoot(product) }
  }
  return null
}

/** Find a usable decompiler (Fernflower from IDEA / env override, else javap). */
export async function resolveDecompiler(options = {}) {
  const envJar = options.decompilerJar || process.env.DSH_CODECOMMIT_DECOMPILER_JAR || ''
  const envJava = options.java || process.env.DSH_CODECOMMIT_DECOMPILER_JAVA || ''
  const key = `${envJar}|${envJava}`
  if (decompilerMemo.key === key && decompilerMemo.value) return decompilerMemo.value

  let found = null
  if (envJar && existsSync(envJar)) {
    const rootMatch = /^(.*)[\\/]plugins[\\/]java-decompiler[\\/]lib[\\/]java-decompiler\.jar$/i.exec(envJar)
    const java = envJava && existsSync(envJava) ? envJava
      : (rootMatch && javaUnderRoot(rootMatch[1])) || defaultJava()
    found = { kind: 'fernflower', java, jar: envJar }
  } else {
    const idea = await findIdeaDecompilerJar()
    if (idea) {
      found = { kind: 'fernflower', java: envJava || idea.java || defaultJava(), jar: idea.jar }
    } else {
      found = { kind: 'javap', javap: defaultJavap() }
    }
  }
  decompilerMemo = { key, value: found }
  return found
}

// ---------------------------------------------------------------------------
// Decompiling one class (with disk cache)
// ---------------------------------------------------------------------------

const decompileInflight = new Map()

async function readFirstJava(dir) {
  let items
  try {
    items = await readdir(dir, { withFileTypes: true })
  } catch {
    return ''
  }
  for (const item of items) {
    const full = join(dir, item.name)
    if (item.isDirectory()) {
      const nested = await readFirstJava(full)
      if (nested) return nested
    } else if (item.isFile() && item.name.endsWith('.java')) {
      return readFile(full, 'utf8')
    }
  }
  return ''
}

function decompileCacheDir() {
  return process.env.DSH_CODECOMMIT_DECOMPILE_CACHE || join(homedir(), '.dsh-codecommit', 'decompile-cache')
}

async function trySourceJar(jar, entry) {
  const sourceJar = jar.replace(/\.jar$/i, '-sources.jar')
  if (sourceJar === jar || !existsSync(sourceJar)) return null
  const javaEntry = entry.replace(/\.class$/, '.java')
  const entries = await indexOf(sourceJar, ['.java'])
  const meta = entries.get(javaEntry)
  if (!meta) return null
  const bytes = await readZipEntry(sourceJar, meta).catch(() => null)
  return bytes ? bytes.toString('utf8') : null
}

function validateJarInput(jar, entry) {
  const jarPath = String(jar || '').trim()
  const entryPath = String(entry || '').trim()
  if (!jarPath || !/\.jar$/i.test(jarPath)) {
    throw new ScmError('需要指定一个 .jar 文件。', 'JAR_INVALID', 400)
  }
  if (!entryPath || !/^[A-Za-z0-9_$./-]+\.class$/.test(entryPath) || entryPath.split('/').includes('..')) {
    throw new ScmError('jar 内的类路径无效。', 'JAR_INVALID', 400)
  }
  return { jarPath, entryPath }
}

/**
 * Return the Java source of one class inside a jar: `-sources.jar` if present,
 * otherwise Fernflower (via IDEA or env), with a javap disassembly fallback.
 */
export async function readJarSourceFile(input = {}) {
  const { jarPath, entryPath } = validateJarInput(input.jar, input.entry)
  const info = await stat(jarPath).catch(() => null)
  if (!info?.isFile()) throw new ScmError('jar 文件不存在。', 'JAR_NOT_FOUND', 404)
  const className = entryPath.slice(0, -'.class'.length).replace(/\//g, '.')

  const fromSources = await trySourceJar(jarPath, entryPath)
  if (fromSources !== null) {
    return { text: fromSources, className, decompiler: 'sources', note: '来自附带的 -sources.jar 源码' }
  }

  const decompiler = await resolveDecompiler(input)
  if (!decompiler) {
    throw new ScmError('没有找到可用的 Java 反编译器。', 'NO_DECOMPILER', 409)
  }

  if (decompiler.kind === 'javap') {
    const result = await run(decompiler.javap, ['-p', '-c', '-constants', '-cp', jarPath, className], {
      timeout: 60_000,
      maxBuffer: 8 * 1024 * 1024,
    })
    if (!result.ok) {
      throw new ScmError(
        `没有找到 Fernflower 反编译器，javap 反汇编也失败了：${clampText(result.stderr || result.stdout || '未知错误', 300).text}`,
        'NO_DECOMPILER',
        409,
      )
    }
    const text = `// 未找到 Java 反编译器（如 IntelliJ IDEA 自带的 Fernflower），以下为 javap 字节码反汇编。\n// 想查看完整 Java 源码：安装 IntelliJ IDEA，或设置环境变量 DSH_CODECOMMIT_DECOMPILER_JAR 指向 java-decompiler.jar。\n\n${result.stdout}`
    return { text, className, decompiler: 'javap', note: 'javap 字节码反汇编' }
  }

  const hash = createHash('sha1')
    .update(`${jarPath}|${entryPath}|${info.mtimeMs}|${info.size}|${decompiler.jar}`)
    .digest('hex')
  const cacheDir = decompileCacheDir()
  const cachedFile = join(cacheDir, `${hash}.java`)
  try {
    const cached = await readFile(cachedFile, 'utf8')
    if (cached) return { text: cached, className, decompiler: 'fernflower', cached: true }
  } catch {
    // First time for this jar entry.
  }

  if (decompileInflight.has(cachedFile)) return decompileInflight.get(cachedFile)
  const job = (async () => {
    const entries = await indexOf(jarPath)
    const meta = entries.get(entryPath)
    if (!meta) throw new ScmError('jar 内没有这个类文件。', 'JAR_ENTRY_MISSING', 404)
    const bytes = await readZipEntry(jarPath, meta)
    const work = join(cacheDir, `${hash}.work`)
    const classFile = join(work, entryPath)
    await mkdir(dirname(classFile), { recursive: true })
    await writeFile(classFile, bytes)
    const outDir = join(work, 'out')
    await mkdir(outDir, { recursive: true })
    const result = await run(decompiler.java, [
      '-cp', decompiler.jar,
      'org.jetbrains.java.decompiler.main.decompiler.ConsoleDecompiler',
      '-dgs=true',
      classFile,
      outDir,
    ], { timeout: 90_000, maxBuffer: 4 * 1024 * 1024 })
    if (!result.ok) {
      const reason = clampText(result.stderr || result.stdout || '未知错误', 500).text
      throw new ScmError(`反编译失败：${reason}`, 'DECOMPILE_FAILED', 409)
    }
    const text = await readFirstJava(outDir)
    if (!text) throw new ScmError('反编译器没有产出源码。', 'DECOMPILE_FAILED', 409)
    await mkdir(cacheDir, { recursive: true })
    await writeFile(cachedFile, text, 'utf8').catch(() => {})
    return { text, className, decompiler: 'fernflower' }
  })()
  decompileInflight.set(cachedFile, job)
  try {
    return await job
  } finally {
    decompileInflight.delete(cachedFile)
  }
}

// ---------------------------------------------------------------------------
// Definition lookup inside jars
// ---------------------------------------------------------------------------

function stripComments(text) {
  return String(text || '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
}

function findMethodLine(text, word) {
  const pattern = new RegExp(`(?:^|[^\\w$])${escapeRegex(word)}\\s*\\(`)
  let fallback = 0
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const textLine = raw.trim()
    if (!textLine || textLine.startsWith('*') || textLine.startsWith('/*') || textLine.startsWith('//')) continue
    if (!pattern.test(raw)) continue
    if (/^(?:if|for|while|switch|catch|return|throw|else|super|this)\b/.test(textLine)) continue
    if (new RegExp(`new\\s+[\\w.$]*${escapeRegex(word)}\\s*\\(`).test(textLine)) continue
    if (/\b(public|protected|private|static|final|synchronized|abstract|native|default|strictfp)\b/.test(raw)) return index + 1
    if (/\)\s*(?:throws\s+[\w.,\s]+)?\{\s*$/.test(textLine) && !textLine.includes('=')) fallback = fallback || index + 1
  }
  return fallback
}

function findTypeLine(text, simpleName) {
  const pattern = new RegExp(`\\b(?:class|interface|enum|record|@interface)\\s+${escapeRegex(simpleName)}\\b`)
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    if (pattern.test(raw)) return index + 1
  }
  return 1
}

function parseImports(fileText) {
  const map = {}
  for (const match of String(fileText || '').matchAll(/^\s*import\s+(?:static\s+)?([\w.]+)\.([A-Z][\w$]*)\s*;/gm)) {
    map[match[2]] = `${match[1]}.${match[2]}`
  }
  return map
}

function findVarType(fileText, name) {
  if (!fileText) return ''
  const esc = escapeRegex(name)
  const declared = new RegExp(`\\b([A-Z][A-Za-z0-9_$]*)(?:<[^>]*>)?\\s+${esc}\\s*(?:[=;,)])`, 'm').exec(fileText)
  if (declared) return declared[1]
  const assigned = new RegExp(`\\b${esc}\\s*=\\s*new\\s+([A-Z][A-Za-z0-9_$]*)`).exec(fileText)
  if (assigned) return assigned[1]
  return ''
}

function currentClassName(input) {
  const entry = String(input.jarEntry || '')
  if (entry) {
    const cls = entry.replace(/\.class$/, '').split('/').pop().split('$')[0]
    if (cls) return cls
  }
  const fileText = String(input.fileText || '')
  const match = /\b(?:class|interface|enum|record|@interface)\s+([A-Z][A-Za-z0-9_$]*)/.exec(fileText)
  return match ? match[1] : ''
}

function classCandidates(word, input) {
  const fileText = String(input.fileText || '')
  const lines = fileText ? fileText.split(/\r?\n/) : []
  const lineNumber = Number(input.line) || 0
  const lineText = String(input.lineText || lines[lineNumber - 1] || '')
  const imports = parseImports(fileText)
  const out = []
  const add = simple => {
    if (!simple || !/^[A-Z][A-Za-z0-9_$]*$/.test(simple) || out.some(item => item.simple === simple)) return
    out.push({ simple, fqcn: imports[simple] || '' })
  }
  if (/^[A-Z]/.test(word)) add(word)
  if (!lineText) return out
  const esc = escapeRegex(word)
  for (const match of lineText.matchAll(new RegExp(`\\b([A-Z][A-Za-z0-9_$]*)\\s*\\.\\s*${esc}\\s*\\(`, 'g'))) {
    add(match[1])
  }
  for (const match of lineText.matchAll(new RegExp(`\\b([a-z_$][A-Za-z0-9_$]*)\\s*\\.\\s*${esc}\\s*\\(`, 'g'))) {
    if (match[1] === 'this' || match[1] === 'super') add(currentClassName(input))
    else add(findVarType(fileText, match[1]))
  }
  // A call without a receiver (or `this.foo()`) is a method on the current
  // class: jumping inside a decompiled jar source has no source on disk for
  // the workspace search to find, so it has to resolve in the same jar.
  if (new RegExp(`(?:^|[^.\\w$])${esc}\\s*\\(`).test(lineText)) {
    add(currentClassName(input))
  }
  return out
}

/**
 * Look up a class or method in dependency jars when the workspace sources have
 * no declaration for it. Returns definition records shaped like the workspace
 * ones plus `jar` / `jarEntry` / `className`, and the decompiled line when a
 * method declaration is found.
 */
export async function findJarDefinitions(input = {}) {
  const word = String(input.word || '').trim()
  if (!/^[A-Za-z_$][A-Za-z0-9_$]{0,119}$/.test(word)) return { definitions: [], warning: '' }
  const candidates = classCandidates(word, input)
  if (candidates.length === 0) return { definitions: [], warning: '' }
  const extraRoots = Array.isArray(input.extraRoots) ? input.extraRoots : []
  const roots = await resolveLocalRoots(input.localRepository, extraRoots)
  if (roots.length === 0) return { definitions: [], warning: '' }

  const hits = []
  const seen = new Set()
  for (const candidate of candidates) {
    const found = await findClassEntries(candidate, roots, MAX_DEFINITIONS)
    for (const hit of found) {
      const key = `${hit.jar}|${hit.entry}`
      if (seen.has(key)) continue
      seen.add(key)
      hits.push(hit)
      if (hits.length >= MAX_DEFINITIONS) break
    }
    if (hits.length >= MAX_DEFINITIONS) break
  }
  // The same class is commonly installed in several versions (a release and a
  // snapshot). Keep one per FQCN, preferring a release jar over a SNAPSHOT.
  const unique = []
  for (const hit of hits) {
    const existing = unique.findIndex(item => item.fqcn === hit.fqcn)
    if (existing < 0) {
      unique.push(hit)
      continue
    }
    const currentIsSnapshot = /-SNAPSHOT\.jar$/i.test(unique[existing].jar)
    const hitIsSnapshot = /-SNAPSHOT\.jar$/i.test(hit.jar)
    if (currentIsSnapshot && !hitIsSnapshot) unique[existing] = hit
  }
  hits.length = 0
  hits.push(...unique.slice(0, MAX_DEFINITIONS))
  if (hits.length === 0) return { definitions: [], warning: '' }

  const definitions = []
  let warning = ''
  let decompiledAny = false
  for (const [index, hit] of hits.entries()) {
    const jarName = basename(hit.jar)
    const entryJava = hit.entry.replace(/\.class$/, '.java')
    const isClassWord = /^[A-Z]/.test(word) && hit.simple === word
    let line = 1
    let kind = 'class'
    let preview = `反编译预览 · ${hit.fqcn}`
    let decompiled = false
    if (index === 0 || !decompiledAny) {
      try {
        const source = await readJarSourceFile({ jar: hit.jar, entry: hit.entry })
        decompiled = true
        decompiledAny = true
        if (isClassWord) {
          line = findTypeLine(source.text, hit.simple)
          kind = 'class'
        } else {
          const methodLine = findMethodLine(source.text, word)
          if (methodLine > 0) {
            line = methodLine
            kind = 'method'
          }
        }
        preview = `${source.decompiler === 'sources' ? '源码' : '反编译'} · ${hit.fqcn}${kind === 'method' ? ` · 方法 ${word} 第 ${line} 行` : ''}`
      } catch (error) {
        warning = error?.message || '反编译失败。'
        preview = `在 ${jarName} 中找到 ${hit.fqcn}，但反编译失败：${clampText(warning, 160).text}`
      }
    }
    definitions.push({
      repo: input.repoPath || '',
      repoName: jarName,
      path: `${jarName}!/${entryJava}`,
      name: basename(entryJava),
      line,
      column: 1,
      kind,
      preview,
      score: 100 - index,
      jar: hit.jar,
      jarEntry: hit.entry,
      className: hit.fqcn,
      word,
      decompiled,
      virtual: true,
    })
  }
  return { definitions, warning }
}

/** Read a decompiled source file for display in the viewer. */
export async function readJarSource(input = {}) {
  const source = await readJarSourceFile(input)
  const lines = source.text.split(/\r?\n/)
  return {
    jar: String(input.jar || '').trim(),
    entry: String(input.entry || '').trim(),
    className: source.className,
    name: basename(source.className.replace(/\./g, '/')) + '.java',
    decompiler: source.decompiler,
    note: source.note || '',
    text: source.text,
    lines,
    lineCount: lines.length,
    eol: '\n',
    finalNewline: true,
    virtual: true,
  }
}

export const jarInternals = {
  readZipIndex,
  readZipEntry,
  findMethodLine,
  findTypeLine,
  classCandidates,
  stripComments,
}
