import { readFile } from 'node:fs/promises'
import { join, resolve as resolvePath, sep } from 'node:path'

/**
 * A batch install is only correct when the modules with a relationship to each
 * other are installed in dependency order: a child that compiles against its
 * parent's jar must not be built before that parent's jar is refreshed. Nothing
 * in a repo listing says which repo is whose parent, so the poms are the only
 * source of truth. This module reads them and orders the queue.
 *
 * Reading the root pom alone is not enough: in this codebase every repo is an
 * aggregator (`packaging: pom`) whose real artifacts and dependencies live in
 * `<modules>`, and a cross-repo dependency is declared between two module
 * artifacts. So the walk follows `<modules>` a few levels down.
 */

const XML_TAG = /<(\/?)([A-Za-z_][\w.:-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g
const SKIP_SCOPES = new Set(['test', 'system'])
const KIND_LABELS = { parent: '继承', dependency: '依赖' }
const MAX_MODULE_DEPTH = 3
const MAX_LABELS = 3

function stripComments(xml) {
  return String(xml || '').replace(/<!--[\s\S]*?-->/g, '')
}

/**
 * Poms are small and machine-written, so a full XML parser is not needed: walk
 * the tags, keep a stack, and let every node collect its own text. Attributes
 * and namespaces are irrelevant here, only element names and their text.
 */
function parseXmlLite(xml) {
  const root = { name: '#root', children: [], text: '' }
  const stack = [root]
  let cursor = 0
  let match
  XML_TAG.lastIndex = 0
  while ((match = XML_TAG.exec(xml)) !== null) {
    const [full, closing, name, , selfClosing] = match
    const text = xml.slice(cursor, match.index)
    if (text.trim()) stack[stack.length - 1].text += text.trim()
    cursor = match.index + full.length
    if (closing) {
      if (stack.length > 1) stack.pop()
      continue
    }
    // `<?xml …?>` and `<!DOCTYPE …>` never reach here: the name group requires
    // a letter first, so `?` and `!` are skipped by the regex.
    const node = { name, children: [], text: '' }
    stack[stack.length - 1].children.push(node)
    if (!selfClosing) stack.push(node)
  }
  return root
}

function child(node, name) {
  return node?.children.find(item => item.name === name) || null
}

function text(node, name) {
  const found = child(node, name)
  return found ? String(found.text || '').trim() : ''
}

function parseDependencyList(node) {
  const list = []
  for (const dep of node?.children || []) {
    if (dep.name !== 'dependency') continue
    const depArtifact = text(dep, 'artifactId')
    if (!depArtifact) continue
    list.push({
      groupId: text(dep, 'groupId'),
      artifactId: depArtifact,
      version: text(dep, 'version'),
      scope: text(dep, 'scope') || 'compile',
      optional: /^true$/i.test(text(dep, 'optional')),
      type: text(dep, 'type'),
      classifier: text(dep, 'classifier'),
    })
  }
  return list
}

/**
 * The coordinates that matter for ordering: what this pom is, what it inherits
 * from, and what it compiles against. Dependency-management entries are kept
 * separately (they are version defaults, not dependencies themselves);
 * profiles and plugins stay ignored.
 */
export function parsePom(xml) {
  const tree = parseXmlLite(stripComments(xml))
  const project = tree.children.find(node => node.name === 'project')
  if (!project) return null
  const parentNode = child(project, 'parent')
  const parent = parentNode
    ? {
      groupId: text(parentNode, 'groupId'),
      artifactId: text(parentNode, 'artifactId'),
      version: text(parentNode, 'version'),
    }
    : null
  const artifactId = text(project, 'artifactId')
  if (!artifactId) return null
  const properties = {}
  for (const prop of child(project, 'properties')?.children || []) {
    properties[prop.name] = String(prop.text || '').trim()
  }
  const dependencyManagement = parseDependencyList(
    child(child(project, 'dependencyManagement'), 'dependencies'),
  )
  return {
    groupId: text(project, 'groupId') || parent?.groupId || '',
    artifactId,
    version: text(project, 'version') || parent?.version || '',
    packaging: text(project, 'packaging') || 'jar',
    parent,
    properties,
    dependencies: parseDependencyList(child(project, 'dependencies')),
    dependencyManagement,
    modules: (child(project, 'modules')?.children || [])
      .filter(node => node.name === 'module')
      .map(node => String(node.text || '').trim())
      .filter(Boolean),
  }
}

export async function readPom(repoPath) {
  try {
    return parsePom(await readFile(join(repoPath, 'pom.xml'), 'utf8'))
  } catch {
    return null
  }
}

/**
 * Every pom a repo builds: its root pom plus the poms of its `<modules>`, a few
 * levels deep. A module directory that escapes the repo (an absolute or `../`
 * entry) is skipped — the queue is about this checkout only.
 */
async function readRepoPoms(repoPath) {
  const seen = new Set()
  const poms = []
  const walk = async (directory, depth) => {
    const key = resolvePath(directory)
    if (seen.has(key)) return
    seen.add(key)
    if (depth > 0 && !key.startsWith(resolvePath(repoPath) + sep) && key !== resolvePath(repoPath)) return
    const pom = await readPom(directory)
    if (!pom) return
    poms.push(pom)
    if (depth >= MAX_MODULE_DEPTH) return
    for (const module of pom.modules) {
      const next = module.replace(/\\/g, '/').replace(/\/+$/, '')
      if (!next || next.startsWith('/') || /^[A-Za-z]:/.test(next)) continue
      await walk(join(directory, next), depth + 1)
    }
  }
  await walk(repoPath, 0)
  return poms
}

/**
 * Order the selected repos so every relationship lands before the repo that
 * needs it. Pure on purpose: the caller passes the facts it already read, which
 * makes the ordering testable without touching a disk.
 *
 * `entries` is `[{ path, name, pom?, artifacts? }]`. `pom` alone is accepted and
 * treated as a single-artifact repo; `artifacts` is the full list of poms the
 * repo builds (root + modules) and is what cross-repo edges are matched on.
 */
export function analyzeRepos(entries) {
  const nodes = entries.map((entry, index) => {
    const artifacts = Array.isArray(entry?.artifacts) && entry.artifacts.length > 0
      ? entry.artifacts
      : (entry?.pom ? [entry.pom] : [])
    return {
      index,
      path: entry.path,
      name: entry.name || String(entry.path || '').split(/[\\/]/).filter(Boolean).pop() || '',
      pom: entry.pom || artifacts[0] || null,
      artifacts,
      parents: [],
      relations: [],
      warnings: entry?.pom || artifacts.length > 0 ? [] : ['没有读到 pom.xml，按独立包处理'],
    }
  })

  const byArtifact = new Map()
  for (const node of nodes) {
    for (const artifact of node.artifacts) {
      const id = artifact?.artifactId
      if (!id) continue
      if (!byArtifact.has(id)) byArtifact.set(id, [])
      byArtifact.get(id).push({ node, groupId: artifact.groupId || '' })
    }
  }

  // Artifact ids are unique inside one project; when two selected repos claim
  // the same artifact the groupId decides, otherwise the first one wins.
  const resolve = (groupId, artifactId) => {
    const list = byArtifact.get(artifactId) || []
    if (list.length === 0) return null
    if (list.length === 1) return list[0].node
    const exact = list.find(item => groupId && item.groupId === groupId)
    return (exact || list[0]).node
  }

  for (const node of nodes) {
    // One edge per target repo, however many artifacts link to it: "依赖
    // ztb-mall-api、ztb-mall-action 等 3 处" is a row, not three rows.
    const links = new Map()
    const addLink = (target, kind, artifactId) => {
      if (!target || target === node) return
      const current = links.get(target.path) || { target, kinds: new Set(), names: [] }
      current.kinds.add(kind)
      if (!current.names.includes(artifactId)) current.names.push(artifactId)
      links.set(target.path, current)
    }
    for (const artifact of node.artifacts) {
      const parent = artifact.parent
      if (parent?.artifactId) {
        addLink(resolve(parent.groupId, parent.artifactId), 'parent', parent.artifactId)
      }
      for (const dep of artifact.dependencies || []) {
        if (SKIP_SCOPES.has(String(dep.scope || '').toLowerCase())) continue
        addLink(resolve(dep.groupId, dep.artifactId), 'dependency', dep.artifactId)
      }
    }
    for (const link of links.values()) {
      const kind = link.kinds.has('parent') ? 'parent' : 'dependency'
      const extra = link.names.length - MAX_LABELS
      const list = link.names.slice(0, MAX_LABELS).join('、') + (extra > 0 ? ` 等 ${link.names.length} 处` : '')
      node.parents.push(link.target.path)
      node.relations.push({ path: link.target.path, name: link.target.name, kind, label: `${KIND_LABELS[kind]} ${list}` })
    }
  }

  // Two selected repos can legitimately depend on each other (`nc-mall-commerce`
  // and `sh-mall` share service/api artifacts both ways), and then no strict
  // build order exists. Tarjan groups each cycle into one component, the
  // components are ordered topologically, and the members of a cycle keep the
  // order the user picked them in — so `ztb-mall` still lands before the three
  // that lean on it, even though those three cannot be separated.
  const byPath = new Map(nodes.map(node => [node.path, node]))
  const warnings = []
  const index = new Map()
  const low = new Map()
  const onStack = new Set()
  const stack = []
  const components = []
  let counter = 0
  const visit = node => {
    index.set(node.path, counter)
    low.set(node.path, counter)
    counter += 1
    stack.push(node.path)
    onStack.add(node.path)
    for (const parent of node.parents) {
      const next = byPath.get(parent)
      if (!next) continue
      if (!index.has(next.path)) {
        visit(next)
        low.set(node.path, Math.min(low.get(node.path), low.get(next.path)))
      } else if (onStack.has(next.path)) {
        low.set(node.path, Math.min(low.get(node.path), index.get(next.path)))
      }
    }
    if (low.get(node.path) === index.get(node.path)) {
      const members = []
      while (stack.length > 0) {
        const path = stack.pop()
        onStack.delete(path)
        members.push(path)
        if (path === node.path) break
      }
      components.push(members)
    }
  }
  for (const node of nodes) {
    if (!index.has(node.path)) visit(node)
  }

  const comps = components.map(members => {
    const sorted = members.slice().sort((left, right) => byPath.get(left).index - byPath.get(right).index)
    return { members: sorted, index: byPath.get(sorted[0]).index, deps: new Set() }
  })
  const compOf = new Map()
  for (const [position, comp] of comps.entries()) {
    for (const path of comp.members) compOf.set(path, position)
    if (comp.members.length > 1) {
      warnings.push(`${comp.members.map(path => byPath.get(path).name).join('、')} 互相依赖，分不出先后，按选择顺序排在一起构建。`)
    }
  }
  for (const [position, comp] of comps.entries()) {
    for (const path of comp.members) {
      for (const parent of byPath.get(path).parents) {
        const other = compOf.get(parent)
        if (other === undefined || other === position) continue
        comp.deps.add(other)
      }
    }
  }

  const ordered = []
  const placedComps = new Set()
  const remainingComps = new Set(comps.map((_, position) => position))
  while (remainingComps.size > 0) {
    const ready = [...remainingComps]
      .filter(position => [...comps[position].deps].every(dep => placedComps.has(dep) || !remainingComps.has(dep)))
      .sort((left, right) => comps[left].index - comps[right].index)
    const batch = ready.length > 0 ? ready : [...remainingComps].sort((left, right) => comps[left].index - comps[right].index)
    for (const position of batch) {
      for (const path of comps[position].members) ordered.push(byPath.get(path))
      placedComps.add(position)
      remainingComps.delete(position)
    }
  }

  const depthOf = new Map()
  const steps = ordered.map((node, index) => {
    const depth = node.parents.reduce((best, parent) => {
      const parentDepth = depthOf.get(parent)
      return parentDepth === undefined ? best : Math.max(best, parentDepth + 1)
    }, 0)
    depthOf.set(node.path, depth)
    return {
      path: node.path,
      name: node.name,
      order: index + 1,
      depth,
      artifactId: node.pom?.artifactId || '',
      groupId: node.pom?.groupId || '',
      version: node.pom?.version || '',
      packaging: node.pom?.packaging || '',
      // Root pom first: it is the artifact the repo is named after.
      artifacts: node.artifacts.map(artifact => artifact.artifactId).filter(Boolean).slice(0, 12),
      modules: Math.max(0, node.artifacts.length - 1),
      relations: node.relations.map(item => ({ name: item.name, kind: item.kind, label: item.label })),
      parent: node.relations.find(item => item.kind === 'parent')?.name || '',
      dependsOn: node.relations.filter(item => item.kind === 'dependency').map(item => item.name),
      warnings: node.warnings,
    }
  })

  return {
    steps,
    order: ordered.map(node => node.path),
    // The dialog needs a sentence, not a graph: say what the order means only
    // when something actually has a relationship.
    related: steps.filter(step => step.relations.length > 0).length,
    warnings,
  }
}

export async function buildBatchPlan(entries) {
  const list = Array.isArray(entries) ? entries : []
  const withPoms = []
  for (const entry of list) {
    const path = typeof entry === 'string' ? entry : entry?.path || entry?.repo
    if (!path) continue
    const name = (typeof entry === 'object' && entry?.name)
      || String(path).split(/[\\/]/).filter(Boolean).pop()
      || path
    const artifacts = await readRepoPoms(path)
    withPoms.push({ path, name, pom: artifacts[0] || null, artifacts })
  }
  return analyzeRepos(withPoms)
}
