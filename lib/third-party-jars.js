import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parsePom } from './maven-graph.js'
import { readZipEntry, readZipIndex } from './jar-source.js'
import { ScmError, clampText, mapLimit, toPosix } from './util.js'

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
  // Split qualifier + number combos too: `3.3.2-sp10` → 3,3,2,sp,10 so sp10
  // sorts after sp2 instead of lexicographically before it.
  return String(value || '')
    .toLowerCase()
    .split(/[^0-9a-z]+/)
    .filter(Boolean)
    .flatMap(token => token.match(/[a-z]+|\d+/g) || [])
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

/** Numeric series of a version: `3.3.2-sp1` → `3.3.2`, `10.1.1-SNAPSHOT` → `10.1.1`. */
export function versionSeriesOf(version) {
  const text = String(version || '').trim()
  const match = /^v?(\d+(?:\.\d+)*)/i.exec(text)
  return match ? match[1] : text
}

export function normalizeVersionSeries(value) {
  return String(value || '').trim().replace(/^v(?=\d)/i, '').replace(/[.\-_\s]+$/, '')
}

/**
 * Whether a remote version belongs to a version series (line). `3.3.2` matches
 * `3.3.2`, `3.3.2-sp1`, `3.3.2.1` but not `3.3.20`; `3.3` also matches
 * `3.3.2-sp2`; `3.3.2-sp1` matches only `3.3.2-sp1*` (not `3.3.2-sp10`).
 * An empty series matches every version.
 */
export function matchesVersionSeries(version, series) {
  const key = normalizeVersionSeries(series).toLowerCase()
  if (!key) return true
  const target = String(version || '').trim().toLowerCase()
  if (!target.startsWith(key)) return false
  if (target.length === key.length) return true
  const next = target[key.length]
  const last = key[key.length - 1]
  if (/\d/.test(last) && /\d/.test(next)) return false
  return true
}

export async function collectPoms(workspace) {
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

// ---------------------------------------------------------------------------
// Build time detection inside jars
// ---------------------------------------------------------------------------
// Maven builds (maven-jar-plugin / buildnumber / epoint's parent pom) record
// the build moment in META-INF/MANIFEST.MF (`Build-Time`), Spring Boot writes
// META-INF/build-info.properties and maven-archiver writes a dated comment in
// META-INF/maven/.../pom.properties. Reading only those small entries keeps a
// full scan cheap even when jars are large.

const MAX_BUILD_META_BYTES = 512 * 1024
const BUILD_INFO_CACHE_LIMIT = 6000
const buildInfoCache = new Map()

const MANIFEST_TIME_KEYS = [
  'build-time', 'buildtime', 'build-timestamp', 'buildtimestamp',
  'build-time-utc', 'buildtimeutc', 'build-date', 'builddate',
  'built-at', 'builtat', 'built-time', 'built-time-local',
  'implementation-build-time', 'implementation-build-time-utc',
  'implementation-build-date', 'implementation-builddate',
  'bnd-lastmodified', 'last-modified',
]
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 }
// Java Date.toString() abbreviations seen in pom.properties comments. CST is
// used by Maven on zh_CN build machines (+08:00); UTC offsets handle the rest.
const ZONE_OFFSETS = {
  utc: 0, gmt: 0, z: 0, cst: 8 * 60, hkt: 8 * 60, ctt: 8 * 60, jst: 9 * 60, kst: 9 * 60,
  aest: 10 * 60, cet: 1 * 60, cest: 2 * 60, bst: 1 * 60, ist: 330, msk: 3 * 60,
  est: -5 * 60, edt: -4 * 60, cdt: -5 * 60, pst: -8 * 60, pdt: -7 * 60,
  mst: -7 * 60, mdt: -6 * 60, nzst: 12 * 60,
}

function parseTzOffset(text) {
  const match = /^([+-])(\d{2}):?(\d{2})$/.exec(String(text || '').trim())
  if (!match) return null
  const minutes = Number(match[2]) * 60 + Number(match[3])
  return match[1] === '-' ? -minutes : minutes
}

function plausibleBuildMs(ms) {
  if (!Number.isFinite(ms)) return null
  const year = new Date(ms).getFullYear()
  return year >= 1990 && year <= 2100 ? ms : null
}

/**
 * Parse the build timestamps found in jars: `yyyy-MM-dd HH:mm:ss.SSS`, ISO
 * 8601 with zone, Java Date.toString(), epoch seconds/millis and compact
 * `yyyyMMdd-HHmmss`. Timestamps without a zone are treated as local time.
 */
export function parseBuildDate(value) {
  const raw = String(value ?? '').trim().replace(/^["']|["']$/g, '')
  if (!raw) return null
  if (/^\d{10}$/.test(raw)) return plausibleBuildMs(Number(raw) * 1000)
  if (/^\d{13}$/.test(raw)) return plausibleBuildMs(Number(raw))

  let match = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i.exec(raw)
  if (match) {
    const [, year, month, day, hour = '0', minute = '0', second = '0', fraction = '0', zone] = match
    const msPart = Number(String(fraction).padEnd(3, '0').slice(0, 3))
    if (zone) {
      const offset = zone.toUpperCase() === 'Z' ? 0 : parseTzOffset(zone)
      if (offset === null) return null
      const utc = Date.UTC(+year, +month - 1, +day, +hour, +minute, +second, msPart)
      const check = new Date(utc + offset * 60_000)
      if (check.getUTCFullYear() !== +year || check.getUTCMonth() !== +month - 1 || check.getUTCDate() !== +day) return null
      return plausibleBuildMs(utc - offset * 60_000)
    }
    const date = new Date(+year, +month - 1, +day, +hour, +minute, +second, msPart)
    if (date.getFullYear() !== +year || date.getMonth() !== +month - 1 || date.getDate() !== +day) return null
    return plausibleBuildMs(date.getTime())
  }

  match = /^[A-Za-z]{3}\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2})(?:\s+([A-Za-z]{1,5}|[+-]\d{2}:?\d{2}))?\s+(\d{4})$/.exec(raw)
  if (match) {
    const [, monthName, day, hour, minute, second, zone, year] = match
    const month = MONTHS[monthName.toLowerCase()]
    if (!month) return null
    let offset = null
    if (zone) {
      if (/^[+-]\d{2}:?\d{2}$/.test(zone)) offset = parseTzOffset(zone)
      else if (Object.prototype.hasOwnProperty.call(ZONE_OFFSETS, zone.toLowerCase())) offset = ZONE_OFFSETS[zone.toLowerCase()]
      else return null
    }
    if (offset === null) {
      const date = new Date(+year, month - 1, +day, +hour, +minute, +second)
      if (date.getMonth() !== month - 1 || date.getDate() !== +day) return null
      return plausibleBuildMs(date.getTime())
    }
    const utc = Date.UTC(+year, month - 1, +day, +hour, +minute, +second)
    return plausibleBuildMs(utc - offset * 60_000)
  }

  match = /^(\d{4})(\d{2})(\d{2})[-_]?(\d{2})(\d{2})(\d{2})$/.exec(raw)
  if (match) {
    const [, year, month, day, hour, minute, second] = match
    const date = new Date(+year, +month - 1, +day, +hour, +minute, +second)
    if (date.getFullYear() !== +year || date.getMonth() !== +month - 1 || date.getDate() !== +day) return null
    return plausibleBuildMs(date.getTime())
  }
  return null
}

function formatLocalTimestamp(ms) {
  if (!Number.isFinite(ms)) return ''
  const date = new Date(ms)
  const pad = (value, width = 2) => String(value).padStart(width, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
}

function parseManifest(text) {
  const headers = new Map()
  let lastKey = ''
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line) continue
    if (/^\s/.test(line) && lastKey) {
      headers.set(lastKey, `${headers.get(lastKey)} ${line.trim()}`)
      continue
    }
    const colon = line.indexOf(':')
    if (colon <= 0) {
      lastKey = ''
      continue
    }
    const key = line.slice(0, colon).trim()
    headers.set(key, line.slice(colon + 1).trim())
    lastKey = key
  }
  return headers
}

function manifestTimeKey(headers) {
  const lower = new Map()
  for (const [key, value] of headers) lower.set(key.toLowerCase(), { key, value })
  for (const wanted of MANIFEST_TIME_KEYS) {
    const hit = lower.get(wanted)
    if (!hit) continue
    const ms = parseBuildDate(hit.value)
    if (ms !== null) return { key: hit.key, ms, raw: hit.value }
  }
  for (const [key, hit] of lower) {
    if (/jdk|vendor|title|version|by|tool|url|classpath|id$/.test(key)) continue
    if (!/(?:build|built|created|compiled).*(?:time|date|timestamp|at)|(?:time|date|timestamp).*(?:build|built)/.test(key)) continue
    const ms = parseBuildDate(hit.value)
    if (ms !== null) return { key: hit.key, ms, raw: hit.value }
  }
  return null
}

function parsePropertiesBuildTime(text) {
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim().toLowerCase()
    if (!['time', 'build.time', 'build.timestamp', 'timestamp', 'buildtime', 'build-date'].includes(key)) continue
    const raw = trimmed.slice(eq + 1).trim()
    const ms = parseBuildDate(raw)
    if (ms !== null) return { ms, raw }
  }
  return null
}

function parsePomPropertiesComment(text) {
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('#')) continue
    const body = trimmed.replace(/^#\s*/, '')
    if (!body || /generated by/i.test(body)) continue
    const ms = parseBuildDate(body)
    if (ms !== null) return { ms, raw: body }
  }
  return null
}

function dosDateTimeMs(dosDate, dosTime) {
  if (!dosDate) return null
  const year = ((dosDate >> 9) & 0x7F) + 1980
  const month = (dosDate >> 5) & 0x0F
  const day = dosDate & 0x1F
  if (month < 1 || month > 12 || day < 1 || day > 31 || year > 2100) return null
  const hours = (dosTime >> 11) & 0x1F
  const minutes = (dosTime >> 5) & 0x3F
  const seconds = (dosTime & 0x1F) * 2
  const ms = new Date(year, month - 1, day, hours, minutes, seconds).getTime()
  return plausibleBuildMs(ms)
}

function emptyBuildInfo() {
  return { builtAtMs: null, builtAtText: '', source: '', sourceKey: '', commit: '', branch: '', version: '' }
}

async function extractJarBuildInfo(jarPath) {
  const info = emptyBuildInfo()
  let entries
  try {
    entries = await readZipIndex(jarPath, [''])
  } catch {
    return info
  }
  if (entries.size === 0) return info

  const readSmall = async name => {
    const entry = entries.get(name)
    if (!entry || entry.compSize > MAX_BUILD_META_BYTES) return ''
    try {
      return (await readZipEntry(jarPath, entry)).toString('utf8')
    } catch {
      return ''
    }
  }

  let manifestHeaders = null
  for (const [name, entry] of entries) {
    if (name.toUpperCase() !== 'META-INF/MANIFEST.MF' && !/^META-INF\/MANIFEST\.MF$/i.test(name)) continue
    manifestHeaders = parseManifest(await readSmall(name))
    break
  }
  if (manifestHeaders) {
    const lower = new Map()
    for (const [key, value] of manifestHeaders) lower.set(key.toLowerCase(), value)
    info.commit = lower.get('git-commitid') || lower.get('git-commit') || lower.get('implementation-build') || ''
    info.branch = lower.get('git-branch') || ''
    info.version = lower.get('implementation-version') || lower.get('bundle-version') || ''
    const hit = manifestTimeKey(manifestHeaders)
    if (hit) {
      info.builtAtMs = hit.ms
      info.builtAtText = hit.raw
      info.source = `MANIFEST.MF ${hit.key}`
      info.sourceKey = hit.key
      return info
    }
  }

  const buildInfoText = await readSmall('META-INF/build-info.properties')
  if (buildInfoText) {
    const hit = parsePropertiesBuildTime(buildInfoText)
    if (hit) {
      info.builtAtMs = hit.ms
      info.builtAtText = hit.raw
      info.source = 'build-info.properties'
      info.sourceKey = 'time'
      return info
    }
  }

  for (const [name, entry] of entries) {
    if (!/^META-INF\/maven\/.*\/pom\.properties$/i.test(name)) continue
    const text = await readSmall(name)
    if (!text) continue
    if (!info.version) {
      const versionLine = /^version=(.+)$/m.exec(text)
      if (versionLine) info.version = versionLine[1].trim()
    }
    const hit = parsePomPropertiesComment(text)
    if (hit) {
      info.builtAtMs = hit.ms
      info.builtAtText = hit.raw
      info.source = 'pom.properties 生成时间'
      info.sourceKey = 'pom.properties'
      return info
    }
  }

  // Last resort: zip entry timestamps (2-second DOS resolution). They still
  // reflect when the jar was packaged, unlike the file's download mtime.
  let latest = null
  for (const entry of entries.values()) {
    const ms = dosDateTimeMs(entry.modDate, entry.modTime)
    if (ms !== null && (latest === null || ms > latest)) latest = ms
  }
  if (latest !== null) {
    info.builtAtMs = latest
    info.builtAtText = formatLocalTimestamp(latest)
    info.source = 'jar 条目时间'
    info.sourceKey = 'zip-entry'
  }
  return info
}

/** Read the build timestamp embedded in a jar (cached per path/size/mtime). */
export async function readJarBuildInfo(jarPath) {
  const info = await stat(jarPath).catch(() => null)
  if (!info?.isFile()) return null
  const key = `${jarPath}|${info.size}|${info.mtimeMs}`
  const cached = buildInfoCache.get(key)
  if (cached) return cached
  const result = await extractJarBuildInfo(jarPath)
  if (buildInfoCache.size >= BUILD_INFO_CACHE_LIMIT) buildInfoCache.clear()
  buildInfoCache.set(key, result)
  return result
}

// ---------------------------------------------------------------------------
// Requirement rules (minimum version + earliest build time)
// ---------------------------------------------------------------------------

export function thirdPartyRequirementsPath() {
  return process.env.DSH_CODECOMMIT_THIRDPARTY_REQUIREMENTS
    || join(homedir(), '.dsh-codecommit', 'third-party-requirements.json')
}

function cleanPattern(text) {
  const value = String(text || '').trim()
  return value
}

function normalizeRequirement(raw) {
  const groupId = cleanPattern(raw?.groupId)
  const artifactId = cleanPattern(raw?.artifactId)
  if (!GROUP_PATTERN.test(groupId) || !ID_PATTERN.test(artifactId) || artifactId === '.' || artifactId === '..') return null
  const minVersionRaw = cleanPattern(raw?.minVersion)
  const minVersion = minVersionRaw && VERSION_PATTERN.test(minVersionRaw) && !minVersionRaw.includes('..') ? minVersionRaw : ''
  const minBuiltAtRaw = cleanPattern(raw?.minBuiltAt ?? raw?.minBuiltAtText)
  const minBuiltAtMs = minBuiltAtRaw ? parseBuildDate(minBuiltAtRaw) : null
  if (!minVersion && minBuiltAtMs === null) return null
  const note = clampText(String(raw?.note || '').trim(), 200).text
  return {
    groupId,
    artifactId,
    minVersion,
    minBuiltAt: minBuiltAtMs !== null ? minBuiltAtRaw : '',
    minBuiltAtMs: minBuiltAtMs !== null ? minBuiltAtMs : null,
    minBuiltAtText: minBuiltAtMs !== null ? formatLocalTimestamp(minBuiltAtMs) : '',
    note,
  }
}

/** Rules configured for workspace dependencies (saved in the user's home). */
export async function readThirdPartyRequirements(filePath) {
  const target = filePath || thirdPartyRequirementsPath()
  try {
    const raw = JSON.parse(await readFile(target, 'utf8'))
    const list = Array.isArray(raw) ? raw : raw?.requirements
    if (!Array.isArray(list)) return []
    return list.map(normalizeRequirement).filter(Boolean)
  } catch {
    return []
  }
}

/** Create/update/remove one requirement rule; returns the full normalized list. */
export async function saveThirdPartyRequirement(input = {}, filePath) {
  const target = filePath || thirdPartyRequirementsPath()
  const groupId = cleanPattern(input.groupId)
  const artifactId = cleanPattern(input.artifactId)
  if (!GROUP_PATTERN.test(groupId) || !ID_PATTERN.test(artifactId) || artifactId === '.' || artifactId === '..') {
    throw new ScmError(`依赖坐标无效：${groupId}:${artifactId}`, 'THIRDPARTY_COORD_INVALID', 400)
  }
  const current = await readThirdPartyRequirements(target)
  const key = `${groupId}:${artifactId}`
  let next
  if (input.remove === true) {
    next = current.filter(item => `${item.groupId}:${item.artifactId}` !== key)
  } else {
    const minVersion = cleanPattern(input.minVersion)
    if (minVersion && (!VERSION_PATTERN.test(minVersion) || minVersion.includes('..'))) {
      throw new ScmError(`最低版本格式无效：${minVersion}`, 'THIRDPARTY_REQUIREMENT_INVALID', 400)
    }
    const minBuiltAt = cleanPattern(input.minBuiltAt ?? input.minBuiltAtText)
    let minBuiltAtMs = null
    if (minBuiltAt) {
      minBuiltAtMs = parseBuildDate(minBuiltAt)
      if (minBuiltAtMs === null) {
        throw new ScmError('最早构建时间格式无效，示例：2026-10-12 11:23:12 或 2026-10-12 11:23:12.809', 'THIRDPARTY_REQUIREMENT_INVALID', 400)
      }
    }
    if (!minVersion && minBuiltAtMs === null) {
      throw new ScmError('请至少填写最低版本或最早构建时间中的一个。', 'THIRDPARTY_REQUIREMENT_INVALID', 400)
    }
    const rule = normalizeRequirement({ groupId, artifactId, minVersion, minBuiltAt, note: input.note })
    if (!rule) throw new ScmError('依赖要求无效。', 'THIRDPARTY_REQUIREMENT_INVALID', 400)
    next = current.filter(item => `${item.groupId}:${item.artifactId}` !== key)
    next.push(rule)
    next.sort((left, right) => left.groupId.localeCompare(right.groupId, 'en') || left.artifactId.localeCompare(right.artifactId, 'en'))
  }
  await mkdir(dirname(target), { recursive: true })
  const payload = {
    version: 1,
    requirements: next.map(rule => ({
      groupId: rule.groupId,
      artifactId: rule.artifactId,
      ...(rule.minVersion ? { minVersion: rule.minVersion } : {}),
      ...(rule.minBuiltAt ? { minBuiltAt: rule.minBuiltAt } : {}),
      ...(rule.note ? { note: rule.note } : {}),
    })),
  }
  await writeFile(target, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  return next
}

/** Whether a version + build time satisfies a rule (`版本 ≥ minVersion` and `构建时间 ≥ minBuiltAt`). */
export function checkRequirement(rule, version, builtAtMs) {
  if (!rule) return null
  const hasVersion = Boolean(rule.minVersion)
  const hasTime = Number.isFinite(rule.minBuiltAtMs)
  const versionOk = hasVersion ? compareVersions(version, rule.minVersion) >= 0 : true
  const timeKnown = Number.isFinite(builtAtMs)
  const timeOk = hasTime ? (timeKnown && builtAtMs >= rule.minBuiltAtMs) : true
  const reasons = []
  if (hasVersion && !versionOk) reasons.push(`版本 ${version || '未知'} 低于要求 ${rule.minVersion}`)
  if (hasTime && !timeOk) {
    reasons.push(timeKnown
      ? `构建时间 ${formatLocalTimestamp(builtAtMs)} 早于要求 ${rule.minBuiltAtText || rule.minBuiltAt}`
      : `未识别到构建时间（要求不早于 ${rule.minBuiltAtText || rule.minBuiltAt}）`)
  }
  return { ok: versionOk && timeOk, versionOk, timeOk, timeKnown, reasons }
}

// ---------------------------------------------------------------------------
// Remote Maven repositories and re-pulling jars
// ---------------------------------------------------------------------------

const DEFAULT_REMOTE_REPOSITORY = 'https://repo1.maven.org/maven2/'
const HTTP_METADATA_TIMEOUT = 10_000
const HTTP_DOWNLOAD_TIMEOUT = 120_000
const MAX_JAR_DOWNLOAD_BYTES = 300 * 1024 * 1024

function stripXmlComments(xml) {
  return String(xml || '').replace(/<!--[\s\S]*?-->/g, '')
}

function decodeXml(text) {
  return String(text || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

function xmlTag(block, tag) {
  const match = new RegExp(`<${tag}>\\s*([\\s\\S]*?)\\s*</${tag}>`, 'i').exec(String(block || ''))
  return match ? decodeXml(match[1].trim()) : ''
}

function collectTagBlocks(xml, tag) {
  const blocks = []
  const pattern = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, 'gi')
  for (const match of String(xml || '').matchAll(pattern)) blocks.push(match[1])
  return blocks
}

function cleanXmlUrl(value) {
  const url = decodeXml(value).trim()
  return /^https?:\/\//i.test(url) ? url : ''
}

/** Parse `<mirrors>`, `<servers>` and profile `<repositories>` from settings.xml. */
export function parseMavenSettings(xml) {
  const text = stripXmlComments(xml)
  const mirrors = []
  const mirrorsBlock = collectTagBlocks(text, 'mirrors')[0] || ''
  for (const block of collectTagBlocks(mirrorsBlock, 'mirror')) {
    const url = cleanXmlUrl(xmlTag(block, 'url'))
    if (!url) continue
    mirrors.push({ id: xmlTag(block, 'id') || 'mirror', mirrorOf: xmlTag(block, 'mirrorOf') || '*', url })
  }
  const servers = new Map()
  const serversBlock = collectTagBlocks(text, 'servers')[0] || ''
  for (const block of collectTagBlocks(serversBlock, 'server')) {
    const id = xmlTag(block, 'id')
    const username = xmlTag(block, 'username')
    const password = xmlTag(block, 'password')
    // Encrypted Maven passwords ({...}) cannot be decrypted here; skip them.
    if (id && username && password && !/^\{.*\}$/.test(password)) servers.set(id, { username, password })
  }
  const repositories = []
  for (const profile of collectTagBlocks(text, 'profile')) {
    const reposBlock = collectTagBlocks(profile, 'repositories')[0] || ''
    for (const block of collectTagBlocks(reposBlock, 'repository')) {
      const url = cleanXmlUrl(xmlTag(block, 'url'))
      if (!url) continue
      const releases = collectTagBlocks(block, 'releases')[0]
      if (releases && /<enabled>\s*false\s*<\/enabled>/i.test(releases)) continue
      repositories.push({ id: xmlTag(block, 'id') || 'repository', url, source: 'settings.xml' })
    }
  }
  return { mirrors, servers, repositories }
}

/** Parse `<repositories>` from a pom.xml, resolving `${property}` in URLs. */
export function parsePomRepositories(xml) {
  const text = stripXmlComments(xml)
  const props = {}
  const propsBlock = collectTagBlocks(text, 'properties')[0] || ''
  for (const match of propsBlock.matchAll(/<([A-Za-z0-9_.-]+)>([^<]*)<\/\1>/g)) {
    props[match[1]] = decodeXml(match[2].trim())
  }
  const interpolateUrl = value => String(value || '').replace(/\$\{([^{}]+)\}/g, (whole, key) => {
    const name = key.trim()
    return Object.prototype.hasOwnProperty.call(props, name) ? props[name] : whole
  })
  const repositories = []
  const reposBlock = collectTagBlocks(text, 'repositories')[0] || ''
  for (const block of collectTagBlocks(reposBlock, 'repository')) {
    const raw = interpolateUrl(decodeXml(xmlTag(block, 'url')))
    if (raw.includes('${')) continue
    const url = cleanXmlUrl(raw)
    if (!url) continue
    repositories.push({ id: xmlTag(block, 'id') || 'repository', url, source: 'pom.xml' })
  }
  return repositories
}

function mirrorMatches(mirror, repo) {
  const specs = String(mirror.mirrorOf || '').split(',').map(item => item.trim()).filter(Boolean)
  let matched = false
  for (const spec of specs) {
    if (spec.startsWith('!')) {
      if (spec.slice(1) === repo.id) matched = false
      continue
    }
    if (spec === '*') {
      matched = true
      continue
    }
    if (spec === 'external:*') {
      if (!/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(repo.url)) matched = true
      continue
    }
    if (spec === 'external:http:*') {
      if (/^http:\/\//i.test(repo.url) && !/^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/|$)/i.test(repo.url)) matched = true
      continue
    }
    if (spec === repo.id) matched = true
  }
  return matched
}

function normalizeRepoEntry(entry) {
  try {
    const parsed = new URL(String(entry.url || '').trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    const username = entry.username || decodeURIComponent(parsed.username || '')
    const password = entry.password || decodeURIComponent(parsed.password || '')
    parsed.username = ''
    parsed.password = ''
    let url = parsed.toString()
    if (!url.endsWith('/')) url += '/'
    return {
      id: entry.id || parsed.host,
      url,
      username: username || '',
      password: password || '',
      source: entry.source || '',
    }
  } catch {
    return null
  }
}

/**
 * Read Maven settings.xml files + pom.xml files and return the ordered remote
 * repositories (mirrors applied, URL credentials / plain `<server>` auth kept,
 * Maven Central as the fallback when nothing else is configured).
 */
export async function resolveRemoteRepositories({ settingsFiles = [], pomFiles = [] } = {}) {
  const raw = []
  const mirrors = []
  const servers = new Map()
  for (const file of settingsFiles || []) {
    if (!file) continue
    try {
      const parsed = parseMavenSettings(await readFile(file, 'utf8'))
      for (const mirror of parsed.mirrors) mirrors.push(mirror)
      for (const [id, auth] of parsed.servers) if (!servers.has(id)) servers.set(id, auth)
      for (const repo of parsed.repositories) raw.push(repo)
    } catch {
      // Missing or unreadable settings files are simply skipped.
    }
  }
  for (const file of pomFiles || []) {
    if (!file) continue
    try {
      const repos = parsePomRepositories(await readFile(file, 'utf8'))
      for (const repo of repos) raw.push(repo)
    } catch {
      // Ignore POMs that vanished between scan and pull.
    }
  }
  if (raw.length === 0) {
    raw.push({ id: 'central', url: DEFAULT_REMOTE_REPOSITORY, source: 'maven-central' })
  }
  const out = []
  const seen = new Set()
  for (const repo of raw) {
    let url = repo.url
    let id = repo.id
    let mirrorId = ''
    for (const mirror of mirrors) {
      if (mirrorMatches(mirror, { id, url })) {
        url = mirror.url
        mirrorId = mirror.id
        break
      }
    }
    const normalized = normalizeRepoEntry({
      id: mirrorId || id,
      url,
      source: repo.source,
      ...(servers.get(mirrorId) || servers.get(repo.id) || {}),
    })
    if (!normalized || seen.has(normalized.url)) continue
    seen.add(normalized.url)
    out.push(normalized)
  }
  return out
}

function normalizeRepositoryList(list) {
  const out = []
  const seen = new Set()
  for (const entry of Array.isArray(list) ? list : []) {
    const item = typeof entry === 'string' ? { url: entry } : entry
    if (!item) continue
    const normalized = normalizeRepoEntry(item)
    if (!normalized || seen.has(normalized.url)) continue
    seen.add(normalized.url)
    out.push(normalized)
  }
  return out
}

function publicRepoUrl(url) {
  try {
    const parsed = new URL(url)
    return `${parsed.origin}${parsed.pathname}`
  } catch {
    return String(url || '').replace(/\/\/[^/@]+@/, '//')
  }
}

function authHeaderOf(repo) {
  if (!repo?.username) return ''
  return `Basic ${Buffer.from(`${repo.username}:${repo.password || ''}`).toString('base64')}`
}

async function fetchResource(url, repo, { timeoutMs = HTTP_METADATA_TIMEOUT, binary = false } = {}) {
  const headers = { 'User-Agent': 'dsh-codecommit' }
  const auth = authHeaderOf(repo)
  if (auth) headers.Authorization = auth
  const response = await fetch(url, {
    headers,
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) {
    await response.arrayBuffer().catch(() => {})
    return { ok: false, status: response.status }
  }
  if (binary) {
    const length = Number(response.headers.get('content-length') || 0)
    if (length > MAX_JAR_DOWNLOAD_BYTES) {
      throw new ScmError('远程 jar 超过 300MB，已取消下载。', 'THIRDPARTY_REMOTE_TOO_LARGE', 413)
    }
    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.length > MAX_JAR_DOWNLOAD_BYTES) {
      throw new ScmError('远程 jar 超过 300MB，已取消下载。', 'THIRDPARTY_REMOTE_TOO_LARGE', 413)
    }
    return { ok: true, buffer, url: response.url || url }
  }
  return { ok: true, text: await response.text(), url: response.url || url }
}

export function parseMavenMetadata(xml) {
  const text = stripXmlComments(xml)
  const versions = [...text.matchAll(/<version>\s*([^<]+?)\s*<\/version>/gi)]
    .map(match => decodeXml(match[1].trim()))
    .filter(version => VERSION_PATTERN.test(version))
  return { versions, latest: xmlTag(text, 'latest'), release: xmlTag(text, 'release') }
}

function sha1Of(buffer) {
  return createHash('sha1').update(buffer).digest('hex')
}

async function fetchRemoteSha1(url, repo) {
  try {
    const result = await fetchResource(url, repo, { timeoutMs: 15_000 })
    if (!result.ok) return ''
    const match = /([a-f0-9]{40})/i.exec(result.text)
    return match ? match[1].toLowerCase() : ''
  } catch {
    return ''
  }
}

async function resolveSnapshotFileName(repo, versionBaseUrl, artifactId) {
  try {
    const result = await fetchResource(`${versionBaseUrl}/maven-metadata.xml`, repo)
    if (!result.ok) return ''
    for (const block of collectTagBlocks(result.text, 'snapshotVersion')) {
      const extension = xmlTag(block, 'extension')
      const classifier = xmlTag(block, 'classifier')
      const value = xmlTag(block, 'value')
      if (extension === 'jar' && !classifier && value) return `${artifactId}-${value}.jar`
    }
  } catch {
    // Fall through to the non-timestamped snapshot name.
  }
  return ''
}

async function fetchRemoteMetadata(repositories, basePath) {
  const metadataList = await mapLimit(repositories, 4, async repo => {
    try {
      const result = await fetchResource(`${repo.url}${basePath}/maven-metadata.xml`, repo)
      if (!result.ok) return null
      return { repo, ...parseMavenMetadata(result.text) }
    } catch {
      return null
    }
  })
  const remoteVersions = new Set()
  const sources = []
  for (const item of metadataList.filter(Boolean)) {
    const source = publicRepoUrl(item.repo.url)
    if (!sources.includes(source)) sources.push(source)
    for (const version of item.versions) remoteVersions.add(version)
    for (const hint of [item.release, item.latest]) {
      if (hint && VERSION_PATTERN.test(hint)) remoteVersions.add(hint)
    }
  }
  let latest = ''
  for (const version of remoteVersions) {
    if (!latest || compareVersions(version, latest) > 0) latest = version
  }
  return { remoteVersions, latest, sources }
}

const REMOTE_SEARCH_TIMEOUT = 15_000
const MAX_REMOTE_SEARCH_MATCHES = 30

function cleanRemoteSearchQuery(value) {
  return String(value || '').trim().replace(/[*?]+/g, ' ').replace(/\s+/g, ' ').slice(0, 120)
}

function parseRemoteCoordinateQuery(query) {
  const match = /^([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+):([A-Za-z0-9_.-]+)$/.exec(query)
  if (!match) return null
  if (!GROUP_PATTERN.test(match[1]) || !ID_PATTERN.test(match[2]) || match[2].includes('..')) return null
  return { groupId: match[1], artifactId: match[2] }
}

/** Nexus 2/3 expose their REST API above the repository content URL. */
function nexusSearchRoot(url) {
  try {
    const parsed = new URL(url)
    const path = parsed.pathname.replace(/\/+$/, '')
    const match = /^(.*?)\/content\/(?:groups|repositories)\/[^/]+$/i.exec(path)
      || /^(.*?)\/repository\/[^/]+$/i.exec(path)
    if (!match) return null
    return { origin: parsed.origin, context: match[1] || '' }
  } catch {
    return null
  }
}

function isMavenCentralRepo(url) {
  try {
    const host = new URL(url).hostname.toLowerCase()
    return host === 'repo.maven.apache.org' || host === 'repo1.maven.org' || host === 'search.maven.org'
  } catch {
    return false
  }
}

function jarClassifier(fileName, artifactId, version) {
  const base = `${artifactId}-${version}`
  if (!fileName.startsWith(base) || !fileName.endsWith('.jar')) return ''
  const middle = fileName.slice(base.length, -4)
  if (!middle) return ''
  return middle.startsWith('-') ? middle.slice(1) : ''
}

function jarPriority(classifier) {
  if (!classifier) return 0
  if (classifier === 'all') return 1
  if (classifier === 'jar-with-dependencies') return 2
  return 3
}

function preferredRemoteJar(assets, artifactId, version) {
  const jars = []
  for (const asset of Array.isArray(assets) ? assets : []) {
    const assetPath = String(asset?.path || '')
    if (!/\.jar$/i.test(assetPath)) continue
    const fileName = assetPath.split('/').pop()
    if (!fileName || /-(sources|javadoc)\.jar$/i.test(fileName)) continue
    jars.push({ fileName, classifier: jarClassifier(fileName, artifactId, version) })
  }
  jars.sort((left, right) => jarPriority(left.classifier) - jarPriority(right.classifier)
    || left.fileName.localeCompare(right.fileName))
  return jars[0] || null
}

function addRemoteSearchHit(store, source, hit) {
  const groupId = cleanPattern(hit.groupId)
  const artifactId = cleanPattern(hit.artifactId)
  const version = cleanPattern(hit.version)
  if (!GROUP_PATTERN.test(groupId) || !ID_PATTERN.test(artifactId) || artifactId === '.' || artifactId === '..') return
  if (!VERSION_PATTERN.test(version) || version.includes('..')) return
  const id = `${groupId}:${artifactId}`
  let entry = store.get(id)
  if (!entry) {
    entry = { id, groupId, artifactId, versions: new Map(), sources: [] }
    store.set(id, entry)
  }
  if (source && !entry.sources.includes(source)) entry.sources.push(source)
  let versionEntry = entry.versions.get(version)
  if (!versionEntry) {
    versionEntry = { version, jarFile: '', classifier: '', sources: [] }
    entry.versions.set(version, versionEntry)
  }
  if (source && !versionEntry.sources.includes(source)) versionEntry.sources.push(source)
  const classifier = cleanPattern(hit.classifier || '')
  if (hit.jarFile && (!versionEntry.jarFile || jarPriority(classifier) < jarPriority(versionEntry.classifier))) {
    versionEntry.jarFile = cleanPattern(hit.jarFile)
    versionEntry.classifier = classifier
  }
}

function parseNexus3Search(text, store, source) {
  const data = JSON.parse(text)
  for (const item of Array.isArray(data?.items) ? data.items : []) {
    if (item?.format && item.format !== 'maven2') continue
    const groupId = item.group
    const artifactId = item.name
    const version = item.version
    const jar = preferredRemoteJar(item.assets, artifactId, version)
    addRemoteSearchHit(store, source, {
      groupId,
      artifactId,
      version,
      jarFile: jar?.fileName || '',
      classifier: jar?.classifier || '',
    })
  }
}

function parseNexus2Search(text, store, source) {
  const data = JSON.parse(text)
  for (const item of Array.isArray(data?.data) ? data.data : []) {
    const groupId = item.groupId || item.g
    const artifactId = item.artifactId || item.a
    const versions = new Set()
    for (const value of [item.version, item.latestVersion, item.latestRelease]) {
      if (value) versions.add(value)
    }
    for (const version of versions) addRemoteSearchHit(store, source, { groupId, artifactId, version })
  }
}

async function nexus3Search(repo, root, params, store, source) {
  const query = new URLSearchParams(params).toString()
  const url = `${root.origin}${root.context}/service/rest/v1/search?${query}`
  const result = await fetchResource(url, repo, { timeoutMs: REMOTE_SEARCH_TIMEOUT })
  if (!result.ok) return { ok: false, status: result.status }
  parseNexus3Search(result.text, store, source)
  return { ok: true, status: result.status }
}

async function queryNexusSearch(repo, query, store, sources, warnings) {
  const root = nexusSearchRoot(repo.url)
  if (!root) return false
  const source = publicRepoUrl(repo.url)
  try {
    const result = await nexus3Search(repo, root, { name: `*${query}*` }, store, source)
    if (result.ok) {
      if (!sources.includes(source)) sources.push(source)
      // A groupId query looks like `com.epoint`; Nexus matches `name` against
      // the artifactId, so fall back to an exact group lookup when empty.
      if (query.includes('.') && store.size === 0) {
        const byGroup = await nexus3Search(repo, root, { group: query }, store, source).catch(() => ({ ok: false }))
        if (byGroup.ok) return true
      }
      return true
    }
    if (result.status === 401 || result.status === 403) {
      warnings.push(`${source} 搜索需要认证或当前账号无权限（HTTP ${result.status}），请检查 settings.xml 的 server 配置。`)
      return false
    }
  } catch {
    // Nexus 3 REST absent or unreachable: fall through to the Nexus 2 API.
  }
  try {
    const url = `${root.origin}${root.context}/service/local/lucene/search?q=${encodeURIComponent(query)}&collapsed=true&count=50`
    const result = await fetchResource(url, repo, { timeoutMs: REMOTE_SEARCH_TIMEOUT })
    if (result.ok) {
      parseNexus2Search(result.text, store, source)
      if (!sources.includes(source)) sources.push(source)
      return true
    }
    if (result.status === 401 || result.status === 403) {
      warnings.push(`${source} 搜索需要认证或当前账号无权限（HTTP ${result.status}）。`)
      return false
    }
  } catch {
    // Neither API answered.
  }
  warnings.push(`${source} 不支持远程搜索或无法访问；只有 Nexus 2/3 与 Maven Central 仓库支持按名称搜索。`)
  return false
}

async function queryMavenCentralSearch(query, store, sources, warnings) {
  const source = 'https://search.maven.org'
  try {
    const url = `https://search.maven.org/solrsearch/select?q=${encodeURIComponent(query)}&rows=30&wt=json`
    const result = await fetchResource(url, null, { timeoutMs: REMOTE_SEARCH_TIMEOUT })
    if (!result.ok) {
      warnings.push(`${source} 搜索失败（HTTP ${result.status}）。`)
      return false
    }
    const data = JSON.parse(result.text)
    for (const doc of Array.isArray(data?.response?.docs) ? data.response.docs : []) {
      addRemoteSearchHit(store, source, {
        groupId: doc.g,
        artifactId: doc.a,
        version: doc.latestVersion,
      })
    }
    if (!sources.includes(source)) sources.push(source)
    return true
  } catch (error) {
    warnings.push(`${source} 搜索失败：${clampText(error?.message || '网络不可达', 100).text}`)
    return false
  }
}

/**
 * Search the configured remote Maven repositories by artifact name / groupId
 * (or an exact `groupId:artifactId` coordinate). Used when the local POM scan
 * has no match: the dependency may still exist in Nexus and can be pulled
 * straight into the local repository from the results.
 */
export async function searchRemoteThirdPartyDependencies(input = {}) {
  const query = cleanRemoteSearchQuery(input.query)
  if (!query) {
    throw new ScmError('请输入要搜索的依赖名、groupId 或 groupId:artifactId。', 'THIRDPARTY_SEARCH_QUERY_EMPTY', 400)
  }
  const repositories = normalizeRepositoryList(input.repositories)
  if (repositories.length === 0) {
    throw new ScmError('没有找到可用的远程 Maven 仓库（请在 settings.xml 或 pom.xml 里配置 repositories）。', 'THIRDPARTY_REPO_NONE', 409)
  }
  const roots = (Array.isArray(input.roots) ? input.roots : []).filter(Boolean)
  const store = new Map()
  const sources = []
  const warnings = []

  const coordinate = parseRemoteCoordinateQuery(query)
  if (coordinate) {
    const basePath = `${coordinate.groupId.replace(/\./g, '/')}/${coordinate.artifactId}`
    const metadata = await fetchRemoteMetadata(repositories, basePath)
    const source = metadata.sources[0] || ''
    for (const version of metadata.remoteVersions) {
      addRemoteSearchHit(store, source, { groupId: coordinate.groupId, artifactId: coordinate.artifactId, version })
    }
    for (const item of metadata.sources) if (!sources.includes(item)) sources.push(item)
  }

  if (store.size === 0) {
    await mapLimit(repositories, 2, async repo => {
      if (isMavenCentralRepo(repo.url)) return queryMavenCentralSearch(query, store, sources, warnings)
      const handled = await queryNexusSearch(repo, query, store, sources, warnings)
      if (!handled) return null
      return true
    })
  }

  const entries = [...store.values()]
  // Nexus 3 search returns only one page of hits sorted by latest, so older
  // versions (e.g. 1.1.1-beta1) are missing from the result. Merge the full
  // version list from maven-metadata.xml before listing/sorting versions.
  if (!coordinate) {
    await mapLimit(entries, 4, async entry => {
      const basePath = `${entry.groupId.replace(/\./g, '/')}/${entry.artifactId}`
      const meta = await fetchRemoteMetadata(repositories, basePath).catch(() => null)
      if (!meta) return
      for (const version of meta.remoteVersions) {
        if (/-SNAPSHOT$/i.test(version) && !/snapshot/i.test(query)) continue
        if (entry.versions.has(version)) continue
        entry.versions.set(version, { version, jarFile: '', classifier: '', sources: [] })
      }
    })
  }
  for (const entry of entries) {
    entry.versions = [...entry.versions.values()].sort((left, right) => compareVersions(right.version, left.version))
    entry.latestVersion = entry.versions[0]?.version || ''
    entry.defaultVersion = entry.latestVersion
  }
  await mapLimit(entries, 4, async entry => {
    const installed = new Set()
    await mapLimit(roots, 4, async root => {
      for (const found of await scanInstalledVersions(root, entry.groupId, entry.artifactId)) {
        installed.add(found.version)
      }
    })
    for (const item of entry.versions) item.installed = installed.has(item.version)
    entry.installedVersions = [...installed]
    entry.installed = entry.installedVersions.length > 0
  })

  const lower = query.toLowerCase()
  const relevance = entry => {
    if (coordinate) return 0
    const artifact = entry.artifactId.toLowerCase()
    const group = entry.groupId.toLowerCase()
    if (artifact === lower) return 0
    if (artifact.startsWith(lower)) return 1
    if (artifact.includes(lower)) return 2
    if (group === lower) return 3
    if (group.includes(lower)) return 4
    return 5
  }
  entries.sort((left, right) => relevance(left) - relevance(right)
    || compareVersions(right.latestVersion, left.latestVersion)
    || left.artifactId.localeCompare(right.artifactId))

  const matches = entries.slice(0, MAX_REMOTE_SEARCH_MATCHES).map(entry => ({
    id: entry.id,
    groupId: entry.groupId,
    artifactId: entry.artifactId,
    latestVersion: entry.latestVersion,
    defaultVersion: entry.defaultVersion,
    installed: entry.installed,
    installedVersions: entry.installedVersions,
    sources: entry.sources,
    versions: entry.versions.map(item => ({
      version: item.version,
      jarFile: item.jarFile || '',
      classifier: item.classifier || '',
      installed: Boolean(item.installed),
    })),
  }))
  return {
    query,
    coordinate: coordinate ? `${coordinate.groupId}:${coordinate.artifactId}` : '',
    total: entries.length,
    matches,
    truncated: entries.length > matches.length,
    repositories: sources,
    warnings,
  }
}

const MAX_LOCAL_SEARCH_MATCHES = 30

/** True when `dir` is an artifactId folder holding at least one version jar. */
async function localArtifactDirHasJar(dir, artifactId) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return false
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !VERSION_PATTERN.test(entry.name)) continue
    const info = await stat(join(dir, entry.name, `${artifactId}-${entry.name}.jar`)).catch(() => null)
    if (info?.isFile()) return true
  }
  return false
}

/**
 * Walk a Maven repository tree and collect every artifactId directory that
 * actually holds a version jar. Non-artifact folders (groupId segments) are
 * recursed into; once an artifact folder is found its version folders are
 * left for `scanInstalledVersions`.
 */
async function collectLocalArtifactDirs(root) {
  const out = []
  const walk = async (dir, segments, depth) => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    const dirs = entries
      .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
      .map(entry => entry.name)
      .sort()
    if (dirs.length === 0) return
    if (depth >= 1) {
      const artifactId = segments[segments.length - 1]
      const groupId = segments.slice(0, -1).join('.')
      if (GROUP_PATTERN.test(groupId) && ID_PATTERN.test(artifactId) && artifactId !== '.' && artifactId !== '..'
        && await localArtifactDirHasJar(dir, artifactId)) {
        out.push({ groupId, artifactId })
        return
      }
    }
    if (depth >= 8) return
    for (const name of dirs) await walk(join(dir, name), [...segments, name], depth + 1)
  }
  await walk(root, [], 0)
  return out
}

const LOCAL_INDEX_TTL = 30_000
const localIndexCache = new Map()

/** Per-root artifact index, reused across searches so only the first one walks the disk. */
async function localArtifactsForRoot(root) {
  const cached = localIndexCache.get(root)
  if (cached && Date.now() - cached.at < LOCAL_INDEX_TTL) return cached.items
  const items = await collectLocalArtifactDirs(root)
  localIndexCache.set(root, { at: Date.now(), items })
  return items
}

/**
 * Fallback search for artifacts that are cached in the local Maven
 * repositories but not declared in any workspace pom (transitive framework
 * jars such as `epoint-designengine-*`). Mirrors the remote search result
 * shape so the panel can reuse the same version picker and pack action.
 */
export async function searchLocalRepositoryArtifacts(input = {}) {
  const query = cleanRemoteSearchQuery(input.query)
  if (!query) return { query: '', coordinate: '', total: 0, matches: [], truncated: false, repositories: [] }
  const roots = []
  for (const root of (Array.isArray(input.roots) ? input.roots : [])) {
    const value = String(root || '').trim()
    if (!value || roots.includes(value)) continue
    const info = await stat(value).catch(() => null)
    if (info?.isDirectory()) roots.push(value)
  }
  if (roots.length === 0) return { query, coordinate: '', total: 0, matches: [], truncated: false, repositories: [] }

  const coordinate = parseRemoteCoordinateQuery(query)
  const lower = query.toLowerCase()
  const excluded = new Set((Array.isArray(input.exclude) ? input.exclude : []).map(item => String(item || '')))
  let candidates
  if (coordinate) {
    candidates = excluded.has(`${coordinate.groupId}:${coordinate.artifactId}`) ? [] : [coordinate]
  } else {
    const seen = new Set(excluded)
    candidates = []
    for (const root of roots) {
      for (const item of await localArtifactsForRoot(root)) {
        const key = `${item.groupId}:${item.artifactId}`
        if (seen.has(key)) continue
        seen.add(key)
        candidates.push(item)
      }
    }
  }

  const ranked = candidates
    .map(item => {
      const artifact = item.artifactId.toLowerCase()
      const group = item.groupId.toLowerCase()
      let rank = 9
      if (coordinate) rank = 0
      else if (artifact === lower) rank = 0
      else if (artifact.startsWith(lower)) rank = 1
      else if (artifact.includes(lower)) rank = 2
      else if (`${group}:${artifact}`.includes(lower)) rank = 3
      else if (group.includes(lower)) rank = 4
      return { ...item, rank }
    })
    .filter(item => item.rank < 9)
    .sort((left, right) => left.rank - right.rank
      || left.artifactId.localeCompare(right.artifactId, 'en')
      || left.groupId.localeCompare(right.groupId, 'en'))
  const picked = ranked.slice(0, MAX_LOCAL_SEARCH_MATCHES)

  const matches = await mapLimit(picked, 4, async item => {
    const installed = new Map()
    for (const root of roots) {
      for (const found of await scanInstalledVersions(root, item.groupId, item.artifactId)) {
        if (!installed.has(found.version)) installed.set(found.version, found)
      }
    }
    const versions = [...installed.values()]
      .sort((left, right) => compareVersions(right.version, left.version))
      .slice(0, MAX_VERSIONS_PER_DEPENDENCY)
    if (versions.length === 0) return null
    const detailed = await mapLimit(versions, 16, async version => {
      const build = await readJarBuildInfo(version.path)
      return {
        version: version.version,
        declared: false,
        installed: true,
        size: version.size,
        builtAt: build?.builtAtMs ?? null,
        builtAtText: build?.builtAtText || '',
        buildSource: build?.source || '',
        buildCommit: build?.commit || '',
        buildBranch: build?.branch || '',
      }
    })
    return {
      id: `${item.groupId}:${item.artifactId}`,
      groupId: item.groupId,
      artifactId: item.artifactId,
      source: 'local-repository',
      versions: detailed,
      defaultVersion: detailed[0]?.version || '',
      installedCount: detailed.length,
      hasLocal: true,
    }
  })

  const matchesOut = matches.filter(Boolean)
  return {
    query,
    coordinate: coordinate ? `${coordinate.groupId}:${coordinate.artifactId}` : '',
    total: matchesOut.length,
    matches: matchesOut,
    truncated: ranked.length > picked.length,
    repositories: roots,
  }
}

/**
 * Installed POMs sometimes declare a different groupId than the folder they
 * live in (a jar copied from `com.epoint.frame` into `com.epoint.shell`, or an
 * old coordinate kept in a project POM). Those alternate groupIds are the only
 * ones with evidence, so pulls retry them when the declared coordinate does not
 * have the requested version remotely.
 */
async function discoverAlternateGroupIds(roots, { groupId, artifactId }) {
  const out = []
  for (const root of roots || []) {
    const baseDir = join(root, ...groupId.split('.'), artifactId)
    let entries
    try {
      entries = await readdir(baseDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !VERSION_PATTERN.test(entry.name)) continue
      const pomPath = join(baseDir, entry.name, `${artifactId}-${entry.name}.pom`)
      try {
        const pom = parsePom(await readFile(pomPath, 'utf8'))
        const declared = cleanPattern(pom?.groupId || '')
        if (!declared || declared === groupId) continue
        if (!GROUP_PATTERN.test(declared) || out.includes(declared)) continue
        out.push(declared)
        if (out.length >= 4) return out
      } catch {
        // Missing or unreadable pom: nothing to learn from it.
      }
    }
  }
  return out
}

/**
 * List the remote versions of a dependency, optionally narrowed to a version
 * series (`3.3.2` → `3.3.2-sp1`, `3.3.2-sp2`, …). Used by the pull dialog to
 * preview what "latest" resolves to before downloading.
 */
export async function fetchRemoteVersions(input = {}) {
  const groupId = cleanPattern(input.groupId)
  const artifactId = cleanPattern(input.artifactId)
  if (!GROUP_PATTERN.test(groupId) || !ID_PATTERN.test(artifactId) || artifactId === '.' || artifactId === '..') {
    throw new ScmError(`依赖坐标无效：${groupId}:${artifactId}`, 'THIRDPARTY_COORD_INVALID', 400)
  }
  const repositories = normalizeRepositoryList(input.repositories)
  if (repositories.length === 0) {
    throw new ScmError('没有找到可用的远程 Maven 仓库（请在 settings.xml 或 pom.xml 里配置 repositories）。', 'THIRDPARTY_REPO_NONE', 409)
  }
  const basePath = `${groupId.replace(/\./g, '/')}/${artifactId}`
  const { remoteVersions, latest, sources } = await fetchRemoteMetadata(repositories, basePath)
  const series = normalizeVersionSeries(input.series)
  const matched = [...remoteVersions]
    .filter(version => matchesVersionSeries(version, series))
    .sort((left, right) => compareVersions(right, left))
  return {
    groupId,
    artifactId,
    series,
    latest,
    total: remoteVersions.size,
    matched: matched.slice(0, 80),
    matchedCount: matched.length,
    matchLatest: matched[0] || '',
    repositories: sources,
  }
}

/**
 * Re-pull one dependency from the remote Maven repositories.
 *
 * Target selection:
 * - `series` given → the newest remote version inside that version series
 *   (e.g. `3.3.2` → `3.3.2-sp2`); fails when nothing matches.
 * - `preferLatest: false` with no `series` → the requested version itself
 *   (`exact: true`), used to re-pull a rebuilt package whose version number
 *   stayed the same (e.g. 3.3.2-sp1 rebuilt in place) without jumping to a
 *   numerically larger version.
 * - `global: true` (or no requested version) → the newest remote version overall.
 * - requested version otherwise → newest version inside the same series, so a
 *   project pinned to `3.3.2-sp1` stays on 3.3.2.x instead of jumping to 10.x.
 *
 * The same version is still re-downloaded and compared by SHA-1, so a rebuilt
 * jar with an unchanged version replaces the local copy while an identical
 * remote copy leaves the local file untouched.
 */
export async function pullLatestThirdPartyJar(input = {}) {
  const groupId = cleanPattern(input.groupId)
  const artifactId = cleanPattern(input.artifactId)
  if (!GROUP_PATTERN.test(groupId) || !ID_PATTERN.test(artifactId) || artifactId === '.' || artifactId === '..') {
    throw new ScmError(`依赖坐标无效：${groupId}:${artifactId}`, 'THIRDPARTY_COORD_INVALID', 400)
  }
  const requestedVersion = cleanPattern(input.version)
  if (requestedVersion && (!VERSION_PATTERN.test(requestedVersion) || requestedVersion.includes('..'))) {
    throw new ScmError(`依赖版本无效：${artifactId}:${requestedVersion}`, 'THIRDPARTY_VERSION_INVALID', 400)
  }
  const requestedFile = input.fileName == null ? '' : String(input.fileName).trim()
  if (requestedFile && (requestedFile.length > 200 || /[\\/]/.test(requestedFile) || requestedFile.includes('..') || !/\.jar$/i.test(requestedFile))) {
    throw new ScmError(`远程 jar 文件名无效：${requestedFile}`, 'THIRDPARTY_FILE_INVALID', 400)
  }
  const repositories = normalizeRepositoryList(input.repositories)
  if (repositories.length === 0) {
    throw new ScmError('没有找到可用的远程 Maven 仓库（请在 settings.xml 或 pom.xml 里配置 repositories）。', 'THIRDPARTY_REPO_NONE', 409)
  }
  const roots = (Array.isArray(input.roots) ? input.roots : []).filter(Boolean)
  if (roots.length === 0) {
    throw new ScmError('没有本地 Maven 仓库目录可写入。', 'THIRDPARTY_LOCAL_ROOT_NONE', 409)
  }

  const basePath = `${groupId.replace(/\./g, '/')}/${artifactId}`
  const { remoteVersions, latest: remoteLatest } = await fetchRemoteMetadata(repositories, basePath)
  if (!remoteLatest && !requestedVersion) {
    throw new ScmError(`远程仓库没有找到 ${groupId}:${artifactId} 的版本信息。`, 'THIRDPARTY_REMOTE_NOT_FOUND', 404)
  }
  const preferLatest = input.preferLatest !== false
  const series = normalizeVersionSeries(input.series)
  // Exact re-pull: keep the requested version no matter what else is in the
  // series, so a rebuilt jar that kept its version number can be refreshed.
  const exactPull = Boolean(requestedVersion && !series && !preferLatest)
  const allVersions = [...remoteVersions]
  let candidates
  if (series) {
    candidates = allVersions.filter(version => matchesVersionSeries(version, series))
    if (candidates.length === 0) {
      throw new ScmError(
        `远程仓库没有 ${groupId}:${artifactId} 属于版本线 ${series} 的版本（远程共 ${allVersions.length} 个版本${remoteLatest ? `，最新 ${remoteLatest}` : ''}）。`,
        'THIRDPARTY_REMOTE_SERIES_NOT_FOUND',
        404,
      )
    }
  } else if (requestedVersion && (!preferLatest || input.global !== true)) {
    // Keep upgrades inside the requested version's series: 3.3.2-sp1 → 3.3.2-sp2,
    // never jump to another series such as 10.1.1-SNAPSHOT.
    const line = versionSeriesOf(requestedVersion)
    candidates = allVersions.filter(version => matchesVersionSeries(version, line))
    if (!candidates.includes(requestedVersion)) candidates.push(requestedVersion)
  } else {
    candidates = allVersions
  }
  let targetVersion = ''
  for (const version of candidates) {
    if (!targetVersion || compareVersions(version, targetVersion) > 0) targetVersion = version
  }
  if (exactPull) targetVersion = requestedVersion
  if (!targetVersion) targetVersion = requestedVersion || remoteLatest
  if (requestedFile) {
    const base = `${artifactId}-${targetVersion}`
    const suffix = requestedFile.slice(base.length, -4)
    if (!requestedFile.startsWith(base) || requestedFile.length <= base.length || !requestedFile.endsWith('.jar')
      || !(suffix === '' || /^-[A-Za-z0-9._-]+$/.test(suffix))) {
      throw new ScmError(
        `远程 jar 文件名 ${requestedFile} 与 ${artifactId}:${targetVersion} 不匹配。`,
        'THIRDPARTY_FILE_INVALID',
        400,
      )
    }
  }
  const allGlobal = series ? false : Boolean(requestedVersion && input.global === true)
  const effectiveSeries = series
    || (allGlobal || !requestedVersion ? '' : versionSeriesOf(requestedVersion))
  const seriesPool = effectiveSeries
    ? allVersions.filter(version => matchesVersionSeries(version, effectiveSeries))
    : allVersions
  let seriesLatest = ''
  for (const version of seriesPool) {
    if (!seriesLatest || compareVersions(version, seriesLatest) > 0) seriesLatest = version
  }
  if (!seriesLatest) seriesLatest = targetVersion

  // A project may declare a legacy/moved groupId (e.g. com.epoint.shell) that
  // never published the requested version while the artifact's own POM points
  // at the real coordinate (com.epoint.frame). Try the coordinates recorded in
  // installed POMs before failing, so "the jar is obviously in my repo" does
  // not end up as a 404 on the declared coordinate.
  let pulledGroupId = groupId
  let pulledBasePath = basePath
  let pulledVersions = remoteVersions
  let pulledLatest = remoteLatest
  if (!remoteVersions.has(targetVersion)) {
    const alternates = await discoverAlternateGroupIds(roots, { groupId, artifactId })
    for (const alternate of alternates) {
      const alternateBase = `${alternate.replace(/\./g, '/')}/${artifactId}`
      const alternateMeta = await fetchRemoteMetadata(repositories, alternateBase)
      if (!alternateMeta.remoteVersions.has(targetVersion)) continue
      pulledGroupId = alternate
      pulledBasePath = alternateBase
      pulledVersions = alternateMeta.remoteVersions
      pulledLatest = alternateMeta.latest
      break
    }
    if (pulledGroupId !== groupId && effectiveSeries) {
      let recomputed = ''
      for (const version of pulledVersions) {
        if (!matchesVersionSeries(version, effectiveSeries)) continue
        if (!recomputed || compareVersions(version, recomputed) > 0) recomputed = version
      }
      if (recomputed) seriesLatest = recomputed
    }
  }

  const attempts = []
  let downloaded = null
  const canonicalFileName = `${artifactId}-${targetVersion}.jar`
  for (const repo of repositories) {
    const versionBase = `${repo.url}${pulledBasePath}/${targetVersion}`
    const candidateNames = []
    if (requestedFile) {
      candidateNames.push(requestedFile)
    } else {
      let fileName = canonicalFileName
      if (/-SNAPSHOT$/i.test(targetVersion)) {
        const snapshot = await resolveSnapshotFileName(repo, versionBase, artifactId)
        if (snapshot) fileName = snapshot
      }
      candidateNames.push(fileName)
      // Some Epoint jars are only published as an `-all` classifier fat jar;
      // keep the last attempt for that so pulling still works when the project
      // POM (or remote search metadata) did not name the file explicitly.
      if (fileName !== `${artifactId}-${targetVersion}-all.jar`) {
        candidateNames.push(`${artifactId}-${targetVersion}-all.jar`)
      }
    }
    for (const fileName of candidateNames) {
      const jarUrl = `${versionBase}/${fileName}`
      try {
        const result = await fetchResource(jarUrl, repo, { timeoutMs: HTTP_DOWNLOAD_TIMEOUT, binary: true })
        if (!result.ok) {
          attempts.push(`${publicRepoUrl(jarUrl)} → HTTP ${result.status}`)
          continue
        }
        const buffer = result.buffer
        if (buffer.length < 4 || buffer[0] !== 0x50 || buffer[1] !== 0x4B) {
          attempts.push(`${publicRepoUrl(jarUrl)} → 返回的不是 jar 文件`)
          continue
        }
        const sha1 = sha1Of(buffer)
        const remoteSha1 = await fetchRemoteSha1(`${jarUrl}.sha1`, repo)
        if (remoteSha1 && remoteSha1 !== sha1) {
          attempts.push(`${publicRepoUrl(jarUrl)} → sha1 校验不一致`)
          continue
        }
        downloaded = { repo, buffer, sha1, jarUrl, fileName }
        break
      } catch (error) {
        attempts.push(`${publicRepoUrl(jarUrl)} → ${clampText(error?.message || '下载失败', 120).text}`)
      }
    }
    if (downloaded) break
  }
  if (!downloaded) {
    // Only claim a series latest when it is a real remote version; for an
    // unpublished version the fallback targetVersion is not a remote fact.
    const knownLineLatest = effectiveSeries && pulledVersions.has(seriesLatest) ? seriesLatest : ''
    const seriesText = effectiveSeries
      ? (knownLineLatest ? `，${effectiveSeries} 线最新 ${knownLineLatest}` : `，${effectiveSeries} 线没有匹配版本`)
      : (pulledLatest ? `，最新 ${pulledLatest}` : '')
    const detail = pulledVersions.size === 0
      ? `远程仓库没有读到 ${pulledGroupId}:${artifactId} 的版本信息（maven-metadata.xml 缺失、地址不可达或需要认证）`
      : (!pulledVersions.has(targetVersion)
        ? `远程 ${pulledGroupId}:${artifactId} 没有版本 ${targetVersion}（远程共 ${pulledVersions.size} 个版本${seriesText}）`
        : `远程 ${pulledGroupId}:${artifactId}:${targetVersion} 下载失败`)
    throw new ScmError(
      `从远程仓库拉取 ${groupId}:${artifactId}:${targetVersion} 失败：${detail}。尝试地址：${attempts.slice(0, 3).join('；') || '没有可用的仓库'}。本地已有该 jar 不代表远程仓库也有，远程确实没有时请改拉远程存在的版本，或检查 pom 里的 groupId/版本是否写错。`,
      'THIRDPARTY_REMOTE_DOWNLOAD',
      409,
    )
  }

  const existing = await findInstalledJar(roots, { groupId, artifactId, version: targetVersion })
  const jarPath = existing?.path
    || join(roots[0], ...groupId.split('.'), artifactId, targetVersion, `${artifactId}-${targetVersion}.jar`)
  let localSha1 = ''
  if (existing) {
    try {
      localSha1 = sha1Of(await readFile(jarPath))
    } catch {
      localSha1 = ''
    }
  }
  const changed = !existing || localSha1 !== downloaded.sha1
  const warnings = []
  if (changed) {
    await mkdir(dirname(jarPath), { recursive: true })
    const temp = `${jarPath}.${process.pid}.download`
    try {
      await writeFile(temp, downloaded.buffer)
      await rename(temp, jarPath)
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {})
      throw error
    }
    const pomUrl = `${downloaded.repo.url}${pulledBasePath}/${targetVersion}/${canonicalFileName.replace(/\.jar$/i, '.pom')}`
    try {
      const pomResult = await fetchResource(pomUrl, downloaded.repo, { timeoutMs: 30_000 })
      if (pomResult.ok && pomResult.text) {
        const pomPath = jarPath.replace(/\.jar$/i, '.pom')
        const pomTemp = `${pomPath}.${process.pid}.download`
        await writeFile(pomTemp, pomResult.text, 'utf8')
        await rename(pomTemp, pomPath)
      }
    } catch {
      warnings.push('jar 已更新，但对应的 pom 文件没有同步下载。')
    }
  }
  if (pulledGroupId !== groupId) {
    warnings.push(`远程 ${groupId}:${artifactId} 没有 ${targetVersion}，已按本地 POM 声明的坐标 ${pulledGroupId}:${artifactId} 拉取，jar 仍保存到原依赖坐标目录。`)
  }
  if (downloaded.fileName && downloaded.fileName !== canonicalFileName) {
    warnings.push(`远程只提供了 ${downloaded.fileName}，已下载并保存为本地标准文件名 ${canonicalFileName}。`)
  }
  const info = await stat(jarPath)
  const build = (await readJarBuildInfo(jarPath)) || emptyBuildInfo()
  return {
    groupId,
    artifactId,
    sourceGroupId: pulledGroupId !== groupId ? pulledGroupId : '',
    requestedVersion,
    version: targetVersion,
    remoteLatest: remoteLatest || pulledLatest || targetVersion,
    series: effectiveSeries,
    seriesLatest,
    exact: exactPull,
    global: !effectiveSeries,
    upgraded: Boolean(requestedVersion && targetVersion !== requestedVersion),
    changed,
    upToDate: Boolean(existing) && !changed,
    builtAt: build.builtAtMs,
    builtAtText: build.builtAtText,
    buildSource: build.source,
    buildCommit: build.commit,
    buildBranch: build.branch,
    path: jarPath,
    size: info.size,
    repository: publicRepoUrl(downloaded.repo.url),
    sha1: downloaded.sha1,
    warnings,
    attempts,
  }
}

/**
 * Scan the workspace for POM dependencies and check every local Maven
 * repository root for installed versions of each artifact.
 */
export async function scanThirdPartyJars({ workspace, repos = [], roots = [], requirements, now = Date.now() }) {
  const { poms, warnings } = await collectPoms(workspace)
  const projects = buildProjectIndex(poms, workspace, repos)
  const { dependencies, unresolved, internalCount } = aggregateDependencies(projects)
  const rules = Array.isArray(requirements)
    ? requirements.map(normalizeRequirement).filter(Boolean)
    : await readThirdPartyRequirements()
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
    const accepted = kept.filter(item => item.installed).length
    const rule = rules.find(item => item.groupId === entry.groupId && item.artifactId === entry.artifactId) || null
    const detailed = await mapLimit(kept, 16, async item => {
      const build = item.installed
        ? await readJarBuildInfo(installed.get(item.version)?.path || '')
        : null
      const builtAt = build?.builtAtMs ?? null
      return {
        ...item,
        builtAt,
        builtAtText: build?.builtAtText || '',
        buildSource: build?.source || '',
        buildCommit: build?.commit || '',
        buildBranch: build?.branch || '',
        compliance: rule ? checkRequirement(rule, item.version, builtAt) : null,
      }
    })
    const requirementOut = rule
      ? {
        groupId: rule.groupId,
        artifactId: rule.artifactId,
        minVersion: rule.minVersion,
        minBuiltAt: rule.minBuiltAt,
        minBuiltAtMs: rule.minBuiltAtMs,
        minBuiltAtText: rule.minBuiltAtText,
        note: rule.note,
      }
      : null
    const requirementOk = rule
      ? detailed.some(item => item.installed && item.compliance?.ok)
      : null
    return {
      id: entry.id,
      groupId: entry.groupId,
      artifactId: entry.artifactId,
      repos: [...entry.repos].sort((left, right) => left.localeCompare(right, 'zh-CN')),
      scopes: [...entry.scopes].sort(),
      declaredVersions,
      versions: detailed,
      defaultVersion,
      installedCount: accepted,
      hasLocal: accepted > 0,
      requirement: requirementOut,
      requirementOk,
    }
  })

  const dependenciesOut = results.filter(Boolean)
  const installedDependencies = dependenciesOut.filter(item => item.hasLocal).length
  const requirementDependencies = dependenciesOut.filter(item => item.requirement)
  if (unresolved > 0) warnings.push(`${unresolved} 处依赖没有解析到版本号，已在列表中标记为未声明。`)
  return {
    workspace,
    scannedAt: new Date(now).toISOString(),
    pomCount: poms.length,
    repoCount: new Set(projects.records.map(item => item.repoName)).size,
    dependencyCount: dependenciesOut.length,
    installedCount: installedDependencies,
    internalArtifactCount: internalCount,
    requirementCount: requirementDependencies.length,
    requirementUnmetCount: requirementDependencies.filter(item => !item.requirementOk).length,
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

/** Output directory for packed third-party jars: Desktop/更新包 by default. */
export function resolveThirdPartyPackDirectory(directory) {
  const text = String(directory || '').trim()
  if (text) return isAbsolute(text) ? text : join(homedir(), text)
  return join(homedir(), 'Desktop', '更新包')
}

/**
 * Pack selected coordinate/version pairs into a zip under Desktop/更新包
 * (never straight onto the desktop, so the desktop stays clean).
 */
export async function packThirdPartyJars({ items, roots = [], directory, now = Date.now() }) {
  const list = normalizePackItems(items)
  const baseDirectory = resolveThirdPartyPackDirectory(directory)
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
  writeStoredZip,
}
