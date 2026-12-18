import { existsSync } from 'node:fs'
import { mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parsePom } from './maven-graph.js'
import { ScmError, mapLimit, toPosix } from './util.js'

/**
 * Detect the third-party jars a workspace depends on by reading every pom.xml
 * under it, then list the versions available in the local Maven repositories.
 *
 * Direct POM dependencies are the source of truth: resolving the full
 * transitive tree needs a real Maven invocation, and the pom covers what the
 * project declares. Dependencies on artifacts built by the workspace itself
 * are skipped — those are project modules, not third-party jars.
 */

const MAX_POMS = 800
const MAX_VERSIONS_PER_DEPENDENCY = 80
const MAX_PACK_ITEMS = 300
const MAX_ZIP_BYTES = 0xFFFFFFFF
const ZIP_CHUNK_BYTES = 1024 * 1024

const SKIP_DIRS = new Set([
  '.git', '.svn', '.hg', '.idea', '.vscode', '.gradle', '.settings',
  'node_modules', 'target', 'dist', 'build', 'out', 'coverage', 'vendor',
  'logs', 'bin', 'obj', '.workbuddy', '.dsh',
])
const SKIP_SCOPES = new Set(['test', 'import', 'system'])

const GROUP_PATTERN = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/
const ID_PATTERN = /^[A-Za-z0-9_.-]+$/
const VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/

function interpolate(value, props) {
  let text = String(value ?? '')
  if (!text.includes('${')) return text
  // Several passes resolve chains such as ${foo} -> ${bar} -> 1.2.3. The
  // caller runs another loop, this only handles one nested value at a time.
  for (let round = 0; round < 4; round += 1) {
    const next = text.replace(/\$\{([^{}]+)\}/g, (match, key) => {
      const name = String(key).trim()
      return Object.prototype.hasOwnProperty.call(props, name) ? String(props[name] ?? '') : match
    })
    if (next === text) break
    text = next
  }
  return text
}

function cleanCoordinate(value) {
  const text = interpolate(value, {})
  return text.includes('${') ? '' : text
}

function versionTokens(value) {
  return String(value || '').toLowerCase().split(/[^0-9a-z]+/).filter(Boolean)
}

/** Ascending Maven-ish version order: 1.2 < 1.10, release after SNAPSHOT/RC. */
export function compareVersions(left, right) {
  const a = versionTokens(left)
  const b = versionTokens(right)
  const length = Math.max(a.length, b.length)
  for (let index = 0; index < length; index += 1) {
    const x = a[index]
    const y = b[index]
    if (x === undefined && y === undefined) return 0
    if (x === undefined) return /^\d+$/.test(y) ? -1 : 1
    if (y === undefined) return /^\d+$/.test(x) ? 1 : -1
    const xNum = /^\d+$/.test(x)
    const yNum = /^\d+$/.test(y)
    if (xNum && yNum) {
      const diff = Number(x) - Number(y)
      if (diff !== 0) return diff
      continue
    }
    if (xNum !== yNum) return xNum ? 1 : -1
    if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

async function collectPoms(workspace) {
  const poms = []
  const warnings = []
  let visited = 0
  let truncated = false
  const walk = async (directory, depth) => {
    if (poms.length >= MAX_POMS || visited >= 12_000) {
      truncated = true
      return
    }
    if (depth > 8) return
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch {
      return
    }
    visited += 1
    if (entries.some(entry => entry.isFile() && entry.name === 'pom.xml')) {
      if (poms.length < MAX_POMS) {
        try {
          const xml = await readFile(join(directory, 'pom.xml'), 'utf8')
          const pom = parsePom(xml)
          if (pom) poms.push({ file: join(directory, 'pom.xml'), dir: directory, pom })
        } catch (error) {
          warnings.push(`读取 ${join(directory, 'pom.xml')} 失败：${error.message}`)
        }
      }
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || SKIP_DIRS.has(entry.name)) continue
      await walk(join(directory, entry.name), depth + 1)
      if (poms.length >= MAX_POMS || visited >= 12_000) {
        truncated = true
        return
      }
    }
  }
  await walk(workspace, 0)
  if (truncated) warnings.push(`工作区 POM 数量过多，只读取了前 ${poms.length} 个。`)
  return { poms, warnings }
}

function repoForFile(file, workspace, repos) {
  const sorted = [...(repos || [])]
    .filter(item => item?.path)
    .sort((left, right) => String(right.path).length - String(left.path).length)
  const target = toPosix(file)
  for (const repo of sorted) {
    const root = toPosix(repo.path).replace(/\/+$/, '')
    if (target === root || target.startsWith(`${root}/`)) {
      return repo.name || basename(repo.path) || repo.path
    }
  }
  const rel = toPosix(relative(workspace, file))
  const first = rel.split('/')[0]
  return first && first !== '.' && first !== '..' ? first : (basename(workspace) || workspace)
}

function findParentRecord(record, byArtifact) {
  const parent = record.pom.parent
  if (!parent?.artifactId) return null
  const candidates = (byArtifact.get(parent.artifactId) || []).filter(item => item !== record)
  if (candidates.length === 0) return null
  if (candidates.length === 1) return candidates[0]
  let best = null
  let bestScore = -1
  for (const candidate of candidates) {
    let score = 0
    if (parent.groupId && candidate.pom.groupId === parent.groupId) score += 4
    if (parent.version && candidate.pom.version === parent.version) score += 4
    if (candidate.dir !== record.dir && record.dir.startsWith(candidate.dir + sep)) score += 3
    if (candidate.repoName === record.repoName) score += 1
    if (score > bestScore) {
      best = candidate
      bestScore = score
    }
  }
  return bestScore > 0 ? best : null
}

function buildProjectIndex(poms, workspace, repos) {
  const records = poms.map(item => ({
    file: item.file,
    dir: item.dir,
    pom: item.pom,
    repoName: repoForFile(item.file, workspace, repos),
  }))
  const byArtifact = new Map()
  for (const record of records) {
    const id = String(record.pom.artifactId || '').trim()
    if (!id) continue
    if (!byArtifact.has(id)) byArtifact.set(id, [])
    byArtifact.get(id).push(record)
  }
  const parentOf = new Map()
  for (const record of records) {
    const parent = findParentRecord(record, byArtifact)
    if (parent) parentOf.set(record, parent)
  }

  const resolvedMap = new Map()
  for (const record of records) {
    const chain = []
    const seen = new Set()
    let cursor = record
    while (cursor && !seen.has(cursor.file)) {
      chain.unshift(cursor)
      seen.add(cursor.file)
      cursor = parentOf.get(cursor) || null
    }
    const props = {}
    for (const item of chain) Object.assign(props, item.pom.properties || {})
    const parent = record.pom.parent
    const rawGroup = record.pom.groupId || parent?.groupId || ''
    const rawVersion = record.pom.version || parent?.version || ''
    Object.assign(props, {
      'project.groupId': rawGroup,
      'pom.groupId': rawGroup,
      groupId: rawGroup,
      'project.artifactId': record.pom.artifactId,
      'pom.artifactId': record.pom.artifactId,
      artifactId: record.pom.artifactId,
      'project.version': rawVersion,
      'pom.version': rawVersion,
      version: rawVersion,
      'project.parent.groupId': parent?.groupId || '',
      'project.parent.artifactId': parent?.artifactId || '',
      'project.parent.version': parent?.version || '',
      'parent.groupId': parent?.groupId || '',
      'parent.artifactId': parent?.artifactId || '',
      'parent.version': parent?.version || '',
      'project.basedir': record.dir,
      basedir: record.dir,
    })
    for (let round = 0; round < 8; round += 1) {
      let changed = false
      for (const key of Object.keys(props)) {
        const current = String(props[key] ?? '')
        const next = interpolate(current, props)
        if (next !== current) {
          props[key] = next
          changed = true
        }
      }
      if (!changed) break
    }
    resolvedMap.set(record, {
      record,
      chain,
      props,
      groupId: cleanVersionText(interpolate(rawGroup, props)),
      artifactId: cleanVersionText(interpolate(record.pom.artifactId, props)),
      version: cleanVersionText(interpolate(rawVersion, props)),
    })
  }

  const managedByRecord = new Map()
  for (const resolved of resolvedMap.values()) {
    const managed = new Map()
    for (const ancestor of resolved.chain) {
      const own = resolvedMap.get(ancestor)
      if (!own) continue
      for (const dep of ancestor.pom.dependencyManagement || []) {
        const groupId = cleanVersionText(interpolate(dep.groupId || own.groupId, own.props))
        const artifactId = cleanVersionText(interpolate(dep.artifactId, own.props))
        const version = cleanVersionText(interpolate(dep.version, own.props))
        if (!groupId || !artifactId || !version) continue
        managed.set(`${groupId}:${artifactId}`, version)
      }
    }
    managedByRecord.set(resolved.record, managed)
  }
  return { records, resolvedMap, managedByRecord }
}

function cleanVersionText(value) {
  const text = String(value || '').trim()
  return text.includes('${') ? '' : text
}

function aggregateDependencies(projects) {
  const internalArtifacts = new Set()
  for (const resolved of projects.resolvedMap.values()) {
    if (resolved.artifactId) internalArtifacts.add(resolved.artifactId)
  }
  const dependencies = new Map()
  let unresolved = 0
  for (const resolved of projects.resolvedMap.values()) {
    const { record, props } = resolved
    const managed = projects.managedByRecord.get(record) || new Map()
    for (const dep of record.pom.dependencies || []) {
      const scope = String(interpolate(dep.scope || 'compile', props) || 'compile').trim().toLowerCase()
      if (SKIP_SCOPES.has(scope)) continue
      const rawGroup = dep.groupId ? interpolate(dep.groupId, props) : resolved.groupId
      const groupId = cleanVersionText(rawGroup)
      const artifactId = cleanVersionText(interpolate(dep.artifactId, props))
      if (!groupId || !artifactId) {
        unresolved += 1
        continue
      }
      if (internalArtifacts.has(artifactId)) continue
      const rawVersion = dep.version
        ? interpolate(dep.version, props)
        : (managed.get(`${groupId}:${artifactId}`) || '')
      const version = cleanVersionText(rawVersion)
      if (!version && dep.version) unresolved += 1
      const key = `${groupId}:${artifactId}`
      let entry = dependencies.get(key)
      if (!entry) {
        entry = {
          id: key,
          groupId,
          artifactId,
          repos: new Set(),
          scopes: new Set(),
          declaredCounts: new Map(),
        }
        dependencies.set(key, entry)
      }
      entry.repos.add(record.repoName)
      entry.scopes.add(scope)
      if (version) entry.declaredCounts.set(version, (entry.declaredCounts.get(version) || 0) + 1)
    }
  }
  return { dependencies, unresolved, internalCount: internalArtifacts.size }
}

async function scanInstalledVersions(root, groupId, artifactId) {
  if (!GROUP_PATTERN.test(groupId) || !ID_PATTERN.test(artifactId) || artifactId === '.' || artifactId === '..') {
    return []
  }
  const base = join(root, ...groupId.split('.'), artifactId)
  let entries
  try {
    entries = await readdir(base, { withFileTypes: true })
  } catch {
    return []
  }
  const found = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !VERSION_PATTERN.test(entry.name)) continue
    const version = entry.name
    const jarPath = join(base, version, `${artifactId}-${version}.jar`)
    const info = await stat(jarPath).catch(() => null)
    if (info?.isFile()) found.push({ version, path: jarPath, size: info.size })
  }
  return found
}

function localRootKey(root) {
  return resolve(String(root || ''))
}

/**
 * Scan the workspace for POM dependencies and check every local Maven
 * repository root for installed versions of each artifact.
 */
export async function scanThirdPartyJars({ workspace, repos = [], roots = [], now = Date.now() }) {
  const { poms, warnings } = await collectPoms(workspace)
  const projects = buildProjectIndex(poms, workspace, repos)
  const { dependencies, unresolved, internalCount } = aggregateDependencies(projects)
  const cleanRoots = []
  const seenRoots = new Set()
  for (const root of roots) {
    if (!root) continue
    const key = localRootKey(root)
    if (seenRoots.has(key)) continue
    seenRoots.add(key)
    cleanRoots.push(root)
  }

  const list = [...dependencies.values()].sort((left, right) => (
    left.artifactId.localeCompare(right.artifactId, 'en')
    || left.groupId.localeCompare(right.groupId, 'en')
  ))

  const results = await mapLimit(list, 12, async entry => {
    const installed = new Map()
    for (const root of cleanRoots) {
      const found = await scanInstalledVersions(root, entry.groupId, entry.artifactId)
      for (const item of found) {
        if (!installed.has(item.version)) installed.set(item.version, item)
      }
    }
    const declaredVersions = [...entry.declaredCounts.keys()]
    const installedVersions = [...installed.keys()]
    const merged = new Map()
    for (const version of declaredVersions) {
      merged.set(version, {
        version,
        declared: true,
        installed: installed.has(version),
        size: installed.get(version)?.size || 0,
      })
    }
    for (const version of installedVersions) {
      if (merged.has(version)) continue
      const item = installed.get(version)
      merged.set(version, {
        version,
        declared: false,
        installed: true,
        size: item?.size || 0,
      })
    }
    const versions = [...merged.values()].sort((left, right) => compareVersions(right.version, left.version))
    const declaredRanked = [...entry.declaredCounts.entries()]
      .sort((left, right) => right[1] - left[1] || compareVersions(right[0], left[0]))
      .map(item => item[0])
    const kept = versions.slice(0, MAX_VERSIONS_PER_DEPENDENCY)
    for (const version of declaredVersions) {
      if (!kept.some(item => item.version === version)) {
        const item = merged.get(version)
        if (item) kept.push(item)
      }
    }
    const defaultVersion = declaredRanked.find(version => installed.has(version))
      || kept.find(item => item.installed)?.version
      || declaredRanked[0]
      || kept[0]?.version
      || ''
    const availableCount = kept.filter(item => item.installed).length
    return {
      id: entry.id,
      groupId: entry.groupId,
      artifactId: entry.artifactId,
      repos: [...entry.repos].sort((left, right) => left.localeCompare(right, 'zh-CN')),
      scopes: [...entry.scopes].sort(),
      declaredVersions,
      versions: kept,
      defaultVersion,
      installedCount: availableCount,
      hasLocal: availableCount > 0,
    }
  })

  const dependenciesOut = results.filter(Boolean)
  const installedDependencies = dependenciesOut.filter(item => item.hasLocal).length
  if (unresolved > 0) warnings.push(`${unresolved} 处依赖没有解析到版本号，已在列表中标记为未声明。`)
  return {
    workspace,
    scannedAt: new Date(now).toISOString(),
    pomCount: poms.length,
    repoCount: new Set(projects.records.map(item => item.repoName)).size,
    dependencyCount: dependenciesOut.length,
    installedCount: installedDependencies,
    internalArtifactCount: internalCount,
    dependencies: dependenciesOut,
    localRepositories: cleanRoots,
    warnings,
  }
}

function validItem(item) {
  const groupId = String(item?.groupId || '').trim()
  const artifactId = String(item?.artifactId || '').trim()
  const version = String(item?.version || '').trim()
  if (!GROUP_PATTERN.test(groupId) || !ID_PATTERN.test(artifactId) || artifactId === '.' || artifactId === '..') {
    throw new ScmError(`依赖坐标无效：${groupId}:${artifactId}`, 'THIRDPARTY_COORD_INVALID', 400)
  }
  if (!VERSION_PATTERN.test(version) || version.includes('..')) {
    throw new ScmError(`依赖版本无效：${artifactId}:${version}`, 'THIRDPARTY_VERSION_INVALID', 400)
  }
  return { groupId, artifactId, version }
}

function normalizePackItems(input) {
  const raw = Array.isArray(input) ? input : []
  if (raw.length === 0) {
    throw new ScmError('请先勾选要打包的 jar 包。', 'THIRDPARTY_EMPTY', 400)
  }
  if (raw.length > MAX_PACK_ITEMS) {
    throw new ScmError(`一次最多打包 ${MAX_PACK_ITEMS} 个 jar 包。`, 'THIRDPARTY_TOO_MANY', 400)
  }
  const seen = new Set()
  const items = []
  for (const entry of raw) {
    let parsed = entry
    if (typeof entry === 'string') {
      const parts = entry.split(':')
      if (parts.length !== 3) throw new ScmError(`依赖坐标格式应为 groupId:artifactId:version：${entry}`, 'THIRDPARTY_COORD_INVALID', 400)
      parsed = { groupId: parts[0], artifactId: parts[1], version: parts[2] }
    }
    const item = validItem(parsed)
    const key = `${item.groupId}:${item.artifactId}:${item.version}`
    if (seen.has(key)) continue
    seen.add(key)
    items.push(item)
  }
  if (items.length === 0) throw new ScmError('请先勾选要打包的 jar 包。', 'THIRDPARTY_EMPTY', 400)
  return items
}

/**
 * Locate the main jar of one Maven coordinate. Only the canonical
 * `<groupId path>/<artifactId>/<version>/<artifactId>-<version>.jar` is
 * accepted, so an item sent from the panel cannot point outside the local
 * repositories.
 */
export async function findInstalledJar(roots, item) {
  const { groupId, artifactId, version } = validItem(item)
  for (const root of roots || []) {
    const candidate = join(root, ...groupId.split('.'), artifactId, version, `${artifactId}-${version}.jar`)
    const info = await stat(candidate).catch(() => null)
    if (info?.isFile()) return { path: candidate, size: info.size }
  }
  return null
}

function pad(value) {
  return String(value).padStart(2, '0')
}

function stampOf(date) {
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`
}

async function uniqueZipPath(baseDir, date) {
  const base = `三方jar包_${stampOf(date)}`
  for (let index = 1; index < 500; index += 1) {
    const fileName = index === 1 ? `${base}.zip` : `${base}-${index}.zip`
    const full = join(baseDir, fileName)
    const info = await stat(full).catch(() => null)
    if (!info) return full
  }
  return join(baseDir, `${base}-${Date.now()}.zip`)
}

function crcTable() {
  const table = new Uint32Array(256)
  for (let byte = 0; byte < 256; byte += 1) {
    let value = byte
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) ? (0xEDB88320 ^ (value >>> 1)) : (value >>> 1)
    }
    table[byte] = value >>> 0
  }
  return table
}
const CRC_TABLE = crcTable()

function crc32Update(crc, buffer) {
  let value = crc
  for (let index = 0; index < buffer.length; index += 1) {
    value = CRC_TABLE[(value ^ buffer[index]) & 0xFF] ^ (value >>> 8)
  }
  return value >>> 0
}

async function writeAll(handle, buffer) {
  let offset = 0
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset)
    if (!bytesWritten) throw new ScmError('写入压缩包失败。', 'THIRDPARTY_ZIP_WRITE', 500)
    offset += bytesWritten
  }
}

async function crcOfFile(filePath) {
  const handle = await open(filePath, 'r')
  try {
    const buffer = Buffer.allocUnsafe(ZIP_CHUNK_BYTES)
    let crc = 0xFFFFFFFF
    let size = 0
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
      if (bytesRead <= 0) break
      crc = crc32Update(crc, buffer.subarray(0, bytesRead))
      size += bytesRead
    }
    return { crc: (crc ^ 0xFFFFFFFF) >>> 0, size }
  } finally {
    await handle.close()
  }
}

function dosDateTime(date) {
  const year = Math.max(1980, date.getFullYear())
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2)
  const day = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
  return { time, day }
}

/**
 * Write entries as a stored (method 0) ZIP archive. Jars are already compressed
 * so storing them is both fast and valid; CRC/sizes are computed up front with
 * a streaming pass so even large jars do not have to fit in memory.
 */
async function writeStoredZip(zipPath, entries, now) {
  if (entries.length > 0xFFFF) throw new ScmError('一次打包的文件数量过多。', 'THIRDPARTY_ZIP_TOO_MANY', 400)
  const { time, day } = dosDateTime(new Date(now))
  const temp = `${zipPath}.${process.pid}.tmp`
  let output
  try {
    output = await open(temp, 'w')
    let offset = 0
    const central = []
    for (const entry of entries) {
      const nameBuffer = Buffer.from(entry.name, 'utf8')
      const { crc, size } = await crcOfFile(entry.path)
      if (size > MAX_ZIP_BYTES || offset + 30 + nameBuffer.length + size > MAX_ZIP_BYTES) {
        throw new ScmError('要打包的内容超过 4GB，无法生成 zip。', 'THIRDPARTY_ZIP_TOO_LARGE', 400)
      }
      const localOffset = offset
      const header = Buffer.alloc(30)
      header.writeUInt32LE(0x04034B50, 0)
      header.writeUInt16LE(20, 4)
      header.writeUInt16LE(0x0800, 6)
      header.writeUInt16LE(0, 8)
      header.writeUInt16LE(time, 10)
      header.writeUInt16LE(day, 12)
      header.writeUInt32LE(crc, 14)
      header.writeUInt32LE(size, 18)
      header.writeUInt32LE(size, 22)
      header.writeUInt16LE(nameBuffer.length, 26)
      header.writeUInt16LE(0, 28)
      await writeAll(output, header)
      await writeAll(output, nameBuffer)
      offset += header.length + nameBuffer.length

      const source = await open(entry.path, 'r')
      try {
        const buffer = Buffer.allocUnsafe(ZIP_CHUNK_BYTES)
        let written = 0
        for (;;) {
          const { bytesRead } = await source.read(buffer, 0, buffer.length, null)
          if (bytesRead <= 0) break
          const chunk = buffer.subarray(0, bytesRead)
          await writeAll(output, chunk)
          written += bytesRead
        }
        if (written !== size) throw new ScmError('jar 文件在打包过程中发生变化，请重试。', 'THIRDPARTY_ZIP_CHANGED', 409)
      } finally {
        await source.close()
      }
      offset += size
      central.push({ nameBuffer, crc, size, localOffset })
    }

    const centralOffset = offset
    for (const item of central) {
      const header = Buffer.alloc(46)
      header.writeUInt32LE(0x02014B50, 0)
      header.writeUInt16LE(20, 4)
      header.writeUInt16LE(20, 6)
      header.writeUInt16LE(0x0800, 8)
      header.writeUInt16LE(0, 10)
      header.writeUInt16LE(time, 12)
      header.writeUInt16LE(day, 14)
      header.writeUInt32LE(item.crc, 16)
      header.writeUInt32LE(item.size, 20)
      header.writeUInt32LE(item.size, 24)
      header.writeUInt16LE(item.nameBuffer.length, 28)
      header.writeUInt16LE(0, 30)
      header.writeUInt16LE(0, 32)
      header.writeUInt16LE(0, 34)
      header.writeUInt16LE(0, 36)
      header.writeUInt32LE(0, 38)
      header.writeUInt32LE(item.localOffset, 42)
      await writeAll(output, header)
      await writeAll(output, item.nameBuffer)
      offset += header.length + item.nameBuffer.length
    }
    const centralSize = offset - centralOffset
    if (offset > MAX_ZIP_BYTES) {
      throw new ScmError('要打包的内容超过 4GB，无法生成 zip。', 'THIRDPARTY_ZIP_TOO_LARGE', 400)
    }
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054B50, 0)
    end.writeUInt16LE(0, 4)
    end.writeUInt16LE(0, 6)
    end.writeUInt16LE(central.length, 8)
    end.writeUInt16LE(central.length, 10)
    end.writeUInt32LE(centralSize, 12)
    end.writeUInt32LE(centralOffset, 16)
    end.writeUInt16LE(0, 20)
    await writeAll(output, end)
    await output.close()
    output = null
    await rename(temp, zipPath)
  } catch (error) {
    if (output) await output.close().catch(() => {})
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

/**
 * Pack selected coordinate/version pairs into a desktop zip file.
 */
export async function packThirdPartyJars({ items, roots = [], directory, now = Date.now() }) {
  const list = normalizePackItems(items)
  const baseDirectory = directory
    ? (isAbsolute(String(directory)) ? String(directory) : join(homedir(), String(directory)))
    : join(homedir(), 'Desktop')
  if (!existsSync(baseDirectory)) await mkdir(baseDirectory, { recursive: true })
  const missing = []
  const ready = []
  for (const item of list) {
    const found = await findInstalledJar(roots, item)
    if (!found) {
      missing.push(`${item.groupId}:${item.artifactId}:${item.version}`)
      continue
    }
    ready.push({ ...item, path: found.path, size: found.size })
  }
  if (ready.length === 0) {
    throw new ScmError(
      `所选的 ${missing.length} 个依赖在本地 Maven 仓库中都没有对应的 jar。`,
      'THIRDPARTY_JAR_NONE',
      409,
    )
  }
  const usedNames = new Set()
  const entries = ready.map(item => {
    let name = `${item.artifactId}-${item.version}.jar`
    if (usedNames.has(name)) {
      const prefix = `${item.groupId}.${item.artifactId}-${item.version}`
      name = `${prefix}.jar`
      let index = 2
      while (usedNames.has(name)) {
        name = `${prefix}-${index}.jar`
        index += 1
      }
    }
    usedNames.add(name)
    return { ...item, name }
  })
  const date = new Date(now)
  const zipPath = await uniqueZipPath(baseDirectory, date)
  const bytes = entries.reduce((sum, item) => sum + item.size, 0)
  await writeStoredZip(zipPath, entries, now)
  const info = await stat(zipPath).catch(() => null)
  return {
    directory: baseDirectory,
    path: zipPath,
    fileName: basename(zipPath),
    count: entries.length,
    bytes,
    zipBytes: info?.size || 0,
    items: entries.map(item => ({
      groupId: item.groupId,
      artifactId: item.artifactId,
      version: item.version,
      fileName: item.name,
      size: item.size,
    })),
    missing: missing.slice(0, 100),
    missingCount: missing.length,
  }
}

export const thirdPartyJarInternals = {
  collectPoms,
  buildProjectIndex,
  aggregateDependencies,
  interpolate,
}
