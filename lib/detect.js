import { readdir, readFile, stat } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { DEFAULT_EXCLUDES } from './discover.js'
import { toPosix } from './util.js'

const MAX_DEPTH = 10
const MAX_DIRS = 4_000
const MAX_FILE_BYTES = 2 * 1024 * 1024

function decodeXml(value) {
  return String(value)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

function readTag(xml, tag) {
  const match = new RegExp(`<${tag}>\\s*([\\s\\S]*?)\\s*</${tag}>`).exec(xml)
  return match ? decodeXml(match[1]).trim() : ''
}

function parseSettings(xml) {
  // settings.xml ships with commented examples such as
  // <localRepository>/path/to/local/repo</localRepository>. Strip comments
  // first, otherwise auto-detection picks the example instead of the real
  // repository.
  const cleaned = String(xml).replace(/<!--[\s\S]*?-->/g, '')
  const localRepository = readTag(cleaned, 'localRepository')
  let remoteRepository = ''
  let repositoryId = ''
  let mirrorAll = false
  const mirrorBlocks = [...cleaned.matchAll(/<mirror>([\s\S]*?)<\/mirror>/g)].map(match => match[1])
  for (const block of mirrorBlocks) {
    const url = readTag(block, 'url')
    if (!url) continue
    const mirrorOf = readTag(block, 'mirrorOf')
    remoteRepository = url
    repositoryId = readTag(block, 'id') || repositoryId
    if (!mirrorOf || mirrorOf === '*' || mirrorOf.includes('external:*')) mirrorAll = true
  }
  if (!remoteRepository) {
    const repositoryBlocks = [...cleaned.matchAll(/<repository>([\s\S]*?)<\/repository>/g)].map(match => match[1])
    for (const block of repositoryBlocks) {
      const url = readTag(block, 'url')
      if (!url) continue
      remoteRepository = url
      repositoryId = readTag(block, 'id') || repositoryId
      break
    }
  }
  return { localRepository, remoteRepository, repositoryId, mirrorAll }
}

export async function detectMavenSettings(workspace) {
  const candidates = []
  const warnings = []
  const queue = [{ directory: workspace, depth: 0 }]
  let visited = 0

  while (queue.length > 0) {
    const current = queue.shift()
    if (visited >= MAX_DIRS) {
      warnings.push(`扫描目录超过 ${MAX_DIRS} 个，已停止自动识别。`)
      break
    }
    visited += 1
    let entries
    try {
      entries = await readdir(current.directory, { withFileTypes: true })
    } catch (error) {
      warnings.push(`无法读取 ${toPosix(current.directory)}：${error.message}`)
      continue
    }
    for (const entry of entries) {
      const absolute = join(current.directory, entry.name)
      if (entry.isDirectory()) {
        if (DEFAULT_EXCLUDES.has(entry.name)) continue
        if (entry.name.startsWith('.') && entry.name !== '.mvn') continue
        if (current.depth < MAX_DEPTH) queue.push({ directory: absolute, depth: current.depth + 1 })
        continue
      }
      if (!entry.isFile() || !/^(settings|maven-settings)\.xml$/i.test(entry.name)) continue
      const info = await stat(absolute).catch(() => null)
      if (!info || info.size > MAX_FILE_BYTES) continue
      const xml = await readFile(absolute, 'utf8').catch(() => null)
      if (!xml || !/<settings\b/i.test(xml)) continue
      const parsed = parseSettings(xml)
      const relativePath = toPosix(relative(workspace, absolute))
      const score = (relativePath === 'settings.xml' ? 100 : 0)
        + (relativePath.includes('/.mvn/') ? 60 : 0)
        + (relativePath.startsWith('4.0/') ? 20 : 0)
        + Math.max(0, 30 - current.depth * 4)
      candidates.push({
        path: absolute,
        relativePath,
        ...parsed,
        score,
      })
    }
  }

  candidates.sort((left, right) => right.score - left.score || left.relativePath.localeCompare(right.relativePath))
  return {
    candidates: candidates.slice(0, 20),
    warnings: [...new Set(warnings)].slice(0, 5),
    scannedDirectories: visited,
  }
}
