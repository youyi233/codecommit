window.__ModuleLoader__.load({
  id: 'dsh-codecommit',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } = React
    const API = '/api/codecommit'
    const PREFS_KEY = 'dsh-codecommit-workspace-v1'
    const UP_DEPTH_KEY = 'dsh-codecommit-up-depth-v1'
    const MAX_UP_DEPTH = 5
    // Batch cherry-pick stops on the first conflict; the repos that were still
    // queued are parked here so closing the dialog (or the whole window) does
    // not lose them. Resolved by reopening the dialog from the resume banner.
    // #region batch-pick-pending
    const BATCH_PICK_PENDING_KEY = 'dsh-codecommit-batch-pick-pending-v1'
    function readBatchPickPending() {
      try {
        const raw = JSON.parse(localStorage.getItem(BATCH_PICK_PENDING_KEY) || 'null')
        if (!raw || !Array.isArray(raw.remaining)) return null
        const remaining = raw.remaining
          .filter(item => item && typeof item.path === 'string' && item.path)
          .map(item => ({
            path: item.path,
            name: String(item.name || item.path),
            source: String(item.source || ''),
            hashes: Array.isArray(item.hashes)
              ? item.hashes.filter(hash => typeof hash === 'string' && hash)
              : [],
          }))
          .filter(item => item.hashes.length > 0)
        if (remaining.length === 0) return null
        return {
          workspace: String(raw.workspace || ''),
          savedAt: Number(raw.savedAt) || 0,
          remaining,
        }
      } catch {
        return null
      }
    }
    function writeBatchPickPending(plan) {
      try {
        if (plan) localStorage.setItem(BATCH_PICK_PENDING_KEY, JSON.stringify(plan))
        else localStorage.removeItem(BATCH_PICK_PENDING_KEY)
      } catch {}
    }
    // #endregion batch-pick-pending
    // How far above the workspace a scan may start. 0 keeps the old behaviour
    // (workspace only), which is why it is the default.
    const UP_DEPTH_OPTIONS = Array.from({ length: MAX_UP_DEPTH + 1 }, (_, depth) => ({
      value: String(depth),
      label: depth === 0 ? '向上 0 层' : `向上 ${depth} 层`,
      hint: depth === 0
        ? '只扫描当前工作区'
        : `从工作区往上 ${depth} 层开始扫，连带同级目录里的仓库`,
    }))
    const EMPTY_REPOS = []
    // The Cordis context of this client plugin. Held so a click can ask the
    // shell for its workspace navigation (`startSession`) at the moment it is
    // needed, instead of capturing a service that may not exist yet.
    let hostCtx = null

    /**
     * Workspace directories cross the host boundary with whatever separators
     * and case the platform gave them. Compare exact first (POSIX is
     * case-sensitive), then case-folded for Windows.
     */
    function sameDir(left, right, fold) {
      const norm = value => {
        const text = String(value || '').replace(/\\/g, '/').replace(/\/+$/, '')
        return fold ? text.toLowerCase() : text
      }
      const target = norm(left)
      return target !== '' && target === norm(right)
    }

    /** The sidebar row for a workspace the host named by path. */
    function workspaceViewFor(items, workspace) {
      if (!workspace) return null
      const rows = Array.isArray(items) ? items : []
      for (const fold of [false, true]) {
        const hit = rows.find(row => sameDir(row?.path, workspace.path, fold))
        if (hit) return hit
      }
      return null
    }

    // A conflict can come from a rebase, a cherry-pick or a revert; the panel
    // used to call all of them "变基" and offered a command git refused.
    const SEQUENCE_LABELS = { rebase: '变基', 'cherry-pick': '优选', revert: '回滚提交', merge: '合并' }
    const SEQUENCE_HINTS = {
      rebase: {
        title: '变基还没做完',
        body: '解决完全部冲突并标记为已解决后，点「继续变基」把剩下的提交接上去；也可以直接中止，回到变基前。',
        continueLabel: '继续变基',
      },
      'cherry-pick': {
        title: '优选还没做完',
        body: '解决完冲突并标记为已解决后点「继续优选并推送」：提交会沿用被优选提交原来的说明，完成后立刻推送。',
        continueLabel: '继续优选并推送',
      },
      revert: {
        title: '回滚提交还没做完',
        body: '解决完冲突后点「继续回滚」，把这次回滚提交做完；也可以中止，回到回滚前的状态。',
        continueLabel: '继续回滚',
      },
      merge: {
        title: '合并还没做完',
        body: '解决完冲突并标记为已解决后，直接提交即可完成合并；也可以中止合并，回到合并前。',
        continueLabel: '',
      },
    }

    const ICONS = {
      branch: 'M6 3v12a3 3 0 0 0 3 3h6M6 3a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM18 3a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM18 15a2 2 0 1 0 0 4 2 2 0 0 0 0-4z',
      refresh: 'M20 11a8 8 0 0 0-14.9-4M4 4v5h5M4 13a8 8 0 0 0 14.9 4M20 20v-5h-5',
      commit: 'M12 3v9M9 9l3 3 3-3M5 21h14M6 17h12',
      push: 'M12 21v-9M9 15l3-3 3 3M5 3h14',
      alert: 'M12 4 2.6 20h18.8L12 4zM12 10v4M12 17.2v.2',
      file: 'M6 3h8l4 4v14H6zM14 3v5h5',
      folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
      search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM16 16l4 4',
      close: 'M6 6l12 12M18 6 6 18',
      sparkle: 'M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3zM19 16l.9 2.1L22 19l-2.1.9L19 22l-.9-2.1L16 19l2.1-.9L19 16z',
      check: 'm4 12 5 5L20 6',
      chevron: 'm9 6 6 6-6 6',
      plus: 'M12 5v14M5 12h14',
      diff: 'M8 3v18M16 7h4M18 5v4M16 17h4M18 15v4M3 7h4M5 5v4',
      git: 'M12 2 2 12l10 10 10-10L12 2zM9 9l6 6M12 8v.2M16 12v.2',
      svn: 'M4 5h16v14H4zM8 9v6M8 12h4M12 9v6',
      clock: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7v5l3 2',
      eyeOff: 'M3 3l18 18M10.6 10.6a2 2 0 0 0 2.8 2.8M9.9 5.1A10.9 10.9 0 0 1 12 5c6.5 0 10 7 10 7a17.8 17.8 0 0 1-3.1 4.1M6.1 6.1A17.6 17.6 0 0 0 2 12s3.5 7 10 7a10.8 10.8 0 0 0 5-1.2',
      filter: 'M3 5h18l-7 8v6l-4 2v-8L3 5z',
      eye: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
      download: 'M12 4v11M7.5 11.5 12 16l4.5-4.5M5 20h14',
      package: 'M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3zM12 12l8-4.5M12 12v9M12 12 4 7.5',
      settings: 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-1.8-.3 1.6 1.6 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.6 1.6 0 0 0-1-1.5 1.6 1.6 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.6 1.6 0 0 0 1.5-1 1.6 1.6 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.6 1.6 0 0 0 1.8.3h.1a1.6 1.6 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0-.3 1.8v.1a1.6 1.6 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.6 1.6 0 0 0-1.5 1z',
      cloud: 'M7 18h10a4 4 0 0 0 .8-7.9A5.5 5.5 0 0 0 7.2 9 4.5 4.5 0 0 0 7 18z',
      history: 'M3 12a9 9 0 1 0 3-6.7M3 4v5h5M12 7v5l3 2',
      expand: 'M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5',
      shrink: 'M4 9h5V4M20 9h-5V4M4 15h5v5M20 15h-5v5',
      monitor: 'M3 5h18v11H3zM8 20h8M12 16v4',
      database: 'M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3zM4 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6',
    }

    function Icon({ name, size = 16, className = '' }) {
      return h('svg', {
        className,
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        focusable: false,
      }, h('path', { d: ICONS[name] || ICONS.file }))
    }

    function SidebarIcon({ size = 18 }) {
      return h('span', { className: 'cc-side-icon' },
        h('svg', {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.9,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
        h('path', { d: 'M6 4v11a4 4 0 0 0 4 4h4' }),
        h('circle', { cx: 6, cy: 4, r: 2.1, fill: 'currentColor', stroke: 'none' }),
        h('circle', { cx: 18, cy: 4, r: 2.1, fill: 'currentColor', stroke: 'none' }),
        h('circle', { cx: 18, cy: 15, r: 2.1, fill: 'currentColor', stroke: 'none' }),
        h('path', { d: 'M18 6.1v6.8' })))
    }

    async function api(path, body, signal) {
      const method = body === undefined ? 'GET' : 'POST'
      const headers = { Accept: 'application/json' }
      if (method === 'POST') {
        headers['Content-Type'] = 'application/json'
        headers['X-CodeCommit-Action'] = '1'
      }
      const response = await fetch(API + path, {
        method,
        headers,
        body: method === 'POST' ? JSON.stringify(body) : undefined,
        signal,
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok) {
        const error = new Error(data.error || `请求失败（${response.status}）`)
        error.code = data.code
        error.status = response.status
        error.detail = data.detail
        error.meta = data.meta
        throw error
      }
      return data
    }

    // ---- change list as a directory tree ----------------------------------
    // A flat feed of 6000 paths cannot express "this whole folder is build
    // output": the user has to tick thousands of rows before they can ignore one
    // directory. The tree gives every folder a checkbox, a count, and its own
    // ignore button.
    function buildFileTree(files) {
      const root = { name: '', path: '', dirs: new Map(), files: [], depth: -1 }
      for (const file of files) {
        const parts = String(file.path || '').split('/')
        const last = parts.length - 1
        let node = root
        for (let index = 0; index < last; index += 1) {
          const name = parts[index]
          if (!name) continue
          let child = node.dirs.get(name)
          if (!child) {
            child = {
              name,
              path: parts.slice(0, index + 1).join('/'),
              dirs: new Map(),
              files: [],
              depth: index,
            }
            node.dirs.set(name, child)
          }
          node = child
        }
        node.files.push(file)
      }
      return root
    }

    // Editors fold a chain of single-child folders into one row; Java sources sit
    // ten levels deep and nobody wants ten rows of one folder each.
    function foldDir(node) {
      let label = node.name
      let current = node
      while (current.files.length === 0 && current.dirs.size === 1) {
        current = [...current.dirs.values()][0]
        label = `${label}/${current.name}`
      }
      return { label, node: current }
    }

    // Per-directory totals for checkboxes (all / partial / none) and for
    // "ignore this folder", so a row never has to walk the tree again.
    function measureTree(root, selectedPaths) {
      const stats = new Map()
      const walk = node => {
        let count = node.files.length
        let selectable = 0
        let selected = 0
        const selectablePaths = []
        const allFiles = []
        for (const file of node.files) {
          allFiles.push(file)
          if (file.conflicted) continue
          selectable += 1
          selectablePaths.push(file.path)
          if (selectedPaths.has(file.path)) selected += 1
        }
        for (const child of node.dirs.values()) {
          const nested = walk(child)
          count += nested.count
          selectable += nested.selectable
          selected += nested.selected
          // push(...nested) blows the argument limit once a directory holds
          // tens of thousands of files; a plain loop has no such ceiling.
          for (const path of nested.selectablePaths) selectablePaths.push(path)
          for (const file of nested.allFiles) allFiles.push(file)
        }
        const result = { count, selectable, selected, selectablePaths, allFiles }
        stats.set(node.path, result)
        return result
      }
      walk(root)
      return stats
    }

    function flattenTree(root, stats, collapsed) {
      const rows = []
      const walk = (node, depth) => {
        for (const child of node.dirs.values()) {
          const folded = foldDir(child)
          rows.push({
            kind: 'dir',
            key: child.path,
            label: folded.label,
            path: folded.node.path,
            depth,
            stats: stats.get(folded.node.path),
          })
          if (!collapsed.has(child.path)) walk(folded.node, depth + 1)
        }
        for (const file of node.files) {
          rows.push({ kind: 'file', key: file.path, file, depth })
        }
      }
      walk(root, 0)
      return rows
    }

    /**
     * Per-folder file totals for the read-only repository tree. Unlike
     * `measureTree` it keeps no path arrays, so a 20k-file repo costs one number
     * per folder instead of one array per folder.
     */
    function countTree(root) {
      const counts = new Map()
      const walk = node => {
        let count = node.files.length
        let newest = 0
        for (const file of node.files) {
          const time = Number(file?.mtime) || 0
          if (time > newest) newest = time
        }
        for (const child of node.dirs.values()) {
          const below = walk(child)
          count += below.count
          if (below.newest > newest) newest = below.newest
        }
        counts.set(node.path, { count, newest })
        return { count, newest }
      }
      walk(root)
      return counts
    }

    // Recency buckets for the file tree. A folder always shows the freshest file
    // it holds, so "半小时内" wins over anything older underneath it.
    const FRESH_BUCKETS = [
      { key: 'hot', label: '半小时内', limit: 30 * 60 * 1000 },
      { key: 'warm', label: '4 小时内', limit: 4 * 60 * 60 * 1000 },
      { key: 'day', label: '12 小时内', limit: 12 * 60 * 60 * 1000 },
      { key: 'recent', label: '一日内', limit: 24 * 60 * 60 * 1000 },
    ]
    const FRESH_OLD = { key: 'old', label: '一日外', limit: Infinity }

    // Repo list recency badge: how recently the repo was touched (commit or
    // uncommitted edit). Five steps up to one day, nothing older is shown.
    const REPO_ACTIVITY_BUCKETS = [
      { key: 'half', label: '半小时内', limit: 30 * 60 * 1000 },
      { key: 'hour', label: '1 小时内', limit: 60 * 60 * 1000 },
      { key: 'four', label: '4 小时内', limit: 4 * 60 * 60 * 1000 },
      { key: 'twelve', label: '12 小时内', limit: 12 * 60 * 60 * 1000 },
      { key: 'day', label: '一天内', limit: 24 * 60 * 60 * 1000 },
    ]

    function repoActivityOf(mtime) {
      const time = Number(mtime) || 0
      if (!time) return null
      const age = Date.now() - time
      if (age <= 0) return REPO_ACTIVITY_BUCKETS[0]
      for (const bucket of REPO_ACTIVITY_BUCKETS) {
        if (age <= bucket.limit) return bucket
      }
      return null
    }

    // #region repo-sort
    // Repo list order follows the "最近改动" badge: newest lastModifiedAt first
    // (半小时内 -> 1 小时内 -> ... -> 一天内 -> older), so the repos just worked
    // on are at the top for packaging/committing. Same timestamp falls back to
    // more changed files first, then scan order (alphabetical by path).
    function repoModifiedAt(item) {
      const time = Number(item && item.lastModifiedAt)
      return Number.isFinite(time) && time > 0 ? time : 0
    }

    function repoChangedCount(item) {
      const counts = item && item.counts ? item.counts : {}
      return Math.max(0, Number(counts.changed) || 0) + Math.max(0, Number(counts.conflicted) || 0)
    }

    function sortReposByRecency(list) {
      const items = Array.isArray(list) ? list : []
      return items
        .map((item, index) => ({ item, index, modifiedAt: repoModifiedAt(item), changed: repoChangedCount(item) }))
        .sort((left, right) => {
          if (left.modifiedAt !== right.modifiedAt) return right.modifiedAt - left.modifiedAt
          if (left.changed !== right.changed) return right.changed - left.changed
          return left.index - right.index
        })
        .map(entry => entry.item)
    }
    // #endregion repo-sort

    // #region definition-pick
    // Ctrl+click should land on the declaration the user means. A declaration
    // in the file already open (same class) wins over same-named methods in
    // other modules/tests; overloads in that file are narrowed by the argument
    // count at the click site.
    function definitionViewerPath(value) {
      return String(value || '').replace(/\\/g, '/')
    }

    function definitionArity(text, word) {
      const source = String(text || '')
      const name = String(word || '')
      if (!name) return -1
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const pattern = new RegExp(`(^|[^A-Za-z0-9_$])${escaped}\\s*\\(`, 'g')
      let match
      while ((match = pattern.exec(source))) {
        const open = match.index + match[0].length - 1
        let depth = 0
        let commas = 0
        let hasValue = false
        for (let index = open; index < source.length; index += 1) {
          const char = source[index]
          if (char === '(') {
            depth += 1
          } else if (char === ')') {
            depth -= 1
            if (depth === 0) return hasValue ? commas + 1 : 0
          } else if (depth === 1) {
            if (char === ',') commas += 1
            else if (!/\s/.test(char)) hasValue = true
          }
        }
      }
      return -1
    }

    function sameDefinitionFile(definition, context) {
      if (!definition) return false
      if (definitionViewerPath(definition.repo) !== definitionViewerPath(context.repo)) return false
      if (definitionViewerPath(definition.path) !== definitionViewerPath(context.path)) return false
      if (context.jar) {
        return definition.jar === context.jar && definition.jarEntry === context.jarEntry
      }
      return true
    }

    function pickDirectDefinition(definitions, context = {}) {
      const list = Array.isArray(definitions) ? definitions.filter(Boolean) : []
      if (list.length === 0) return null
      if (list.length === 1) return list[0]
      const top = list[0]
      const sameFile = list.filter(item => sameDefinitionFile(item, context))
      if (sameFile.length > 0) {
        if (sameFile.length === 1) return sameFile[0]
        const word = context.word || ''
        const methods = sameFile.filter(item => item.kind === 'method' || item.kind === 'function')
        let pool = methods.length > 0 ? methods : sameFile
        const arity = definitionArity(context.lineText, word)
        if (arity >= 0) {
          const matching = pool.filter(item => definitionArity(item.preview, word) === arity)
          if (matching.length > 0) pool = matching
        }
        return pool.includes(top) ? top : pool[0]
      }
      const sameKind = list.filter(item => item.kind === top.kind)
      if ((top.kind === 'class' || top.kind === 'field') && sameKind.length === 1) return top
      return null
    }
    // #endregion definition-pick

    function freshnessOf(mtime) {
      const time = Number(mtime) || 0
      if (!time) return FRESH_OLD
      const age = Date.now() - time
      if (age <= 0) return FRESH_BUCKETS[0]
      for (const bucket of FRESH_BUCKETS) {
        if (age <= bucket.limit) return bucket
      }
      return FRESH_OLD
    }

    function ageLabel(mtime) {
      const time = Number(mtime) || 0
      if (!time) return '修改时间未知'
      const minutes = Math.floor((Date.now() - time) / 60000)
      if (minutes < 1) return '刚刚改过'
      if (minutes < 60) return `${minutes} 分钟前`
      const hours = Math.floor(minutes / 60)
      if (hours < 24) return `${hours} 小时前`
      const days = Math.floor(hours / 24)
      if (days < 30) return `${days} 天前`
      const months = Math.floor(days / 30)
      if (months < 12) return `${months} 个月前`
      return `${Math.floor(months / 12)} 年前`
    }

    // "4 小时内" means everything changed within 4 hours, so the legend filter
    // is cumulative: clicking a tier keeps that tier and every fresher one.
    function matchesFreshFilter(mtime, filterKey) {
      if (!filterKey) return true
      const bucket = freshnessOf(mtime)
      if (filterKey === 'old') return bucket.key === 'old'
      const limit = FRESH_BUCKETS.findIndex(item => item.key === filterKey)
      if (limit < 0) return true
      const index = FRESH_BUCKETS.findIndex(item => item.key === bucket.key)
      return index >= 0 && index <= limit
    }

    function filterFileTree(root, needle, freshMatch = null) {
      const walk = node => {
        const files = node.files.filter(file => (!needle || file.path.toLowerCase().includes(needle))
          && (!freshMatch || freshMatch(file)))
        const dirs = new Map()
        for (const [name, child] of node.dirs) {
          const kept = walk(child)
          if (kept) dirs.set(name, kept)
        }
        if (files.length === 0 && dirs.size === 0) return null
        return { name: node.name, path: node.path, depth: node.depth, files, dirs }
      }
      return walk(root)
    }

    // Small lists are easier to scan fully open; a 6000-file repo has to start
    // folded or the tree is just a taller flat list.
    function defaultCollapsed(root, fileCount) {
      const collapsed = new Set()
      if (fileCount <= 50) return collapsed
      const walk = node => {
        for (const child of node.dirs.values()) {
          if (child.depth >= 3) collapsed.add(child.path)
          walk(child)
        }
      }
      walk(root)
      return collapsed
    }

    function TreeCheck({ checked, partial, disabled, onChange, label }) {
      const ref = useRef(null)
      useEffect(() => {
        if (ref.current) ref.current.indeterminate = Boolean(partial && !checked)
      }, [partial, checked])
      return h('input', {
        ref,
        type: 'checkbox',
        className: 'cc-check',
        checked,
        disabled,
        onChange,
        'aria-label': label,
      })
    }

    function shortPath(path) {
      const parts = String(path || '').split(/[\\/]/)
      return parts[parts.length - 1] || path
    }

    function dirOf(path) {
      const parts = String(path || '').split(/[\\/]/)
      parts.pop()
      return parts.join('/')
    }

    /** Page simulation only previews .html / .htm pages (same rule as the backend). */
    function isSimulatableHtml(filePath) {
      return /\.html?$/i.test(String(filePath || '').trim())
    }

    /**
     * `repo` is absolute, `path` is posix-relative; the OS needs one absolute
     * path. Keep the repo's own separator so `D:\x` stays a Windows path.
     */
    function joinRepoPath(repo, relative) {
      const base = String(repo || '').replace(/[\\/]+$/, '')
      const tail = String(relative || '').replace(/^[\\/]+/, '')
      if (!base) return tail
      if (!tail) return base
      const sep = base.includes('\\') ? '\\' : '/'
      return `${base}${sep}${tail.split('/').join(sep)}`
    }

    /**
     * Ask the DSH host to reveal an absolute path in the OS file manager.
     *
     * DSH 0.3 (the official desktop) moved the native opener from
     * `session.openWorkspacePath` to `desktopFiles.open` — the workspace-files
     * plugin owns `nativeOpen` now, and the doc explicitly says
     * `session/openWorkspacePath` is gone. Try the current namespace first so
     * an official 0.3 desktop still gets a native reveal; fall back to the 0.2
     * name for older hosts. Returns `{ ok, reason }` where `ok: false` means
     * the host answered and refused (not that it was absent).
     */
    async function hostRevealPath(target) {
      const remote = hostCtx?.get?.('remote')
      const lanes = [
        ['desktopFiles', () => remote?.desktopFiles?.open?.({ path: target, action: 'reveal' })],
        ['session', () => remote?.session?.openWorkspacePath?.({ path: target, action: 'reveal' })],
      ]
      let reason = ''
      for (const [name, call] of lanes) {
        let opened
        try {
          opened = await call()
        } catch (hostError) {
          reason = hostError?.message || ''
          continue
        }
        // The namespace is absent on this host: try the next lane instead of
        // reading `undefined` as a refusal.
        if (opened === undefined) continue
        if (opened?.ok !== false) return { ok: true, reason: '' }
        reason = opened?.error?.message || `${name} 拒绝了这个路径`
      }
      return { ok: false, reason }
    }

    /**
     * Show an absolute path in the OS file manager.
     *
     * Host first: the native opener runs in Electron main, so it works even
     * when this plugin process may not start a GUI program. `/reveal` is the
     * fallback. Both lanes report a real result — a silent button made 1.35.0
     * look broken for a whole release.
     */
    async function revealInFileManager(target, label) {
      const host = await hostRevealPath(target)
      if (host.ok) return { ok: true, message: `已在资源管理器里选中 ${label}` }
      const hostReason = host.reason
      try {
        const result = await api('/reveal', { path: target })
        if (result?.opened) return { ok: true, message: `已让资源管理器打开 ${label}` }
        return {
          ok: false,
          message: [result?.reason || '无法打开文件夹。', hostReason && `宿主：${hostReason}`].filter(Boolean).join(' '),
        }
      } catch (revealError) {
        return {
          ok: false,
          message: [revealError.message, hostReason && `宿主：${hostReason}`].filter(Boolean).join(' '),
        }
      }
    }

    function extensionOf(path) {
      const base = shortPath(path)
      const dot = base.lastIndexOf('.')
      if (dot <= 0 || dot === base.length - 1) return ''
      return base.slice(dot + 1)
    }

    function formatCount(value) {
      return new Intl.NumberFormat('zh-CN').format(Number(value) || 0)
    }

    function formatBytes(value) {
      let number = Number(value) || 0
      if (number < 1024) return `${number} B`
      const units = ['KB', 'MB', 'GB']
      let unit = -1
      do {
        number /= 1024
        unit += 1
      } while (number >= 1024 && unit < units.length - 1)
      return `${number >= 10 ? number.toFixed(0) : number.toFixed(1)} ${units[unit]}`
    }

    /** Local `YYYY-MM-DD HH:mm:ss.SSS` text for a build timestamp. */
    function formatBuildTime(ms) {
      if (!Number.isFinite(ms)) return ''
      const date = new Date(ms)
      const pad = (value, width = 2) => String(value).padStart(width, '0')
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
        + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
    }

    /** Numeric version series of a version: `3.3.2-sp1` → `3.3.2`. */
    function versionSeriesOf(version) {
      const text = String(version || '').trim()
      const match = /^v?(\d+(?:\.\d+)*)/i.exec(text)
      return match ? match[1] : text
    }

    /** Local-date string (`YYYY-MM-DD`) for today minus the given months. */
    function monthsAgo(months) {
      const now = new Date()
      const then = new Date(now.getFullYear(), now.getMonth() - months, now.getDate())
      const pad = value => String(value).padStart(2, '0')
      return `${then.getFullYear()}-${pad(then.getMonth() + 1)}-${pad(then.getDate())}`
    }

    // A branch comparison in an old repository returns tens of thousands of
    // commits, so the dialog opens on a three-month window instead of everything.
    const COMPARE_RANGES = [
      { value: '1m', label: '近 1 个月', months: 1 },
      { value: '3m', label: '近 3 个月', months: 3 },
      { value: '6m', label: '近 6 个月', months: 6 },
      { value: '12m', label: '近一年', months: 12 },
      { value: 'all', label: '全部', months: 0 },
    ]
    const DEFAULT_COMPARE_RANGE = '3m'
    const DEFAULT_COMPARE_SINCE = monthsAgo(3)

    function StatusBadge({ file }) {
      const label = file.conflicted ? '冲突'
        : file.untracked ? '新'
          : file.status === 'D' ? '删'
            : file.status === 'R' ? '改'
              : file.status === 'A' ? '增'
                : '改'
      return h('span', {
        className: 'cc-file-status',
        'data-tone': file.conflicted ? 'conflict' : file.status === 'D' ? 'danger' : file.untracked ? 'info' : 'warn',
        title: label,
      }, file.status || 'M')
    }

    function Chip({ children, tone = 'neutral', title }) {
      return h('span', { className: 'cc-chip', 'data-tone': tone, title }, children)
    }

    // Case-insensitive match offsets. Counting and rendering share this one
    // function, so "3 / 17" can never disagree with what is actually marked.
    function findOffsets(text, needle) {
      if (!needle) return []
      const haystack = String(text ?? '').toLowerCase()
      const out = []
      let from = 0
      while (from <= haystack.length) {
        const index = haystack.indexOf(needle, from)
        if (index === -1) break
        out.push(index)
        from = index + needle.length
      }
      return out
    }

    function renderHits(text, needle, options) {
      const source = String(text ?? '')
      const hits = findOffsets(source, needle)
      if (hits.length === 0) return source
      const current = options?.current ?? -1
      const allCurrent = Boolean(options?.allCurrent)
      const tone = options?.className || 'cc-hit'
      const parts = []
      let cursor = 0
      hits.forEach((start, index) => {
        if (start > cursor) parts.push(source.slice(cursor, start))
        const isCurrent = allCurrent || index === current
        parts.push(h('mark', {
          key: `${start}:${index}`,
          className: isCurrent ? `${tone} is-current` : tone,
        }, source.slice(start, start + needle.length)))
        cursor = start + needle.length
      })
      if (cursor < source.length) parts.push(source.slice(cursor))
      return parts
    }

    function MarkText({ text, query }) {
      const needle = String(query ?? '').trim().toLowerCase()
      if (!needle) return String(text ?? '')
      return renderHits(text, needle, { className: 'cc-mark' })
    }

    // #region highlight
    // Why this exists: every code surface used to be one flat colour. Row
    // backgrounds can say "this line changed", but only colour says "this is a
    // keyword", "this string is what got passed" - the thing an IDE reader's
    // eye uses to skim. Not a parser on purpose: a lexer, a hard line cap, and
    // no backtracking, so a 15k-line patch cannot stall the host.
    const HL_MAX_LINES = 4000

    const HL_DEFS = {
      java: {
        kw: 'abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public return short static strictfp super switch synchronized this throw throws transient try void volatile while var record sealed permits yield true false null',
        line: ['//'],
        block: ['/*', '*/'],
        quotes: ['"', "'"],
        annotation: true,
      },
      py: {
        kw: 'and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield',
        line: ['#'],
        quotes: ['"', "'"],
        annotation: true,
      },
      js: {
        kw: 'as async await break case catch class const continue debugger default delete do else export extends finally for from function get if implements import in instanceof interface let new null of private protected public readonly return set static super switch this throw true try typeof undefined var void while with yield',
        line: ['//'],
        block: ['/*', '*/'],
        quotes: ['"', "'", '`'],
      },
      css: {
        line: [],
        block: ['/*', '*/'],
        quotes: ['"', "'"],
        css: true,
      },
      json: {
        kw: 'true false null',
        quotes: ['"'],
      },
      sql: {
        kw: 'select from where and or not null is in like between order by group having join left right inner outer on as insert into values update set delete create table alter drop index primary key foreign references distinct union all case when then else end limit offset desc asc exists count sum max min avg',
        line: ['--'],
        block: ['/*', '*/'],
        quotes: ["'", '"'],
        caseInsensitive: true,
      },
      props: { line: ['#', '!'], props: true },
      yaml: { line: ['#'], yaml: true },
      shell: {
        kw: 'if then else elif fi for in do done while until case esac function return export local echo cd set exit',
        line: ['#'],
        quotes: ['"', "'"],
        vars: true,
      },
      md: { md: true },
      html: { markup: true },
    }

    for (const def of Object.values(HL_DEFS)) {
      if (def.kw) def.kwSet = new Set(def.kw.split(' '))
    }

    const HL_EXT = {
      java: 'java', kt: 'java', kts: 'java', groovy: 'java', gradle: 'java', scala: 'java',
      c: 'java', h: 'java', cpp: 'java', hpp: 'java', cc: 'java', cs: 'java',
      js: 'js', mjs: 'js', cjs: 'js', jsx: 'js', ts: 'js', tsx: 'js',
      html: 'html', htm: 'html', xhtml: 'html', xml: 'html', xsd: 'html', wsdl: 'html',
      svg: 'html', jsp: 'html', ftl: 'html', vm: 'html', tpl: 'html', vue: 'html', ejs: 'html',
      css: 'css', scss: 'css', less: 'css',
      json: 'json', jsonc: 'json', json5: 'json',
      sql: 'sql',
      properties: 'props', ini: 'props', conf: 'props', cfg: 'props', env: 'props', toml: 'props',
      yml: 'yaml', yaml: 'yaml',
      sh: 'shell', bash: 'shell', zsh: 'shell', bat: 'shell', cmd: 'shell', ps1: 'shell',
      md: 'md', markdown: 'md',
      py: 'py', rb: 'py', go: 'py', php: 'py',
    }

    function detectLang(path) {
      const name = String(path || '').toLowerCase()
      const dot = name.lastIndexOf('.')
      if (dot === -1) {
        // Dockerfile, Makefile, pom-less build scripts: no extension at all.
        return /(^|\/)(dockerfile|makefile|jenkinsfile)$/.test(name) ? 'shell' : ''
      }
      return HL_EXT[name.slice(dot + 1)] || ''
    }

    function hlPush(out, type, text) {
      if (!text) return
      const last = out[out.length - 1]
      if (last && last.t === 'plain' && type === 'plain') last.v += text
      else out.push({ t: type, v: text })
    }

    function hlMarkupLine(line, state) {
      const out = []
      let i = 0
      if (state.blockEnd) {
        const end = line.indexOf(state.blockEnd)
        if (end === -1) { hlPush(out, 'com', line); return out }
        hlPush(out, 'com', line.slice(0, end + state.blockEnd.length))
        i = end + state.blockEnd.length
        state.blockEnd = ''
      }
      while (i < line.length) {
        const rest = line.slice(i)
        if (rest.startsWith('<!--')) {
          const end = line.indexOf('-->', i + 4)
          if (end === -1) { hlPush(out, 'com', rest); state.blockEnd = '-->'; return out }
          hlPush(out, 'com', line.slice(i, end + 3)); i = end + 3; continue
        }
        if (rest.startsWith('<![CDATA[')) {
          const end = line.indexOf(']]>', i + 9)
          if (end === -1) { hlPush(out, 'str', rest); state.blockEnd = ']]>'; return out }
          hlPush(out, 'str', line.slice(i, end + 3)); i = end + 3; continue
        }
        const open = /^<(\/?)([A-Za-z][\w:.-]*)/.exec(rest)
        if (open) {
          hlPush(out, 'punct', `<${open[1]}`)
          hlPush(out, 'tag', open[2])
          i += open[0].length
          state.inTag = open[1] !== '/'
          continue
        }
        if (rest.startsWith('/>') || rest.startsWith('>')) {
          hlPush(out, 'punct', rest.startsWith('/>') ? '/>' : '>')
          i += rest.startsWith('/>') ? 2 : 1
          state.inTag = false
          continue
        }
        if (state.inTag) {
          const attr = /^([A-Za-z_:][\w:.-]*)/.exec(rest)
          if (attr) { hlPush(out, 'attr', attr[1]); i += attr[1].length; continue }
        }
        if (rest[0] === '"' || rest[0] === "'") {
          const quote = rest[0]
          let j = i + 1
          while (j < line.length) {
            if (line[j] === '\\') { j += 2; continue }
            if (line[j] === quote) { j += 1; break }
            j += 1
          }
          const stop = Math.min(j, line.length)
          hlPush(out, 'str', line.slice(i, stop))
          i = stop
          continue
        }
        const entity = /^&[#\w]+;/.exec(rest)
        if (entity) { hlPush(out, 'num', entity[0]); i += entity[0].length; continue }
        hlPush(out, 'plain', rest[0])
        i += 1
      }
      return out
    }

    // Inline markup inside one markdown line. Every branch consumes at least one
    // character, so the scanner can never stall, and renderCode drops the whole
    // line back to plain text if the tokens ever fail to cover it.
    function hlMarkdownInline(text) {
      const out = []
      let i = 0
      while (i < text.length) {
        const rest = text.slice(i)
        const lead = i === 0 ? '' : text[i - 1]
        const code = /^(`+)([^`]+)\1/.exec(rest)
        if (code) { hlPush(out, 'str', code[0]); i += code[0].length; continue }
        const bold = /^(\*\*|__)(?=\S)([\s\S]*?\S)\1/.exec(rest)
        // `__` / `_` inside a word (snake_case, file_name) is a name, not emphasis.
        if (bold && !(bold[1] === '__' && /[\w]/.test(lead))) {
          hlPush(out, 'bold', bold[0])
          i += bold[0].length
          continue
        }
        const strike = /^~~(?=\S)([\s\S]*?\S)~~/.exec(rest)
        if (strike) { hlPush(out, 'em', strike[0]); i += strike[0].length; continue }
        const italic = /^(\*|_)(?=\S)([^*_\n]*?\S)\1/.exec(rest)
        if (italic && !(italic[1] === '_' && /[\w]/.test(lead))) {
          hlPush(out, 'em', italic[0])
          i += italic[0].length
          continue
        }
        const link = /^!?\[[^\]]*\]\(\s*<?[^)\s]*>?(?:\s+"[^"]*")?\s*\)/.exec(rest)
        if (link) { hlPush(out, 'fun', link[0]); i += link[0].length; continue }
        const bare = /^https?:\/\/[^\s)>\]]+/.exec(rest)
        if (bare) { hlPush(out, 'fun', bare[0]); i += bare[0].length; continue }
        const html = /^<[^>\n]+>/.exec(rest)
        if (html) { hlPush(out, 'tag', html[0]); i += html[0].length; continue }
        const entity = /^&[#\w]+;/.exec(rest)
        if (entity) { hlPush(out, 'num', entity[0]); i += entity[0].length; continue }
        hlPush(out, 'plain', rest[0])
        i += 1
      }
      return out
    }

    // A markdown file is mostly prose: reading it needs block structure (fence,
    // heading, quote, rule, list, table) more than it needs a lexer, which is why
    // this runs block-first and only scans inline markup inside what is left.
    function hlMarkdownLine(line, state) {
      if (state.fence) {
        if (/^\s*(?:`{3,}|~{3,})\s*$/.test(line)) {
          state.fence = ''
          state.fenceDef = null
          state.fenceState = null
          return [{ t: 'punct', v: line }]
        }
        // ```java colors as Java, an unlabelled fence stays literal text.
        if (state.fenceDef) return hlCodeLine(line, state.fenceDef, state.fenceState)
        return [{ t: 'str', v: line }]
      }
      const fence = /^(\s*)(`{3,}|~{3,})\s*([\w+#.-]*)/.exec(line)
      if (fence) {
        state.fence = fence[2]
        const name = fence[3].toLowerCase()
        const known = HL_EXT[name] || (HL_DEFS[name] ? name : '')
        state.fenceDef = known && !HL_DEFS[known].md && !HL_DEFS[known].markup ? HL_DEFS[known] : null
        state.fenceState = state.fenceDef ? { blockEnd: '', inTag: false, fence: '' } : null
        return [{ t: 'punct', v: line }]
      }
      if (!line.trim()) return [{ t: 'plain', v: line }]
      if (/^\s*(?:[-*_]\s*){3,}$/.test(line)) return [{ t: 'punct', v: line }]
      const heading = /^(\s*)(#{1,6})(\s+)(.*)$/.exec(line)
      if (heading) {
        const out = []
        hlPush(out, 'plain', heading[1])
        hlPush(out, 'punct', heading[2])
        hlPush(out, 'head', heading[3] + heading[4])
        return out
      }
      const quote = /^(\s*)((?:>\s?)+)(.*)$/.exec(line)
      if (quote) {
        const out = []
        hlPush(out, 'plain', quote[1])
        hlPush(out, 'punct', quote[2])
        // Quoted text reads as a comment, the inline markup inside keeps its colour.
        for (const token of hlMarkdownInline(quote[3])) {
          hlPush(out, token.t === 'plain' ? 'com' : token.t, token.v)
        }
        return out
      }
      // Table rows keep their cell text coloured; the pipes stay punctuation.
      if (/^\s*\|/.test(line)) {
        const out = []
        line.split('|').forEach((cell, index) => {
          if (index > 0) hlPush(out, 'punct', '|')
          for (const token of hlMarkdownInline(cell)) hlPush(out, token.t, token.v)
        })
        return out
      }
      const bullet = /^(\s*)([-*+]|\d{1,9}[.)])(\s+)(.*)$/.exec(line)
      if (bullet) {
        const out = []
        hlPush(out, 'plain', bullet[1])
        hlPush(out, 'kw', bullet[2])
        hlPush(out, 'plain', bullet[3])
        const task = /^\[([ xX])\]/.exec(bullet[4])
        let rest = bullet[4]
        if (task) { hlPush(out, 'const', task[0]); rest = rest.slice(task[0].length) }
        for (const token of hlMarkdownInline(rest)) hlPush(out, token.t, token.v)
        return out
      }
      return hlMarkdownInline(line)
    }

    function hlCodeLine(line, def, state) {
      const out = []
      let i = 0
      if (state.blockEnd) {
        const end = line.indexOf(state.blockEnd)
        if (end === -1) { hlPush(out, 'com', line); return out }
        hlPush(out, 'com', line.slice(0, end + state.blockEnd.length))
        i = end + state.blockEnd.length
        state.blockEnd = ''
      }
      const head = line.slice(i)
      if (def.line && def.line.some(mark => head.trimStart().startsWith(mark))) {
        hlPush(out, 'com', line)
        return out
      }
      // "key = value" / "key: value" - the name is a name, not code.
      const kv = def.props
        ? /^(\s*)([A-Za-z0-9_.$/-]+)(\s*[=:])/.exec(head)
        : def.yaml
          ? /^(\s*(?:-\s+)?)([A-Za-z0-9_.$/-]+)(\s*:)/.exec(head)
          : null
      if (kv) {
        hlPush(out, 'plain', kv[1])
        hlPush(out, 'attr', kv[2])
        hlPush(out, 'plain', kv[3])
        i += kv[0].length
      }
      while (i < line.length) {
        const rest = line.slice(i)
        const ch = line[i]
        if (def.block && rest.startsWith(def.block[0])) {
          const end = line.indexOf(def.block[1], i + def.block[0].length)
          if (end === -1) { hlPush(out, 'com', rest); state.blockEnd = def.block[1]; return out }
          hlPush(out, 'com', line.slice(i, end + def.block[1].length))
          i = end + def.block[1].length
          continue
        }
        if (def.line && def.line.some(mark => rest.startsWith(mark))) {
          hlPush(out, 'com', rest)
          return out
        }
        if (ch === '"' || ch === "'" || ch === '`') {
          let j = i + 1
          while (j < line.length) {
            if (line[j] === '\\') { j += 2; continue }
            if (line[j] === ch) { j += 1; break }
            j += 1
          }
          const stop = Math.min(j, line.length)
          hlPush(out, 'str', line.slice(i, stop))
          i = stop
          continue
        }
        if (def.vars && ch === '$') {
          const variable = /^\$\{[^}]*\}|^\$[A-Za-z_]\w*|^\$\d/.exec(rest)
          if (variable) { hlPush(out, 'var', variable[0]); i += variable[0].length; continue }
        }
        if (def.annotation && ch === '@') {
          const annotation = /^@[A-Za-z_][\w.]*/.exec(rest)
          if (annotation) { hlPush(out, 'ann', annotation[0]); i += annotation[0].length; continue }
        }
        if (def.css && ch === '@') {
          const at = /^@[\w-]+/.exec(rest)
          if (at) { hlPush(out, 'kw', at[0]); i += at[0].length; continue }
        }
        if (def.css && ch === '#') {
          const colour = /^#[\w-]{2,8}\b/.exec(rest)
          if (colour) { hlPush(out, 'num', colour[0]); i += colour[0].length; continue }
        }
        if (ch >= '0' && ch <= '9') {
          const number = /^(?:0[xXbB][0-9a-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)[lLfFdDuU]?/.exec(rest)
          if (number) { hlPush(out, 'num', number[0]); i += number[0].length; continue }
        }
        if (/[A-Za-z_$]/.test(ch)) {
          const identifier = /^[A-Za-z_$][\w$]*/.exec(rest)
          const word = identifier[0]
          const after = rest.slice(word.length)
          let type = 'plain'
          if (def.kwSet && (def.caseInsensitive ? def.kwSet.has(word.toLowerCase()) : def.kwSet.has(word))) type = 'kw'
          else if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(word)) type = 'const'
          else if (/^[A-Z][A-Za-z0-9]*$/.test(word)) type = 'typ'
          else if (/^\s*\(/.test(after)) type = 'fun'
          else if (def.css && /^\s*:/.test(after)) type = 'attr'
          hlPush(out, type, word)
          i += word.length
          continue
        }
        hlPush(out, 'plain', ch)
        i += 1
      }
      return out
    }

    // Tokens per line, or null when the language is unknown or the file is too
    // big to colour - callers fall back to plain text instead of guessing.
    function hlLines(lines, lang) {
      const def = HL_DEFS[lang]
      if (!def || !lines || lines.length > HL_MAX_LINES) return null
      const state = { blockEnd: '', inTag: false, fence: '' }
      return lines.map(line => {
        const text = String(line ?? '')
        if (!text) return []
        if (def.markup) return hlMarkupLine(text, state)
        if (def.md) return hlMarkdownLine(text, state)
        return hlCodeLine(text, def, state)
      })
    }
    // #endregion highlight

    function mergeRanges(ranges, length) {
      const list = (Array.isArray(ranges) ? ranges : [])
        .map(range => [Math.max(0, Math.min(length, range[0])), Math.max(0, Math.min(length, range[1]))])
        .filter(range => range[1] > range[0])
        .sort((a, b) => a[0] - b[0])
      const out = []
      for (const range of list) {
        const last = out[out.length - 1]
        if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1])
        else out.push(range)
      }
      return out
    }

    // Paint one line: tokens, find hits and (in diffs) the word-level changed
    // ranges on top. Cut points come from all three so a token split in half by
    // a hit or a changed word keeps its colour on both sides; classes compose
    // instead of nesting, which keeps the text width - and therefore the caret
    // in the editor - untouched.
    function renderCode(text, tokens, needle, options) {
      const source = String(text ?? '')
      const emphasis = mergeRanges(options?.emphasis, source.length)
      const emphasisClass = options?.emphasisClass || 'cc-word'
      let spans = tokens
      if (spans && spans.length > 0) {
        const total = spans.reduce((sum, token) => sum + token.v.length, 0)
        // The lexer must cover every character; if it ever drifts, colour
        // nothing rather than the wrong half of the line.
        if (total !== source.length) spans = null
      } else {
        spans = null
      }
      const hits = needle ? findOffsets(source, needle) : []
      if (!spans && hits.length === 0 && emphasis.length === 0) return source
      const cuts = new Set([0, source.length])
      if (spans) {
        let cursor = 0
        for (const span of spans) {
          cuts.add(cursor)
          cursor += span.v.length
          cuts.add(cursor)
        }
      }
      for (const start of hits) {
        cuts.add(start)
        cuts.add(start + needle.length)
      }
      for (const [start, end] of emphasis) {
        cuts.add(start)
        cuts.add(end)
      }
      const points = [...cuts].filter(point => point >= 0 && point <= source.length).sort((a, b) => a - b)
      const tokenClassAt = offset => {
        if (!spans) return ''
        let cursor = 0
        for (const span of spans) {
          const end = cursor + span.v.length
          if (offset < end) return span.t === 'plain' ? '' : `cc-tk-${span.t}`
          cursor = end
        }
        return ''
      }
      const hitIndexAt = offset => {
        for (let index = 0; index < hits.length; index += 1) {
          if (offset >= hits[index] && offset < hits[index] + needle.length) return index
        }
        return -1
      }
      const inEmphasis = offset => {
        for (const [start, end] of emphasis) {
          if (offset >= start && offset < end) return true
        }
        return false
      }
      const parts = []
      for (let index = 0; index < points.length - 1; index += 1) {
        const from = points[index]
        const to = points[index + 1]
        if (to <= from) continue
        const piece = source.slice(from, to)
        const tokenClass = tokenClassAt(from)
        const hitIndex = hitIndexAt(from)
        const word = inEmphasis(from)
        if (hitIndex >= 0) {
          const isCurrent = options?.allCurrent || hitIndex === (options?.current ?? -1)
          const classes = ['cc-hit']
          if (isCurrent) classes.push('is-current')
          if (word) classes.push(emphasisClass)
          if (tokenClass) classes.push(tokenClass)
          parts.push(h('mark', { key: `p${index}`, className: classes.join(' ') }, piece))
        } else if (tokenClass || word) {
          parts.push(h('span', {
            key: `p${index}`,
            className: [tokenClass, word ? emphasisClass : ''].filter(Boolean).join(' '),
          }, piece))
        } else {
          parts.push(piece)
        }
      }
      return parts
    }

    // Ctrl+F inside a viewer. Each overlay owns its own bar, so a closed viewer
    // can never swallow the host's own find shortcut.
    function useFind() {
      const [open, setOpen] = useState(false)
      const [query, setQuery] = useState('')
      const [active, setActive] = useState(0)
      useEffect(() => {
        const onKey = event => {
          if (event.key === 'Escape') {
            if (open) setOpen(false)
            return
          }
          if (!(event.ctrlKey || event.metaKey) || event.altKey) return
          if (String(event.key).toLowerCase() !== 'f') return
          event.preventDefault()
          setOpen(true)
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [open])
      const needle = query.trim().toLowerCase()
      return {
        open,
        query,
        needle,
        active,
        setQuery(value) {
          setQuery(value)
          setActive(0)
        },
        step(total, direction) {
          if (total <= 0) return
          setActive(current => {
            const next = (current + direction) % total
            return next < 0 ? next + total : next
          })
        },
        toggle() { setOpen(value => !value) },
        close() { setOpen(false) },
      }
    }

    function FindBar({ find, total, label }) {
      const inputRef = useRef(null)
      useEffect(() => {
        const element = inputRef.current
        if (!element) return
        element.focus()
        element.select()
      }, [])
      const active = total > 0 ? Math.min(find.active, total - 1) : 0
      const empty = find.query.trim() !== '' && total === 0
      return h('div', { className: 'cc-find' + (empty ? ' is-empty' : '') },
        h(Icon, { name: 'search', size: 13 }),
        h('input', {
          ref: inputRef,
          type: 'text',
          value: find.query,
          placeholder: label || '在当前视图查找',
          'aria-label': '查找内容',
          onChange: event => find.setQuery(event.target.value),
          onKeyDown: event => {
            if (event.key === 'Enter') {
              event.preventDefault()
              find.step(total, event.shiftKey ? -1 : 1)
            } else if (event.key === 'Escape') {
              event.preventDefault()
              find.close()
            }
          },
        }),
        h('span', { className: 'cc-find-count' },
          find.query.trim() ? (total > 0 ? `${active + 1} / ${total}` : '无结果') : ''),
        h('button', {
          type: 'button', className: 'cc-find-btn', title: '上一个（Shift+Enter）',
          disabled: total === 0, onClick: () => find.step(total, -1),
        }, '↑'),
        h('button', {
          type: 'button', className: 'cc-find-btn', title: '下一个（Enter）',
          disabled: total === 0, onClick: () => find.step(total, 1),
        }, '↓'),
        h('button', {
          type: 'button', className: 'cc-find-btn', title: '关闭（Esc）', onClick: find.close,
        }, h(Icon, { name: 'close', size: 12 })))
    }

    function Button({ children, icon, tone = 'default', size = 'md', ...props }) {
      return h('button', {
        type: 'button',
        className: `cc-btn cc-btn-${tone} cc-btn-${size}`,
        ...props,
      }, icon ? h(Icon, { name: icon, size: size === 'sm' ? 14 : 16 }) : null, children)
    }

    function SearchableSelect({
      value, options, onChange, icon = 'folder', placeholder = '请选择',
      ariaLabel = '选择', searchPlaceholder = '搜索…', emptyText = '没有匹配项',
      className = '', searchable = true,
    }) {
      const [open, setOpen] = useState(false)
      const [query, setQuery] = useState('')
      const rootRef = useRef(null)
      const inputRef = useRef(null)
      const selected = options.find(option => option.value === value) || options[0] || null
      const keyword = query.trim().toLowerCase()
      const filtered = options.filter(option => {
        if (!keyword) return true
        return [option.label, option.hint, option.badge]
          .filter(Boolean)
          .some(text => String(text).toLowerCase().includes(keyword))
      })

      useEffect(() => {
        if (!open) return undefined
        setQuery('')
        const focusTimer = setTimeout(() => inputRef.current?.focus(), 0)
        const onPointerDown = event => {
          if (!rootRef.current?.contains(event.target)) setOpen(false)
        }
        const onKeyDown = event => {
          if (event.key === 'Escape') setOpen(false)
        }
        document.addEventListener('mousedown', onPointerDown)
        document.addEventListener('keydown', onKeyDown)
        return () => {
          clearTimeout(focusTimer)
          document.removeEventListener('mousedown', onPointerDown)
          document.removeEventListener('keydown', onKeyDown)
        }
      }, [open])

      function choose(option) {
        onChange(option.value)
        setOpen(false)
      }

      return h('div', {
        className: `cc-select ${className}${open ? ' is-open' : ''}`,
        ref: rootRef,
      },
      h('button', {
        type: 'button',
        className: 'cc-select-trigger',
        onClick: () => setOpen(current => !current),
        'aria-haspopup': 'listbox',
        'aria-expanded': open,
        'aria-label': ariaLabel,
        title: selected?.hint || selected?.label || placeholder,
      },
      h(Icon, { name: icon, size: 14 }),
      h('span', { className: 'cc-select-value' }, selected?.label || placeholder),
      h(Icon, { name: 'chevron', size: 12, className: 'cc-select-chevron' })),
      open ? h('div', { className: 'cc-select-pop', role: 'listbox', 'aria-label': ariaLabel },
        searchable ? h('div', { className: 'cc-select-search' },
          h(Icon, { name: 'search', size: 13 }),
          h('input', {
            ref: inputRef,
            value: query,
            onChange: event => setQuery(event.target.value),
            onKeyDown: event => {
              if (event.key === 'Enter' && filtered[0]) {
                event.preventDefault()
                choose(filtered[0])
              }
            },
            placeholder: searchPlaceholder,
            'aria-label': searchPlaceholder,
          })) : null,
        h('div', { className: 'cc-select-list' },
          filtered.length > 0
            ? filtered.map(option => h('button', {
              type: 'button',
              key: option.value || '__all__',
              className: 'cc-select-option' + (option.value === value ? ' is-active' : ''),
              role: 'option',
              'aria-selected': option.value === value,
              onClick: () => choose(option),
            },
            h('span', { className: 'cc-select-option-main' },
              h('strong', null, option.label),
              option.hint ? h('small', null, option.hint) : null),
            option.badge ? h('span', { className: 'cc-select-badge' }, option.badge) : null,
            option.value === value ? h(Icon, { name: 'check', size: 14 }) : null))
            : h('div', { className: 'cc-select-empty' }, emptyText))) : null)
    }

    function Spinner({ label }) {
      return h('span', { className: 'cc-loading', role: 'status' },
        h('span', { className: 'cc-spinner', 'aria-hidden': true }), label ? h('span', null, label) : null)
    }

    function Empty({ icon = 'file', title, children }) {
      return h('div', { className: 'cc-empty' },
        h('span', { className: 'cc-empty-icon' }, h(Icon, { name: icon, size: 28 })),
        h('strong', null, title),
        children ? h('p', null, children) : null)
    }

    function useToast() {
      const [toast, setToast] = useState(null)
      const timer = useRef(null)
      useEffect(() => () => clearTimeout(timer.current), [])
      const show = useCallback((message, tone = 'info') => {
        setToast({ message, tone, id: Date.now() })
        clearTimeout(timer.current)
        timer.current = setTimeout(() => setToast(null), 5200)
      }, [])
      return [toast, show, () => setToast(null)]
    }

    /**
     * Switching to another plugin entry unmounts this panel (the host swaps the
     * `main` slot occupant), so every plain `useState` here is lost and the
     * next visit starts at the home page again. These values live in a
     * module-level store for the window's lifetime instead: switching away and
     * back keeps the current page, repository, tab, dialogs, selections and
     * search results. An external store (instead of copying state into a ref on
     * mount) also lets an in-flight action finish while unmounted and still
     * update what the panel shows when it comes back.
     */
    const rememberedState = new Map()
    const rememberedWatchers = new Map()
    function rememberWrite(key, value) {
      rememberedState.set(key, value)
      const watchers = rememberedWatchers.get(key)
      if (!watchers) return
      for (const watcher of [...watchers]) watcher()
    }
    function useRemembered(key, initial) {
      const initialRef = useRef(initial)
      initialRef.current = initial
      const subscribe = useCallback(callback => {
        let watchers = rememberedWatchers.get(key)
        if (!watchers) {
          watchers = new Set()
          rememberedWatchers.set(key, watchers)
        }
        watchers.add(callback)
        return () => {
          watchers.delete(callback)
          if (watchers.size === 0) rememberedWatchers.delete(key)
        }
      }, [key])
      const getSnapshot = useCallback(() => {
        if (!rememberedState.has(key)) {
          const seed = initialRef.current
          rememberedState.set(key, typeof seed === 'function' ? seed() : seed)
        }
        return rememberedState.get(key)
      }, [key])
      const value = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
      const setValue = useCallback(update => {
        const previous = getSnapshot()
        const next = typeof update === 'function' ? update(previous) : update
        if (Object.is(next, previous)) return
        rememberWrite(key, next)
      }, [key, getSnapshot])
      return [value, setValue]
    }
    function rememberedValue(key, initial) {
      if (!rememberedState.has(key)) {
        rememberedState.set(key, typeof initial === 'function' ? initial() : initial)
      }
      return rememberedState.get(key)
    }
    // Which workspace the mounted panel already booted / which repo owned the
    // last selection, so a remount with restored state does not look like a
    // fresh workspace switch and wipe it again.
    const panelRuntime = { scannedWorkspace: '' }
    const searchRuntime = { workspace: '', queryKey: '' }
    const historyRuntime = { branchKey: '', listKey: '', detailKey: '', refreshKey: -1, detailRefreshKey: -1 }
    // Viewer snapshots kept across a plugin switch: an unfinished edit draft
    // and the scroll offset of the file being read.
    const viewerDrafts = new Map()
    const viewerScrolls = new Map()
    const filesRuntime = { key: '' }
    const thirdRuntime = { key: '' }
    const configRuntime = { key: '' }
    const pageSimSearchRuntime = { key: '' }
    const changesRuntime = { filterKey: '', repoKey: '', collapseKey: '' }
    const conflictsRuntime = { draftPath: null, draftReady: false }
    const batchPickRuntime = { loadKey: '', runToken: 0, stopRequested: false, closed: false }
    const compareRuntime = { branchKey: '', filterKey: '', compareKey: '' }
    /** Drop the remembered 优选 selection once the dialog is really closed. */
    function resetCompareMemory() {
      for (const key of [...rememberedState.keys()]) {
        if (key.startsWith('compare.')) rememberedState.delete(key)
      }
      compareRuntime.branchKey = ''
      compareRuntime.filterKey = ''
      compareRuntime.compareKey = ''
    }
    function useViewerHistory(key) {
      const [state, setState] = useRemembered(`cc.viewer.${key}.state`, null)
      const [stack, setStack] = useRemembered(`cc.viewer.${key}.stack`, [])
      const stateRef = useRef(state)
      stateRef.current = state

      function open(next) {
        stateRef.current = next
        setStack([])
        setState(next)
      }

      function jump(next) {
        const previous = stateRef.current
        if (previous) setStack(items => [...items, previous])
        stateRef.current = next
        setState(next)
      }

      function back() {
        if (!stack.length) return
        const previous = stack[stack.length - 1]
        stateRef.current = previous
        setStack(stack.slice(0, -1))
        setState(previous)
      }

      function close() {
        stateRef.current = null
        setStack([])
        setState(null)
      }

      return { state, open, jump, back, close, canBack: stack.length > 0 }
    }

    function preferenceDelayText(sync) {
      if (!sync?.pending) return ''
      const seconds = Math.max(1, Math.round((sync.delayMs || 30_000) / 1000))
      return `${seconds} 秒后自动同步到 Git`
    }

    function ThirdPartyJarsPane({ workspace, showToast }) {
      const [data, setData] = useRemembered('third.data', null)
      const [loading, setLoading] = useRemembered('third.loading', true)
      const [error, setError] = useRemembered('third.error', '')
      const [query, setQuery] = useRemembered('third.query', '')
      const [selected, setSelected] = useRemembered('third.selected', () => new Set())
      const [chosenVersions, setChosenVersions] = useRemembered('third.versions', () => ({}))
      const [packing, setPacking] = useRemembered('third.packing', '')
      const [pulling, setPulling] = useRemembered('third.pulling', '')
      const [reqEdit, setReqEdit] = useRemembered('third.reqEdit', null)
      const [pullEdit, setPullEdit] = useRemembered('third.pullEdit', null)
      const [note, setNote] = useRemembered('third.note', null)
      const [remote, setRemote] = useRemembered('third.remote', null)
      const [remoteLoading, setRemoteLoading] = useRemembered('third.remoteLoading', false)
      const [remoteError, setRemoteError] = useRemembered('third.remoteError', '')
      const [remoteChosen, setRemoteChosen] = useRemembered('third.remoteChosen', () => ({}))
      const [reloadTick, setReloadTick] = useState(0)
      const firstLoad = useRef(true)
      const remoteSeq = useRef(0)
      const remoteCache = useRef(new Map())

      useEffect(() => {
        if (!workspace) {
          setData(null)
          setLoading(false)
          setError('')
          return undefined
        }
        const changed = thirdRuntime.key !== workspace
        if (changed) {
          thirdRuntime.key = workspace
          setData(null)
          setSelected(new Set())
          setChosenVersions({})
          setQuery('')
          setNote(null)
          setError('')
          setPulling('')
          setReqEdit(null)
          setPullEdit(null)
          setRemote(null)
          setRemoteLoading(false)
          setRemoteError('')
          setRemoteChosen({})
          remoteSeq.current += 1
          remoteCache.current.clear()
        } else if (firstLoad.current) {
          // Coming back to the tab or remounting after a plugin switch keeps
          // the detected list, search and ticks until 重新检测 is clicked.
          firstLoad.current = false
          if (rememberedState.get('third.data')) {
            // A refresh interrupted by the unmount left `loading` stuck; the
            // old result is still valid, so settle back to idle.
            if (rememberedState.get('third.loading')) setLoading(false)
            if (rememberedState.get('third.pulling')) setPulling('')
            if (rememberedState.get('third.remoteLoading')) setRemoteLoading(false)
            const pendingReq = rememberedState.get('third.reqEdit')
            if (pendingReq?.saving) setReqEdit({ ...pendingReq, saving: false })
            const pendingPull = rememberedState.get('third.pullEdit')
            if (pendingPull?.pulling) setPullEdit({ ...pendingPull, pulling: false })
            if (pendingPull?.previewLoading) setPullEdit({ ...pendingPull, previewLoading: false, pulling: false })
            return undefined
          }
        }
        firstLoad.current = false
        let active = true
        setLoading(true)
        setError('')
        api('/thirdparty-jars', { workspace })
          .then(result => {
            if (!active) return
            setData(result)
            setError('')
          })
          .catch(scanError => {
            if (!active) return
            setError(scanError.message)
          })
          .finally(() => { if (active) setLoading(false) })
        return () => { active = false }
      }, [workspace, reloadTick])

      const dependencies = data?.dependencies || []
      const declaredIds = useMemo(() => new Set(dependencies.map(dep => dep.id)), [dependencies])

      useEffect(() => {
        if (!data) return
        const valid = new Map((data.dependencies || []).map(dep => [
          dep.id,
          new Set((dep.versions || []).map(item => item.version)),
        ]))
        setChosenVersions(current => {
          const next = {}
          let changed = false
          for (const dep of data.dependencies || []) {
            const keep = valid.get(dep.id)?.has(current[dep.id]) ? current[dep.id] : dep.defaultVersion
            next[dep.id] = keep
            if (keep !== current[dep.id]) changed = true
          }
          if (Object.keys(next).length !== Object.keys(current).length) changed = true
          return changed ? next : current
        })
        setSelected(current => {
          const next = new Set()
          let changed = false
          for (const id of current) {
            if (valid.has(id)) next.add(id)
            else changed = true
          }
          return changed ? next : current
        })
      }, [data])

      const keyword = query.trim().toLowerCase()
      const filtered = useMemo(() => {
        if (!keyword) return dependencies
        return dependencies.filter(dep => [
          dep.artifactId,
          dep.groupId,
          ...(dep.repos || []),
          ...(dep.scopes || []),
          ...(dep.versions || []).map(item => item.version),
        ].some(value => String(value || '').toLowerCase().includes(keyword)))
      }, [dependencies, keyword])
      const remoteEligible = keyword.length >= 2
      const currentRemote = remote && String(remote.query || '').toLowerCase() === keyword ? remote : null
      const remoteMatches = currentRemote?.matches || []
      const remoteById = new Map(remoteMatches.map(match => [match.id, match]))
      // 本地 Maven 仓库兜底行：远程搜索已经拿到同坐标的全部版本（含本地还没有的），
      // 合并进版本表，版本下拉、勾选打包和已选清单都基于这份合并结果。
      const mergeLocalMatch = rawMatch => {
        const remoteMatch = remoteById.get(rawMatch.id)
        const localVersions = (rawMatch.versions || []).map(item => ({ ...item, installed: true }))
        if (!remoteMatch || !Array.isArray(remoteMatch.versions) || remoteMatch.versions.length === 0) {
          return { ...rawMatch, versions: localVersions }
        }
        const seen = new Set(localVersions.map(item => item.version))
        const extraVersions = remoteMatch.versions
          .filter(item => !seen.has(item.version))
          .map(item => ({
            ...item,
            installed: Boolean(item.installed),
            ...(item.installed ? {} : { builtAtText: '', builtAt: null }),
            buildSource: '',
            buildCommit: '',
            buildBranch: '',
          }))
        return { ...rawMatch, versions: [...localVersions, ...extraVersions] }
      }
      const selectableLocalMatches = (currentRemote?.localMatches || [])
        .filter(match => !declaredIds.has(match.id))
        .map(mergeLocalMatch)
      // 勾选过的本地兜底构件换搜索词后仍保留在已选清单里。
      const pickedLocalRef = useRef(new Map())
      useEffect(() => {
        pickedLocalRef.current.clear()
      }, [workspace])
      for (const match of selectableLocalMatches) pickedLocalRef.current.set(match.id, match)
      const filteredSelectable = new Set([
        ...filtered.map(dep => dep.id),
        ...selectableLocalMatches.map(match => match.id),
      ])
      const allFilteredSelected = filteredSelectable.size > 0
        && [...filteredSelectable].every(id => selected.has(id))
      const someFilteredSelected = filteredSelectable.size > 0
        && [...filteredSelectable].some(id => selected.has(id))

      async function runRemoteSearch(rawQuery, force = false) {
        const raw = String(rawQuery ?? query).trim()
        const key = raw.toLowerCase()
        if (!workspace || key.length < 2) return
        if (!force) {
          const cached = remoteCache.current.get(key)
          if (cached) {
            remoteSeq.current += 1
            setRemote(cached)
            setRemoteError('')
            setRemoteLoading(false)
            return
          }
        }
        const seq = ++remoteSeq.current
        setRemoteLoading(true)
        setRemoteError('')
        try {
          const result = await api('/thirdparty-jars/search', { workspace, query: raw })
          if (seq !== remoteSeq.current) return
          remoteCache.current.set(key, result)
          setRemote(result)
          setRemoteChosen(current => {
            const next = { ...current }
            for (const match of result.matches || []) {
              if (!(match.versions || []).some(item => item.version === next[match.id])) {
                next[match.id] = match.defaultVersion || match.versions?.[0]?.version || ''
              }
            }
            return next
          })
        } catch (searchError) {
          if (seq !== remoteSeq.current) return
          setRemote(null)
          setRemoteError(searchError.message)
        } finally {
          if (seq === remoteSeq.current) setRemoteLoading(false)
        }
      }

      // Local POM scan had no match: automatically look the keyword up in the
      // configured remote repositories (Nexus / Maven Central) after a short
      // debounce, so a dependency missing from pom.xml can still be found,
      // pulled into the local repository and packed.
      useEffect(() => {
        if (!workspace || !remoteEligible || filtered.length > 0) return undefined
        if (currentRemote) return undefined
        if (remoteCache.current.has(keyword)) {
          setRemote(remoteCache.current.get(keyword))
          setRemoteError('')
          setRemoteLoading(false)
          return undefined
        }
        if (remoteError) setRemoteError('')
        const timer = setTimeout(() => { void runRemoteSearch(keyword, false) }, 350)
        return () => clearTimeout(timer)
      }, [workspace, keyword, remoteEligible, filtered.length, reloadTick])

      function chosenVersion(dep) {
        const picked = chosenVersions[dep.id]
        if (picked && dep.versions.some(item => item.version === picked)) return picked
        return dep.defaultVersion || dep.versions[0]?.version || ''
      }

      function versionInfo(dep) {
        const version = chosenVersion(dep)
        return dep.versions.find(item => item.version === version) || null
      }

      function toggleDep(id) {
        setSelected(current => {
          const next = new Set(current)
          if (next.has(id)) next.delete(id)
          else next.add(id)
          return next
        })
      }

      function toggleAllFiltered() {
        setSelected(current => {
          const next = new Set(current)
          if (allFilteredSelected) {
            for (const id of filteredSelectable) next.delete(id)
          } else {
            for (const id of filteredSelectable) next.add(id)
          }
          return next
        })
      }

      function clearSelection() {
        setSelected(new Set())
      }

      useEffect(() => {
        if (!reqEdit && !pullEdit) return undefined
        const onKey = event => {
          if (event.key !== 'Escape') return
          if (reqEdit && !reqEdit.saving) setReqEdit(null)
          if (pullEdit && !pullEdit.pulling) setPullEdit(null)
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [Boolean(reqEdit), reqEdit?.saving, Boolean(pullEdit), pullEdit?.pulling])

      // Remote version preview inside the pull dialog: re-queried (debounced)
      // whenever the version series or the global switch changes.
      const pullSeriesKey = pullEdit && !pullEdit.global ? String(pullEdit.series || '').trim() : ''
      const pullDialogKey = pullEdit ? `${pullEdit.depId}|${pullSeriesKey}|${pullEdit.global ? '1' : '0'}` : ''
      useEffect(() => {
        if (!pullEdit || !workspace) return undefined
        const { depId, groupId, artifactId } = pullEdit
        let active = true
        setPullEdit(current => (current ? { ...current, previewLoading: true, previewError: '' } : current))
        const timer = setTimeout(() => {
          api('/thirdparty-jars/versions', {
            workspace,
            groupId,
            artifactId,
            series: pullSeriesKey,
          })
            .then(result => {
              if (!active) return
              setPullEdit(current => (current ? {
                ...current,
                preview: result,
                previewLoading: false,
                previewError: '',
                error: '',
              } : current))
            })
            .catch(previewError => {
              if (!active) return
              setPullEdit(current => (current ? {
                ...current,
                preview: null,
                previewLoading: false,
                previewError: previewError.message,
              } : current))
            })
        }, 250)
        return () => { active = false; clearTimeout(timer) }
      }, [pullDialogKey, workspace])

      function openRequirement(dep) {
        const rule = dep.requirement
        setReqEdit({
          groupId: dep.groupId,
          artifactId: dep.artifactId,
          minVersion: rule?.minVersion || '',
          minBuiltAt: rule?.minBuiltAt || '',
          saving: false,
          error: '',
        })
      }

      function updateReqEdit(patch) {
        setReqEdit(current => (current ? { ...current, ...patch } : current))
      }

      async function saveRequirement() {
        if (!reqEdit || reqEdit.saving) return
        const minVersion = reqEdit.minVersion.trim()
        const minBuiltAt = reqEdit.minBuiltAt.trim()
        if (!minVersion && !minBuiltAt) {
          updateReqEdit({ error: '请至少填写最低版本或最早构建时间中的一个。' })
          return
        }
        updateReqEdit({ saving: true, error: '' })
        try {
          await api('/thirdparty-jars/requirements', {
            groupId: reqEdit.groupId,
            artifactId: reqEdit.artifactId,
            minVersion,
            minBuiltAt,
          })
          const label = reqEdit.artifactId
          setReqEdit(null)
          setReloadTick(tick => tick + 1)
          showToast?.(`已保存 ${label} 的依赖要求`, 'success')
        } catch (saveError) {
          updateReqEdit({ saving: false, error: saveError.message })
        }
      }

      async function removeRequirement() {
        if (!reqEdit || reqEdit.saving) return
        updateReqEdit({ saving: true, error: '' })
        try {
          await api('/thirdparty-jars/requirements', {
            groupId: reqEdit.groupId,
            artifactId: reqEdit.artifactId,
            remove: true,
          })
          const label = reqEdit.artifactId
          setReqEdit(null)
          setReloadTick(tick => tick + 1)
          showToast?.(`已删除 ${label} 的依赖要求`, 'success')
        } catch (removeError) {
          updateReqEdit({ saving: false, error: removeError.message })
        }
      }

      function openPull(dep) {
        if (pulling || packing) return
        const version = chosenVersion(dep)
        const series = versionSeriesOf(version)
        setPullEdit({
          depId: dep.id,
          groupId: dep.groupId,
          artifactId: dep.artifactId,
          currentVersion: version,
          currentSeries: series,
          // Default to re-pulling the current version itself: vendored packages
          // are often rebuilt in place under the same number (3.3.2-sp1) while
          // a numerically larger version (3.3.2, 3.3.2-sp2) also exists remotely.
          pick: version,
          series,
          global: false,
          preview: null,
          previewLoading: true,
          previewError: '',
          pulling: false,
          error: '',
        })
      }

      function updatePullEdit(patch) {
        setPullEdit(current => (current ? { ...current, ...patch, error: '' } : current))
      }

      async function runPull() {
        if (!pullEdit || pullEdit.pulling || pulling || packing) return
        const dep = dependencies.find(item => item.id === pullEdit.depId)
        const seriesText = String(pullEdit.series || '').trim()
        const pinned = String(pullEdit.pick || '').trim()
        const globalMode = pullEdit.global || !seriesText
        const version = pinned || (dep ? chosenVersion(dep) : pullEdit.currentVersion)
        setPullEdit(current => (current ? { ...current, pulling: true, error: '' } : current))
        setPulling(pullEdit.depId)
        setNote({
          tone: 'ok',
          text: pinned
            ? `正在从远程仓库重新拉取 ${pullEdit.artifactId}:${pinned}…`
            : `正在从远程仓库拉取 ${pullEdit.artifactId} 的最新 jar…`,
        })
        try {
          const result = await api('/thirdparty-jars/pull', {
            workspace,
            groupId: pullEdit.groupId,
            artifactId: pullEdit.artifactId,
            version,
            series: pinned ? '' : (globalMode ? '' : seriesText),
            global: pinned ? false : globalMode,
            preferLatest: !pinned,
          })
          const buildText = result.builtAtText || (result.builtAt != null ? formatBuildTime(result.builtAt) : '')
          const scopeText = result.exact
            ? '指定版本'
            : globalMode ? '全局最新' : `${result.series || seriesText} 系列最新`
          const head = result.upToDate
            ? `${result.artifactId}:${result.version} 已是最新（与远程 sha1 一致）`
            : result.upgraded
              ? `已更新 ${result.artifactId}：${result.requestedVersion || '本地版本'} → ${result.version}（${scopeText}）`
              : `已重新拉取 ${result.artifactId}:${result.version}（${scopeText}）`
          const parts = [head]
          parts.push(buildText ? `构建时间 ${buildText}${result.buildSource ? `（${result.buildSource}）` : ''}` : '未识别到构建时间')
          if (result.warnings?.length) parts.push(result.warnings[0])
          setNote({ tone: 'ok', text: parts.join(' · '), path: result.path })
          showToast?.(
            result.upToDate
              ? `${result.artifactId}:${result.version} 已是最新`
              : `已拉取 ${result.artifactId}:${result.version}${buildText ? `（构建 ${buildText}）` : ''}`,
            'success',
          )
          setPullEdit(null)
          if (dep) setChosenVersions(current => ({ ...current, [dep.id]: result.version }))
          setReloadTick(tick => tick + 1)
        } catch (pullError) {
          setNote({ tone: 'error', text: `拉取失败：${pullError.message}` })
          showToast?.(`拉取失败：${pullError.message}`, 'error')
          setPullEdit(current => (current ? { ...current, pulling: false, error: pullError.message } : current))
        } finally {
          setPulling('')
        }
      }

      async function pack(list, label, versionOverride) {
        if (list.length === 0 || packing || pulling) return
        const items = list.map(dep => ({
          groupId: dep.groupId,
          artifactId: dep.artifactId,
          version: versionOverride?.[dep.id] || chosenVersion(dep),
        }))
        if (items.some(item => !item.version)) {
          setNote({ tone: 'error', text: '有依赖没有可打包的版本，请先选择版本。' })
          return
        }
        setPacking(label)
        setNote({ tone: 'ok', text: `正在打包 ${formatCount(items.length)} 个 jar…` })
        try {
          const result = await api('/thirdparty-jars/pack', {
            workspace,
            items,
          })
          setNote({
            tone: 'ok',
            text: `已打包 ${formatCount(result.count)} 个 jar（${formatBytes(result.bytes)}）到 ${result.directory}\\${result.fileName}`
              + (result.missingCount ? `（${result.missingCount} 个版本本地没有 jar，已跳过）` : ''),
            path: result.path,
          })
          showToast?.(`已打包 ${formatCount(result.count)} 个 jar 到桌面\\更新包`, 'success')
        } catch (packError) {
          setNote({ tone: 'error', text: `打包失败：${packError.message}` })
          showToast?.(`打包失败：${packError.message}`, 'error')
        } finally {
          setPacking('')
        }
      }

      async function pullRemote(match, info) {
        if (!match || !info || packing || pulling) return
        const label = `remote:${match.id}`
        setPulling(label)
        setNote({ tone: 'ok', text: `正在从远程仓库拉取 ${match.artifactId}:${info.version}…` })
        try {
          const result = await api('/thirdparty-jars/pull', {
            workspace,
            groupId: match.groupId,
            artifactId: match.artifactId,
            version: info.version,
            preferLatest: false,
            fileName: info.jarFile || '',
          })
          const buildText = result.builtAtText || (result.builtAt != null ? formatBuildTime(result.builtAt) : '')
          const parts = [result.upToDate
            ? `${result.artifactId}:${result.version} 本地已是最新（与远程 sha1 一致）`
            : `已拉取到本地 Maven 仓库：${result.groupId || match.groupId}:${result.artifactId}:${result.version}`]
          parts.push(buildText ? `构建时间 ${buildText}${result.buildSource ? `（${result.buildSource}）` : ''}` : '未识别到构建时间')
          if (result.warnings?.length) parts.push(result.warnings[0])
          setNote({ tone: 'ok', text: parts.join(' · '), path: result.path })
          showToast?.(
            `已拉取 ${result.artifactId}:${result.version}${buildText ? `（构建 ${buildText}）` : ''}`,
            'success',
          )
          setRemote(current => {
            if (!current) return current
            const updated = {
              ...current,
              matches: (current.matches || []).map(item => {
                if (item.id !== match.id) return item
                const installedVersions = [...new Set([...(item.installedVersions || []), info.version])]
                return {
                  ...item,
                  installed: true,
                  installedVersions,
                  versions: (item.versions || []).map(versionItem => (
                    versionItem.version === info.version
                      ? { ...versionItem, installed: true }
                      : versionItem
                  )),
                }
              }),
            }
            remoteCache.current.set(String(current.query || '').toLowerCase(), updated)
            return updated
          })
        } catch (pullError) {
          setNote({ tone: 'error', text: `拉取失败：${pullError.message}` })
          showToast?.(`拉取失败：${pullError.message}`, 'error')
        } finally {
          setPulling('')
        }
      }

      async function pullLocalMatch(match, info) {
        if (!match || !info || packing || pulling) return
        const label = `localpull:${match.id}`
        setPulling(label)
        setNote({ tone: 'ok', text: `正在从远程仓库重新拉取 ${match.artifactId}:${info.version}…` })
        try {
          const result = await api('/thirdparty-jars/pull', {
            workspace,
            groupId: match.groupId,
            artifactId: match.artifactId,
            version: info.version,
            preferLatest: false,
            fileName: info.jarFile || '',
          })
          const buildText = result.builtAtText || (result.builtAt != null ? formatBuildTime(result.builtAt) : '')
          const parts = [result.upToDate
            ? `${result.artifactId}:${result.version} 本地已是最新（与远程 sha1 一致）`
            : `已重新拉取到本地 Maven 仓库：${result.groupId || match.groupId}:${result.artifactId}:${result.version}`]
          parts.push(buildText ? `构建时间 ${buildText}${result.buildSource ? `（${result.buildSource}）` : ''}` : '未识别到构建时间')
          if (result.warnings?.length) parts.push(result.warnings[0])
          setNote({ tone: 'ok', text: parts.join(' · '), path: result.path })
          showToast?.(
            `已重新拉取 ${result.artifactId}:${result.version}${buildText ? `（构建 ${buildText}）` : ''}`,
            'success',
          )
          await runRemoteSearch(query, true)
        } catch (pullError) {
          setNote({ tone: 'error', text: `拉取失败：${pullError.message}` })
          showToast?.(`拉取失败：${pullError.message}`, 'error')
        } finally {
          setPulling('')
        }
      }

      async function openFolder(path) {
        try {
          const result = await api('/reveal', { path })
          if (!result?.opened) setNote({ tone: 'error', text: result?.reason || '打开文件夹失败' })
        } catch (openError) {
          setNote({ tone: 'error', text: openError.message })
        }
      }

      // 已选清单：搜索过滤只影响下面的列表，勾选结果始终留在这里，
      // 打包也直接以这份清单为准，切换关键词不会丢选择。
      function renderSelectedTray() {
        if (selectedRows.length === 0) return null
        return h('aside', { className: 'cc-third-tray', 'aria-label': '已选清单' },
          h('div', { className: 'cc-third-tray-head' },
            h('strong', null, `已选清单（${formatCount(selectedRows.length)}）`),
            h('span', null, selectedMissing > 0 ? `${selectedMissing} 个未缓存` : formatBytes(selectedBytes))),
          h('div', { className: 'cc-third-tray-list' },
            selectedRows.map(row => {
              const version = chosenVersion(row.dep)
              const installed = Boolean(row.info?.installed)
              return h('div', {
                key: row.dep.id,
                className: 'cc-third-tray-item' + (installed ? '' : ' is-missing'),
                title: `${row.dep.groupId}:${row.dep.artifactId}:${version}`,
              },
              h('div', { className: 'cc-third-tray-main' },
                h('strong', null, row.dep.artifactId),
                h('span', null, version)),
              h('button', {
                type: 'button',
                className: 'cc-third-tray-remove',
                disabled: Boolean(packing),
                title: `从已选清单去除 ${row.dep.artifactId}`,
                'aria-label': `去除 ${row.dep.artifactId}`,
                onClick: () => toggleDep(row.dep.id),
              }, '去除'))
            })))
      }

      const selectedLocalDeps = [...pickedLocalRef.current.values()].filter(dep => selected.has(dep.id))
      const selectedDeps = [
        ...dependencies.filter(dep => selected.has(dep.id)),
        ...selectedLocalDeps,
      ]
      const selectedRows = selectedDeps.map(dep => ({ dep, info: versionInfo(dep) }))
      const selectedReady = selectedRows.filter(row => row.info?.installed)
      const selectedBytes = selectedReady.reduce((sum, row) => sum + (row.info?.size || 0), 0)
      const selectedMissing = selectedRows.length - selectedReady.length
      const scannedAt = data?.scannedAt ? new Date(data.scannedAt) : null
      const scannedText = scannedAt && !Number.isNaN(scannedAt.getTime())
        ? `${String(scannedAt.getMonth() + 1).padStart(2, '0')}-${String(scannedAt.getDate()).padStart(2, '0')} ${String(scannedAt.getHours()).padStart(2, '0')}:${String(scannedAt.getMinutes()).padStart(2, '0')}`
        : ''

      function stat(label, value, tone) {
        return h('div', { className: 'cc-third-stat', 'data-tone': tone || 'neutral' },
          h('strong', null, formatCount(value)),
          h('span', null, label))
      }

      function renderRow(dep) {
        const checked = selected.has(dep.id)
        const info = versionInfo(dep)
        const picked = chosenVersion(dep)
        const installed = Boolean(info?.installed)
        const busy = Boolean(packing) || Boolean(pulling)
        const buildText = info?.builtAtText
          || (info?.builtAt != null ? formatBuildTime(info.builtAt) : '')
        const buildTitle = [
          '构建时间读取 jar 内的构建信息',
          info?.buildSource ? `来源：${info.buildSource}` : '',
          info?.buildCommit ? `Git：${info.buildCommit}${info.buildBranch ? ` (${info.buildBranch})` : ''}` : '',
        ].filter(Boolean).join(' · ')
        const req = dep.requirement
        const comp = info?.compliance || null
        const unmet = Boolean(req && installed && comp && !comp.ok)
        return h('div', {
          key: dep.id,
          className: 'cc-third-row' + (checked ? ' is-checked' : '') + (unmet ? ' is-unmet' : ''),
        },
        h('label', { className: 'cc-third-check', title: checked ? '取消勾选' : '勾选以打包' },
          h('input', {
            type: 'checkbox',
            checked,
            onChange: () => toggleDep(dep.id),
            'aria-label': `勾选 ${dep.artifactId}`,
          })),
        h('span', { className: 'cc-third-icon' }, h(Icon, { name: 'package', size: 16 })),
        h('div', { className: 'cc-third-main' },
          h('div', { className: 'cc-third-title' },
            h('strong', { title: dep.id }, dep.artifactId),
            (dep.scopes || []).filter(scope => scope !== 'compile').map(scope => (
              h('span', { key: scope, className: 'cc-third-tag' }, scope)
            )),
            h('button', {
              type: 'button',
              className: 'cc-third-reqbtn' + (req ? ' is-set' : '') + (unmet ? ' is-bad' : ''),
              disabled: busy,
              title: req ? '修改这条依赖的版本/构建时间要求' : '为这条依赖设置最低版本/最早构建时间要求',
              onClick: () => openRequirement(dep),
            }, req ? '要求' : '设置要求')),
          h('div', { className: 'cc-third-coords', title: dep.groupId }, dep.groupId),
          h('div', { className: 'cc-third-repos' },
            (dep.repos || []).slice(0, 3).map(repo => (
              h('span', { key: repo, className: 'cc-third-repo', title: `被 ${repo} 使用` }, repo)
            )),
            (dep.repos || []).length > 3
              ? h('span', { className: 'cc-third-more', title: dep.repos.join('\n') }, `+${dep.repos.length - 3}`)
              : null,
            dep.declaredVersions.length
              ? h('span', { className: 'cc-third-declared', title: 'pom.xml 声明的版本' }, `声明 ${dep.declaredVersions.join(' / ')}`)
              : h('span', { className: 'cc-third-declared is-muted' }, '未声明版本')),
          req
            ? h('div', { className: 'cc-third-reqline' },
              h('span', { className: 'cc-third-reqtext' },
                `要求 ${[
                  req.minVersion ? `版本 ≥ ${req.minVersion}` : '',
                  req.minBuiltAtText || req.minBuiltAt ? `构建 ≥ ${req.minBuiltAtText || req.minBuiltAt}` : '',
                ].filter(Boolean).join(' · ')}`),
              installed
                ? (comp?.ok
                  ? h('span', { className: 'cc-third-reqbadge is-ok' }, '满足')
                  : h('span', { className: 'cc-third-reqbadge is-bad', title: (comp?.reasons || []).join('；') }, '不满足'))
                : h('span', { className: 'cc-third-reqbadge is-muted' }, '未缓存'))
            : null,
          req && installed && comp && !comp.ok && comp.reasons?.length
            ? h('div', { className: 'cc-third-reqwhy', title: comp.reasons.join('；') }, comp.reasons.join('；'))
            : null),
        h('div', { className: 'cc-third-version' },
          h('select', {
            className: 'cc-third-select',
            value: picked,
            onChange: event => setChosenVersions(current => ({ ...current, [dep.id]: event.target.value })),
            'aria-label': `${dep.artifactId} 版本`,
            title: '选择要打包的版本',
            disabled: busy || packing === `single:${dep.id}`,
          }, dep.versions.map(item => h('option', { key: item.version, value: item.version },
            `${item.version}${item.declared ? ' · 声明' : ''}${item.installed ? ' · 本地' : ' · 未缓存'}`))),
          installed
            ? h('div', {
              className: 'cc-third-build' + (buildText ? '' : ' is-unknown'),
              title: buildTitle,
            },
            h('span', null, '构建'),
            h('strong', null, buildText || '未识别到构建时间'))
            : null),
        h('div', { className: 'cc-third-status' },
          installed
            ? h('span', { className: 'cc-third-state is-ok', title: `${formatBytes(info?.size || 0)} · 本地 Maven 仓库已有` }, '本地')
            : h('span', { className: 'cc-third-state is-missing', title: '本地 Maven 仓库没有这个版本的 jar' }, '未缓存')),
        h('div', { className: 'cc-third-actions' },
          h('button', {
            type: 'button',
            className: 'cc-btn cc-btn-default cc-btn-sm',
            disabled: busy,
            title: '从远程 Maven 仓库拉取 jar：默认重拉当前版本（同版本重建也会比对 sha1 覆盖本地），也可选版本线最新或全局最新，或在弹窗里点选任一版本',
            onClick: () => openPull(dep),
          }, pulling === dep.id ? '拉取中…' : '拉取最新'),
          h('button', {
            type: 'button',
            className: 'cc-btn cc-btn-default cc-btn-sm',
            disabled: busy || !installed,
            title: installed ? '只把这个 jar 打包到桌面\\更新包' : '本地 Maven 仓库没有这个版本的 jar',
            onClick: () => { void pack([dep], `single:${dep.id}`) },
          }, packing === `single:${dep.id}` ? '打包中…' : '打包')))
      }

      function renderRemotePanel() {
        const busy = Boolean(packing) || Boolean(pulling)
        const warnings = currentRemote?.warnings || []
        const matchedCount = remoteMatches.length
        const localMatches = selectableLocalMatches
        const localCount = localMatches.length
        const renderLocalMatch = match => {
          const checked = selected.has(match.id)
          const info = versionInfo(match) || match.versions?.[0] || null
          const installed = Boolean(info?.installed)
          const buildText = installed
            ? (info?.builtAtText || (info?.builtAt != null ? formatBuildTime(info.builtAt) : ''))
            : ''
          const buildTitle = installed
            ? [
              '构建时间读取 jar 内的构建信息',
              info?.buildSource ? `来源：${info.buildSource}` : '',
              info?.buildCommit ? `Git：${info.buildCommit}${info.buildBranch ? ` (${info.buildBranch})` : ''}` : '',
            ].filter(Boolean).join(' · ')
            : '本地 Maven 仓库还没有这个版本，点「拉取」下载到本地'
          return h('div', { key: `local:${match.id}`, className: 'cc-third-row' + (checked ? ' is-checked' : '') },
            h('label', { className: 'cc-third-check', title: checked ? '取消勾选' : '勾选以打包' },
              h('input', {
                type: 'checkbox',
                checked,
                onChange: () => toggleDep(match.id),
                'aria-label': `勾选 ${match.artifactId}`,
              })),
            h('span', { className: 'cc-third-icon' }, h(Icon, { name: 'package', size: 16 })),
            h('div', { className: 'cc-third-main' },
              h('div', { className: 'cc-third-title' },
                h('strong', { title: match.id }, match.artifactId)),
              h('div', { className: 'cc-third-coords', title: match.groupId }, match.groupId),
              h('div', { className: 'cc-third-repos' },
                h('span', { className: 'cc-third-repo', title: '项目 pom.xml 没有直接声明，但本地 Maven 仓库里有这个构件' }, '本地仓库 · 未在 POM 声明'))),
            h('div', { className: 'cc-third-version' },
              h('select', {
                className: 'cc-third-select',
                value: info?.version || '',
                disabled: busy,
                'aria-label': `${match.artifactId} 本地版本`,
                title: '选择要打包或拉取的版本',
                onChange: event => setChosenVersions(current => ({ ...current, [match.id]: event.target.value })),
              }, (match.versions || []).map(item => h('option', { key: item.version, value: item.version },
                `${item.version} · ${item.installed ? '本地' : '未缓存'}`))),
              h('div', { className: 'cc-third-build' + (buildText ? '' : ' is-unknown'), title: buildTitle },
                h('span', null, '构建'),
                h('strong', null, installed ? (buildText || '未识别到构建时间') : '未缓存'))),
            h('div', { className: 'cc-third-status' },
              installed
                ? h('span', { className: 'cc-third-state is-ok', title: '本地 Maven 仓库已有' }, '本地')
                : h('span', { className: 'cc-third-state is-missing', title: '本地 Maven 仓库还没有这个版本，点「拉取」下载到本地' }, '未缓存')),
            h('div', { className: 'cc-third-actions' },
              h('button', {
                type: 'button',
                className: 'cc-btn cc-btn-default cc-btn-sm',
                disabled: busy || !info,
                title: info
                  ? (installed
                    ? `从远程仓库重新拉取 ${match.groupId}:${match.artifactId}:${info.version} 并覆盖本地 jar（同版本重建包也会更新）`
                    : `从远程仓库拉取 ${match.groupId}:${match.artifactId}:${info.version} 到本地 Maven 仓库`)
                  : '没有可拉取的版本',
                onClick: () => { void pullLocalMatch(match, info) },
              }, pulling === `localpull:${match.id}` ? '拉取中…' : '拉取'),
              h('button', {
                type: 'button',
                className: 'cc-btn cc-btn-default cc-btn-sm',
                disabled: busy || !info || !installed,
                title: !installed ? '先拉取到本地 Maven 仓库' : '只把这个 jar 打包到桌面\\更新包',
                onClick: () => { void pack([match], `local:${match.id}`) },
              }, packing === `local:${match.id}` ? '打包中…' : '打包')))
        }
        return h('div', { className: 'cc-third-remote' },
          h('div', { className: 'cc-third-remote-head' },
            h('div', null,
              h('strong', null, localCount > 0
                ? `POM 未声明，本地 Maven 仓库找到 ${formatCount(localCount)} 个构件${matchedCount > 0 ? ` · 远程仓库 ${formatCount(currentRemote.total || matchedCount)} 个` : ''}`
                : matchedCount > 0
                  ? `本地没有匹配，远程仓库找到 ${formatCount(currentRemote.total || matchedCount)} 个构件`
                  : (remoteLoading ? `正在远程仓库搜索「${query.trim()}」…` : `远程仓库搜索「${query.trim()}」`)),
              h('span', null, currentRemote?.repositories?.length
                ? `已搜索：${currentRemote.repositories.join('、')}`
                : (remoteLoading ? '正在请求 settings.xml / pom.xml 里配置的远程仓库' : '搜索范围：settings.xml / pom.xml 里配置的远程仓库'))),
            h('button', {
              type: 'button',
              className: 'cc-btn cc-btn-default cc-btn-sm',
              disabled: remoteLoading,
              onClick: () => { void runRemoteSearch(query, true) },
            }, remoteLoading ? '搜索中…' : '重新搜索远程')),
          remoteError
            ? h('div', { className: 'cc-search-note is-error', role: 'alert' },
              h(Icon, { name: 'alert', size: 14 }),
              h('span', null, `远程搜索失败：${remoteError}`))
            : null,
          warnings.length
            ? h('div', { className: 'cc-search-note cc-third-warn' },
              h(Icon, { name: 'alert', size: 14 }),
              h('span', null, warnings.slice(0, 2).join(' ')))
            : null,
          remoteLoading && matchedCount === 0 && localCount === 0
            ? h('div', { className: 'cc-third-remote-empty' }, '正在远程仓库里找…')
            : null,
          !remoteLoading && !remoteError && currentRemote && matchedCount === 0 && localCount === 0
            ? h('div', { className: 'cc-third-remote-empty' },
              h('span', null, '远程仓库也没有找到匹配的依赖。'),
              h('span', null, '可以换完整 artifactId、groupId，或用 groupId:artifactId 坐标直接查。'))
            : null,
          localCount > 0
            ? h('div', { className: 'cc-third-list cc-third-remote-list' },
              h('div', { className: 'cc-third-listhead' },
                h('span', null, ''),
                h('span', null, ''),
                h('span', null, `本地 Maven 仓库（${formatCount(localCount)}${currentRemote?.localTruncated ? '，仅显示前 ' + formatCount(localCount) + ' 个' : ''}）`),
                h('span', null, '版本'),
                h('span', null, '状态'),
                h('span', null, '操作')),
              localMatches.map(renderLocalMatch))
            : null,
          matchedCount > 0
            ? h('div', { className: 'cc-third-list cc-third-remote-list' },
              h('div', { className: 'cc-third-listhead' },
                h('span', null, ''),
                h('span', null, ''),
                h('span', null, `远程依赖（${formatCount(matchedCount)}${currentRemote?.truncated ? '，仅显示前 ' + formatCount(matchedCount) + ' 个' : ''}）`),
                h('span', null, '版本'),
                h('span', null, '状态'),
                h('span', null, '操作')),
              remoteMatches.map(match => {
                const picked = remoteChosen[match.id]
                const info = (match.versions || []).find(item => item.version === picked)
                  || match.versions?.[0]
                  || null
                const installed = Boolean(info?.installed)
                return h('div', { key: match.id, className: 'cc-third-row' },
                  h('span', null),
                  h('span', { className: 'cc-third-icon' }, h(Icon, { name: 'package', size: 16 })),
                  h('div', { className: 'cc-third-main' },
                    h('div', { className: 'cc-third-title' },
                      h('strong', { title: match.id }, match.artifactId)),
                    h('div', { className: 'cc-third-coords', title: match.groupId }, match.groupId),
                    h('div', { className: 'cc-third-repos' },
                      (match.sources || []).slice(0, 2).map(source => (
                        h('span', { key: source, className: 'cc-third-repo', title: `来自 ${source}` }, source)
                      )),
                      info?.jarFile && info.jarFile !== `${match.artifactId}-${info.version}.jar`
                        ? h('span', { className: 'cc-third-repo', title: `远程 jar 文件：${info.jarFile}` }, `jar：${info.classifier || info.jarFile}`)
                        : null)),
                  h('div', { className: 'cc-third-version' },
                    h('select', {
                      className: 'cc-third-select',
                      value: info?.version || '',
                      disabled: busy,
                      'aria-label': `${match.artifactId} 远程版本`,
                      onChange: event => setRemoteChosen(current => ({ ...current, [match.id]: event.target.value })),
                    }, (match.versions || []).map(item => h('option', { key: item.version, value: item.version },
                      `${item.version}${item.classifier ? ` · ${item.classifier}` : ''}${item.installed ? ' · 本地' : ' · 未缓存'}`)))),
                  h('div', { className: 'cc-third-status' },
                    installed
                      ? h('span', { className: 'cc-third-state is-ok', title: '本地 Maven 仓库已有' }, '本地')
                      : h('span', { className: 'cc-third-state is-missing', title: '本地 Maven 仓库还没有这个版本' }, '未缓存')),
                  h('div', { className: 'cc-third-actions' },
                    h('button', {
                      type: 'button',
                      className: 'cc-btn cc-btn-default cc-btn-sm',
                      disabled: busy || !info,
                      title: info
                        ? `从远程仓库拉取 ${match.groupId}:${match.artifactId}:${info.version}${info.jarFile ? `（${info.jarFile}）` : ''}`
                        : '没有可拉取的版本',
                      onClick: () => { void pullRemote(match, info) },
                    }, pulling === `remote:${match.id}` ? '拉取中…' : '拉取'),
                    h('button', {
                      type: 'button',
                      className: 'cc-btn cc-btn-default cc-btn-sm',
                      disabled: busy || !installed || !info,
                      title: installed ? '只把这个 jar 打包到桌面\\更新包' : '先拉取到本地 Maven 仓库',
                      onClick: () => { void pack([match], `remote:${match.id}`, info ? { [match.id]: info.version } : {}) },
                    }, packing === `remote:${match.id}` ? '打包中…' : '打包')))
              }))
            : null)
      }

      return h('div', { className: 'cc-third-page' },
        h('div', { className: 'cc-third-head' },
          h('div', null,
            h('span', { className: 'cc-third-kicker' }, '项目依赖检测'),
            h('h2', null, '三方 JAR 包'),
            h('p', { className: 'cc-third-intro' },
              workspace
                ? `扫描 ${shortPath(workspace)} 里的所有 pom.xml，列出项目需要支撑的三方依赖与本地 Maven 仓库可用版本；搜索后勾选，选择版本一键打成 zip 放到桌面\\更新包。`
                : '选择一个工作区后开始检测项目依赖。')),
          h('div', { className: 'cc-third-head-actions' },
            data
              ? h('span', { className: 'cc-third-meta', title: `检测时间 ${data.scannedAt || ''}` },
                `POM ${formatCount(data.pomCount)} · 仓库 ${formatCount(data.repoCount)}${scannedText ? ` · ${scannedText}` : ''}`)
              : null,
            h(Button, {
              size: 'sm',
              icon: 'refresh',
              onClick: () => {
                remoteCache.current.clear()
                remoteSeq.current += 1
                setRemote(null)
                setRemoteError('')
                setRemoteChosen({})
                setReloadTick(tick => tick + 1)
              },
              disabled: !workspace || Boolean(loading),
              title: '重新读取工作区的 pom.xml 和本地 Maven 仓库',
            }, loading ? '检测中…' : '重新检测'))),
        !workspace
          ? h(Empty, { icon: 'package', title: '没有选择工作区', children: '先在右上角选择工作区，再检测三方 jar 包。' })
          : !data && loading
            ? h('div', { className: 'cc-center' }, h(Spinner, { label: '正在检测项目依赖…' }))
            : !data && error
              ? h('div', { className: 'cc-center' },
                h(Empty, { icon: 'alert', title: '检测失败', children: error }),
                h(Button, { size: 'sm', icon: 'refresh', onClick: () => setReloadTick(tick => tick + 1) }, '重试'))
              : data
                ? h(React.Fragment, null,
                  error
                    ? h('div', { className: 'cc-search-note is-error', role: 'alert' },
                      h(Icon, { name: 'alert', size: 14 }),
                      h('span', null, error))
                    : null,
                  data.warnings?.length
                    ? h('div', { className: 'cc-search-note cc-third-warn' },
                      h(Icon, { name: 'alert', size: 14 }),
                      h('span', null, data.warnings.slice(0, 2).join(' ')))
                    : null,
                  h('div', { className: 'cc-third-stats' },
                    stat('三方依赖', data.dependencyCount, 'accent'),
                    stat('本地可用', data.installedCount, 'ok'),
                    stat('POM 文件', data.pomCount),
                    stat('检测仓库', data.repoCount),
                    stat('内部模块已忽略', data.internalArtifactCount),
                    data.requirementCount
                      ? stat('依赖要求', data.requirementCount, data.requirementUnmetCount ? 'bad' : 'accent')
                      : null,
                    data.requirementUnmetCount > 0
                      ? stat('要求未满足', data.requirementUnmetCount, 'bad')
                      : null),
                  h('div', { className: 'cc-third-body' + (selectedRows.length > 0 ? ' has-pick' : '') },
                    h('div', { className: 'cc-third-main' },
                  h('div', { className: 'cc-third-toolbar' },
                    h('label', { className: 'cc-search cc-third-search' },
                      h(Icon, { name: 'search', size: 15 }),
                      h('input', {
                        value: query,
                        onChange: event => setQuery(event.target.value),
                        placeholder: '搜索依赖名、groupId、项目或版本…',
                        'aria-label': '搜索三方 jar 包',
                        spellCheck: false,
                      }),
                      query
                        ? h('button', {
                          type: 'button',
                          className: 'cc-search-clear',
                          onClick: () => setQuery(''),
                          'aria-label': '清空搜索',
                        }, h(Icon, { name: 'close', size: 13 }))
                        : null),
                    h('label', { className: 'cc-third-pickall' },
                      h('input', {
                        type: 'checkbox',
                        checked: allFilteredSelected,
                        ref: element => {
                          if (element) element.indeterminate = !allFilteredSelected && someFilteredSelected
                        },
                        onChange: toggleAllFiltered,
                        disabled: filteredSelectable.size === 0,
                        'aria-label': '全选三方 jar 包',
                      }),
                      h('span', null, keyword
                        ? `全选筛选结果（${formatCount(filteredSelectable.size)}）`
                        : `全选（${formatCount(filteredSelectable.size)}）`)),
                    selectedRows.length > 0
                      ? h('button', {
                        type: 'button',
                        className: 'cc-path-toggle',
                        onClick: clearSelection,
                        disabled: Boolean(packing),
                      }, '清空勾选')
                      : null),
                  note
                    ? h('div', {
                      className: 'cc-search-note cc-third-note' + (note.tone === 'error' ? ' is-error' : ''),
                      role: 'status',
                    },
                    h(Icon, { name: note.tone === 'error' ? 'alert' : 'check', size: 14 }),
                    h('span', null, note.text),
                    note.path
                      ? h('button', {
                        type: 'button',
                        className: 'cc-path-toggle',
                        onClick: () => { void openFolder(note.path) },
                      }, '打开所在位置')
                      : null)
                    : null,
                  filtered.length === 0
                    ? h('div', { className: 'cc-third-empty' },
                      remoteMatches.length === 0
                        ? h(Empty, {
                          icon: keyword ? 'search' : 'package',
                          title: keyword ? '没有匹配的依赖' : '没有检测到三方依赖',
                        }, keyword
                          ? (remoteLoading
                            ? '本地依赖列表里没有，正在远程仓库里找…'
                            : (remoteEligible
                              ? '本地依赖列表里没有匹配，已同时搜索远程仓库；也可以换关键词或改用 groupId:artifactId 坐标。'
                              : '换个关键词试试（输入至少 2 个字符可同时搜索远程仓库）。'))
                          : data.pomCount === 0
                            ? '工作区里没有找到 pom.xml。'
                            : 'pom.xml 里没有直接声明的三方依赖。')
                        : null,
                      keyword && remoteEligible ? renderRemotePanel() : null)
                    : h('div', { className: 'cc-third-list' },
                      h('div', { className: 'cc-third-listhead' },
                        h('span', null, ''),
                        h('span', null, ''),
                        h('span', null, `依赖坐标（${formatCount(filtered.length)}）`),
                        h('span', null, '版本'),
                        h('span', null, '状态'),
                        h('span', null, '操作')),
                      filtered.map(renderRow))),
                    renderSelectedTray()),
                  h('div', { className: 'cc-third-packbar' },
                    h('div', { className: 'cc-third-packinfo' },
                      h('strong', null, selectedRows.length > 0
                        ? `已选 ${formatCount(selectedRows.length)} 个依赖`
                        : '勾选依赖后打包'),
                      h('span', null, selectedRows.length > 0
                        ? (selectedMissing > 0
                          ? `${selectedReady.length} 个本地可用（${formatBytes(selectedBytes)}），${selectedMissing} 个版本未缓存`
                          : `全部本地可用，共 ${formatBytes(selectedBytes)}`)
                        : '选择版本后一键打成 zip 放到桌面\\更新包，zip 内按 artifactId-version.jar 平铺')),
                    h('div', { className: 'cc-third-packactions' },
                      selectedRows.length > 0
                        ? h('button', {
                          type: 'button',
                          className: 'cc-path-toggle',
                          onClick: clearSelection,
                          disabled: Boolean(packing),
                        }, '清空勾选')
                        : null,
                      h(Button, {
                        tone: 'primary',
                        icon: 'download',
                        disabled: selectedRows.length === 0 || Boolean(packing) || Boolean(pulling),
                        onClick: () => { void pack(selectedDeps, 'selected') },
                      }, packing === 'selected'
                        ? '打包中…'
                        : `打包到更新包${selectedRows.length > 0 ? `（${formatCount(selectedRows.length)}）` : ''}`))))
                : null,
        reqEdit
          ? h('div', {
            className: 'cc-overlay',
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': '设置依赖要求',
            onClick: event => { if (event.target === event.currentTarget && !reqEdit.saving) setReqEdit(null) },
          },
          h('div', { className: 'cc-overlay-card cc-req-card' },
            h('div', { className: 'cc-overlay-head' },
              h('div', null,
                h('strong', null, '设置依赖要求'),
                h('p', null, `${reqEdit.groupId}:${reqEdit.artifactId} · 版本必须 ≥ 最低版本，构建时间不早于最早构建时间`)),
              h('button', {
                type: 'button',
                className: 'cc-icon-btn',
                disabled: reqEdit.saving,
                onClick: () => { if (!reqEdit.saving) setReqEdit(null) },
                'aria-label': '关闭依赖要求设置',
              }, h(Icon, { name: 'close', size: 17 }))),
            h('div', { className: 'cc-req-body' },
              h('label', { className: 'cc-req-field' },
                h('span', null, '最低版本（≥）'),
                h('input', {
                  type: 'text',
                  value: reqEdit.minVersion,
                  placeholder: '例如 3.3.2-sp1；留空表示不限版本',
                  spellCheck: false,
                  onChange: event => updateReqEdit({ minVersion: event.target.value, error: '' }),
                })),
              h('label', { className: 'cc-req-field' },
                h('span', null, '最早构建时间（不早于）'),
                h('input', {
                  type: 'text',
                  value: reqEdit.minBuiltAt,
                  placeholder: '例如 2026-10-12 11:23:12；留空表示不限构建时间',
                  spellCheck: false,
                  onChange: event => updateReqEdit({ minBuiltAt: event.target.value, error: '' }),
                })),
              h('p', { className: 'cc-req-hint' },
                '构建时间优先读取 jar 内 MANIFEST.MF 的 Build-Time，其次 build-info.properties、pom.properties、jar 条目时间；比较按本机本地时间。'),
              reqEdit.error
                ? h('p', { className: 'cc-req-error', role: 'alert' }, reqEdit.error)
                : null),
            h('div', { className: 'cc-maven-footer' },
              h('span', { className: 'cc-muted' }, '要求保存在本机 ~/.dsh-codecommit/third-party-requirements.json'),
              h('div', { className: 'cc-inline-actions' },
                dependencies.some(dep => dep.id === `${reqEdit.groupId}:${reqEdit.artifactId}` && dep.requirement)
                  ? h('button', {
                    type: 'button',
                    className: 'cc-btn cc-btn-default',
                    disabled: reqEdit.saving,
                    onClick: () => { void removeRequirement() },
                  }, '删除要求')
                  : null,
                h(Button, {
                  disabled: reqEdit.saving,
                  onClick: () => { if (!reqEdit.saving) setReqEdit(null) },
                }, '取消'),
                h(Button, {
                  tone: 'primary',
                  disabled: reqEdit.saving,
                  onClick: () => { void saveRequirement() },
                }, reqEdit.saving ? '保存中…' : '保存要求')))))
          : null,
        pullEdit
          ? (() => {
            const dep = dependencies.find(item => item.id === pullEdit.depId)
            const localVersions = new Map((dep?.versions || []).map(item => [item.version, item]))
            const seriesText = String(pullEdit.series || '').trim()
            const pinnedVersion = String(pullEdit.pick || '').trim()
            const pinned = Boolean(pinnedVersion)
            const globalMode = pullEdit.global || !seriesText
            const preview = pullEdit.preview
            const pullingThis = Boolean(pullEdit.pulling || pulling === pullEdit.depId)
            const busy = pullingThis || Boolean(packing)
            const matched = preview?.matched || []
            const targetLatest = globalMode ? (preview?.latest || '') : (preview?.matchLatest || '')
            const noMatch = Boolean(preview) && (globalMode ? preview.total === 0 : preview.matchedCount === 0)
            // A pinned version is always pullable: the whole point is re-fetching
            // a rebuilt jar even when it is not the numerically largest one.
            const targetVersion = pinned ? pinnedVersion : targetLatest
            // A pinned version that is not in the remote list is usually a
            // locally copied/repackaged jar: tell the user before they click so
            // the later pull result (alternate groupId or a clear 404) is not a
            // surprise.
            const pinnedMissing = Boolean(pinned && preview && !pullEdit.previewLoading && !noMatch
              && pinnedVersion && !matched.includes(pinnedVersion))
            const canPull = !busy && Boolean(targetVersion)
              && (pinned || (!pullEdit.previewLoading && Boolean(preview) && !noMatch))
            return h('div', {
              className: 'cc-overlay',
              role: 'dialog',
              'aria-modal': 'true',
              'aria-label': '拉取最新 jar 包',
              onClick: event => { if (event.target === event.currentTarget && !pullingThis) setPullEdit(null) },
            },
            h('div', { className: 'cc-overlay-card cc-pull-card' },
              h('div', { className: 'cc-overlay-head' },
                h('div', null,
                  h('strong', null, '拉取最新 jar 包'),
                  h('p', null, `${pullEdit.groupId}:${pullEdit.artifactId} · 当前版本 ${pullEdit.currentVersion || '未选择'}`)),
                h('button', {
                  type: 'button',
                  className: 'cc-icon-btn',
                  disabled: pullingThis,
                  onClick: () => { if (!pullingThis) setPullEdit(null) },
                  'aria-label': '关闭拉取最新弹窗',
                }, h(Icon, { name: 'close', size: 17 }))),
              h('div', { className: 'cc-req-body' },
                h('label', { className: 'cc-req-field' },
                  h('span', null, '版本线（未指定具体版本时，取该版本线下最新的远程版本）'),
                  h('input', {
                    type: 'text',
                    value: pullEdit.series,
                    placeholder: '例如 3.3.2（匹配 3.3.2-sp1、3.3.2-sp2…）；留空表示全部版本',
                    spellCheck: false,
                    disabled: pullEdit.global || pullingThis,
                    onChange: event => updatePullEdit({ series: event.target.value, global: false, pick: '' }),
                  })),
                h('div', { className: 'cc-pull-quick' },
                  pullEdit.currentVersion
                    ? h('button', {
                      type: 'button',
                      className: 'cc-pull-chip' + (pinned && pinnedVersion === pullEdit.currentVersion ? ' is-active' : ''),
                      disabled: busy,
                      title: `直接重新拉取当前版本 ${pullEdit.currentVersion}：同版本远程重建过会重新下载并比对 sha1 覆盖本地文件`,
                      onClick: () => updatePullEdit({
                        series: pullEdit.currentSeries,
                        global: false,
                        pick: pullEdit.currentVersion,
                      }),
                    }, `重拉当前版本 ${pullEdit.currentVersion}`)
                    : null,
                  pullEdit.currentSeries
                    ? h('button', {
                      type: 'button',
                      className: 'cc-pull-chip' + (!pinned && !globalMode && seriesText === pullEdit.currentSeries ? ' is-active' : ''),
                      disabled: busy,
                      title: `只取 ${pullEdit.currentSeries} 系列下的最新版本`,
                      onClick: () => updatePullEdit({ series: pullEdit.currentSeries, global: false, pick: '' }),
                    }, `当前系列 ${pullEdit.currentSeries}`)
                    : null,
                  h('button', {
                    type: 'button',
                    className: 'cc-pull-chip' + (!pinned && globalMode ? ' is-active' : ''),
                    disabled: busy,
                    title: '不限制版本线，直接取远程全部版本里最新的那个',
                    onClick: () => updatePullEdit({ series: '', global: true, pick: '' }),
                  }, '全局最新（不限版本线）')),
                h('label', { className: 'cc-pull-check' },
                  h('input', {
                    type: 'checkbox',
                    checked: !pinned && globalMode,
                    disabled: busy,
                    onChange: event => updatePullEdit(event.target.checked
                      ? { global: true, pick: '' }
                      : { global: false, series: pullEdit.currentSeries || seriesText, pick: '' }),
                  }),
                  h('span', null, '忽略版本线，拉取远程全局最新版本（如 3.3.2-sp1 → 10.1.1-SNAPSHOT）')),
                h('div', { className: 'cc-pull-status' + (pullEdit.previewError ? ' is-error' : '') },
                  preview
                    ? (pullEdit.previewLoading
                      ? '正在刷新远程版本…'
                      : `远程共 ${formatCount(preview.total)} 个版本${preview.latest ? `，全局最新 ${preview.latest}` : ''}`
                        + (globalMode
                          ? ''
                          : ` · 版本线 ${preview.series || seriesText} 匹配 ${formatCount(preview.matchedCount)} 个${preview.matchLatest ? `，最新 ${preview.matchLatest}` : ''}`)
                        + (pinned ? ` · 已指定版本 ${pinnedVersion}` : ''))
                    : pullEdit.previewLoading
                      ? '正在查询远程 Maven 仓库版本…'
                      : (pullEdit.previewError || '')),
                pullEdit.previewError
                  ? h('p', { className: 'cc-req-error', role: 'alert' }, pullEdit.previewError)
                  : null,
                pinnedMissing
                  ? h('p', { className: 'cc-req-hint' },
                    `远程版本列表里没有 ${pinnedVersion}：本地可能是手工复制或旧坐标的包。拉取时会先按当前 groupId 查远程，如果本地 POM 记录了该构件的其他 groupId，会自动改从那里拉取。`)
                  : null,
                noMatch && !pullEdit.previewLoading
                  ? h('p', { className: 'cc-req-error', role: 'alert' },
                    globalMode
                      ? '远程仓库没有返回任何版本，请检查 settings.xml / pom.xml 的仓库与镜像配置。'
                      : `远程仓库没有匹配版本线「${seriesText}」的版本，换一个版本线或勾选全局最新。`)
                  : null,
                matched.length > 0
                  ? h('div', { className: 'cc-pull-versions' },
                    matched.slice(0, 10).map((version, index) => {
                      const local = localVersions.get(version)
                      const picked = pinned && version === pinnedVersion
                      const tags = [
                        index === 0 ? '最新' : '',
                        version === pullEdit.currentVersion ? '当前' : '',
                        local?.installed ? '本地' : (local ? '未缓存' : ''),
                      ].filter(Boolean)
                      return h('button', {
                        key: version,
                        type: 'button',
                        className: 'cc-pull-ver'
                          + (index === 0 ? ' is-latest' : '')
                          + (picked ? ' is-picked' : ''),
                        disabled: busy,
                        'aria-pressed': picked,
                        title: `${local?.builtAtText ? `本地构建时间 ${local.builtAtText} · ` : ''}点击重新拉取 ${version}（同版本重建会覆盖本地）`,
                        onClick: () => updatePullEdit({ pick: version, global: false }),
                      },
                      h('span', null, version),
                      tags.map(tag => h('em', { key: tag, className: 'cc-pull-tag' }, tag)),
                      picked ? h('em', { className: 'cc-pull-tag cc-pull-tag-pick' }, '将拉取') : null)
                    }),
                    preview.matchedCount > matched.slice(0, 10).length
                      ? h('span', { className: 'cc-pull-more' }, `+${formatCount(preview.matchedCount - 10)}`)
                      : null)
                  : null,
                h('p', { className: 'cc-req-hint' },
                  '点击上面任一版本可指定重新拉取（同版本被重建过也会重新下载并比对 sha1，内容变了就覆盖本地）；不指定时，默认重拉当前版本，也可切到版本线最新或全局最新。'),
                pullEdit.error
                  ? h('p', { className: 'cc-req-error', role: 'alert' }, pullEdit.error)
                  : null),
              h('div', { className: 'cc-maven-footer' },
                h('span', { className: 'cc-muted' },
                  targetVersion
                    ? (pinned
                      ? `将拉取：${targetVersion}（指定版本，重新下载并比对 sha1）`
                      : `将拉取：${targetVersion}`)
                    : '正在确定最新版本…'),
                h('div', { className: 'cc-inline-actions' },
                  h(Button, {
                    disabled: busy,
                    onClick: () => { if (!busy) setPullEdit(null) },
                  }, '取消'),
                  h(Button, {
                    tone: 'primary',
                    icon: 'download',
                    disabled: !canPull,
                    onClick: () => { void runPull() },
                  }, pullingThis
                    ? '拉取中…'
                    : targetVersion
                      ? (pinned ? `重新拉取 ${targetVersion}` : `拉取 ${targetVersion}`)
                      : '拉取最新')))))
          })()
          : null)
    }

    const SIM_VIEWPORTS = {
      auto: { label: '自适应', width: 0, height: 0 },
      desktop: { label: '1440×900', width: 1440, height: 900 },
      laptop: { label: '1280×800', width: 1280, height: 800 },
      tablet: { label: '768×1024', width: 768, height: 1024 },
      phone: { label: '390×844', width: 390, height: 844 },
    }

    /**
     * 页面模拟（傻瓜式）：
     *   搜页面 -> 点「一键模拟启动」。
     * 页面目录、URL 前缀、datagrid、接口与 mock 规则由后端按页面路径自动
     * 推导；端口被占用会自动顺延。原来的手动配置收进「高级设置」折叠区。
     */
    function PageSimPane({ workspace, showToast, simTarget, onSimTargetDone }) {
      const [form, setForm] = useRemembered('sim.form', () => ({
        name: '',
        port: '9099',
        basePath: '',
        pagesDir: '',
        upstream: '',
        assetsDir: '',
        frameworkDir: '',
        routePrefixes: [],
        resourcesDirs: [],
        routeSource: '',
        gridId: 'datagrid',
        mockText: '',
      }))
      const [formLoaded, setFormLoaded] = useRemembered('sim.formLoaded', false)
      const [runtime, setRuntime] = useState({
        running: false,
        origin: '',
        basePath: '',
        port: 0,
        pages: [],
        pagesError: '',
        logs: [],
        requestCount: 0,
        cacheHits: 0,
      })
      const [searchInput, setSearchInput] = useRemembered('sim.search', '')
      const [searchMeta, setSearchMeta] = useRemembered('sim.searchMeta', null)
      const [results, setResults] = useRemembered('sim.results', [])
      const [selectedPath, setSelectedPath] = useRemembered('sim.selectedPath', '')
      const [searching, setSearching] = useState(false)
      const [advancedOpen, setAdvancedOpen] = useRemembered('sim.advancedOpen', false)
      const [pageFile, setPageFile] = useRemembered('sim.page', '')
      const [pageQuery, setPageQuery] = useRemembered('sim.query', '')
      const [queryDraft, setQueryDraft] = useState(() => rememberedValue('sim.query', ''))
      const [viewport, setViewport] = useRemembered('sim.viewport', 'auto')
      const [logsOpen, setLogsOpen] = useRemembered('sim.logsOpen', false)
      const [frameTick, setFrameTick] = useState(0)
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      const [notice, setNotice] = useState(null)
      const logRef = useRef(null)
      const searchSeq = useRef(0)

      function syncFormFromConfig(config = {}) {
        setForm(current => ({
          ...current,
          name: config.name || '',
          port: String(config.port ?? 9099),
          basePath: config.basePath || '',
          pagesDir: config.pagesDir || '',
          upstream: config.upstream || '',
          assetsDir: config.assetsDir || '',
          frameworkDir: config.frameworkDir || '',
          routePrefixes: Array.isArray(config.routePrefixes) ? config.routePrefixes : [],
          resourcesDirs: Array.isArray(config.resourcesDirs) ? config.resourcesDirs : [],
          routeSource: config.routeSource || '',
          gridId: config.gridId || 'datagrid',
          mockText: config.mock ? JSON.stringify(config.mock, null, 2) : '',
        }))
      }

      function applyStatus(result) {
        const state = result?.state || {}
        setRuntime({
          running: Boolean(result?.running ?? state.running),
          origin: state.origin || '',
          basePath: result?.config?.basePath || state.basePath || '',
          port: state.port || 0,
          pages: result?.pages || state.pages || [],
          pagesError: result?.pagesError || '',
          logs: state.logs || result?.logs || [],
          requestCount: state.requestCount || 0,
          cacheHits: state.cacheHits || 0,
        })
      }

      function applySearchResult(result, scopeLabel) {
        const pages = Array.isArray(result?.pages) ? result.pages : []
        setResults(pages)
        setSearchMeta({
          query: result?.query || '',
          scope: scopeLabel || '当前工作区',
          total: result?.total ?? pages.length,
          truncated: Boolean(result?.truncated),
          scanTruncated: Boolean(result?.scanTruncated),
          scannedFiles: result?.scannedFiles ?? 0,
          routes: result?.routes || null,
        })
        setSelectedPath(current => {
          if (current && pages.some(page => page.absPath === current)) return current
          const firstReady = pages.find(page => page.ready)
          return firstReady?.absPath || pages[0]?.absPath || ''
        })
      }

      useEffect(() => {
        let active = true
        // Search results belong to the workspace they were found in: switching
        // workspaces (or opening the tab for the first time) must drop the old
        // list and re-search the current workspace, not the saved config dir.
        const changed = pageSimSearchRuntime.key !== workspace
        pageSimSearchRuntime.key = workspace
        if (changed) {
          setResults([])
          setSearchMeta(null)
          setSelectedPath('')
          setPageFile('')
          setSearchInput('')
          setError('')
          setNotice(null)
        }
        const rememberedPages = rememberedState.get('sim.results')
        const openingDirect = Boolean(simTarget?.absPath)
        const shouldSearch = Boolean(workspace)
          && !openingDirect
          && (changed || !Array.isArray(rememberedPages) || rememberedPages.length === 0)
        api('/page-sim/status', {}).then(result => {
          if (!active) return
          // When the tab was opened by right-clicking a file, quickStart is
          // about to start the server; an older "not running" answer must not
          // overwrite the fresh state and kill the status polling.
          if (!openingDirect) applyStatus(result)
          const config = result.config || {}
          if (!rememberedState.get('sim.formLoaded')) syncFormFromConfig(config)
          else setForm(current => {
            // Fill route/resource fields that were saved by a previous run (for
            // example before workspace auto-detection existed) without
            // overwriting anything the user already typed.
            const next = { ...current }
            let changed = false
            if (!current.assetsDir && config.assetsDir) { next.assetsDir = config.assetsDir; changed = true }
            if (!current.frameworkDir && config.frameworkDir) { next.frameworkDir = config.frameworkDir; changed = true }
            if ((!Array.isArray(current.routePrefixes) || current.routePrefixes.length === 0) && Array.isArray(config.routePrefixes) && config.routePrefixes.length > 0) {
              next.routePrefixes = config.routePrefixes
              changed = true
            }
            if ((!Array.isArray(current.resourcesDirs) || current.resourcesDirs.length === 0) && Array.isArray(config.resourcesDirs) && config.resourcesDirs.length > 0) {
              next.resourcesDirs = config.resourcesDirs
              changed = true
            }
            if (!current.routeSource && config.routeSource) { next.routeSource = config.routeSource; changed = true }
            return changed ? next : current
          })
          if (shouldSearch) {
            const seq = ++searchSeq.current
            setSearching(true)
            const query = changed ? '' : String(rememberedState.get('sim.search') || '').trim()
            const scope = `当前工作区 ${shortPath(workspace)}`
            api('/page-sim/search', { workspace, query }).then(found => {
              if (!active || seq !== searchSeq.current) return
              applySearchResult(found, query ? `${scope} · 关键词「${query}」` : scope)
            }).catch(() => {}).finally(() => {
              if (active && seq === searchSeq.current) setSearching(false)
            })
          }
          if (!rememberedState.get('sim.formLoaded')) setFormLoaded(true)
        }).catch(loadError => {
          if (active) setError(loadError.message)
        })
        return () => { active = false }
      }, [workspace])

      // Opened from a file's right-click menu ("页面模拟查看"): start that page
      // directly so there is no need to search for it again in this tab.
      useEffect(() => {
        if (!simTarget?.absPath) return
        const absPath = simTarget.absPath
        const name = shortPath(absPath)
        onSimTargetDone?.()
        void quickStart({ absPath, file: name, fileName: name, title: name, ready: true })
      }, [simTarget?.seq])

      useEffect(() => {
        if (!runtime.running) return undefined
        let active = true
        const timer = setInterval(() => {
          api('/page-sim/status', {}).then(result => {
            if (active && result.running) applyStatus(result)
          }).catch(() => {})
        }, 1800)
        return () => { active = false; clearInterval(timer) }
      }, [runtime.running])

      useEffect(() => {
        const pages = runtime.pages || []
        if (pages.length === 0) return
        if (!pages.some(page => page.file === pageFile)) {
          const selectedBase = selectedPath ? selectedPath.split(/[\\/]/).pop() : ''
          const matched = pages.find(page => page.file === selectedBase)
            || pages.find(page => page.file.split('/').pop() === selectedBase)
            || pages[0]
          setPageFile(matched.file)
          setPageQuery('')
          setQueryDraft('')
        }
      }, [runtime.pages, pageFile])

      useEffect(() => {
        if (!logsOpen || !logRef.current) return
        logRef.current.scrollTop = logRef.current.scrollHeight
      }, [runtime.logs, logsOpen])

      function patchForm(patch) {
        setForm(current => ({ ...current, ...patch }))
      }

      function formConfig() {
        return {
          name: form.name.trim(),
          port: form.port,
          basePath: form.basePath.trim(),
          pagesDir: form.pagesDir.trim(),
          upstream: form.upstream.trim(),
          assetsDir: String(form.assetsDir || '').trim(),
          frameworkDir: String(form.frameworkDir || '').trim(),
          routePrefixes: Array.isArray(form.routePrefixes) ? form.routePrefixes : [],
          resourcesDirs: Array.isArray(form.resourcesDirs) ? form.resourcesDirs : [],
          routeSource: String(form.routeSource || '').trim(),
          gridId: form.gridId.trim() || 'datagrid',
          mock: form.mockText,
        }
      }

      async function runSearch(raw) {
        const query = String(raw ?? searchInput ?? '').trim()
        setSearchInput(query)
        const seq = ++searchSeq.current
        setSearching(true)
        setError('')
        try {
          const result = await api('/page-sim/search', { workspace, query })
          if (seq !== searchSeq.current) return
          applySearchResult(result, query ? `当前工作区的搜索词「${query}」` : '当前工作区')
          if ((result.pages || []).length === 0) {
            const scanned = formatCount(result.scannedFiles || 0)
            setNotice({
              tone: 'error',
              text: result.scanTruncated
                ? `目录较大，只扫描了前 ${scanned} 个 HTML 页面就中断了，可能还有页面没搜到。可以输入更短的关键词或直接搜文件名。`
                : query
                  ? `没有找到包含「${query}」的页面，换个关键词或直接搜文件名试试。`
                  : '当前工作区里没有找到可模拟的 HTML 页面。',
            })
          } else if (!(result.pages || []).some(page => page.ready)) {
            setNotice({
              tone: 'error',
              text: `搜到 ${(result.pages || []).length} 个页面，但都不在 META-INF/resources 这类可访问目录下（可能是文档、静态页或备份），没法一键模拟。换个关键词，或确认页面在模块的 resources 目录里。`,
            })
          } else {
            setNotice(null)
          }
        } catch (searchError) {
          if (seq === searchSeq.current) {
            setError(searchError.message)
            setNotice({ tone: 'error', text: `搜索页面失败：${searchError.message}` })
          }
        } finally {
          if (seq === searchSeq.current) setSearching(false)
        }
      }

      async function quickStart(page) {
        if (!page || busy || searching) return
        setBusy('quick')
        setError('')
        setSelectedPath(page.absPath)
        setNotice({ tone: 'ok', text: `正在自动识别并启动 ${page.title || page.fileName}…` })
        try {
          const result = await api('/page-sim/quick-start', { workspace, absPath: page.absPath })
          applyStatus(result)
          if (result.config) syncFormFromConfig(result.config)
          const file = result.selected?.file || page.file || page.fileName
          setPageFile(file)
          setPageQuery('')
          setQueryDraft('')
          setFrameTick(tick => tick + 1)
          const origin = result.state?.origin || ''
          const basePath = result.config?.basePath || page.basePath || ''
          const reuseText = result.reusedMock ? ' · 复用已有模拟规则' : ' · 已自动生成模拟规则'
          const routeBits = []
          if (result.config?.routePrefixes?.length) routeBits.push(`路由前缀顺序 ${result.config.routePrefixes.join(' → ')}`)
          if (result.config?.resourcesDirs?.length) routeBits.push(`${result.config.resourcesDirs.length} 个模块资源目录`)
          if (result.config?.routeSource) routeBits.push(`读自 ${shortPath(result.config.routeSource)}`)
          const routeText = routeBits.length > 0 ? ` · ${routeBits.join(' · ')}` : ''
          setNotice({ tone: 'ok', text: `已启动：${origin}${basePath}/${file}${reuseText}${routeText}` })
          showToast?.('模拟服务已启动', 'success')
        } catch (startError) {
          setNotice({ tone: 'error', text: `启动失败：${startError.message}` })
          showToast?.(`启动失败：${startError.message}`, 'error')
        } finally {
          setBusy('')
        }
      }

      async function aiStart(page) {
        if (!page || busy || searching) return
        setBusy('ai')
        setError('')
        setSelectedPath(page.absPath)
        setNotice({ tone: 'ok', text: `AI 正在读取「${page.title || page.fileName}」的表格字段并生成模拟数据…` })
        try {
          const result = await api('/page-sim/ai-mock', { workspace, absPath: page.absPath })
          applyStatus(result)
          if (result.config) syncFormFromConfig(result.config)
          const file = result.selected?.file || page.file || page.fileName
          setPageFile(file)
          setPageQuery('')
          setQueryDraft('')
          setFrameTick(tick => tick + 1)
          const origin = result.state?.origin || ''
          const basePath = result.config?.basePath || page.basePath || ''
          const ai = result.ai || {}
          const warnText = ai.warnings?.length ? `（${ai.warnings.join('；')}）` : ''
          setNotice({
            tone: 'ok',
            text: `AI 已生成 ${formatCount(ai.rowCount || 0)} 行模拟数据并启动：${origin}${basePath}/${file} · 模型 ${ai.label || '当前模型'}${warnText}`,
          })
          showToast?.('AI 模拟数据已生成', 'success')
        } catch (aiError) {
          setNotice({ tone: 'error', text: `AI 生成失败：${aiError.message}` })
          showToast?.(`AI 生成失败：${aiError.message}`, 'error')
        } finally {
          setBusy('')
        }
      }

      async function saveConfig() {
        if (busy) return
        setBusy('save')
        setError('')
        try {
          const result = await api('/page-sim/save', { config: formConfig() })
          if (result.config) syncFormFromConfig(result.config)
          setNotice({ tone: 'ok', text: '配置已保存到 ~/.dsh-codecommit/page-sim.json。' })
          showToast?.('页面模拟配置已保存', 'success')
        } catch (saveError) {
          setNotice({ tone: 'error', text: saveError.message })
        } finally {
          setBusy('')
        }
      }

      async function startServer() {
        if (busy) return
        setBusy('start')
        setError('')
        setNotice({ tone: 'ok', text: '正在按高级设置启动模拟服务…' })
        try {
          const result = await api('/page-sim/start', { config: formConfig() })
          applyStatus(result)
          if (result.config) syncFormFromConfig(result.config)
          setFrameTick(tick => tick + 1)
          const origin = result.state?.origin || ''
          setNotice({ tone: 'ok', text: `模拟服务已启动：${origin}${result.config?.basePath || ''}，可直接在下方预览。` })
          showToast?.('模拟服务已启动', 'success')
        } catch (startError) {
          setNotice({ tone: 'error', text: `启动失败：${startError.message}` })
          showToast?.(`启动失败：${startError.message}`, 'error')
        } finally {
          setBusy('')
        }
      }

      async function stopServer() {
        if (busy) return
        setBusy('stop')
        try {
          const result = await api('/page-sim/stop', {})
          applyStatus(result)
          setNotice({ tone: 'ok', text: '模拟服务已停止，内存里的 mock 改动已清空。' })
        } catch (stopError) {
          setNotice({ tone: 'error', text: stopError.message })
        } finally {
          setBusy('')
        }
      }

      async function scanPages() {
        if (busy) return
        try {
          const result = await api('/page-sim/pages', { pagesDir: form.pagesDir.trim() })
          setRuntime(current => ({ ...current, pages: result.pages || [], pagesError: '' }))
          setNotice({ tone: 'ok', text: `在页面目录里找到 ${formatCount((result.pages || []).length)} 个 HTML 页面。` })
        } catch (scanError) {
          setRuntime(current => ({ ...current, pagesError: scanError.message }))
          setNotice({ tone: 'error', text: scanError.message })
        }
      }

      async function openExternal() {
        if (!frameUrl) return
        try {
          const result = await api('/page-sim/open', { url: frameUrl })
          if (!result.opened) setNotice({ tone: 'error', text: result.reason || '打开系统浏览器失败' })
        } catch (openError) {
          setNotice({ tone: 'error', text: openError.message })
        }
      }

      function applyQuery() {
        const next = queryDraft.trim().replace(/^\?/, '')
        setPageQuery(next)
        setFrameTick(tick => tick + 1)
      }

      function selectPage(file) {
        setPageFile(file)
        setPageQuery('')
        setQueryDraft('')
        setFrameTick(tick => tick + 1)
      }

      const pages = runtime.pages || []
      // Pages outside deployable roots (docs, loose static pages, backups) have
      // no URL prefix and cannot be started with one click; hide them from the
      // picker so the list only contains startable pages.
      const detectedRoutes = searchMeta?.routes || null
      const routeParts = []
      if (detectedRoutes?.routeSource) {
        routeParts.push(detectedRoutes.routePrefixes?.length
          ? `路由前缀顺序 ${detectedRoutes.routePrefixes.join(' → ')}`
          : '未配置 productPagePath / projectPagePath')
      }
      if (detectedRoutes?.resourcesCount) routeParts.push(`${detectedRoutes.resourcesCount} 个模块资源目录`)
      const routeHint = detectedRoutes && routeParts.length > 0
        ? (detectedRoutes.routeSource
          ? `已自动读取 ${shortPath(detectedRoutes.routeSource)}：${routeParts.join(' · ')}`
          : `工作区自动识别：${routeParts.join(' · ')}`)
        : ''
      const visibleResults = (results || []).filter(page => page.ready)
      const hiddenResultCount = (results || []).length - visibleResults.length
      const selected = (results || []).find(page => page.absPath === selectedPath) || null
      const activePage = pages.find(page => page.file === pageFile) || null
      const basePath = runtime.basePath || form.basePath.trim() || ''
      const queryClean = String(pageQuery || '').trim().replace(/^\?/, '')
      const pageUrlPath = activePage
        ? `${basePath}/${activePage.file.split('/').map(encodeURIComponent).join('/')}`
        : ''
      const frameUrl = runtime.running && runtime.origin && activePage
        ? `${runtime.origin}${pageUrlPath}${queryClean ? `?${queryClean}` : ''}`
        : ''
      const viewportSpec = SIM_VIEWPORTS[viewport] || SIM_VIEWPORTS.auto
      const iframeStyle = viewportSpec.width
        ? { width: `${viewportSpec.width}px`, height: `${viewportSpec.height}px`, flex: 'none' }
        : { width: '100%', height: 'max(520px, calc(100vh - 300px))' }

      function renderResult(page) {
        const active = page.absPath === selectedPath
        const tags = []
        if (page.actions?.length) tags.push(h('span', { key: 'actions', className: 'cc-sim-tag' }, `${page.actions.length} 个接口`))
        tags.push(h('span', {
          key: 'mock',
          className: page.reuseMock ? 'cc-sim-tag is-ok' : 'cc-sim-tag',
        }, page.reuseMock ? '已有模拟数据' : '自动规则'))
        if (!page.ready) tags.push(h('span', { key: 'adv', className: 'cc-sim-tag is-warn' }, '需高级设置'))
        return h('button', {
          key: page.absPath,
          type: 'button',
          role: 'option',
          'aria-selected': active,
          className: 'cc-sim-result' + (active ? ' is-active' : ''),
          title: page.absPath,
          onClick: () => setSelectedPath(page.absPath),
        },
        h('span', { className: 'cc-sim-result-main' },
          h('strong', null, page.title || page.fileName),
          h('span', { className: 'cc-sim-result-file' }, page.fileName),
          h('span', { className: 'cc-sim-result-path' }, page.absPath)),
        h('span', { className: 'cc-sim-result-tags' }, tags))
      }

      const field = (label, control, hint) => h('label', { className: 'cc-sim-field' },
        h('span', null, label),
        control,
        hint ? h('span', { className: 'cc-sim-hint' }, hint) : null)

      return h('div', { className: 'cc-sim-page' },
        h('div', { className: 'cc-third-head' },
          h('div', null,
            h('span', { className: 'cc-third-kicker' }, '本地页面模拟'),
            h('h2', null, '页面模拟'),
            h('p', { className: 'cc-third-intro' },
              '搜索一个页面，点「一键模拟启动」：系统自动识别页面目录、URL 前缀和接口，直接在这里预览真实页面，不需要手填参数。')),
          h('div', { className: 'cc-third-head-actions' },
            h('span', { className: 'cc-sim-badge' + (runtime.running ? ' is-on' : '') },
              h('i', { className: 'cc-sim-dot' }),
              runtime.running ? `运行中 · ${runtime.origin}` : '未启动'),
            runtime.running
              ? h(Button, {
                size: 'sm',
                disabled: Boolean(busy),
                onClick: () => { void stopServer() },
              }, busy === 'stop' ? '停止中…' : '停止服务')
              : null)),
        error
          ? h('div', { className: 'cc-banner cc-banner-error', role: 'alert' },
            h(Icon, { name: 'alert', size: 16 }),
            h('span', null, error))
          : null,
        notice
          ? h('div', {
            className: 'cc-sim-notice' + (notice.tone === 'error' ? ' is-error' : ''),
            role: 'status',
          },
          h(Icon, { name: notice.tone === 'error' ? 'alert' : 'check', size: 14 }),
          h('span', null, notice.text))
          : null,
        h('section', { className: 'cc-sim-searchcard', 'aria-label': '搜索页面' },
          h('div', { className: 'cc-sim-searchrow' },
            h('span', { className: 'cc-sim-searchicon' }, h(Icon, { name: 'search', size: 18 })),
            h('input', {
              className: 'cc-sim-searchinput',
              type: 'search',
              value: searchInput,
              placeholder: '搜索页面，例如：评价回复、appraise、gys_appraise_list.html',
              spellCheck: false,
              'aria-label': '搜索页面',
              onChange: event => setSearchInput(event.target.value),
              onKeyDown: event => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  void runSearch(searchInput)
                }
              },
            }),
            h(Button, {
              tone: 'primary',
              disabled: searching || Boolean(busy),
              onClick: () => { void runSearch(searchInput) },
            }, searching ? '搜索中…' : '搜索页面')),
          h('div', { className: 'cc-sim-searchhint' },
            searchMeta
              ? `范围：${searchMeta.scope} · 共 ${formatCount(searchMeta.total)} 个页面${searchMeta.truncated && searchMeta.total > results.length ? `（显示前 ${results.length} 个）` : ''}${searchMeta.scanTruncated ? ` · 已扫描 ${formatCount(searchMeta.scannedFiles)} 个 HTML，目录较大可能未覆盖全部` : ''}`
              : (workspace ? `当前工作区：${shortPath(workspace)} · 输入关键词后回车即可搜索` : '打开一个工作区后即可搜索页面')),
          routeHint
            ? h('div', { className: 'cc-sim-routeinfo', title: detectedRoutes?.routeSource || '' },
              h(Icon, { name: 'settings', size: 13 }),
              routeHint)
            : null,
          visibleResults.length > 0
            ? h('div', { className: 'cc-sim-results', role: 'listbox', 'aria-label': '页面搜索结果' },
              visibleResults.map(page => renderResult(page)))
            : (searching
              ? h('div', { className: 'cc-sim-searchhint' }, '正在搜索页面…')
              : null)),
        hiddenResultCount > 0 && visibleResults.length > 0
          ? h('div', { className: 'cc-sim-searchhint' }, `另有 ${hiddenResultCount} 个页面不在可模拟目录（文档/静态页/备份），已隐藏。`)
          : null,
        selected
          ? h('section', { className: 'cc-sim-plan', 'aria-label': '自动配置摘要' },
            h('div', { className: 'cc-sim-planinfo' },
              h('div', { className: 'cc-sim-plankicker' },
                h(Icon, { name: 'sparkle', size: 14 }),
                '参数已自动识别，无需手填'),
              h('strong', { className: 'cc-sim-plantitle' }, selected.title || selected.fileName),
              selected.ready
                ? h('div', { className: 'cc-sim-planmeta' },
                  h('span', null, '访问路径 ', h('code', null, `${selected.basePath}/${selected.file || selected.fileName}`)),
                  h('span', null, '接口 ', h('code', null, selected.actions?.length ? selected.actions.join(' / ') : '未检测到')),
                  h('span', null, selected.reuseMock ? '复用已有模拟数据' : '自动规则（表格先为空，可用 AI 生成数据）'))
                : h('div', { className: 'cc-sim-planmeta' },
                  h('span', null, '这个页面不在可模拟目录里（找不到访问路径），无法一键启动；换一个页面，或在下方「高级设置」里手动填 URL 前缀。'))),
            h('div', { className: 'cc-sim-planactions' },
              h(Button, {
                tone: 'primary',
                disabled: Boolean(busy) || searching || !selected.ready,
                onClick: () => { void quickStart(selected) },
              }, busy === 'quick' ? '启动中…' : (runtime.running ? '重新启动这个页面' : '一键模拟启动')),
              h(Button, {
                disabled: Boolean(busy) || searching || !selected.ready,
                title: '用当前 DSH 模型按页面表格列生成逼真的模拟数据，并直接启动预览',
                onClick: () => { void aiStart(selected) },
              }, busy === 'ai' ? 'AI 生成中…' : 'AI 生成模拟数据')))
          : null,
        h('div', { className: 'cc-sim-advbar' },
          h('button', {
            type: 'button',
            className: 'cc-sim-advtoggle',
            'aria-expanded': advancedOpen,
            onClick: () => setAdvancedOpen(open => !open),
          }, h(Icon, { name: 'settings', size: 13 }),
          advancedOpen ? '收起高级设置（手动调整参数）' : '高级设置（参数已自动填好，一般不用动）'),
          h('span', { className: 'cc-muted' }, '配置保存在 ~/.dsh-codecommit/page-sim.json')),
        advancedOpen
          ? h('section', { className: 'cc-sim-advanced', 'aria-label': '高级设置' },
            h('div', { className: 'cc-sim-advgrid' },
              field('配置名称（可选）', h('input', {
                type: 'text',
                value: form.name,
                placeholder: '例如 评价回复页面模拟',
                spellCheck: false,
                onChange: event => patchForm({ name: event.target.value }),
              })),
              field('页面目录', h('input', {
                type: 'text',
                value: form.pagesDir,
                placeholder: 'D:/项目/.../qdcqjysdscpt/appraise',
                spellCheck: false,
                onChange: event => patchForm({ pagesDir: event.target.value }),
              }), '目录下（含一层子目录）的 .html 会按「URL 前缀 + 相对路径」直接访问。'),
              field('URL 前缀', h('input', {
                type: 'text',
                value: form.basePath,
                placeholder: '/qytpframe_cs/qdcqjysdscpt/appraise',
                spellCheck: false,
                onChange: event => patchForm({ basePath: event.target.value }),
              }), '页面访问地址 = 服务地址 + URL 前缀 + 页面文件名。'),
              field('上游地址（静态资源代理，可选）', h('input', {
                type: 'text',
                value: form.upstream,
                placeholder: 'http://host:port（留空则只跑本地页面和 mock 接口）',
                spellCheck: false,
                onChange: event => patchForm({ upstream: event.target.value }),
              }), '一般留空：框架 JS/CSS 会自动从当前项目本地的 Html/frame/fui 等目录读取，页面接口由本地 mock 响应；只有其他请求需要转发到测试环境时才填写上游地址。'),
              field('端口', h('input', {
                type: 'text',
                value: form.port,
                placeholder: '9099',
                inputMode: 'numeric',
                spellCheck: false,
                onChange: event => patchForm({ port: event.target.value }),
              })),
              field('表格控件 ID', h('input', {
                type: 'text',
                value: form.gridId,
                placeholder: 'datagrid',
                spellCheck: false,
                onChange: event => patchForm({ gridId: event.target.value }),
              })),
              field('模拟规则 JSON（datasets + actions）', h('textarea', {
                value: form.mockText,
                spellCheck: false,
                placeholder: '{\n  "datasets": { "rows": [ { "id": "R1", "name": "示例" } ] },\n  "actions": { "demoListAction": { "list": "rows" } }\n}',
                onChange: event => patchForm({ mockText: event.target.value }),
              })),
              field('路由前缀顺序（按 productPagePath / projectPagePath 顺序）', h('input', {
                type: 'text',
                value: (form.routePrefixes || []).join(', '),
                placeholder: 'ztb, qy, szcg, mall',
                spellCheck: false,
                onChange: event => patchForm({
                  routePrefixes: event.target.value.split(/[,\s;]+/).map(part => part.trim().replace(/^\/+|\/+$/g, '')).filter(Boolean),
                }),
              }), form.routeSource
                ? `自动读自 ${shortPath(form.routeSource)}；访问不带前缀的资源时按此顺序匹配。`
                : '一般不用填：一键模拟启动会自动读取工作区的 epointframe.properties。'),
              field('模块资源目录（每行一个 META-INF/resources）', h('textarea', {
                value: (form.resourcesDirs || []).join('\n'),
                spellCheck: false,
                style: { minHeight: '120px' },
                placeholder: 'D:/项目/模块A/src/main/resources/META-INF/resources\nD:/项目/模块B/src/main/resources/META-INF/resources',
                onChange: event => patchForm({
                  resourcesDirs: event.target.value.split(/\r?\n/).map(part => part.trim()).filter(Boolean),
                }),
              }), '自动扫描工作区内所有模块的 META-INF/resources，按上面的前缀顺序查找页面和静态资源。'),
              field('本地页面资源目录（assetsDir）', h('input', {
                type: 'text',
                value: form.assetsDir,
                placeholder: '自动取页面所在模块的 META-INF/resources',
                spellCheck: false,
                onChange: event => patchForm({ assetsDir: event.target.value }),
              })),
              field('框架静态资源目录（frameworkDir）', h('input', {
                type: 'text',
                value: form.frameworkDir,
                placeholder: '自动查找 Html/frame/fui 所在目录',
                spellCheck: false,
                onChange: event => patchForm({ frameworkDir: event.target.value }),
              }))),
            h('div', { className: 'cc-sim-side-actions' },
              h(Button, {
                size: 'sm',
                disabled: Boolean(busy),
                onClick: () => { void saveConfig() },
              }, busy === 'save' ? '保存中…' : '保存配置'),
              h(Button, {
                size: 'sm',
                disabled: Boolean(busy),
                onClick: () => { void startServer() },
              }, busy === 'start' ? '启动中…' : '用这些参数启动'),
              h(Button, {
                size: 'sm',
                disabled: Boolean(busy) || runtime.running,
                onClick: () => { void scanPages() },
                title: '只扫描页面目录里的 HTML 文件，不启动服务',
              }, '扫描页面')))
          : null,
        h('section', { className: 'cc-sim-stage', 'aria-label': '页面预览' },
          runtime.running
            ? [
              h('div', { key: 'toolbar', className: 'cc-sim-toolbar' },
                h('label', { className: 'cc-sim-pageselect' },
                  h(Icon, { name: 'file', size: 14 }),
                  h('select', {
                    value: activePage?.file || '',
                    disabled: pages.length === 0,
                    'aria-label': '选择要预览的页面',
                    onChange: event => selectPage(event.target.value),
                  }, pages.length === 0
                    ? h('option', { value: '' }, '没有找到页面')
                    : pages.map(page => h('option', { key: page.file, value: page.file },
                      `${page.file}${page.title ? ` · ${page.title}` : ''}`)))),
                h('input', {
                  className: 'cc-sim-query',
                  type: 'text',
                  value: queryDraft,
                  placeholder: '查询参数，如 RowGuid=EVAL-0002',
                  spellCheck: false,
                  'aria-label': '页面查询参数',
                  onChange: event => setQueryDraft(event.target.value),
                  onBlur: applyQuery,
                  onKeyDown: event => { if (event.key === 'Enter') applyQuery() },
                }),
                h('button', {
                  type: 'button',
                  className: 'cc-btn cc-btn-default cc-btn-sm',
                  disabled: !frameUrl,
                  title: '重新加载当前页面',
                  onClick: () => setFrameTick(tick => tick + 1),
                }, h(Icon, { name: 'refresh', size: 13 }), '刷新'),
                h('button', {
                  type: 'button',
                  className: 'cc-btn cc-btn-default cc-btn-sm',
                  disabled: !frameUrl,
                  title: '在系统浏览器中打开当前页面',
                  onClick: () => { void openExternal() },
                }, '新窗口打开')),
              h('div', { key: 'subbar', className: 'cc-sim-subbar' },
                h('span', { className: 'cc-sim-url', title: frameUrl }, frameUrl || '选择页面后显示预览地址'),
                h('div', { className: 'cc-sim-viewports', role: 'group', 'aria-label': '预览尺寸' },
                  Object.entries(SIM_VIEWPORTS).map(([key, spec]) => h('button', {
                    key,
                    type: 'button',
                    className: 'cc-sim-chip' + (viewport === key ? ' is-active' : ''),
                    onClick: () => setViewport(key),
                  }, spec.label)))),
              h('div', { key: 'body', className: 'cc-sim-stagebody' },
                pages.length === 0
                  ? h('div', { className: 'cc-sim-placeholder' },
                    h(Icon, { name: 'file', size: 28 }),
                    h('strong', null, '页面目录里没有 HTML 文件'),
                    h('p', null, runtime.pagesError || '确认「页面目录」填的是包含 .html 的文件夹，修改后重新启动。'))
                  : h('div', { className: 'cc-sim-viewportwrap' },
                    h('iframe', {
                      key: `sim-frame:${frameTick}`,
                      className: 'cc-sim-frame',
                      src: frameUrl,
                      style: iframeStyle,
                      title: '页面模拟预览',
                      allow: 'clipboard-read; clipboard-write',
                    }))),
              h('div', { key: 'logbar', className: 'cc-sim-logbar' },
                h('span', null,
                  `请求 ${formatCount(runtime.requestCount)} · 缓存命中 ${formatCount(runtime.cacheHits)} · 页面 ${formatCount(pages.length)} 个`),
                h('button', {
                  type: 'button',
                  className: 'cc-path-toggle',
                  onClick: () => setLogsOpen(open => !open),
                }, logsOpen ? '收起请求日志' : `请求日志${(runtime.logs || []).length ? `（${runtime.logs.length}）` : ''}`)),
              logsOpen
                ? h('div', { key: 'logs', className: 'cc-sim-logs', ref: logRef },
                  (runtime.logs || []).length > 0
                    ? runtime.logs.join('\n')
                    : '暂无请求日志（打开页面后会显示 ACTION / SAVED / PROXY / PAGE 记录）')
                : null,
            ]
            : h('div', { className: 'cc-sim-placeholder' },
              h(Icon, { name: 'monitor', size: 30 }),
              h('strong', null, '两步完成页面预览'),
              h('p', null, '① 在上方搜索并选中一个页面；② 点「一键模拟启动」。页面目录、URL 前缀、接口和模拟规则会自动填好，预览会直接出现在这里。'))))
    }

    // ---- 常用表维护 tab -----------------------------------------------------
    const COMMON_TABLE_SOURCE_LABELS = { database: '数据库', code: '代码', manual: '手动' }
    const COMMON_DB_TYPE_LABELS = { kingbase: 'Kingbase（人大金仓）', postgres: 'PostgreSQL', mysql: 'MySQL' }
    const COMMON_DB_DEFAULT_PORTS = { kingbase: '54321', postgres: '5432', mysql: '3306' }

    function formatCommonTime(value) {
      if (!value) return ''
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return String(value)
      return date.toLocaleString('zh-CN', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      })
    }

    function columnsToDraft(columns) {
      return (Array.isArray(columns) ? columns : [])
        .map(column => [column.name, column.type || '', column.comment || ''].join(' | ').trim())
        .join('\n')
    }

    function parseColumnDraft(value) {
      const columns = []
      for (const rawLine of String(value || '').split(/\r?\n/)) {
        const line = rawLine.trim()
        if (!line) continue
        const parts = line.split('|').map(part => part.trim())
        const name = parts[0] || ''
        if (!name) continue
        columns.push({ name, type: parts[1] || 'varchar(255)', comment: parts[2] || '', nullable: true })
      }
      return columns
    }

    function CommonTablesPane({ workspace, showToast }) {
      const [query, setQuery] = useRemembered('commons.query', '')
      const [data, setData] = useState(null)
      const [loading, setLoading] = useState(false)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState(null)
      const [busy, setBusy] = useState('')
      const [expanded, setExpanded] = useState(() => new Set())
      const [selected, setSelected] = useState(() => new Set())
      const [visibleLimit, setVisibleLimit] = useState(120)
      const [dbOpen, setDbOpen] = useState(false)
      const [dbForm, setDbForm] = useState({
        type: 'kingbase',
        host: '127.0.0.1',
        port: '54321',
        database: '',
        user: '',
        password: '',
        schema: '',
      })
      const [dbHasPassword, setDbHasPassword] = useState(false)
      const [dbTesting, setDbTesting] = useState(false)
      const [dbSaving, setDbSaving] = useState(false)
      const [dbTest, setDbTest] = useState(null)
      const [editor, setEditor] = useState(null)
      const [savingEditor, setSavingEditor] = useState(false)
      const abortRef = useRef(null)
      const runtime = useRef({ key: '' })

      async function load() {
        if (!workspace) {
          setData(null)
          return
        }
        setLoading(true)
        setError('')
        try {
          const result = await api(`/common-tables?workspace=${encodeURIComponent(workspace)}`)
          const db = result.database || {}
          setData(result)
          setDbHasPassword(Boolean(db.hasPassword))
          setDbForm(current => ({
            type: db.type || 'kingbase',
            host: db.host || '127.0.0.1',
            port: db.port ? String(db.port) : (COMMON_DB_DEFAULT_PORTS[db.type] || '54321'),
            database: db.database || '',
            user: db.user || '',
            password: '',
            schema: db.schema || '',
          }))
        } catch (loadError) {
          setError(loadError.message || '读取常用表失败。')
        } finally {
          setLoading(false)
        }
      }

      useEffect(() => {
        if (runtime.current.key !== workspace) {
          runtime.current.key = workspace
          setNotice(null)
          setError('')
          setEditor(null)
          setExpanded(new Set())
          setSelected(new Set())
          setVisibleLimit(120)
          setDbTest(null)
          setData(null)
        }
        void load()
        return () => {
          if (abortRef.current) abortRef.current.abort()
        }
      }, [workspace])

      const tables = Array.isArray(data?.tables) ? data.tables : []
      const keyword = query.trim().toLowerCase()
      const filtered = useMemo(() => {
        if (!keyword) return tables
        const terms = keyword.split(/\s+/).filter(Boolean)
        return tables.filter(table => {
          const haystack = [
            table.name,
            table.schema,
            table.className,
            table.comment,
            table.aiDescription,
            ...(Array.isArray(table.columns) ? table.columns : []).flatMap(column => [column.name, column.type, column.comment]),
          ].filter(Boolean).join('\n').toLowerCase()
          return terms.every(term => haystack.includes(term))
        })
      }, [data, keyword])

      const dbTypes = Array.isArray(data?.dbTypes) && data.dbTypes.length > 0 ? data.dbTypes : ['kingbase', 'postgres', 'mysql']
      const configured = Boolean(data?.database?.configured)
      const syncMode = data?.sync?.mode || 'local'
      const tableSelectKey = table => `${String(table.schema || '').toLowerCase()}.${String(table.name || '').toLowerCase()}`
      // Only count selections that still exist (after refresh / delete / reload).
      const selectedTables = tables.filter(table => selected.has(tableSelectKey(table)))
      const selectedCount = selectedTables.length
      const allFilteredSelected = filtered.length > 0 && filtered.every(table => selected.has(tableSelectKey(table)))

      function buildDbPayload() {
        const payload = {
          type: dbForm.type,
          host: String(dbForm.host || '').trim(),
          port: String(dbForm.port || '').trim(),
          database: String(dbForm.database || '').trim(),
          user: String(dbForm.user || '').trim(),
          schema: String(dbForm.schema || '').trim(),
        }
        if (dbForm.password !== '') payload.password = dbForm.password
        return payload
      }

      async function runAction(kind) {
        if (!workspace || busy) return
        if (kind === 'link' && !configured) {
          setDbOpen(true)
          setNotice({ tone: 'error', text: '还没有配置当前项目的数据库连接，先在下面填好并保存，再点「链接数据库」。' })
          return
        }
        setBusy(kind)
        setNotice(null)
        setError('')
        const controller = new AbortController()
        abortRef.current = controller
        try {
          const result = kind === 'link'
            ? await api('/common-tables/link-db', { workspace }, controller.signal)
            : await api('/common-tables/scan-code', { workspace }, controller.signal)
          setData(current => ({ ...(current || {}), ...result, database: current?.database || null }))
          const summary = result.summary || {}
          const total = summary.total ?? (result.tables || []).length
          const parts = []
          if (kind === 'link') {
            parts.push(`从 ${result.dbLabel || '数据库'} 读取前 ${summary.incoming ?? 0} 张表：新增 ${summary.added || 0}、覆盖 ${summary.replaced || 0}、跳过 ${summary.skipped || 0}（共 ${total} 张）`)
            if (result.aiAnalyzed) parts.push(`AI 分析了 ${result.aiAnalyzed} 张表的用途`)
            else if (result.aiWarning) parts.push(result.aiWarning)
          } else {
            const stats = result.stats || {}
            parts.push(`检索到 ${stats.tables ?? summary.incoming ?? 0} 张实体表（扫描 ${stats.javaFiles ?? 0} 个 Java 文件）：新增 ${summary.added || 0}、更新 ${summary.replaced || 0}、保留数据库版本 ${summary.keptDatabase || 0}${summary.skipped ? `、跳过 ${summary.skipped}` : ''}（共 ${total} 张）`)
            if (summary.keptDatabase > 0) parts.push('同名表以数据库结构为准，未被代码结构覆盖')
          }
          if (result.warning) parts.push(result.warning)
          if (result.sync?.mode === 'git') parts.push(result.sync.pending ? '约 30 秒后自动提交到 Git' : '已保存，可到设置里立即同步')
          else parts.push('当前为本地存储，未同步到 Git')
          setNotice({ tone: 'ok', text: parts.join('；') })
          setVisibleLimit(120)
        } catch (actionError) {
          if (actionError?.name === 'AbortError') setNotice({ tone: 'error', text: '已取消。' })
          else setNotice({ tone: 'error', text: actionError.message || '操作失败。' })
        } finally {
          abortRef.current = null
          setBusy('')
        }
      }

      async function refreshFromDb(targets) {
        if (!workspace || busy) return
        const list = (Array.isArray(targets) ? targets : []).filter(item => item?.name)
        if (list.length === 0) {
          setNotice({ tone: 'error', text: '先勾选要查库更新的表，或直接用每行右侧的「查库更新」。' })
          return
        }
        if (!configured) {
          setDbOpen(true)
          setNotice({ tone: 'error', text: '还没有配置当前项目的数据库连接，先在下面填好并保存，再点「查库更新」。' })
          return
        }
        setBusy('refresh')
        setNotice(null)
        setError('')
        try {
          const result = await api('/common-tables/refresh', {
            workspace,
            tables: list.map(item => ({ name: item.name, schema: item.schema || '' })),
          })
          setData(current => (current ? { ...current, tables: result.tables, updatedAt: result.updatedAt, path: result.path, sync: result.sync } : current))
          const summary = result.summary || {}
          const parts = [`已按数据库 ${result.dbLabel || ''} 更新 ${summary.refreshed ?? 0} 张表的结构`]
          if (summary.added > 0) parts.push(`新增 ${summary.added} 张`)
          if (Array.isArray(result.missing) && result.missing.length > 0) {
            parts.push(`数据库里没找到：${result.missing.join('、')}（这些表未更新）`)
          }
          if (result.sync?.mode === 'git') parts.push(result.sync.pending ? '约 30 秒后自动提交到 Git' : '已保存，可到设置里立即同步')
          else parts.push('当前为本地存储，未同步到 Git')
          setNotice({ tone: result.missing?.length ? 'error' : 'ok', text: parts.join('；') })
          setSelected(current => {
            const next = new Set(current)
            for (const item of list) next.delete(tableSelectKey(item))
            return next
          })
        } catch (refreshError) {
          if (refreshError?.name === 'AbortError') setNotice({ tone: 'error', text: '已取消。' })
          else setNotice({ tone: 'error', text: refreshError.message || '查库更新失败。' })
        } finally {
          setBusy('')
        }
      }

      async function saveDatabase() {
        if (!workspace) return
        setDbSaving(true)
        setDbTest(null)
        try {
          const result = await api('/common-tables/database/save', { workspace, config: buildDbPayload() })
          setData(current => (current ? { ...current, database: result.config } : current))
          setDbHasPassword(Boolean(result.config?.hasPassword))
          setDbForm(current => ({ ...current, password: '' }))
          setNotice({ tone: 'ok', text: `数据库连接已保存（仅本机）：${result.config?.label || ''}` })
        } catch (saveError) {
          setNotice({ tone: 'error', text: saveError.message || '保存数据库连接失败。' })
        } finally {
          setDbSaving(false)
        }
      }

      async function testDatabase() {
        if (!workspace) return
        setDbTesting(true)
        setDbTest(null)
        try {
          const result = await api('/common-tables/database/test', { workspace, config: buildDbPayload() })
          setDbTest({ ok: true, message: result.message || '连接成功' })
        } catch (testError) {
          setDbTest({ ok: false, message: testError.message || '连接失败' })
        } finally {
          setDbTesting(false)
        }
      }

      function openEditor(table) {
        if (!table) {
          setEditor({
            mode: 'new',
            originalName: '',
            originalSchema: '',
            name: '',
            schema: '',
            comment: '',
            aiDescription: '',
            columns: '',
            source: 'manual',
          })
          return
        }
        setEditor({
          mode: 'edit',
          originalName: table.name,
          originalSchema: table.schema || '',
          name: table.name,
          schema: table.schema || '',
          comment: table.comment || '',
          aiDescription: table.aiDescription || '',
          columns: columnsToDraft(table.columns),
          source: table.source || 'manual',
        })
      }

      async function saveEditor() {
        if (!editor) return
        const name = editor.name.trim()
        if (!name) {
          setNotice({ tone: 'error', text: '表名不能为空。' })
          return
        }
        setSavingEditor(true)
        try {
          const result = await api('/common-tables/save-table', {
            workspace,
            originalName: editor.originalName || '',
            originalSchema: editor.originalSchema || '',
            table: {
              name,
              schema: editor.schema.trim(),
              comment: editor.comment.trim(),
              aiDescription: editor.aiDescription.trim(),
              columns: parseColumnDraft(editor.columns),
              source: editor.source || 'manual',
            },
          })
          setData(current => (current ? { ...current, tables: result.tables, updatedAt: result.updatedAt, path: result.path, sync: result.sync } : current))
          setEditor(null)
          setNotice({ tone: 'ok', text: `已保存常用表「${name}」${result.sync?.mode === 'git' ? '，约 30 秒后自动提交到 Git' : '（本地存储）'}` })
        } catch (saveError) {
          setNotice({ tone: 'error', text: saveError.message || '保存失败。' })
        } finally {
          setSavingEditor(false)
        }
      }

      async function deleteTable(table) {
        const confirmed = typeof window !== 'undefined' && typeof window.confirm === 'function'
          ? window.confirm(`确认从当前项目的常用表里删除「${table.name}」？`)
          : true
        if (!confirmed) return
        try {
          const result = await api('/common-tables/delete-table', {
            workspace,
            name: table.name,
            schema: table.schema || '',
          })
          setData(current => (current ? { ...current, tables: result.tables, updatedAt: result.updatedAt, path: result.path, sync: result.sync } : current))
          showToast?.(`已删除常用表「${table.name}」`, 'success')
        } catch (deleteError) {
          setNotice({ tone: 'error', text: deleteError.message || '删除失败。' })
        }
      }

      function field(label, control, span = false, help = '', plain = false) {
        return h(plain ? 'div' : 'label', { className: 'cc-config-field' + (span ? ' cc-config-span2' : '') + (plain ? ' cc-config-field-plain' : '') },
          h('span', null, label),
          control,
          help ? h('small', null, help) : null)
      }

      function renderTableCard(table) {
        const key = `${String(table.schema || '').toLowerCase()}.${String(table.name || '').toLowerCase()}`
        const open = expanded.has(key)
        const columns = Array.isArray(table.columns) ? table.columns : []
        return h('article', { className: 'cc-common-item' + (open ? ' is-open' : '') + (selected.has(key) ? ' is-selected' : ''), key },
          h('div', { className: 'cc-common-itemhead' },
            h('input', {
              type: 'checkbox',
              className: 'cc-common-check',
              checked: selected.has(key),
              disabled: Boolean(busy),
              'aria-label': `选择表 ${table.name}`,
              title: '勾选后可批量查库更新',
              onClick: event => event.stopPropagation(),
              onChange: event => {
                const checked = event.target.checked
                setSelected(current => {
                  const next = new Set(current)
                  if (checked) next.add(key)
                  else next.delete(key)
                  return next
                })
              },
            }),
            h('button', {
              type: 'button',
              className: 'cc-common-toggle',
              'aria-expanded': open,
              onClick: () => setExpanded(current => {
                const next = new Set(current)
                if (next.has(key)) next.delete(key)
                else next.add(key)
                return next
              }),
              title: open ? '收起字段' : '展开字段',
            },
            h(Icon, { name: 'chevron', size: 13, className: 'cc-common-chev' + (open ? ' is-open' : '') }),
            h('strong', { className: 'cc-common-name' }, table.name),
            table.schema && table.schema !== 'public' && table.schema !== 'dbo'
              ? h('span', { className: 'cc-common-schema' }, table.schema)
              : null),
            h('span', { className: 'cc-common-source', 'data-source': table.source || 'manual' },
              COMMON_TABLE_SOURCE_LABELS[table.source] || '手动'),
            h('span', { className: 'cc-common-colcount' }, `${columns.length} 列`),
            h('div', { className: 'cc-common-itemactions' },
              h('button', {
                type: 'button',
                className: 'cc-link-button',
                disabled: Boolean(busy),
                onClick: () => { void refreshFromDb([table]) },
                title: '从当前项目的数据库重新读取这张表的字段结构并保存（保留已有 AI 业务说明）',
              }, busy === 'refresh' ? '更新中…' : '查库更新'),
              h('button', { type: 'button', className: 'cc-link-button', disabled: Boolean(busy), onClick: () => openEditor(table) }, '编辑'),
              h('button', { type: 'button', className: 'cc-link-button is-danger', onClick: () => { void deleteTable(table) } }, '删除'))),
          table.aiDescription || table.comment
            ? h('p', { className: 'cc-common-desc' },
              table.aiDescription || table.comment,
              table.aiDescription && table.comment ? h('span', { className: 'cc-muted' }, `（表注释：${table.comment}）`) : null)
            : null,
          open
            ? h('div', { className: 'cc-common-detail' },
              columns.length === 0
                ? h('div', { className: 'cc-muted' }, '没有字段信息，可点「编辑」补充列结构。')
                : h('div', { className: 'cc-common-cols' },
                  h('div', { className: 'cc-common-colrow cc-common-colhead' },
                    h('span', null, '字段'),
                    h('span', null, '类型'),
                    h('span', null, '说明')),
                  columns.map(column => h('div', { className: 'cc-common-colrow', key: column.name },
                    h('code', null, column.name),
                    h('span', { className: 'cc-common-coltype' }, column.type || ''),
                    h('span', { className: 'cc-common-colcomment' }, column.comment || '')))),
              h('div', { className: 'cc-common-meta' },
                table.className ? h('span', null, `实体类 ${table.className}`) : null,
                table.file ? h('span', null, `文件 ${table.file}`) : null,
                table.updatedAt ? h('span', null, `更新 ${formatCommonTime(table.updatedAt)}`) : null))
            : null)
      }

      const gitHint = syncMode === 'git'
        ? (data?.sync?.pending ? '已启用 Git 同步：改动已保存，稍后自动提交' : '已启用 Git 同步：改动保存后自动提交')
        : '当前为本地存储，未同步到 Git（可在设置里切到 Git 仓库）'

      return h('div', { className: 'cc-common' },
        h('section', { className: 'cc-sim-searchcard cc-common-search', 'aria-label': '搜索常用表' },
          h('div', { className: 'cc-sim-searchrow' },
            h('span', { className: 'cc-sim-searchicon' }, h(Icon, { name: 'search', size: 20 })),
            h('input', {
              className: 'cc-sim-searchinput cc-common-searchinput',
              type: 'search',
              value: query,
              placeholder: '搜索常用表：表名、注释、AI 业务说明、字段名…',
              spellCheck: false,
              'aria-label': '搜索常用表',
              onChange: event => {
                setQuery(event.target.value)
                setVisibleLimit(120)
              },
            }),
            query
              ? h(Button, {
                size: 'sm',
                onClick: () => {
                  setQuery('')
                  setVisibleLimit(120)
                },
              }, '清空')
              : null),
          h('div', { className: 'cc-sim-searchhint' },
            workspace
              ? `项目：${data?.name || shortPath(workspace)} · 常用表 ${formatCount(tables.length)} 张${keyword ? ` · 匹配 ${formatCount(filtered.length)} 张` : ''} · ${gitHint}`
              : '先在右上角选择一个工作区，再维护该项目的常用表。'),
          data?.path
            ? h('div', { className: 'cc-common-file' },
              h(Icon, { name: 'file', size: 13 }),
              h('code', null, data.path))
            : null),

        h('div', { className: 'cc-common-toolbar' },
          h(Button, {
            tone: 'primary',
            icon: 'database',
            disabled: Boolean(busy) || loading || !workspace,
            onClick: () => { void runAction('link') },
            title: '手动触发：连接当前项目的数据库，按使用频率取前 100 张表并用 AI 分析表用途后保存',
          }, busy === 'link' ? '读取数据库并分析中…' : '链接数据库'),
          h(Button, {
            icon: 'search',
            disabled: Boolean(busy) || loading || !workspace,
            onClick: () => { void runAction('scan') },
            title: '手动触发：扫描项目实体类模拟表结构；同名表以数据库中的结构为准',
          }, busy === 'scan' ? '检索实体类中…' : '检索代码'),
          busy ? h(Button, { size: 'sm', onClick: () => { abortRef.current?.abort() } }, '取消') : null,
          h(Button, {
            size: 'sm',
            disabled: !workspace || Boolean(busy) || filtered.length === 0,
            onClick: () => setSelected(current => {
              const next = new Set(current)
              for (const table of filtered) {
                const key = tableSelectKey(table)
                if (allFilteredSelected) next.delete(key)
                else next.add(key)
              }
              return next
            }),
            title: allFilteredSelected ? '取消选择当前筛选出的表' : '选中当前筛选出的全部表',
          }, allFilteredSelected ? '取消全选' : `全选${keyword ? '当前' : ''}`),
          selectedCount > 0
            ? h(Button, {
              size: 'sm',
              disabled: Boolean(busy),
              onClick: () => setSelected(new Set()),
              title: '清除已勾选的表',
            }, '清除选择')
            : null,
          h(Button, {
            size: 'sm',
            icon: 'refresh',
            disabled: !workspace || Boolean(busy) || selectedCount === 0,
            onClick: () => { void refreshFromDb(selectedTables) },
            title: '手动触发：从当前项目的数据库重新读取所选表的字段结构并保存；保留已有 AI 业务说明',
          }, busy === 'refresh' ? '查库更新中…' : `查库更新${selectedCount ? `（${selectedCount}）` : ''}`),
          selectedCount > 0
            ? h('span', { className: 'cc-common-selectinfo' }, `已选 ${selectedCount} 张`)
            : null,
          h('span', { className: 'cc-common-toolbar-gap' }),
          h(Button, {
            size: 'sm',
            icon: 'plus',
            disabled: !workspace || Boolean(busy),
            onClick: () => openEditor(null),
          }, '手动新增表'),
          h(Button, {
            size: 'sm',
            icon: 'settings',
            onClick: () => setDbOpen(open => !open),
          }, dbOpen ? '收起数据库配置' : '数据库配置'),
          h('span', { className: 'cc-common-dbstate' + (configured ? ' is-ok' : '') },
            h(Icon, { name: configured ? 'check' : 'alert', size: 13 }),
            configured ? (data?.database?.label || '数据库已配置') : '当前项目未配置数据库')),

        notice
          ? h('div', { className: 'cc-common-notice is-' + (notice.tone || 'ok'), role: 'status' },
            h(Icon, { name: notice.tone === 'error' ? 'alert' : 'check', size: 14 }),
            h('span', null, notice.text))
          : null,
        error
          ? h('div', { className: 'cc-banner cc-banner-error', role: 'alert' },
            h(Icon, { name: 'alert', size: 16 }),
            h('span', null, error))
          : null,

        dbOpen
          ? h('section', { className: 'cc-common-card', 'aria-label': '数据库连接配置' },
            h('div', { className: 'cc-config-section-head' },
              h('h3', null, '当前项目的数据库连接'),
              h('span', { className: 'cc-muted' }, '仅保存在本机，不会同步到 Git')),
            h('div', { className: 'cc-config-grid' },
              field('数据库类型', h(SearchableSelect, {
                className: 'cc-dbtype-select',
                value: dbForm.type,
                options: dbTypes.map(type => ({
                  value: type,
                  label: COMMON_DB_TYPE_LABELS[type] || type,
                  hint: `默认端口 ${COMMON_DB_DEFAULT_PORTS[type] || '—'}`,
                })),
                onChange: type => {
                  setDbForm(current => ({
                    ...current,
                    type,
                    port: COMMON_DB_DEFAULT_PORTS[type] || current.port,
                  }))
                  setDbTest(null)
                },
                icon: 'database',
                placeholder: '选择数据库类型',
                ariaLabel: '数据库类型',
                searchable: false,
                emptyText: '没有可选的数据库类型',
              }), false, '', true),
              field('主机', h('input', {
                type: 'text',
                value: dbForm.host,
                spellCheck: false,
                placeholder: '127.0.0.1',
                onChange: event => setDbForm(current => ({ ...current, host: event.target.value })),
              })),
              field('端口', h('input', {
                type: 'text',
                value: dbForm.port,
                inputMode: 'numeric',
                spellCheck: false,
                placeholder: COMMON_DB_DEFAULT_PORTS[dbForm.type] || '54321',
                onChange: event => setDbForm(current => ({ ...current, port: event.target.value })),
              })),
              field('数据库名', h('input', {
                type: 'text',
                value: dbForm.database,
                spellCheck: false,
                placeholder: '例如 mall_db',
                onChange: event => setDbForm(current => ({ ...current, database: event.target.value })),
              })),
              field('用户名', h('input', {
                type: 'text',
                value: dbForm.user,
                spellCheck: false,
                onChange: event => setDbForm(current => ({ ...current, user: event.target.value })),
              })),
              field('密码', h('input', {
                type: 'password',
                value: dbForm.password,
                placeholder: dbHasPassword ? '已保存（留空表示不修改）' : '输入密码',
                autoComplete: 'off',
                onChange: event => setDbForm(current => ({ ...current, password: event.target.value })),
              })),
              field('Schema（可选）', h('input', {
                type: 'text',
                value: dbForm.schema,
                spellCheck: false,
                placeholder: '留空取全部用户 schema',
                onChange: event => setDbForm(current => ({ ...current, schema: event.target.value })),
              }), true)),
            h('div', { className: 'cc-common-toolbar' },
              h(Button, {
                size: 'sm',
                tone: 'primary',
                icon: 'check',
                onClick: () => { void saveDatabase() },
                disabled: dbSaving || dbTesting || !workspace,
              }, dbSaving ? '保存中…' : '保存连接'),
              h(Button, {
                size: 'sm',
                icon: 'cloud',
                onClick: () => { void testDatabase() },
                disabled: dbTesting || dbSaving || !workspace,
              }, dbTesting ? '测试中…' : '测试连接'),
              h('span', { className: 'cc-muted cc-common-path' },
                data?.databasePath ? `本机文件：${data.databasePath}` : '')),
            dbTest
              ? h('div', { className: 'cc-storage-test' + (dbTest.ok ? ' is-ok' : ' is-bad') },
                h(Icon, { name: dbTest.ok ? 'check' : 'alert', size: 13 }),
                h('span', null, dbTest.message))
              : null,
            h('p', { className: 'cc-config-help' },
              '「链接数据库」按使用频率取前 100 张表（MySQL 按数据行数排序），调用当前 DSH 模型分析业务用途后合并保存；「检索代码」按实体类模拟表结构，同名表始终以数据库结构为准；「查库更新」只重读已选表的字段结构（表里新增/改名的字段会同步过来，已有 AI 业务说明保留）。三种操作都只在你点击按钮时执行。'))
          : null,

        editor
          ? h('section', { className: 'cc-common-card', 'aria-label': '编辑常用表' },
            h('div', { className: 'cc-config-section-head' },
              h('h3', null, editor.mode === 'new' ? '手动新增常用表' : `编辑常用表「${editor.originalName}」`),
              h('span', { className: 'cc-muted' }, '代码检索不会覆盖已有数据库来源的表')),
            h('div', { className: 'cc-config-grid' },
              field('表名', h('input', {
                type: 'text',
                value: editor.name,
                spellCheck: false,
                placeholder: '例如 cg_tuihuoinfo',
                onChange: event => setEditor(current => ({ ...current, name: event.target.value })),
              })),
              field('Schema（可选）', h('input', {
                type: 'text',
                value: editor.schema,
                spellCheck: false,
                placeholder: '默认 public / dbo',
                onChange: event => setEditor(current => ({ ...current, schema: event.target.value })),
              })),
              field('表注释', h('input', {
                type: 'text',
                value: editor.comment,
                spellCheck: false,
                onChange: event => setEditor(current => ({ ...current, comment: event.target.value })),
              }), true),
              field('AI 业务说明', h('input', {
                type: 'text',
                value: editor.aiDescription,
                spellCheck: false,
                placeholder: '这张表存什么数据、用在哪',
                onChange: event => setEditor(current => ({ ...current, aiDescription: event.target.value })),
              }), true)),
            field('列结构（每行一列：列名 | 类型 | 注释）', h('textarea', {
              className: 'cc-common-textarea',
              value: editor.columns,
              rows: 8,
              spellCheck: false,
              placeholder: 'RowGuid | varchar(36) | 主键\nOrderNo | varchar(64) | 订单号',
              onChange: event => setEditor(current => ({ ...current, columns: event.target.value })),
            })),
            h('div', { className: 'cc-common-toolbar' },
              h(Button, {
                size: 'sm',
                tone: 'primary',
                icon: 'check',
                onClick: () => { void saveEditor() },
                disabled: savingEditor,
              }, savingEditor ? '保存中…' : '保存表'),
              h(Button, {
                size: 'sm',
                onClick: () => setEditor(null),
                disabled: savingEditor,
              }, '取消')))
          : null,

        loading && !data
          ? h('div', { className: 'cc-center' }, h(Spinner, { label: '读取常用表…' }))
          : !workspace
            ? h(Empty, { icon: 'folder', title: '先选择工作区', children: '右上角切换项目，每个项目的常用表单独维护。' })
            : tables.length === 0
              ? h(Empty, {
                icon: 'database',
                title: '还没有常用表',
                children: '点「链接数据库」读取前 100 张常用表并用 AI 分析用途，或点「检索代码」扫描实体类生成表结构；也可以手动新增。',
              })
              : filtered.length === 0
                ? h(Empty, { icon: 'search', title: '没有匹配的常用表', children: '换个关键词，或点搜索框旁的「清空」。' })
                : h('div', { className: 'cc-common-list' },
                  filtered.slice(0, visibleLimit).map(table => renderTableCard(table)),
                  filtered.length > visibleLimit
                    ? h('div', { className: 'cc-common-more' },
                      h(Button, {
                        size: 'sm',
                        onClick: () => setVisibleLimit(limit => limit + 200),
                      }, `加载更多（还有 ${filtered.length - visibleLimit} 张）`))
                    : null))
    }

    function Panel() {
      const [workspaces, setWorkspaces] = useRemembered('panel.workspaces', [])
      const [workspace, setWorkspace] = useRemembered('panel.workspace', () => localStorage.getItem(PREFS_KEY) || '')
      const [upDepth, setUpDepth] = useRemembered('panel.upDepth', () => {
        const saved = Number(localStorage.getItem(UP_DEPTH_KEY))
        return Number.isInteger(saved) && saved >= 0 && saved <= MAX_UP_DEPTH ? saved : 0
      })
      const [scan, setScan] = useRemembered('panel.scan', null)
      const [scanning, setScanning] = useState(false)
      const [error, setError] = useState('')
      const [selectedRepoPath, setSelectedRepoPath] = useRemembered('panel.selectedRepoPath', '')
      const [batchRepoPaths, setBatchRepoPaths] = useRemembered('panel.batchRepoPaths', () => new Set())
      const [batchFiles, setBatchFiles] = useRemembered('panel.batchFiles', () => ({}))
      const [batchReport, setBatchReport] = useRemembered('panel.batchReport', null)
      const [branchState, setBranchState] = useRemembered('panel.branchState', null)
      const [compareState, setCompareState] = useRemembered('panel.compareState', null)
      const [mavenState, setMavenState] = useRemembered('panel.mavenState', null)
      const [batchPick, setBatchPick] = useRemembered('panel.batchPick', null)
      const [batchPickPending, setBatchPickPending] = useRemembered('panel.batchPickPending', () => readBatchPickPending())
      const [batchBranch, setBatchBranch] = useRemembered('panel.batchBranch', null)
      const [batchSync, setBatchSync] = useRemembered('panel.batchSync', null)
      const [batchMaven, setBatchMaven] = useRemembered('panel.batchMaven', null)
      const [updateState, setUpdateState] = useRemembered('panel.updateState', null)
      const [tasks, setTasks] = useRemembered('panel.tasks', () => ({ maven: [], batch: null }))
      const [taskWatch, setTaskWatch] = useRemembered('panel.taskWatch', false)
      const [taskDismissed, setTaskDismissed] = useRemembered('panel.taskDismissed', '')
      const [view, setView] = useRemembered('panel.view', 'search')
      const [simTarget, setSimTarget] = useState(null)
      const [tab, setTab] = useRemembered('panel.tab', 'changes')
      const [scanTick, setScanTick] = useRemembered('panel.scanTick', 0)
      // Bumped only by the header refresh button: panes that keep their own
      // data (pending commits, commit history, file tree) reload on it.
      const [manualRefresh, setManualRefresh] = useState(0)
      const [filter, setFilter] = useRemembered('panel.filter', 'all')
      const [repoSearch, setRepoSearch] = useRemembered('panel.repoSearch', '')
      const [hiddenRepos, setHiddenRepos] = useRemembered('panel.hiddenRepos', [])
      const [showHiddenRepos, setShowHiddenRepos] = useRemembered('panel.showHiddenRepos', false)
      const [prefSync, setPrefSync] = useRemembered('panel.prefSync', null)
      const [selectedPaths, setSelectedPaths] = useRemembered('panel.selectedPaths', () => new Set())
      const [message, setMessage] = useRemembered('panel.message', '')
      const [batchAiError, setBatchAiError] = useState('')
      const [busy, setBusy] = useRemembered('panel.busy', '')
      const [diffState, setDiffState] = useRemembered('panel.diffState', null)
      const [conflictState, setConflictState] = useRemembered('panel.conflictState', null)
      const [choices, setChoices] = useRemembered('panel.choices', () => ({}))
      const [aiState, setAiState] = useRemembered('panel.aiState', null)
      const mavenFile = useViewerHistory('maven')
      const browseFile = useViewerHistory('browse')
      const [ignoreState, setIgnoreState] = useRemembered('panel.ignoreState', null)
      const [confirmState, setConfirmState] = useRemembered('panel.confirmState', null)
      const [amendMode, setAmendMode] = useRemembered('panel.amendMode', false)
      const [amendInfo, setAmendInfo] = useRemembered('panel.amendInfo', null)
      const [precheckState, setPrecheckState] = useRemembered('panel.precheckState', null)
      const [repoMenu, setRepoMenu] = useState(null)
      const [toast, showToast, hideToast] = useToast()
      const selectionRepo = useRef(rememberedValue('panel.selectionRepo', ''))
      const abortRef = useRef(null)
      const refreshTimer = useRef(null)
      // Kept in a ref so changing the depth does not rebuild `runScan` (and
      // with it the 25s auto-refresh timer).
      const upDepthRef = useRef(upDepth)
      upDepthRef.current = upDepth
      const upDepthMounted = useRef(false)

      const repos = scan?.repos || EMPTY_REPOS
      const hiddenRepoSet = new Set(hiddenRepos)
      const visibleRepos = sortReposByRecency(showHiddenRepos ? repos : repos.filter(item => !hiddenRepoSet.has(item.path)))
      const hiddenRepoCount = repos.filter(item => hiddenRepoSet.has(item.path)).length
      const repo = visibleRepos.find(item => item.path === selectedRepoPath) || null
      const files = repo?.files || []
      const conflictFiles = files.filter(file => file.conflicted)
      const selectedCount = selectedPaths.size

      useEffect(() => {
        if (!repoMenu) return undefined
        const close = () => setRepoMenu(null)
        const onKey = event => { if (event.key === 'Escape') close() }
        // pointerdown, not click: a right-click must be able to move the menu to
        // another repo, so the opener has to run after this closer.
        window.addEventListener('pointerdown', close)
        window.addEventListener('resize', close)
        window.addEventListener('keydown', onKey)
        return () => {
          window.removeEventListener('pointerdown', close)
          window.removeEventListener('resize', close)
          window.removeEventListener('keydown', onKey)
        }
      }, [repoMenu])

      // Hiding the selected repo (or turning hidden repos off) leaves nothing
      // selected: move to the first visible repo instead of showing an empty
      // "no repo" pane while the sidebar still lists repositories.
      useEffect(() => {
        if (!scan || repo) return
        const fallback = visibleRepos[0]?.path || ''
        if (selectedRepoPath !== fallback) setSelectedRepoPath(fallback)
      }, [scan, repo, selectedRepoPath, hiddenRepos, showHiddenRepos])

      const loadWorkspaces = useCallback(async () => {
        try {
          const data = await api('/workspaces')
          const list = Array.isArray(data.workspaces) ? data.workspaces : []
          setWorkspaces(list)
          setWorkspace(current => {
            if (current && list.some(item => item.path === current)) return current
            const saved = localStorage.getItem(PREFS_KEY)
            if (saved && list.some(item => item.path === saved)) return saved
            return list[0]?.path || ''
          })
        } catch (loadError) {
          setError(loadError.message)
        }
      }, [])

      const runScan = useCallback(async (target, options = {}) => {
        if (!target) return
        abortRef.current?.abort()
        const controller = new AbortController()
        abortRef.current = controller
        setScanning(true)
        if (!options.silent) setError('')
        // Hidden repo paths are shared through the config document; refresh
        // them alongside each scan so another machine's hides show up here.
        void api('/hidden-repos', undefined, controller.signal)
          .then(result => {
            if (abortRef.current !== controller) return
            if (Array.isArray(result?.repos)) setHiddenRepos(result.repos)
            if (result?.sync) setPrefSync(result.sync)
          })
          .catch(() => {})
        try {
          const depth = Number.isInteger(options.upDepth) ? options.upDepth : upDepthRef.current
          const data = await api('/scan', { workspace: target, upDepth: depth, refresh: options.refresh === true }, controller.signal)
          setScan(data)
          // Every successful scan is a fresh view of the working tree, so the
          // file tab refreshes its cached listing without losing filters.
          setScanTick(tick => tick + 1)
          setSelectedRepoPath(current => {
            if (current && data.repos.some(item => item.path === current)) return current
            const preferred = data.repos.find(item => item.ok && (item.counts?.conflicted || 0) > 0)
              || data.repos.find(item => item.ok && (item.counts?.changed || 0) > 0)
              || data.repos[0]
            return preferred?.path || ''
          })
          return true
        } catch (scanError) {
          if (scanError.name !== 'AbortError') {
            setError(scanError.message)
            if (!options.silent) showToast(scanError.message, 'error')
          }
          return false
        } finally {
          if (abortRef.current === controller) setScanning(false)
        }
      }, [showToast])

      useEffect(() => {
        void loadWorkspaces()
      }, [loadWorkspaces])

      useEffect(() => {
        if (!workspace) return
        localStorage.setItem(PREFS_KEY, workspace)
        // Remount after switching plugins: the store already holds this
        // workspace's scan/view/selection, so only refresh quietly instead of
        // clearing everything back to the home page.
        if (panelRuntime.scannedWorkspace === workspace && rememberedValue('panel.scan', null)) {
          void runScan(workspace, { silent: true })
          return
        }
        panelRuntime.scannedWorkspace = workspace
        setScan(null)
        setSelectedRepoPath('')
        setBatchRepoPaths(new Set())
        setBatchFiles({})
        setBatchReport(null)
        void runScan(workspace, { refresh: true })
      }, [workspace, runScan])

      useEffect(() => {
        if (!upDepthMounted.current) {
          upDepthMounted.current = true
          return
        }
        localStorage.setItem(UP_DEPTH_KEY, String(upDepth))
        if (!workspace) return
        // Rescan from the new starting level. The previous list is kept on
        // screen while the new one loads so the panel does not blink empty.
        void runScan(workspace, { refresh: true, upDepth })
        // Intentionally not keyed on workspace/runScan: only a depth change
        // should kick off a scan here.
      }, [upDepth])

      useEffect(() => {
        clearInterval(refreshTimer.current)
        if (!workspace) return undefined
        refreshTimer.current = setInterval(() => {
          if (document.visibilityState === 'visible' && !busy && !scanning) {
            void runScan(workspace, { silent: true })
          }
        }, 25_000)
        return () => clearInterval(refreshTimer.current)
      }, [workspace, busy, scanning, runScan])

      useEffect(() => {
        if (!repo) {
          selectionRepo.current = ''
          rememberedState.set('panel.selectionRepo', '')
          setSelectedPaths(new Set())
          return
        }
        if (selectionRepo.current !== repo.path) {
          selectionRepo.current = repo.path
          rememberedState.set('panel.selectionRepo', repo.path)
          const candidates = files.filter(file => !file.conflicted)
          setSelectedPaths(new Set(candidates.length <= 30 ? candidates.map(file => file.path) : []))
          setTab(files.some(file => file.conflicted) ? 'conflicts' : 'changes')
          setMessage('')
          setConflictState(null)
          setChoices({})
          setAmendMode(false)
          setAmendInfo(null)
        } else {
          setSelectedPaths(current => {
            const valid = new Set(files.filter(file => !file.conflicted).map(file => file.path))
            return new Set([...current].filter(path => valid.has(path)))
          })
        }
      }, [repo?.path, files.length])

      useEffect(() => {
        if (!selectedRepoPath && repos.length === 0) return
        const visible = showHiddenRepos ? repos : repos.filter(item => !hiddenRepoSet.has(item.path))
        setBatchRepoPaths(current => {
          const valid = new Set(visible.map(item => item.path))
          const next = new Set([...current].filter(path => valid.has(path)))
          if (next.size === 0) {
            const fallback = valid.has(selectedRepoPath) ? selectedRepoPath : visible[0]?.path
            if (fallback) next.add(fallback)
          }
          return next
        })
      }, [repos, selectedRepoPath, hiddenRepos, showHiddenRepos])

      useEffect(() => {
        if (batchRepoPaths.size !== 1) return
        const only = [...batchRepoPaths][0]
        if (only !== selectedRepoPath) setSelectedRepoPath(only)
      }, [batchRepoPaths, selectedRepoPath])

      useEffect(() => {
        setBatchFiles(current => {
          const next = {}
          for (const item of repos) {
            if (!batchRepoPaths.has(item.path)) continue
            const candidates = (item.files || []).filter(file => !file.conflicted)
            const previous = current[item.path]
            if (previous) {
              const valid = new Set(candidates.map(file => file.path))
              next[item.path] = new Set([...previous].filter(path => valid.has(path)))
            } else {
              next[item.path] = new Set(candidates.length <= 30 ? candidates.map(file => file.path) : [])
            }
          }
          return next
        })
      }, [batchRepoPaths, repos])

      useEffect(() => {
        if (tab !== 'conflicts' || !repo) return
        const next = conflictFiles.find(file => file.path === conflictState?.path) || conflictFiles[0]
        if (next && conflictState?.path !== next.path) {
          void openConflict(next.path)
        }
        if (!next) {
          setConflictState(null)
          setChoices({})
        }
      }, [tab, repo?.path, conflictFiles.length])

      // Manual refresh while looking at a conflict re-reads its blocks too.
      useEffect(() => {
        if (!manualRefresh || tab !== 'conflicts' || !conflictState?.path) return
        void openConflict(conflictState.path)
      }, [manualRefresh])

      useEffect(() => {
        const handler = event => {
          if (event.key !== 'Escape') return
          // A find bar owns Escape while its input has focus, otherwise the
          // overlay would close underneath it and take the query with it.
          const focused = document.activeElement
          if (focused && typeof focused.closest === 'function' && focused.closest('.cc-find')) return
          if (confirmState) setConfirmState(null)
          else if (precheckState) setPrecheckState(null)
          else if (aiState) setAiState(null)
          else if (batchReport) setBatchReport(null)
          else if (branchState) setBranchState(null)
          else if (compareState) setCompareState(null)
          else if (mavenState) setMavenState(null)
          else if (batchPick) setBatchPick(null)
          else if (batchSync) setBatchSync(null)
          else if (batchBranch) setBatchBranch(null)
          else if (batchMaven) setBatchMaven(null)
          else if (updateState) setUpdateState(null)
          else if (diffState) setDiffState(null)
        }
        window.addEventListener('keydown', handler)
        return () => window.removeEventListener('keydown', handler)
      }, [confirmState, precheckState, aiState, batchReport, branchState, compareState, mavenState, batchPick, batchMaven, batchBranch, batchSync, updateState, diffState])

      // The task bar keeps polling while something is building, even after the
      // dialog is closed: Maven and the batch queue live in the host process,
      // the panel is only a viewer.
      useEffect(() => {
        if (!taskWatch) return undefined
        let active = true
        let timer = null
        const tick = async () => {
          try {
            const next = await api('/tasks', {})
            if (!active) return
            setTasks(next)
            if ((next.maven || []).length === 0 && next.batch?.status !== 'running') {
              setTaskWatch(false)
              return
            }
          } catch {
            if (!active) return
          }
          if (active) timer = setTimeout(tick, 1500)
        }
        void tick()
        return () => {
          active = false
          clearTimeout(timer)
        }
      }, [taskWatch])

      const summary = scan?.summary || { repos: 0, changed: 0, conflicted: 0, unpushed: 0, git: 0, svn: 0 }
      const batchRepos = visibleRepos.filter(item => batchRepoPaths.has(item.path))
      const filteredRepos = visibleRepos.filter(item => {
        if (!repoSearch.trim()) return true
        const query = repoSearch.trim().toLowerCase()
        return item.name.toLowerCase().includes(query)
          || item.path.toLowerCase().includes(query)
          || String(item.branch || '').toLowerCase().includes(query)
      })

      async function openLocalFile(file, repoPath = repo?.path) {
        if (!repoPath || !file?.path) return
        try {
          const result = await api('/open-file', { repo: repoPath, path: file.path })
          if (result?.opened) showToast(`已打开 ${shortPath(file.path)}`)
          else showToast(result?.reason || '打开文件失败', 'error')
        } catch (openError) {
          showToast(openError.message || '打开文件失败', 'error')
        }
      }

      // Right-click a changed .html/.htm file -> switch to the page-simulation
      // tab and auto-start that exact page (reusing its saved mock rules).
      function openInPageSim(absPath) {
        if (!absPath || !isSimulatableHtml(absPath)) return
        setSimTarget(current => ({ absPath, seq: (current?.seq || 0) + 1 }))
        setView('sim')
      }

      async function openDiff(file, repoPath = repo?.path) {
        if (!repoPath) return
        setDiffState({ repo: repoPath, path: file.path, loading: true, error: '', diff: '', patch: null, binary: false, kind: '' })
        try {
          const data = await api('/diff', { repo: repoPath, path: file.path })
          setDiffState({
            repo: repoPath,
            path: file.path,
            loading: false,
            error: '',
            diff: data.diff,
            patch: data.patch || null,
            binary: data.binary,
            kind: data.kind || '',
          })
        } catch (diffError) {
          setDiffState({ repo: repoPath, path: file.path, loading: false, error: diffError.message, diff: '', patch: null, binary: false, kind: '' })
        }
      }

      async function openConflict(path) {
        if (!repo) return
        setConflictState({ path, loading: true, error: '', data: null })
        setChoices({})
        try {
          const data = await api('/conflict', { repo: repo.path, path })
          setConflictState({ path, loading: false, error: '', data })
          const defaults = {}
          for (const block of data.blocks || []) {
            defaults[block.index] = { choice: '', text: '' }
          }
          setChoices(defaults)
        } catch (conflictError) {
          setConflictState({ path, loading: false, error: conflictError.message, data: null })
        }
      }

      async function refreshAfterAction() {
        if (workspace) await runScan(workspace, { refresh: true, silent: true })
      }

      // Header refresh: re-read repository statuses from disk AND tell every
      // pane holding its own snapshot (pending commits, history, files) to
      // reload, so a state that looks stuck gets unstuck in one click.
      async function refreshAll() {
        if (!workspace) return
        setManualRefresh(tick => tick + 1)
        const ok = await runScan(workspace, { refresh: true })
        if (ok) showToast('已刷新全部状态：仓库、变更、待推送提交、提交记录和文件列表。', 'success')
      }

      async function doToggleAmend() {
        if (!repo || repo.kind !== 'git') return
        if (amendMode) {
          setAmendMode(false)
          setAmendInfo(null)
          return
        }
        if (!repo.hasCommits) {
          showToast(`${repo.name} 还没有提交，没法修改上次提交。`, 'info')
          return
        }
        setBusy('amend-info')
        try {
          const result = await api('/history', { repo: repo.path, limit: 1 })
          const last = result.commits?.[0]
          if (!last) {
            showToast(`${repo.name} 还没有提交，没法修改上次提交。`, 'info')
            return
          }
          setAmendInfo({ hash: last.shortHash || last.hash, subject: last.subject || '' })
          if (!message.trim()) setMessage(last.subject || '')
          setAmendMode(true)
        } catch (amendError) {
          showToast(amendError.message || '读取上次提交失败。', 'error')
        } finally {
          setBusy('')
        }
      }

      function doUndoLastCommit() {
        if (!repo || repo.kind !== 'git') return
        if (!repo.hasCommits) {
          showToast(`${repo.name} 还没有提交可以撤销。`, 'info')
          return
        }
        setConfirmState({
          title: '撤销上次提交？',
          body: `将把 ${repo.name} 当前分支的 HEAD 退回上一个提交，那次提交里的文件改动全部保留在工作区，不会丢代码。`
            + '只对还没进远程分支的提交有效，已经推上去的会被拒绝。',
          confirmLabel: '撤销提交',
          onConfirm: () => {
            setConfirmState(null)
            setAmendMode(false)
            setAmendInfo(null)
            setBusy('undo-commit')
            void (async () => {
              try {
                const result = await api('/undo-commit', { repo: repo.path })
                const undone = result.undone || {}
                showToast(
                  `${repo.name} 已撤销提交 ${undone.shortHash || ''}${undone.subject ? `（${undone.subject}）` : ''}，文件改动留在工作区。`,
                  'success',
                )
                setMessage('')
                setSelectedPaths(new Set())
                await refreshAfterAction()
              } catch (undoError) {
                showToast(`${repo.name} 撤销提交失败：${undoError.message}`, 'error')
              } finally {
                setBusy('')
              }
            })()
          },
        })
      }

      async function runCommit(push, amend, paths) {
        setBusy(push ? 'commit-push' : 'commit')
        try {
          const result = await api('/commit', {
            repo: repo.path,
            paths,
            message,
            push: Boolean(push) && repo.kind === 'git',
            amend: Boolean(amend) && repo.kind === 'git',
          })
          const wasAmend = Boolean(result.amended)
          if (result.pushError) {
            showToast(`${wasAmend ? '已修改上次提交' : '已提交'}，但推送失败：${result.pushError}`, 'error')
          } else if (result.push) {
            showToast(wasAmend
              ? `已修改上次提交并推送 ${result.files.length} 个文件。`
              : result.mergeCommit
                ? `已创建合并提交并推送（包含全部已暂存内容）。`
                : result.ignoredDeletions
                  ? `已提交并推送 ${result.files.length} 个文件（含 ${result.ignoredDeletions} 条从仓库移除的删除记录）。`
                  : `已提交并推送 ${result.files.length} 个文件。`, 'success')
          } else if (repo.kind === 'svn') {
            showToast(`已提交 ${result.files.length} 个文件到 SVN 服务器。`, 'success')
          } else {
            showToast(wasAmend
              ? `已修改上次提交 ${result.files.length} 个文件（没有新增提交）。`
              : result.mergeCommit
                ? '已创建合并提交（包含全部已暂存内容）。'
                : result.ignoredDeletions
                  ? `已提交 ${result.files.length} 个文件（含 ${result.ignoredDeletions} 条从仓库移除的删除记录）。`
                  : `已提交 ${result.files.length} 个文件。`, 'success')
          }
          setMessage('')
          setSelectedPaths(new Set())
          setAmendMode(false)
          setAmendInfo(null)
          await refreshAfterAction()
        } catch (commitError) {
          showToast(commitError.message, 'error')
        } finally {
          setBusy('')
        }
      }

      async function doCommit(push, options = {}) {
        if (!repo || selectedCount === 0) return
        if (!message.trim()) {
          showToast('先写一句提交说明。', 'error')
          return
        }
        if (repo.rebaseInProgress) {
          showToast(`${repo.name} 还在变基中，先继续或中止变基再提交。`, 'error')
          return
        }
        const paths = options.paths || [...selectedPaths]
        if (!options.skipPrecheck) {
          setBusy('precheck')
          try {
            const check = await api('/precheck', { repo: repo.path, paths })
            if (check.findings?.length) {
              setPrecheckState({
                findings: check.findings,
                push: Boolean(push),
                amend: amendMode && repo.kind === 'git',
                paths,
                batch: null,
              })
              return
            }
          } catch {
            // Precheck is a safety net, not a gate: a host that cannot answer
            // must not stop the user from committing.
          } finally {
            setBusy('')
          }
        }
        await runCommit(push, amendMode && repo.kind === 'git', paths)
      }

      async function doPush(targetPath, options = {}) {
        const repoPath = targetPath || repo?.path
        if (!repoPath) return
        const name = (repos.find(candidate => candidate.path === repoPath) || repo)?.name || '仓库'
        setBusy(targetPath && targetPath !== repo?.path ? `push:${repoPath}` : 'push')
        try {
          const result = await api('/push', { repo: repoPath })
          if (result.unsupported) {
            showToast(result.message, 'info')
          } else {
            showToast(
              result.bootstrapped
                ? `${name} 已推送到 ${result.remote}（远程项目原本是空的，先把默认分支 ${result.bootstrapped} 建了起来）。`
                : `${name} 已推送到 ${result.remote}。`,
              'success',
            )
          }
          await refreshAfterAction()
        } catch (pushError) {
          if (pushError.code === 'PUSH_REJECTED' && options.afterSync) {
            // This push already came from 先更新. Reopening the same dialog would
            // loop forever on a repo git cannot fast-forward, so answer in a toast.
            showToast(`${name} 同步后仍然推送被拒绝：${pushError.message}`, 'error')
          } else if (pushError.code === 'PUSH_REJECTED') {
            setConfirmState({
              title: '远端有更新，先同步吗？',
              body: `${name}：${pushError.message}更新完会自动再推一次；如果本地也分叉了，会先让你选择变基或合并。`,
              confirmLabel: '先更新并推送',
              onConfirm: () => {
                setConfirmState(null)
                void doUpdate(repoPath, undefined, { pushAfter: true, pushError })
              },
            })
          } else {
            showToast(`${name} 推送失败：${pushError.message}`, 'error')
          }
        } finally {
          setBusy('')
        }
      }

      function selectRepo(path) {
        setSelectedRepoPath(path)
        setBatchRepoPaths(new Set([path]))
      }

      async function toggleRepoHidden(repoPath) {
        const item = repos.find(candidate => candidate.path === repoPath)
        if (!item) return
        const hidden = !hiddenRepoSet.has(repoPath)
        try {
          const result = await api('/hidden-repos', { repo: repoPath, hidden })
          const nextList = Array.isArray(result.repos)
            ? result.repos
            : (Array.isArray(result.hiddenRepos) ? result.hiddenRepos : hiddenRepos)
          const nextHiddenSet = new Set(nextList)
          setHiddenRepos(nextList)
          if (result.sync) setPrefSync(result.sync)
          if (result.hidden) {
            const fallback = repos.find(candidate => (
              candidate.path !== repoPath && !nextHiddenSet.has(candidate.path)
            ))?.path || ''
            if (!showHiddenRepos) {
              setSelectedRepoPath(current => (current === repoPath ? fallback : current))
            }
            setBatchRepoPaths(current => {
              const next = new Set(current)
              next.delete(repoPath)
              if (next.size === 0) {
                const keep = selectedRepoPath && selectedRepoPath !== repoPath && !nextHiddenSet.has(selectedRepoPath)
                  ? selectedRepoPath
                  : fallback
                if (keep) next.add(keep)
              }
              return next
            })
          }
          const delayNote = preferenceDelayText(result.sync)
          showToast(
            `已${result.hidden ? '隐藏' : '取消隐藏'}仓库「${item.name}」${delayNote ? `，${delayNote}` : ''}。`,
            'info',
          )
        } catch (hideError) {
          showToast(`切换隐藏状态失败：${hideError.message}`, 'error')
        }
      }

      function toggleBatchRepo(path) {
        setBatchRepoPaths(current => {
          const next = new Set(current)
          if (next.has(path)) next.delete(path)
          else next.add(path)
          if (next.size === 0) next.add(selectedRepoPath || path)
          return next
        })
      }

      function toggleBatchFile(repoPath, filePath) {
        setBatchFiles(current => {
          const selected = new Set(current[repoPath] || [])
          if (selected.has(filePath)) selected.delete(filePath)
          else selected.add(filePath)
          return { ...current, [repoPath]: selected }
        })
      }

      function toggleBatchRepoAll(repoPath) {
        const item = repos.find(candidate => candidate.path === repoPath)
        if (!item) return
        const candidates = (item.files || []).filter(file => !file.conflicted).map(file => file.path)
        setBatchFiles(current => {
          const selected = current[repoPath] || new Set()
          const allSelected = candidates.length > 0 && candidates.every(path => selected.has(path))
          return { ...current, [repoPath]: allSelected ? new Set() : new Set(candidates) }
        })
      }

      function clearBatchSelection() {
        const only = selectedRepoPath || visibleRepos[0]?.path
        setBatchRepoPaths(new Set(only ? [only] : []))
      }

      /** Select every repo the sidebar currently lists (filters included). */
      function toggleAllBatchRepos() {
        setBatchRepoPaths(current => {
          const all = filteredRepos.length > 0 && filteredRepos.every(item => current.has(item.path))
          if (all) {
            const keep = selectedRepoPath || visibleRepos[0]?.path
            return new Set(keep ? [keep] : [])
          }
          return new Set(filteredRepos.map(item => item.path))
        })
      }

      async function suggestBatchMessage() {
        if (busy) return
        const jobs = visibleRepos
          .filter(item => batchRepoPaths.has(item.path))
          .map(item => ({ repo: item, paths: [...(batchFiles[item.path] || [])] }))
          .filter(job => job.paths.length > 0)
        if (jobs.length === 0) {
          showToast('先勾选要提交的文件，再让 AI 写提交说明。', 'error')
          return
        }
        setBatchAiError('')
        setBusy('batch-ai')
        try {
          const result = await api('/ai/batch-commit-message', {
            jobs: jobs.map(job => ({ repo: job.repo.path, paths: job.paths })),
          })
          if (result.message) setMessage(result.message)
          showToast(result.message
            ? `AI 已总结 ${result.repoCount} 个仓库、${result.fileCount} 个文件的改动`
            : 'AI 没有返回提交说明', result.message ? 'success' : 'error')
        } catch (error) {
          const text = error?.message || 'AI 生成提交说明失败'
          setBatchAiError(text)
          showToast(text, 'error')
        } finally {
          setBusy('')
        }
      }

      async function doBatchCommit(push, options = {}) {
        const jobs = options.jobs || visibleRepos
          .filter(item => batchRepoPaths.has(item.path))
          .map(item => ({ repo: item, paths: [...(batchFiles[item.path] || [])] }))
          .filter(job => job.paths.length > 0)
        if (jobs.length === 0) {
          showToast('批量提交至少需要勾选一个文件。', 'error')
          return
        }
        if (!message.trim()) {
          showToast('先写一句提交说明。', 'error')
          return
        }
        const conflicted = jobs.find(job => (job.repo.counts?.conflicted || 0) > 0)
        if (conflicted) {
          showToast(`${conflicted.repo.name} 还有冲突，请先解决。`, 'error')
          return
        }
        const rebasing = jobs.find(job => job.repo.rebaseInProgress)
        if (rebasing) {
          showToast(`${rebasing.repo.name} 还在变基中，先继续或中止变基再批量提交。`, 'error')
          return
        }
        if (!options.skipPrecheck) {
          setBusy('precheck')
          const findings = []
          try {
            const checks = await Promise.all(jobs.map(async job => {
              try {
                const result = await api('/precheck', { repo: job.repo.path, paths: job.paths })
                return (result.findings || []).map(item => ({ ...item, repoName: job.repo.name }))
              } catch {
                return []
              }
            }))
            for (const list of checks) findings.push(...list)
          } finally {
            setBusy('')
          }
          if (findings.length > 0) {
            setPrecheckState({ findings, push: Boolean(push), amend: false, batch: jobs, paths: [] })
            return
          }
        }
        setBusy(push ? 'batch-commit-push' : 'batch-commit')
        const results = []
        for (const job of jobs) {
          const entry = { repo: job.repo, paths: job.paths, ok: false, error: null }
          try {
            entry.commit = await api('/commit', {
              repo: job.repo.path,
              paths: job.paths,
              message,
              push: false,
            })
            entry.ok = true
          } catch (error) {
            entry.error = error.message
          }
          results.push(entry)
        }
        if (push) {
          for (const entry of results) {
            if (!entry.ok || entry.repo.kind !== 'git') continue
            try {
              entry.push = await api('/push', { repo: entry.repo.path })
            } catch (error) {
              entry.pushError = error.message
            }
          }
        }
        setBatchReport({ results, push, onlyPush: false })
        const succeeded = results.filter(entry => entry.ok).length
        const failed = results.length - succeeded
        showToast(
          `批量提交完成：${succeeded} 个仓库成功${failed ? `，${failed} 个失败` : ''}。`,
          failed ? 'error' : 'success',
        )
        setMessage('')
        await refreshAfterAction()
        setBusy('')
      }

      async function doBatchPush() {
        const selected = visibleRepos.filter(item => (
          batchRepoPaths.has(item.path)
          && item.kind === 'git'
          && ((item.ahead || 0) > 0 || (!item.upstream && item.hasCommits))
        ))
        if (selected.length === 0) {
          showToast('选中的仓库没有待推送的提交。', 'info')
          return
        }
        setBusy('batch-push')
        const results = []
        for (const item of selected) {
          const entry = { repo: item, ok: false, error: null }
          try {
            entry.push = await api('/push', { repo: item.path })
            entry.ok = true
          } catch (error) {
            entry.error = error.message
          }
          results.push(entry)
        }
        setBatchReport({ results, push: true, onlyPush: true })
        const succeeded = results.filter(entry => entry.ok).length
        showToast(
          `批量推送完成：${succeeded} 个仓库成功${results.length - succeeded ? `，${results.length - succeeded} 个失败` : ''}。`,
          results.length === succeeded ? 'success' : 'error',
        )
        await refreshAfterAction()
        setBusy('')
      }

      async function doUpdate(repoPath, strategy, options = {}) {
        const item = repos.find(candidate => candidate.path === repoPath)
        if (!item) return
        setBusy(`update:${repoPath}`)
        try {
          const result = await api('/update', { repo: repoPath, strategy })
          const modeLabel = strategy === 'rebase' ? '（变基）' : strategy === 'merge' ? '（合并）' : ''
          showToast(result.fetchedWithoutUpstream
            ? result.message
            : `${item.name} 已更新${modeLabel}${result.upstreamAdopted ? `，并按 ${result.upstream} 建立跟踪` : ''}。`, 'success')
          await refreshAfterAction()
          // The update was triggered by a rejected push, so finish the job; the
          // caller does not have to press 推送 a second time and wonder why the
          // same question keeps coming back.
          if (options.pushAfter && !result.fetchedWithoutUpstream) {
            await doPush(repoPath, { afterSync: true })
          }
          if (options.pushAfter && result.fetchedWithoutUpstream) {
            // Honest answer: the update only fetch-ed, it never addressed why
            // the push was refused. Repeating "create an upstream" here is what
            // made this dialog feel endless.
            showToast(
              options.pushError
                ? `${item.name} 推送被拒：${options.pushError.message}`
                : `${item.name} 远程没有同名分支（已 fetch），点推送即可在远程建出同名分支并建立上游。`,
              'error',
            )
          }
        } catch (error) {
          if (error.code === 'UPDATE_DIVERGED') {
            setUpdateState({ repo: repoPath, name: item.name, ...(error.meta || {}) })
          } else if (error.code === 'UPDATE_CONFLICT') {
            showToast(`${item.name} 有冲突，去「冲突」标签解决后再更新。`, 'error')
            selectRepo(repoPath)
            setTab('conflicts')
            await refreshAfterAction()
          } else if (error.code === 'UPDATE_DIRTY') {
            showToast(`${item.name}：${error.message}`, 'error')
          } else {
            showToast(`${item.name} 更新失败：${error.message}`, 'error')
          }
        } finally {
          setBusy('')
        }
      }

      async function doBatchUpdate() {
        const selected = visibleRepos.filter(item => batchRepoPaths.has(item.path))
        if (selected.length === 0) return
        setBusy('batch-update')
        const results = []
        for (const item of selected) {
          try {
            const result = await api('/update', { repo: item.path })
            results.push({ repo: item, ok: true, result })
          } catch (error) {
            results.push({ repo: item, ok: false, error: error.message, code: error.code, meta: error.meta })
          }
        }
        const succeeded = results.filter(item => item.ok).length
        const diverged = results.filter(item => item.code === 'UPDATE_DIVERGED')
        showToast(
          `批量更新完成：${succeeded} 个仓库成功${results.length - succeeded ? `，${results.length - succeeded} 个失败` : ''}${diverged.length ? `（其中 ${diverged.length} 个本地分叉，逐个更新时会让你选变基或合并）` : ''}。`,
          succeeded === results.length ? 'success' : 'error',
        )
        await refreshAfterAction()
        setBusy('')
      }

      async function doRebaseAction(action, options = {}) {
        if (!repo) return
        setBusy(`rebase:${repo.path}`)
        try {
          let result
          let autoSkipped = false
          try {
            result = await api('/sequence', { repo: repo.path, action })
          } catch (error) {
            // 解决冲突后选成了和当前分支一样的内容时，这次 cherry-pick 变成空提交，
            // git 让用户 skip。不是还有冲突，直接跳过继续，避免误导。
            if (error.code === 'SEQUENCE_EMPTY' && action === 'continue') {
              autoSkipped = true
              result = await api('/sequence', { repo: repo.path, action: 'skip' })
            } else {
              throw error
            }
          }
          const label = SEQUENCE_LABELS[result.operation] || '变基'
          if (action === 'abort') {
            showToast(`已中止${label}，分支回到开始前的状态。`, 'success')
          } else if (autoSkipped) {
            showToast(result.inProgress
              ? `这个提交的改动已经在当前分支里，已跳过并继续${label}。`
              : `这个提交的改动已经在当前分支里，已跳过，${label}完成。`, 'success')
          } else if (result.inProgress) {
            showToast(`还停在${label}中，继续解决剩下的冲突。`, 'info')
          } else if (action === 'skip') {
            showToast(`已跳过这个提交，${label}继续。`, 'success')
          } else {
            showToast(options.push
              ? `${label}已完成，提交信息沿用原来的；正在推送…`
              : `${label}已继续，提交已完成（沿用原提交信息）。`, 'success')
          }
          await refreshAfterAction()
          // A finished cherry-pick *is* the commit, so pushing straight away is
          // what the user means by "解决完就直接提交推送".
          if (options.push && !result.inProgress && action !== 'abort') {
            await doPush(repo.path)
          }
        } catch (error) {
          showToast(error.message, 'error')
          await refreshAfterAction()
        } finally {
          setBusy('')
        }
      }

      /** Right-click on a changed file: put it back the way the remote has it. */
      async function restoreFiles(paths, source) {
        if (!repo || !paths?.length) return
        const repoRef = repo
        const label = source === 'upstream' ? '远端分支的版本' : '上次提交'
        const what = paths.length === 1 ? paths[0] : `选中的 ${paths.length} 个文件`
        setConfirmState({
          title: `回滚到${label}？`,
          body: `${what} 的本地修改会被丢弃，恢复成${label}的内容。${source === 'upstream' ? '远端没有的文件会被一并删除。' : ''}这一步无法撤销。`,
          confirmLabel: '回滚',
          onConfirm: () => {
            setConfirmState(null)
            void runRestore(repoRef, paths, source, label)
          },
        })
      }

      async function runRestore(repoRef, paths, source, label) {
        setBusy(`restore:${repoRef.path}`)
        try {
          const result = await api('/restore', { repo: repoRef.path, paths, source })
          setSelectedPaths(current => {
            const next = new Set(current)
            for (const path of paths) next.delete(path)
            return next
          })
          const removed = result.removed?.length || 0
          showToast(
            `${repoRef.name}：${paths.length} 个文件已回滚到${label}${removed ? `，${removed} 个${label}里没有的文件已删除` : ''}。`,
            'success',
          )
          await refreshAfterAction()
        } catch (restoreError) {
          showToast(`${repoRef.name} 回滚失败：${restoreError.message}`, 'error')
          await refreshAfterAction()
        } finally {
          setBusy('')
        }
      }

      async function openBranches(repoPath) {
        setBranchState({ repo: repoPath, loading: true, data: null, error: '', busy: '' })
        try {
          const data = await api('/branches', { repo: repoPath })
          setBranchState({ repo: repoPath, loading: false, data, error: '', busy: '' })
        } catch (error) {
          setBranchState({ repo: repoPath, loading: false, data: null, error: error.message, busy: '' })
        }
      }

      async function checkoutBranch(branch, options = {}) {
        if (!branchState) return
        setBranchState(current => current ? { ...current, busy: branch } : null)
        try {
          const result = await api('/checkout', { repo: branchState.repo, branch, stash: options.stash === true })
          if (result.stashConflict) {
            showToast(`已切换到 ${branch}，但恢复暂存的改动时发生冲突，请先解决冲突（改动仍保存在 stash）。`, 'error')
          } else if (result.stashed) {
            showToast(`已切换到 ${branch}，之前的改动已暂存并在切换后恢复。`, 'success')
          } else {
            showToast(`已切换到 ${branch}。`, 'success')
          }
          setBranchState(null)
          await refreshAfterAction()
        } catch (error) {
          showToast(error.message, 'error')
          setBranchState(current => current ? { ...current, busy: '' } : null)
        }
      }

      /**
       * Create a branch from the one the context menu was opened on. Creating
       * never changes the working tree, so the dialog stays open and just
       * reloads the list; `checkout: true` is the only path that touches HEAD.
       */
      async function createBranch({ name, from, checkout }) {
        const repo = branchState?.repo
        if (!repo) return
        const result = await api('/branch/create', { repo, name, from, checkout })
        showToast(
          result.checkedOut
            ? `已从 ${result.from} 创建并切换到 ${result.branch}。`
            : result.warning
              ? `已创建 ${result.branch}（基于 ${result.from}），但没切过去：${result.warning}`
              : `已创建 ${result.branch}（基于 ${result.from}），没有切换。`,
          result.warning ? 'error' : 'success',
        )
        try {
          const data = await api('/branches', { repo })
          setBranchState(current => current ? { ...current, loading: false, data } : null)
        } catch {
          // The branch exists either way; the list just stays as it was.
        }
        if (result.checkedOut) await refreshAfterAction()
        return result
      }

      /**
       * Fast-forward a local branch in place. `git pull` only works on the
       * checked-out branch, and switching just to update one loses the work
       * context, so this uses the branch-update route.
       */
      async function updateBranch(branch) {
        const repo = branchState?.repo
        if (!repo) return
        setBranchState(current => current ? {
          ...current,
          busy: `update|${branch}`,
          error: '',
          progress: { kind: 'update', status: 'running', steps: [] },
        } : null)
        let snapshot = null
        let failed = false
        try {
          snapshot = await runBranchJob('/branch/update/start', { repo, branch }, job => {
            snapshot = job
            setBranchState(current => current ? { ...current, progress: job } : null)
          })
          if (snapshot.status !== 'done') {
            failed = true
            const failure = new Error(snapshot.error || '更新失败')
            failure.code = snapshot.errorCode
            failure.detail = snapshot.errorDetail
            throw failure
          }
          const result = snapshot.result || {}
          // Always a fetch first, so "latest" here means "just asked the remote".
          const basis = result.upstreamConfigured ? '' : `（未配上游，按 ${result.upstream} 判断）`
          showToast(
            result.updated
              ? `${branch} 已更新：快进 ${result.behind} 个提交（${result.previous} → ${result.head}）${basis}`
              : `${branch} 已经是最新的${result.ahead ? `，本地领先 ${result.ahead} 个提交` : ''}：刚 fetch 过 ${result.upstream}${basis}。`,
            'success',
          )
        } catch (updateError) {
          failed = true
          showToast(`${branch} 更新失败：${updateError.message}`, 'error')
        } finally {
          // Reload so the ahead/behind badges reflect the new state instead of
          // the numbers from when the dialog opened. Failed jobs keep their
          // steps visible so the process can still be inspected.
          const keep = failed && snapshot ? snapshot : null
          try {
            const data = await api('/branches', { repo })
            setBranchState(current => current ? { ...current, loading: false, data, busy: '', progress: keep } : null)
          } catch {
            setBranchState(current => current ? { ...current, busy: '', progress: keep } : null)
          }
        }
      }

      /**
       * Fetch once and fast-forward every behind local branch of this repo in
       * one go; the right-click menu only updates one branch at a time.
       */
      async function syncBranchDialog() {
        const repo = branchState?.repo
        if (!repo) return
        setBranchState(current => current ? {
          ...current,
          busy: 'sync',
          error: '',
          progress: { kind: 'sync', status: 'running', steps: [] },
        } : null)
        let snapshot = null
        let failed = false
        try {
          snapshot = await runBranchJob('/branch/sync/start', { repo }, job => {
            snapshot = job
            setBranchState(current => current ? { ...current, progress: job } : null)
          })
          if (snapshot.status !== 'done') {
            failed = true
            const failure = new Error(snapshot.error || '同步失败')
            failure.code = snapshot.errorCode
            failure.detail = snapshot.errorDetail
            throw failure
          }
          const result = snapshot.result || {}
          const updated = (result.branches || []).filter(item => item.status === 'updated')
          const counts = result.counts || {}
          const notes = []
          if (updated.length > 0) {
            const names = updated.slice(0, 5).map(item => `${item.branch} ↑${item.behind}`).join('、')
            notes.push(`已同步 ${updated.length} 个分支：${names}${updated.length > 5 ? ' 等' : ''}`)
          } else {
            notes.push('没有落后的本地分支')
          }
          if (counts.diverged) notes.push(`${counts.diverged} 个分叉未动`)
          if (counts.failed) notes.push(`${counts.failed} 个失败`)
          if (counts.skipped) notes.push(`${counts.skipped} 个跳过`)
          showToast(notes.join('；'), counts.failed ? 'error' : 'success')
        } catch (syncError) {
          failed = true
          showToast(`同步分支失败：${syncError.message}`, 'error')
        } finally {
          const keep = failed && snapshot ? snapshot : null
          try {
            const data = await api('/branches', { repo })
            setBranchState(current => current ? { ...current, loading: false, data, busy: '', progress: keep } : null)
          } catch {
            setBranchState(current => current ? { ...current, busy: '', progress: keep } : null)
          }
        }
      }

      function openMaven(repoPath) {
        setMavenState({ repo: repoPath })
        setTaskWatch(true)
      }

      /**
       * One click: `mvn install` this repo, then pack its target artifacts into
       * a .rar on the desktop. It rides the batch queue as a queue of one, so
       * closing the dialog does not abort the build and the archive comes from
       * exactly the code path the batch button already uses.
       */
      async function startPackage(repoPath) {
        if (busy) return
        setBusy(`package:${repoPath}`)
        try {
          const target = (scan?.repos || []).find(item => item.path === repoPath)
          const repos = [{ path: repoPath, name: target?.name || shortPath(repoPath) }]
          const created = await api('/batch/maven/start', { repos })
          setTaskWatch(true)
          setBatchMaven({ batchId: created.id, repos })
          showToast('已开始构建，结束后把产物打包到桌面\\更新包。', 'success')
        } catch (error) {
          showToast(error.message, 'error')
        } finally {
          setBusy('')
        }
      }

      function openCompare(repoPath) {
        setCompareState({ repo: repoPath })
      }

      function clearBatchPickPending() {
        writeBatchPickPending(null)
        setBatchPickPending(null)
      }

      function saveBatchPickPending(remaining) {
        if (!Array.isArray(remaining) || remaining.length === 0) {
          clearBatchPickPending()
          return
        }
        const plan = { workspace, savedAt: Date.now(), remaining }
        writeBatchPickPending(plan)
        setBatchPickPending(plan)
      }

      function resumeBatchPick() {
        const pending = batchPickPending
        if (!pending?.remaining?.length) return
        setBatchPick({
          repos: pending.remaining.map(item => ({
            path: item.path,
            name: item.name,
            branch: '',
          })),
          resume: pending,
        })
      }

      async function finishCompare(result, repoPath) {
        setCompareState(null)
        if (result?.conflicted) {
          selectRepo(repoPath)
          setTab('conflicts')
          showToast('优选时发生冲突，请先解决冲突。', 'error')
        } else {
          showToast(`已优选 ${result?.picked?.length || 0} 个提交。`, 'success')
        }
        await refreshAfterAction()
      }

      function ignoreContext(list) {
        const dirs = []
        const counts = new Map()
        for (const file of list) {
          const dir = dirOf(file.path)
          if (dir && !dirs.includes(dir)) dirs.push(dir)
          const ext = extensionOf(file.path)
          if (ext) counts.set(ext, (counts.get(ext) || 0) + 1)
        }
        return {
          dirs,
          extensions: [...counts]
            .map(([ext, count]) => ({ ext, count }))
            .sort((left, right) => right.count - left.count || left.ext.localeCompare(right.ext))
            .slice(0, 24),
          // Picking many files and ignoring them one by one would write one rule
          // per file; the directories they live in are almost always what the
          // user means, so that is the default once the selection is no longer a
          // single file.
          defaultScope: list.length > 1 && dirs.length > 0 ? 'dir' : 'file',
          tracked: list.some(file => !file.untracked),
        }
      }

      function openIgnore(target, repoPath = repo?.path) {
        const targetRepo = repos.find(item => item.path === repoPath)
        if (!targetRepo) return
        const list = (Array.isArray(target) ? target : [target]).filter(file => file && !file.conflicted)
        if (list.length === 0) return
        setIgnoreState({
          repo: targetRepo.path,
          kind: targetRepo.kind,
          files: list,
          pick: true,
          ...ignoreContext(list),
          busy: false,
        })
      }

      // Extension rules do not depend on what is ticked, so this entry point
      // opens the same dialog over every changed file of the repo.
      function openIgnoreByExt(repoPath = repo?.path) {
        const targetRepo = repos.find(item => item.path === repoPath)
        if (!targetRepo) return
        const list = (targetRepo.files || []).filter(file => file && !file.conflicted)
        if (list.length === 0) {
          showToast('这个仓库没有可忽略的文件。', 'info')
          return
        }
        setIgnoreState({
          repo: targetRepo.path,
          kind: targetRepo.kind,
          files: [],
          pick: false,
          ...ignoreContext(list),
          defaultScope: 'ext',
          busy: false,
        })
      }

      async function doIgnore(scope, mode, extensions, presetIds = []) {
        if (!ignoreState) return
        setIgnoreState(current => current ? { ...current, busy: true } : null)
        const byExtension = scope === 'ext'
        const files = ignoreState.files || []
        const trackedFiles = files.filter(file => !file.untracked)
        // A rule can only hide a path Git does not track: once the tracked ones
        // are restored, the staged additions and the already-untracked files are
        // exactly the ones that still need a rule.
        const ruleFiles = files.filter(file => file.untracked || file.index === 'A')
        const action = byExtension ? 'keep' : mode
        const parts = []
        let result = null
        try {
          if (action === 'restore' && trackedFiles.length > 0) {
            const restored = await api('/restore', {
              repo: ignoreState.repo,
              paths: trackedFiles.map(file => file.path),
            })
            if (restored.restored?.length) {
              parts.push(`已恢复 ${restored.restored.length} 个文件到上次提交的样子`)
            }
            if (restored.unstaged?.length) {
              parts.push(`已取消暂存 ${restored.unstaged.length} 个文件`)
            }
          }
          const rulePaths = byExtension
            ? []
            : (action === 'restore' ? ruleFiles.map(file => file.path) : files.map(file => file.path))
          if (byExtension || rulePaths.length > 0 || presetIds.length > 0) {
            result = await api('/ignore', {
              repo: ignoreState.repo,
              paths: rulePaths,
              scope,
              extensions: byExtension ? extensions : [],
              presets: presetIds,
              untrack: action === 'untrack',
            })
            parts.push(result.added?.length
              ? `已写入 ${result.ignoreFile}：${result.added.join('、')}`
              : '忽略规则已经存在')
            if (result.untracked?.length) {
              parts.push(`已停止跟踪 ${result.untracked.length} 个文件，提交这条删除记录后才从仓库移除`)
            }
          }
          if (parts.length === 0) parts.push('这些文件没有需要改动的地方')
          const warning = result?.warnings?.[0]
          if (warning) {
            showToast(`${parts.join('；')}。注意：${warning}`, 'error')
          } else {
            showToast(parts.join('；'), 'success')
          }
          setIgnoreState(null)
          setSelectedPaths(new Set())
          await refreshAfterAction()
        } catch (ignoreError) {
          showToast(ignoreError.message, 'error')
          setIgnoreState(current => current ? { ...current, busy: false } : null)
        }
      }

      async function applyResolution(stage = true, preset = null) {
        if (!repo || !conflictState?.data) return
        const blocks = conflictState.data.blocks || []
        const payload = preset
          ? blocks.map(block => ({ index: block.index, choice: preset, text: '' }))
          : blocks.map(block => ({
            index: block.index,
            choice: choices[block.index]?.choice || '',
            text: choices[block.index]?.text || '',
          }))
        if (payload.some(item => !item.choice)) {
          showToast('还有冲突没有选择处理方式。', 'error')
          return
        }
        setBusy('resolve')
        try {
          const result = await api('/resolve', {
            repo: repo.path,
            path: conflictState.path,
            choices: payload,
            stage,
          })
          showToast(stage ? '已应用并标记为已解决。' : '已应用解决结果，尚未标记。', 'success')
          setConflictState(null)
          setChoices({})
          await refreshAfterAction()
          if (result.status?.files?.some(file => file.conflicted)) setTab('conflicts')
        } catch (resolveError) {
          showToast(resolveError.message, 'error')
        } finally {
          setBusy('')
        }
      }

      async function applyManualConflict(content) {
        if (!repo || !conflictState?.path) return false
        setBusy('resolve')
        try {
          const result = await api('/resolve', {
            repo: repo.path,
            path: conflictState.path,
            content,
            stage: true,
          })
          showToast('已应用手动编辑并标记为已解决。', 'success')
          setConflictState(null)
          setChoices({})
          await refreshAfterAction()
          if (result.status?.files?.some(file => file.conflicted)) setTab('conflicts')
          return true
        } catch (manualError) {
          showToast(manualError.message, 'error')
          return false
        } finally {
          setBusy('')
        }
      }

      async function resolveWhole(side) {
        if (!repo || !conflictState?.path) return
        setBusy(`whole-${side}`)
        try {
          await api('/resolve-whole', { repo: repo.path, path: conflictState.path, side })
          showToast(`已采用${side === 'theirs' ? '传入' : '当前'}版本。`, 'success')
          setConflictState(null)
          await refreshAfterAction()
        } catch (wholeError) {
          showToast(wholeError.message, 'error')
        } finally {
          setBusy('')
        }
      }

      async function askAi() {
        if (!repo || !conflictState?.data) return
        setAiState({ loading: true, error: '', data: null })
        try {
          const data = await api('/ai-resolve', {
            repo: repo.path,
            path: conflictState.path,
          })
          setAiState({ loading: false, error: '', data })
        } catch (aiError) {
          setAiState({ loading: false, error: aiError.message, data: null })
        }
      }

      async function applyAi() {
        if (!repo || !conflictState?.path || !aiState?.data) return
        setBusy('ai-apply')
        try {
          await api('/resolve', {
            repo: repo.path,
            path: conflictState.path,
            content: aiState.data.content,
            stage: true,
          })
          setAiState(null)
          setConflictState(null)
          showToast('AI 方案已应用并标记为已解决。', 'success')
          await refreshAfterAction()
        } catch (applyError) {
          showToast(applyError.message, 'error')
        } finally {
          setBusy('')
        }
      }

      function togglePath(path) {
        setSelectedPaths(current => {
          const next = new Set(current)
          if (next.has(path)) next.delete(path)
          else next.add(path)
          return next
        })
      }

      // Selecting a folder has to be one state update, not N: a directory can
      // hold thousands of files and firing a toggle per file would re-render the
      // whole list each time.
      function togglePaths(paths, select) {
        setSelectedPaths(current => {
          const next = new Set(current)
          for (const path of paths) {
            if (select) next.add(path)
            else next.delete(path)
          }
          return next
        })
      }

      function setBlockChoice(index, choice) {
        setChoices(current => {
          const existing = current[index] || { choice: '', text: '' }
          const text = choice === 'custom' && !existing.text
            ? [
              ...(conflictState?.data?.blocks?.find(block => block.index === index)?.ours || []),
              ...(conflictState?.data?.blocks?.find(block => block.index === index)?.theirs || []),
            ].join('\n')
            : existing.text
          return { ...current, [index]: { choice, text } }
        })
      }

      function setCustomText(index, text) {
        setChoices(current => ({
          ...current,
          [index]: { ...(current[index] || { choice: 'custom', text: '' }), choice: 'custom', text },
        }))
      }

      const filteredFiles = files.filter(file => {
        if (filter === 'conflict') return file.conflicted
        if (filter === 'staged') return file.staged
        if (filter === 'unstaged') return file.unstaged
        return true
      })

      const canPush = repo?.kind === 'git' && ((repo?.ahead || 0) > 0 || (!repo?.upstream && repo?.hasCommits))
      const menuRepo = repoMenu ? repos.find(item => item.path === repoMenu.path) || null : null
      const menuPushable = Boolean(menuRepo && menuRepo.kind === 'git'
        && ((menuRepo.ahead || 0) > 0 || (!menuRepo.upstream && menuRepo.hasCommits)))
      const scanWarnings = (scan?.warnings || []).filter(warning => !String(warning).includes('最大扫描深度'))
      const pendingBatchPick = batchPickPending
        && batchPickPending.remaining?.length > 0
        && (!batchPickPending.workspace || !workspace || batchPickPending.workspace === workspace)
        ? batchPickPending
        : null
      const pendingBatchCommits = pendingBatchPick
        ? pendingBatchPick.remaining.reduce((sum, item) => sum + (item.hashes?.length || 0), 0)
        : 0
      const pendingBatchBlocked = pendingBatchPick
        ? repos.some(item => (item.counts?.conflicted || 0) > 0 || Boolean(item.sequence))
        : false

      return h('div', { className: 'cc-root' },
        h('div', { className: 'cc-app' },
          h('header', { className: 'cc-header' },
            h('div', { className: 'cc-title' },
              h('span', { className: 'cc-title-mark' }, h(Icon, { name: 'commit', size: 19 })),
              h('div', null,
                h('h1', null, '代码提交'),
                h('p', null, workspace ? shortPath(workspace) : '选择一个工作区开始'))),
            h('nav', { className: 'cc-view-tabs', role: 'tablist', 'aria-label': '工作台视图' },
              h('button', {
                type: 'button',
                role: 'tab',
                'aria-selected': view === 'search',
                className: 'cc-view-tab' + (view === 'search' ? ' is-active' : ''),
                onClick: () => setView('search'),
              }, h(Icon, { name: 'search', size: 14 }), '文件搜索'),
              h('button', {
                type: 'button',
                role: 'tab',
                'aria-selected': view === 'changes',
                className: 'cc-view-tab' + (view === 'changes' ? ' is-active' : ''),
                onClick: () => setView('changes'),
              }, h(Icon, { name: 'commit', size: 14 }), '变更提交'),
              h('button', {
                type: 'button',
                role: 'tab',
                'aria-selected': view === 'thirdparty',
                className: 'cc-view-tab' + (view === 'thirdparty' ? ' is-active' : ''),
                onClick: () => setView('thirdparty'),
                title: '检测项目依赖的三方 jar 包，可选择版本打包到桌面\\更新包',
              }, h(Icon, { name: 'package', size: 14 }), '三方jar包'),
              h('button', {
                type: 'button',
                role: 'tab',
                'aria-selected': view === 'commons',
                className: 'cc-view-tab' + (view === 'commons' ? ' is-active' : ''),
                onClick: () => setView('commons'),
                title: '维护每个项目的常用表：搜索、链接数据库（前 100 张表 + AI 分析）、检索实体类模拟表结构',
              }, h(Icon, { name: 'database', size: 14 }), '常用表维护'),
              h('button', {
                type: 'button',
                role: 'tab',
                'aria-selected': view === 'settings',
                className: 'cc-view-tab' + (view === 'settings' ? ' is-active' : ''),
                onClick: () => setView('settings'),
              }, h(Icon, { name: 'settings', size: 14 }), '设置'),
              h('button', {
                type: 'button',
                role: 'tab',
                'aria-selected': view === 'sim',
                className: 'cc-view-tab' + (view === 'sim' ? ' is-active' : ''),
                onClick: () => setView('sim'),
                title: '启动本地页面模拟服务，内嵌预览真实页面（mock 接口 + 静态资源代理）',
              }, h(Icon, { name: 'monitor', size: 14 }), '页面模拟')),
            h('div', { className: 'cc-header-actions' },
              h(SearchableSelect, {
                className: 'cc-workspace-select',
                value: workspace,
                options: workspaces.map(item => ({
                  value: item.path,
                  label: item.title,
                  hint: item.path,
                })),
                onChange: setWorkspace,
                icon: 'folder',
                placeholder: workspaces.length ? '选择工作区' : '没有可用工作区',
                ariaLabel: '选择工作区',
                searchPlaceholder: '搜索工作区…',
                emptyText: '没有匹配的工作区',
              }),
              h(Button, {
                icon: 'refresh',
                size: 'sm',
                onClick: () => { void refreshAll() },
                disabled: !workspace || scanning,
                title: '刷新全部状态：重新扫描仓库，并刷新变更列表、待推送提交、提交记录和文件列表',
              }, scanning ? '扫描中' : '刷新'))),
          view === 'changes' && scan ? h('div', { className: 'cc-summary' },
            h('div', { className: 'cc-summary-item' }, h('strong', null, formatCount(summary.repos)), h('span', null, '仓库')),
            h('div', { className: 'cc-summary-item', 'data-tone': 'warn' }, h('strong', null, formatCount(summary.changed)), h('span', null, '个文件有修改')),
            h('div', { className: 'cc-summary-item', 'data-tone': 'danger' }, h('strong', null, formatCount(summary.conflicted)), h('span', null, '处冲突')),
            h('div', { className: 'cc-summary-item', 'data-tone': 'info' }, h('strong', null, formatCount(summary.unpushed)), h('span', null, '个仓库待推送')),
            scan.cached ? h('span', { className: 'cc-muted cc-summary-cache' }, '缓存结果') : null) : null,
          error ? h('div', { className: 'cc-banner cc-banner-error', role: 'alert' },
            h(Icon, { name: 'alert', size: 16 }),
            h('span', null, error),
            h('button', { type: 'button', onClick: () => setError(''), 'aria-label': '关闭' }, h(Icon, { name: 'close', size: 14 }))) : null,
          scanWarnings.length ? h('div', { className: 'cc-banner cc-banner-warn' },
            h(Icon, { name: 'alert', size: 16 }),
            h('span', null, scanWarnings.slice(0, 3).join(' '))) : null,

          // Conflicts are only half of the story: a cherry-pick whose files are
          // all resolved still needs "继续优选" before the commit exists, and
          // that state looks clean everywhere else.
          repo?.sequence && (repo.counts?.conflicted || 0) === 0
            ? h('div', { className: 'cc-banner cc-banner-warn cc-sequence-banner' },
              h(Icon, { name: 'alert', size: 16 }),
              h('span', null, `${SEQUENCE_LABELS[repo.sequence]}还没做完：冲突都解决了，把这次${SEQUENCE_LABELS[repo.sequence]}做完后提交才会真正生成。${(repo.sequenceQueue?.length || 0) > 1 ? `队列里还有 ${repo.sequenceQueue.length} 个提交（${repo.sequenceQueue.slice(0, 3).map(item => item.hash.slice(0, 7)).join(' → ')}${repo.sequenceQueue.length > 3 ? ' …' : ''}）。` : ''}`),
              h(Button, {
                size: 'sm',
                tone: 'primary',
                disabled: busy === `rebase:${repo.path}`,
                onClick: () => doRebaseAction('continue', { push: repo.sequence === 'cherry-pick' }),
              }, busy === `rebase:${repo.path}`
                ? '处理中…'
                : repo.sequence === 'cherry-pick' ? '继续优选并推送' : `继续${SEQUENCE_LABELS[repo.sequence]}`))
            : null,

          pendingBatchPick ? h('div', {
            className: 'cc-banner cc-banner-warn cc-batch-resume-banner',
            role: 'status',
          },
          h(Icon, { name: 'sparkle', size: 16 }),
          h('span', null,
            `批量优选中断：还有 ${pendingBatchPick.remaining.length} 个仓库（${pendingBatchCommits} 个提交）待继续。`
            + (pendingBatchBlocked
              ? '先解决当前冲突并点「继续优选并推送」完成该仓库，再继续剩下的仓库。'
              : '冲突已处理完，可以继续剩下的仓库。')),
          h('div', { className: 'cc-batch-resume-actions' },
            h(Button, { size: 'sm', tone: 'primary', onClick: resumeBatchPick }, '继续批量优选'),
            h(Button, { size: 'sm', onClick: clearBatchPickPending }, '放弃'))) : null,

          h('div', { className: 'cc-layout' + (view !== 'changes' ? ' cc-layout--search' : '') },
            view !== 'changes' ? null : h('aside', { className: 'cc-repos', 'aria-label': '仓库列表' },
              h('div', { className: 'cc-repos-head' },
                h('label', { className: 'cc-search' },
                  h(Icon, { name: 'search', size: 14 }),
                  h('input', {
                    value: repoSearch,
                    onChange: event => setRepoSearch(event.target.value),
                    placeholder: '搜索仓库或分支',
                    'aria-label': '搜索仓库或分支',
                  })),
                h('label', {
                  className: 'cc-repos-all',
                  title: '全选当前列出的仓库，用于批量提交、批量分支等',
                },
                h('input', {
                  type: 'checkbox',
                  checked: filteredRepos.length > 0 && filteredRepos.every(item => batchRepoPaths.has(item.path)),
                  onChange: toggleAllBatchRepos,
                  'aria-label': '全选仓库',
                }),
                h('span', null, '全选'))),
              h('div', { className: 'cc-repos-tools' },
                h('button', {
                  type: 'button',
                  className: 'cc-hidden-toggle' + (showHiddenRepos ? ' is-active' : ''),
                  'aria-pressed': showHiddenRepos,
                  title: '展示或收起右键隐藏的仓库；隐藏列表和「无需优选」标记会随配置同步到 Git',
                  onClick: () => setShowHiddenRepos(value => !value),
                },
                h(Icon, { name: showHiddenRepos ? 'eye' : 'eyeOff', size: 13 }),
                h('span', null, `展示隐藏仓库${hiddenRepoCount ? `（${hiddenRepoCount}）` : ''}`)),
                prefSync?.pending ? h('span', {
                  className: 'cc-pref-sync-pending',
                  title: `${preferenceDelayText(prefSync)}：隐藏仓库 / 无需优选设置已保存，稍后自动提交`,
                }, '待同步') : null),
              h('div', { className: 'cc-repo-list' },
                filteredRepos.length === 0
                  ? h(Empty, {
                    icon: repoSearch.trim() ? 'search' : 'eyeOff',
                    title: repoSearch.trim()
                      ? '没有匹配的仓库'
                      : (hiddenRepoCount > 0 ? '仓库都隐藏了' : '没有仓库'),
                  }, repoSearch.trim()
                    ? '换个关键词试试。'
                    : (hiddenRepoCount > 0
                      ? '点击上方「展示隐藏仓库」查看，或右键取消隐藏。'
                      : '当前工作区没有检测到 Git 或 SVN 仓库。'))
                  : filteredRepos.map(item => h('div', {
                    key: item.path,
                    role: 'button',
                    tabIndex: 0,
                    className: 'cc-repo' + (item.path === selectedRepoPath ? ' is-active' : '')
                      + (hiddenRepoSet.has(item.path) ? ' is-hidden' : ''),
                    onClick: () => selectRepo(item.path),
                    onContextMenu: event => {
                      event.preventDefault()
                      event.stopPropagation()
                      selectRepo(item.path)
                      setRepoMenu({ path: item.path, x: event.clientX, y: event.clientY })
                    },
                    onKeyDown: event => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault()
                        selectRepo(item.path)
                      }
                    },
                    'aria-current': item.path === selectedRepoPath ? 'true' : undefined,
                    title: `${item.name} · 右键可更新、切换分支、优选、推送、隐藏`,
                  },
                  h('span', { className: 'cc-repo-top' },
                    h('input', {
                      type: 'checkbox',
                      className: 'cc-repo-check',
                      checked: batchRepoPaths.has(item.path),
                      onClick: event => event.stopPropagation(),
                      onKeyDown: event => event.stopPropagation(),
                      onChange: () => toggleBatchRepo(item.path),
                      'aria-label': `把 ${item.name} 加入批量提交`,
                    }),
                    h('span', {
                      className: 'cc-repo-dot',
                      'data-tone': !item.ok ? 'danger' : (item.counts?.conflicted || 0) > 0 ? 'danger'
                        : (item.counts?.changed || 0) > 0 ? 'warn' : 'ok',
                      title: !item.ok ? item.error : '状态',
                    }),
                    h('strong', { className: 'cc-repo-name' }, item.name),
                    h('span', { className: 'cc-kind', 'data-kind': item.kind }, item.kind === 'git' ? 'GIT' : 'SVN'),
                    hiddenRepoSet.has(item.path)
                      ? h('span', { className: 'cc-repo-hidden-tag', title: '已隐藏，右键可取消隐藏' }, '已隐藏')
                      : null),
                  h('span', { className: 'cc-repo-meta' },
                    h(Icon, { name: item.kind === 'git' ? 'branch' : 'svn', size: 12 }),
                    h('span', { className: 'cc-ellipsis' }, item.branch || (item.ok ? '未识别分支' : '不可用')),
                    (() => {
                      const fresh = repoActivityOf(item.lastModifiedAt)
                      return fresh
                        ? h('span', {
                          className: `cc-repo-fresh is-${fresh.key}`,
                          title: `${fresh.label}有代码改动${ageLabel(item.lastModifiedAt) === '修改时间未知' ? '' : ` · 最近 ${ageLabel(item.lastModifiedAt)}`}`,
                        }, fresh.label)
                        : null
                    })(),
                    item.kind === 'git' && ((item.ahead || 0) > 0 || (!item.upstream && item.hasCommits))
                      ? h('span', { className: 'cc-repo-push', title: '还有提交没有推送到远程' }, item.ahead > 0 ? `↑${item.ahead}` : '未推送')
                      : null,
                    (item.counts?.changed || 0) > 0 ? h('span', { className: 'cc-repo-count' }, item.counts.changed) : null),
                  !item.ok ? h('span', { className: 'cc-repo-error' }, item.error) : null))),
              batchRepos.length > 1 ? h('div', { className: 'cc-batch-bar' },
                h('span', null, `已选 ${batchRepos.length} 个仓库`),
                h('div', { className: 'cc-batch-bar-actions' },
                  h('button', {
                    type: 'button',
                    onClick: () => setBatchBranch({ repos: batchRepos }),
                    disabled: Boolean(busy),
                  }, '分支…'),
                  h('button', {
                    type: 'button',
                    onClick: doBatchUpdate,
                    disabled: busy === 'batch-update',
                  }, busy === 'batch-update' ? '更新中…' : '更新选中'),
                  h('button', { type: 'button', onClick: clearBatchSelection }, '清除多选'))) : null),

            h('main', { className: 'cc-main' },
              view === 'search'
                ? h(SearchPane, {
                  workspace,
                  repos,
                  scanning,
                  upDepth,
                  onUpDepth: setUpDepth,
                  scanRoot: scan?.scanRoot || '',
                  upDepthApplied: scan?.upDepth ?? 0,
                })
                : view === 'thirdparty'
                  ? h(ThirdPartyJarsPane, { workspace, showToast })
                : view === 'sim'
                  ? h(PageSimPane, {
                    workspace,
                    showToast,
                    simTarget,
                    onSimTargetDone: () => setSimTarget(null),
                  })
                : view === 'commons'
                  ? h(CommonTablesPane, { workspace, showToast })
                : view === 'settings'
                  ? h(ConfigPane, {
                    workspace,
                    onSaved: result => showToast(
                      result?.sync?.ok === false
                        ? `配置已保存，但 Git 同步失败：${result.sync.message}`
                        : result?.sync?.ok
                          ? '配置已保存并同步到 Git。'
                          : 'Maven 配置已保存。',
                      result?.sync?.ok === false ? 'error' : 'success',
                    ),
                  })
                : batchRepos.length > 1
                  ? h(BatchPanel, {
                    repos: batchRepos,
                    selection: batchFiles,
                    message,
                    setMessage,
                    busy,
                    onOpenRepo: selectRepo,
                    onToggleRepo: toggleBatchRepo,
                    onToggleAll: toggleBatchRepoAll,
                    onToggleFile: toggleBatchFile,
                    onResolveConflict: path => {
                      selectRepo(path)
                      setTab('conflicts')
                    },
                    onDiff: openDiff,
                    onIgnore: openIgnore,
                    onCommit: () => doBatchCommit(false),
                    onCommitPush: () => doBatchCommit(true),
                    onPush: doBatchPush,
                    onClear: clearBatchSelection,
                    onBatchPick: () => setBatchPick({ repos: batchRepos }),
                    onBatchMaven: () => setBatchMaven({ repos: batchRepos }),
                    onBatchBranch: () => setBatchBranch({ repos: batchRepos }),
                    onBatchSync: () => setBatchSync({ repos: batchRepos }),
                    onAiMessage: suggestBatchMessage,
                    aiError: batchAiError,
                    onOpenInPageSim: openInPageSim,
                  })
                  : h('div', { className: 'cc-changes-view' },
              !scan && scanning ? h('div', { className: 'cc-center' }, h(Spinner, { label: '正在扫描工作区…' })) : null,
              !scan && !scanning ? h(Empty, { icon: 'git', title: '还没有扫描结果', children: '选择工作区后点击刷新。' }) : null,
              scan && !repo ? h(Empty, { icon: 'git', title: '没有可显示的仓库', children: '当前工作区没有检测到 Git 或 SVN 工作副本。' }) : null,
              repo ? h('div', { className: 'cc-repo-view' },
                h('div', { className: 'cc-repo-head' },
                  h('div', { className: 'cc-repo-title' },
                    h('div', null,
                      h('h2', null, repo.name),
                      h('p', { title: repo.path }, repo.path))),
                  h('div', { className: 'cc-repo-badges' },
                    h(Chip, { tone: repo.kind === 'git' ? 'info' : 'warn' }, repo.kind === 'git' ? 'Git' : 'SVN'),
                    repo.branch ? h(Chip, { tone: 'neutral' }, repo.branch) : null,
                    repo.detached ? h(Chip, { tone: 'warn' }, '分离头指针') : null,
                    repo.rebaseInProgress ? h(Chip, { tone: 'warn' }, '变基未完成') : null,
                    repo.kind === 'git' && repo.upstream ? h(Chip, { tone: 'neutral' }, `↑${repo.ahead} ↓${repo.behind}`) : null,
                    repo.kind === 'git' && !repo.upstream && repo.ok ? h(Chip, { tone: 'warn' }, '未设置上游') : null,
                    repo.kind === 'svn' ? h(Chip, { tone: 'neutral' }, '提交即推送') : null),
                  h('div', { className: 'cc-repo-actions' },
                    h(Button, {
                      size: 'sm',
                      icon: 'download',
                      onClick: () => doUpdate(repo.path),
                      disabled: busy === `update:${repo.path}`,
                    }, busy === `update:${repo.path}` ? '更新中…' : '更新'),
                    repo.kind === 'git' ? h(Button, {
                      size: 'sm',
                      icon: 'branch',
                      onClick: () => openBranches(repo.path),
                    }, '分支') : null,
                    repo.kind === 'git' ? h(Button, {
                      size: 'sm',
                      icon: 'sparkle',
                      onClick: () => openCompare(repo.path),
                    }, '优选') : null,
                    h(Button, {
                      size: 'sm',
                      icon: 'package',
                      onClick: () => openMaven(repo.path),
                    }, 'Maven install'),
                    h(Button, {
                      size: 'sm',
                      icon: 'download',
                      title: '构建这个仓库，然后把 target 产物打包到桌面\\更新包',
                      onClick: () => startPackage(repo.path),
                      disabled: busy === `package:${repo.path}`,
                    }, busy === `package:${repo.path}` ? '启动中…' : 'install + 打包'))),
                !repo.ok ? h('div', { className: 'cc-banner cc-banner-error' },
                  h(Icon, { name: 'alert', size: 16 }),
                  h('span', null, repo.error || '无法读取这个仓库。')) : null,
                h('div', { className: 'cc-tabs', role: 'tablist' },
                  h('button', {
                    type: 'button',
                    role: 'tab',
                    'aria-selected': tab === 'changes',
                    className: 'cc-tab' + (tab === 'changes' ? ' is-active' : ''),
                    onClick: () => setTab('changes'),
                  }, '变更', h('span', { className: 'cc-tab-count' }, files.length)),
                  h('button', {
                    type: 'button',
                    role: 'tab',
                    'aria-selected': tab === 'conflicts',
                    className: 'cc-tab' + (tab === 'conflicts' ? ' is-active' : ''),
                    onClick: () => setTab('conflicts'),
                  }, '解决冲突', h('span', { className: 'cc-tab-count cc-tab-count-danger' }, conflictFiles.length)),
                  h('button', {
                    type: 'button',
                    role: 'tab',
                    'aria-selected': tab === 'history',
                    className: 'cc-tab' + (tab === 'history' ? ' is-active' : ''),
                    onClick: () => setTab('history'),
                  }, '提交记录'),
                  h('button', {
                    type: 'button',
                    role: 'tab',
                    'aria-selected': tab === 'files',
                    className: 'cc-tab' + (tab === 'files' ? ' is-active' : ''),
                    onClick: () => setTab('files'),
                    title: '按目录树查看这个仓库的全部文件',
                  }, '文件')),
                tab === 'changes' ? h(ChangesPane, {
                  repo,
                  refreshTick: manualRefresh,
                  files: filteredFiles,
                  filter,
                  setFilter,
                  selectedPaths,
                  selectedCount,
                  message,
                  setMessage,
                  busy,
                  canPush,
                  onToggle: togglePath,
                  onToggleMany: togglePaths,
                  allCommittable: files.filter(file => !file.conflicted).length,
                  onToggleAll: () => {
                    if (selectedCount === files.filter(file => !file.conflicted).length) setSelectedPaths(new Set())
                    else setSelectedPaths(new Set(files.filter(file => !file.conflicted).map(file => file.path)))
                  },
                  onDiff: openDiff,
                  onOpenFile: file => { void openLocalFile(file) },
                  onOpenInPageSim: file => openInPageSim(joinRepoPath(repo.path, file.path)),
                  onIgnore: openIgnore,
                  onIgnoreByExt: openIgnoreByExt,
                  onRestore: restoreFiles,
                  onCommit: () => doCommit(false),
                  onCommitPush: () => doCommit(true),
                  amendMode,
                  amendInfo,
                  onToggleAmend: () => { void doToggleAmend() },
                  onUndoLastCommit: doUndoLastCommit,
                  onPush: () => setConfirmState({
                    title: '推送这个仓库？',
                    body: `将把 ${repo.name} 当前分支的 ${repo.ahead || 0} 个提交推送到远程。`,
                    confirmLabel: '推送',
                    onConfirm: () => { setConfirmState(null); void doPush() },
                  }),
                }) : tab === 'conflicts' ? h(ConflictsPane, {
                  repo,
                  conflictFiles,
                  conflictState,
                  choices,
                  busy,
                  onSelect: openConflict,
                  onChoice: setBlockChoice,
                  onCustom: setCustomText,
                  onApply: (stage, preset) => applyResolution(stage, preset),
                  onAi: askAi,
                  onManual: applyManualConflict,
                  onWhole: resolveWhole,
                  onRebase: doRebaseAction,
                  rebaseBusy: busy === `rebase:${repo.path}`,
                  onSetAll: choice => {
                    const next = {}
                    for (const block of conflictState?.data?.blocks || []) next[block.index] = { choice, text: '' }
                    setChoices(next)
                  },
                }) : tab === 'history' ? h(HistoryPane, {
                  repo,
                  showToast,
                  refreshTick: manualRefresh,
                  onRefresh: refreshAfterAction,
                  onConflicts: () => setTab('conflicts'),
                })
                  : h(FilesPane, {
                    repo,
                    refreshTick: scanTick,
                    onOpenFile: (path, name) => browseFile.open({
                      repo: repo.path,
                      path,
                      name,
                      line: 1,
                      query: '',
                    }),
                  })) : null))),

          diffState ? h(DiffOverlay, { state: diffState, onClose: () => setDiffState(null) }) : null,
          browseFile.state ? h(FileViewer, {
            state: browseFile.state,
            onSaved: () => { void refreshAfterAction() },
            onClose: browseFile.close,
            onBack: browseFile.back,
            canBack: browseFile.canBack,
            onJump: target => browseFile.jump({
              repo: target.repo,
              path: target.path,
              name: target.name,
              line: target.line || 1,
              query: target.word || '',
              ...(target.jar ? {
                jar: target.jar,
                jarEntry: target.jarEntry,
                jarName: target.repoName || '',
                virtualPath: target.path,
                matchWord: target.word || '',
              } : {}),
            }),
          }) : null,
          aiState ? h(AiOverlay, {
            state: aiState,
            onClose: () => setAiState(null),
            onApply: applyAi,
            onRetry: askAi,
            busy: busy === 'ai-apply',
          }) : null,
          ignoreState ? h(IgnoreDialog, {
            key: `${ignoreState.repo}:${ignoreState.files.map(file => file.path).join('|')}`,
            state: ignoreState,
            onClose: () => setIgnoreState(null),
            onConfirm: doIgnore,
          }) : null,
          batchReport ? h(BatchReport, {
            report: batchReport,
            onClose: () => setBatchReport(null),
          }) : null,
          branchState ? h(BranchDialog, {
            state: branchState,
            onClose: () => setBranchState(null),
            onCheckout: checkoutBranch,
            onUpdate: updateBranch,
            onSync: syncBranchDialog,
            onCreate: createBranch,
          }) : null,
          compareState ? h(CompareDialog, {
            repo: compareState.repo,
            onClose: () => {
              setCompareState(null)
              resetCompareMemory()
            },
            onDone: (result, repoPath) => {
              resetCompareMemory()
              return finishCompare(result, repoPath)
            },
            onToast: showToast,
            onSyncState: sync => { if (sync) setPrefSync(sync) },
          }) : null,
          mavenState ? h(MavenDialog, {
            repo: mavenState.repo,
            onClose: () => setMavenState(null),
            onDone: refreshAfterAction,
          }) : null,
          batchBranch ? h(BatchBranchDialog, {
            repos: batchBranch.repos,
            onClose: () => setBatchBranch(null),
            onDone: () => {
              setBatchBranch(null)
              void refreshAfterAction()
            },
          }) : null,
          batchSync ? h(BatchSyncDialog, {
            repos: batchSync.repos,
            onClose: () => {
              setBatchSync(null)
              noteBatchSyncClosed()
            },
            onDone: () => { void refreshAfterAction() },
          }) : null,
          batchPick ? h(BatchPickDialog, {
            repos: batchPick.repos,
            resume: batchPick.resume || null,
            onClose: () => setBatchPick(null),
            onDone: refreshAfterAction,
            onResolveConflict: repoPath => {
              setBatchPick(null)
              selectRepo(repoPath)
              setTab('conflicts')
              void refreshAfterAction()
            },
            onPendingSave: saveBatchPickPending,
            onPendingClear: clearBatchPickPending,
          }) : null,
          batchMaven ? h(BatchMavenDialog, {
            repos: batchMaven.repos,
            batchId: batchMaven.batchId || '',
            onClose: () => setBatchMaven(null),
            onDone: refreshAfterAction,
            onOpenFile: target => mavenFile.open(target),
            onHandoff: async data => {
              const copyInstead = async why => {
                try {
                  await navigator.clipboard.writeText(data.prompt)
                } catch {
                  return { ok: false, message: `${why}；复制排查内容也失败了，请手动新建会话后粘贴。` }
                }
                showToast(`${why}，排查内容已复制：新建会话后粘贴`)
                return { ok: true, copied: true }
              }

              // The shell owns conversation creation; ask it at click time so a
              // service that loads later is still picked up.
              const shell = hostCtx?.get?.('uiWorkspace')
              if (!shell || typeof shell.startSession !== 'function') {
                return copyInstead('当前 DSH 没有会话导航接口')
              }

              // Which workspace the session runs in decides its cwd. Passing
              // `undefined` let the shell fall back to whatever workspace was
              // active, so the failure (and its repo) showed up in an unrelated
              // project. Resolve by the repo path instead.
              const registry = hostCtx?.get?.('workspaces')
              const views = registry?.list?.getSnapshot?.()?.items || []
              const view = workspaceViewFor(views, data.workspace)
              let workspaceId = view?.workspaceId ?? data.workspace?.id
              let title = view?.title || data.workspace?.title || ''
              let created = false

              const openIn = id => shell.startSession(id, { prompt: data.prompt, whenDraftExists: 'append' })

              if (!workspaceId) {
                // The repo is not inside any registered workspace. Registering
                // it is the only way to get a session whose cwd is the repo —
                // picking an existing workspace is what went wrong before.
                if (typeof registry?.create !== 'function') {
                  return copyInstead('这个仓库不在任何工作区里')
                }
                try {
                  const made = await registry.create({ path: data.repo })
                  workspaceId = made?.workspaceId
                  title = made?.title || ''
                  created = true
                } catch (createFailure) {
                  return { ok: false, message: `为 ${data.repo} 新建工作区失败：${createFailure?.message || '未知原因'}` }
                }
              }

              try {
                await openIn(workspaceId)
              } catch (firstFailure) {
                // A stale id (workspace removed since the build) or one the
                // client cannot reach: registering the repo still beats
                // dropping the user back into the wrong workspace.
                if (!created && typeof registry?.create === 'function') {
                  try {
                    const made = await registry.create({ path: data.repo })
                    await openIn(made?.workspaceId)
                    showToast(`已为「${made?.title || data.name}」新建工作区并在其中开会话`)
                    return { ok: true }
                  } catch {
                    return { ok: false, message: firstFailure?.message || '打不开新会话' }
                  }
                }
                return { ok: false, message: firstFailure?.message || '打不开新会话' }
              }
              showToast(created
                ? `已为「${title || data.name}」新建工作区并在其中开会话`
                : `已在工作区「${title || data.name}」里开会话`)
              return { ok: true }
            },
            onStarted: id => {
              setTaskWatch(true)
              setBatchMaven(current => (current ? { ...current, batchId: id } : current))
            },
          }) : null,
          mavenFile.state ? h(FileViewer, {
            state: mavenFile.state,
            onSaved: () => { void refreshAfterAction() },
            onClose: mavenFile.close,
            onBack: mavenFile.back,
            canBack: mavenFile.canBack,
            onJump: target => mavenFile.jump({
              repo: target.repo,
              path: target.path,
              name: target.name,
              line: target.line || 1,
              query: target.word || '',
              ...(target.jar ? {
                jar: target.jar,
                jarEntry: target.jarEntry,
                jarName: target.repoName || '',
                virtualPath: target.path,
                matchWord: target.word || '',
              } : {}),
            }),
          }) : null,
          updateState ? h(UpdateDivergedDialog, {
            state: updateState,
            busy: Boolean(busy),
            onClose: () => setUpdateState(null),
            onApply: strategy => {
              const target = updateState
              setUpdateState(null)
              void doUpdate(target.repo, strategy)
            },
          }) : null,
          confirmState ? h(ConfirmOverlay, { state: confirmState, onClose: () => setConfirmState(null) }) : null,
          precheckState ? h(PrecheckOverlay, {
            state: precheckState,
            onClose: () => setPrecheckState(null),
            onContinue: () => {
              const target = precheckState
              setPrecheckState(null)
              if (target.batch) {
                void doBatchCommit(target.push, { skipPrecheck: true, jobs: target.batch })
              } else {
                void doCommit(target.push, { skipPrecheck: true, paths: target.paths })
              }
            },
            onExclude: () => {
              const target = precheckState
              setPrecheckState(null)
              const flagged = new Set(target.findings.map(item => item.path))
              if (target.batch) {
                const next = target.batch
                  .map(job => ({ ...job, paths: job.paths.filter(path => !flagged.has(path)) }))
                  .filter(job => job.paths.length > 0)
                setBatchFiles(current => {
                  const updated = { ...current }
                  for (const job of target.batch) {
                    updated[job.repo.path] = new Set(job.paths.filter(path => !flagged.has(path)))
                  }
                  return updated
                })
                if (next.length === 0) {
                  showToast('勾选的文件都被标记了，没有剩下可以提交的。', 'info')
                  return
                }
                void doBatchCommit(target.push, { skipPrecheck: true, jobs: next })
                return
              }
              const remaining = target.paths.filter(path => !flagged.has(path))
              if (remaining.length === 0) {
                showToast('勾选的文件都被标记了，没有剩下可以提交的。', 'info')
                return
              }
              setSelectedPaths(new Set(remaining))
              void doCommit(target.push, { skipPrecheck: true, paths: remaining })
            },
          }) : null,
          repoMenu && menuRepo ? h('div', {
            className: 'cc-context-menu',
            role: 'menu',
            'aria-label': `${menuRepo.name} 的仓库操作`,
            style: {
              left: Math.max(8, Math.min(repoMenu.x, window.innerWidth - 232)),
              top: Math.max(8, Math.min(repoMenu.y, window.innerHeight - 300)),
            },
            onClick: event => event.stopPropagation(),
            onPointerDown: event => event.stopPropagation(),
            onContextMenu: event => { event.preventDefault(); event.stopPropagation() },
          },
          h('span', { className: 'cc-context-title' }, menuRepo.name),
          h('button', {
            type: 'button',
            className: 'cc-context-item',
            role: 'menuitem',
            disabled: !menuRepo.ok || busy === `update:${menuRepo.path}`,
            onClick: () => { setRepoMenu(null); void doUpdate(menuRepo.path) },
          }, busy === `update:${menuRepo.path}` ? '更新中…' : '更新（拉取）'),
          h('button', {
            type: 'button',
            className: 'cc-context-item',
            role: 'menuitem',
            disabled: menuRepo.kind !== 'git',
            onClick: () => { setRepoMenu(null); void openBranches(menuRepo.path) },
          }, '切换分支…'),
          h('button', {
            type: 'button',
            className: 'cc-context-item',
            role: 'menuitem',
            disabled: menuRepo.kind !== 'git',
            onClick: () => { setRepoMenu(null); openCompare(menuRepo.path) },
          }, '优选…'),
          h('button', {
            type: 'button',
            className: 'cc-context-item',
            role: 'menuitem',
            disabled: menuRepo.kind !== 'git' || !menuPushable || Boolean(busy),
            onClick: () => {
              setRepoMenu(null)
              setConfirmState({
                title: '推送这个仓库？',
                body: menuRepo.ahead > 0
                  ? `将把 ${menuRepo.name} 当前分支的 ${menuRepo.ahead} 个提交推送到远程。`
                  : `将为 ${menuRepo.name} 首次推送并设置上游。`,
                confirmLabel: '推送',
                onConfirm: () => { setConfirmState(null); void doPush(menuRepo.path) },
              })
            },
          }, menuRepo.kind !== 'git'
            ? '推送（SVN 提交即推送）'
            : menuPushable
              ? (menuRepo.ahead > 0 ? `推送（${menuRepo.ahead} 个提交）` : '推送（首次，设置上游）')
              : '没有待推送的提交'),
          h('span', { className: 'cc-context-sep' }),
          h('button', {
            type: 'button',
            className: 'cc-context-item',
            role: 'menuitem',
            onClick: () => { setRepoMenu(null); openMaven(menuRepo.path) },
          }, 'Maven install…'),
          h('button', {
            type: 'button',
            className: 'cc-context-item',
            role: 'menuitem',
            onClick: () => { setRepoMenu(null); void startPackage(menuRepo.path) },
          }, 'install + 打包到桌面…'),
          h('button', {
            type: 'button',
            className: 'cc-context-item',
            role: 'menuitem',
            onClick: () => {
              setRepoMenu(null)
              const text = menuRepo.path
              if (navigator.clipboard?.writeText) {
                navigator.clipboard.writeText(text)
                  .then(() => showToast('已复制仓库路径。', 'success'))
                  .catch(() => showToast(text, 'info'))
              } else {
                showToast(text, 'info')
              }
            },
          }, '复制仓库路径'),
          h('button', {
            type: 'button',
            className: 'cc-context-item',
            role: 'menuitem',
            onClick: () => { setRepoMenu(null); void toggleRepoHidden(menuRepo.path) },
          }, hiddenRepoSet.has(menuRepo.path) ? '取消隐藏仓库' : '隐藏仓库')) : null,
          h(TaskBar, {
            tasks,
            dismissed: taskDismissed,
            onOpenBatch: batch => setBatchMaven({
              batchId: batch.id,
              repos: batch.rows.map(row => ({ path: row.path, name: row.name })),
            }),
            onOpenMaven: repoPath => openMaven(repoPath),
            onDismiss: id => setTaskDismissed(id),
          }),
          toast ? h('div', { className: 'cc-toast', 'data-tone': toast.tone, role: 'status' },
            h(Icon, { name: toast.tone === 'error' ? 'alert' : toast.tone === 'success' ? 'check' : 'clock', size: 15 }),
            h('span', null, toast.message),
            h('button', { type: 'button', onClick: hideToast, 'aria-label': '关闭提示' }, h(Icon, { name: 'close', size: 13 }))) : null))
    }

    const CONFIG_FIELDS = [
      { key: 'mavenCommand', label: 'Maven 命令', placeholder: 'mvn', help: 'PATH 中的命令或 mvn.cmd 绝对路径' },
      { key: 'mavenGoals', label: '构建目标', placeholder: 'install', help: '默认执行 install，可改为 clean install' },
      { key: 'mavenArgs', label: '额外参数', placeholder: '-T 1C', help: '会追加到 mvn 命令中' },
      { key: 'mavenSettings', label: 'settings.xml', placeholder: '留空则自动生成', help: '指定后复制并注入仓库配置' },
      { key: 'localRepository', label: '本地仓库路径', placeholder: '~/.m2/repository', help: '对应 -Dmaven.repo.local' },
      { key: 'remoteRepository', label: '远程仓库地址', placeholder: 'https://repo.maven.apache.org/maven2', help: '作为 Maven repository 注入' },
      { key: 'repositoryId', label: '仓库 ID', placeholder: 'dsh-codecommit', help: '用于生成的 repository / mirror id' },
      { key: 'profiles', label: 'Profile', placeholder: 'dev', help: '多个 profile 用逗号分隔' },
      { key: 'timeoutSeconds', label: '超时（秒）', placeholder: '1800', help: '超时后终止 Maven 进程' },
    ]
    const CONFIG_BOOLEANS = [
      { key: 'mirrorAll', label: '镜像所有仓库', help: '把远程仓库作为 mirrorOf=*，会覆盖 POM 中的其他仓库' },
      { key: 'skipTests', label: '跳过测试', help: '追加 -DskipTests' },
      { key: 'offline', label: '离线构建', help: '追加 -o' },
    ]

    function ConfigPane({ workspace, onSaved }) {
      const [data, setData] = useRemembered('config.data', null)
      const [globalValues, setGlobalValues] = useRemembered('config.globalValues', () => ({}))
      const [override, setOverride] = useRemembered('config.override', () => ({}))
      const [loading, setLoading] = useState(() => configRuntime.key !== workspace || !rememberedState.get('config.data'))
      const [saving, setSaving] = useState(false)
      const [error, setError] = useRemembered('config.error', '')
      const [detections, setDetections] = useRemembered('config.detections', null)
      const [detecting, setDetecting] = useState(false)
      const [notice, setNotice] = useRemembered('config.notice', '')
      const [storage, setStorage] = useRemembered('config.storage', null)
      const [storageDefaults, setStorageDefaults] = useRemembered('config.storageDefaults', () => ({ git: {} }))
      const [storagePaths, setStoragePaths] = useRemembered('config.storagePaths', () => ({ localPath: '', activePath: '', storagePath: '' }))
      const [testing, setTesting] = useState(false)
      const [syncing, setSyncing] = useState(false)
      const [testResult, setTestResult] = useRemembered('config.testResult', null)
      const [saveNotice, setSaveNotice] = useRemembered('config.saveNotice', null)
      const [aiCatalog, setAiCatalog] = useRemembered('config.aiCatalog', null)
      const [aiProvider, setAiProvider] = useRemembered('config.aiProvider', '')
      const [aiModel, setAiModel] = useRemembered('config.aiModel', '')
      const [aiLoading, setAiLoading] = useState(false)
      const [aiSaving, setAiSaving] = useState(false)
      const [aiNotice, setAiNotice] = useRemembered('config.aiNotice', null)

      useEffect(() => {
        // Unsaved Maven settings / storage edits survive switching to another
        // plugin and back; only an actual workspace change refetches.
        const key = workspace || ''
        if (configRuntime.key === key && rememberedState.get('config.data')) return undefined
        configRuntime.key = key
        let active = true
        setLoading(true)
        setError('')
        setSaveNotice(null)
        setTestResult(null)
        api(`/config${workspace ? `?workspace=${encodeURIComponent(workspace)}` : ''}`)
          .then(result => {
            if (!active) return
            setData(result)
            setGlobalValues(result.global || {})
            setOverride(result.workspace || {})
            setStorage(result.storage?.settings || { mode: 'local', git: {} })
            setStorageDefaults(result.storage?.defaults || { git: {} })
            setStoragePaths({
              localPath: result.storage?.localPath || result.configPath || '',
              activePath: result.storage?.activePath || result.configPath || '',
              storagePath: result.storage?.storagePath || result.storagePath || '',
            })
          })
          .catch(loadError => { if (active) setError(loadError.message) })
          .finally(() => { if (active) setLoading(false) })
        return () => { active = false }
      }, [workspace])

      // Global model selection: independent from the Maven config above and
      // shared by every AI feature of the plugin (commit messages, conflict
      // suggestions, page-sim mock data).
      async function loadAiModels() {
        setAiLoading(true)
        try {
          const result = await api('/ai/models')
          setAiCatalog(result)
          const current = result?.current || {}
          const provider = current.provider || result?.providers?.[0]?.id || ''
          const models = result?.providers?.find(item => item.id === provider)?.models || []
          const model = current.provider === provider && current.model
            ? current.model
            : (models[0]?.id || current.model || '')
          setAiProvider(provider)
          setAiModel(model)
          setAiNotice(null)
        } catch (modelError) {
          setAiNotice({ tone: 'bad', text: `读取模型列表失败：${modelError.message}` })
        } finally {
          setAiLoading(false)
        }
      }

      useEffect(() => {
        void loadAiModels()
      }, [])

      function pickAiProvider(nextProvider) {
        setAiProvider(nextProvider)
        const models = aiCatalog?.providers?.find(item => item.id === nextProvider)?.models || []
        setAiModel(current => (models.some(item => item.id === current) ? current : (models[0]?.id || '')))
        setAiNotice(null)
      }

      async function switchAiModel() {
        if (aiSaving || !aiProvider || !aiModel) return
        setAiSaving(true)
        setAiNotice(null)
        try {
          const result = await api('/ai/model', { provider: aiProvider, model: aiModel })
          setAiCatalog(result)
          setAiProvider(result?.current?.provider || aiProvider)
          setAiModel(result?.current?.model || aiModel)
          setAiNotice({
            tone: 'ok',
            text: `已切换到 ${result?.current?.provider}/${result?.current?.model}，后续 AI 写提交说明、解决冲突、模拟数据都会用这个模型。`,
          })
        } catch (modelError) {
          setAiNotice({ tone: 'bad', text: modelError.message })
        } finally {
          setAiSaving(false)
        }
      }

      function setGlobalField(key, value) {
        setGlobalValues(current => ({ ...current, [key]: value }))
      }

      function setOverrideField(key, value) {
        setOverride(current => {
          const next = { ...current }
          if (value === '' || value === undefined || value === null) delete next[key]
          else next[key] = value
          return next
        })
      }

      function setStorageMode(mode) {
        setStorage(current => ({ ...(current || { mode: 'local', git: {} }), mode }))
        setTestResult(null)
        setSaveNotice(null)
      }

      function setGitField(key, value) {
        setStorage(current => ({
          ...(current || { mode: 'local', git: {} }),
          git: { ...((current || {}).git || {}), [key]: value },
        }))
        setTestResult(null)
        setSaveNotice(null)
      }

      function syncDetail(sync) {
        if (!sync) return ''
        return [sync.message, sync.commit, sync.branch].filter(Boolean).join(' · ')
      }

      async function testStorage() {
        if (testing) return
        setTesting(true)
        setTestResult(null)
        setSaveNotice(null)
        try {
          const result = await api('/config/test', { storage })
          setTestResult(result || { ok: false, message: '测试没有返回结果。' })
        } catch (testError) {
          setTestResult({ ok: false, message: testError.message })
        } finally {
          setTesting(false)
        }
      }

      async function syncNow() {
        if (syncing) return
        setSyncing(true)
        setSaveNotice(null)
        try {
          const result = await api('/config/sync', { workspace })
          if (result.storage) {
            setData(current => current ? { ...current, storage: result.storage, configPath: result.configPath || current.configPath } : current)
            setStorage(result.storage.settings)
            setStorageDefaults(result.storage.defaults || storageDefaults)
            setStoragePaths({
              localPath: result.storage.localPath || '',
              activePath: result.storage.activePath || '',
              storagePath: result.storage.storagePath || '',
            })
          }
          const sync = result.sync || { ok: false, message: '同步没有返回结果。' }
          setSaveNotice({
            tone: sync.ok ? 'ok' : 'warn',
            text: sync.ok
              ? `同步完成：${syncDetail(sync)}`
              : `同步失败：${sync.message || '未知错误'}`,
          })
        } catch (syncError) {
          setSaveNotice({ tone: 'warn', text: `同步失败：${syncError.message}` })
        } finally {
          setSyncing(false)
        }
      }

      async function save() {
        if (!data) return
        setSaving(true)
        setError('')
        setSaveNotice(null)
        try {
          const nextWorkspaces = { ...(data.workspaces || {}) }
          const cleaned = {}
          for (const field of CONFIG_FIELDS) {
            if (override[field.key] !== undefined && override[field.key] !== '') {
              cleaned[field.key] = field.key === 'timeoutSeconds'
                ? Number(override[field.key])
                : override[field.key]
            }
          }
          for (const field of CONFIG_BOOLEANS) {
            if (typeof override[field.key] === 'boolean') cleaned[field.key] = override[field.key]
          }
          if (workspace && Object.keys(cleaned).length > 0) nextWorkspaces[workspace] = cleaned
          else if (workspace) delete nextWorkspaces[workspace]
          const result = await api('/config', {
            global: globalValues,
            workspaces: nextWorkspaces,
            workspace,
            storage: storage || data.storage?.settings,
          })
          setData(result)
          setGlobalValues(result.global || {})
          setOverride(result.workspace || {})
          if (result.storage) {
            setStorage(result.storage.settings)
            setStorageDefaults(result.storage.defaults || storageDefaults)
            setStoragePaths({
              localPath: result.storage.localPath || '',
              activePath: result.storage.activePath || '',
              storagePath: result.storage.storagePath || '',
            })
          }
          if (result.sync) {
            setSaveNotice({
              tone: result.sync.ok ? 'ok' : 'warn',
              text: result.sync.ok
                ? (result.sync.changed
                  ? `配置已保存并同步：${syncDetail(result.sync)}`
                  : `配置已保存：${result.sync.message || '配置没有变化'}`)
                : `配置已保存到本地，但 Git 同步失败：${result.sync.message || '未知错误'}`,
            })
          }
          onSaved?.(result)
        } catch (saveError) {
          setError(saveError.message)
        } finally {
          setSaving(false)
        }
      }

      function applyDetection(candidate) {
        const setter = workspace ? setOverrideField : setGlobalField
        if (candidate.kind !== 'maven-wrapper') {
          if (candidate.path) setter('mavenSettings', candidate.path)
          if (candidate.localRepository) setter('localRepository', candidate.localRepository)
          if (candidate.remoteRepository) setter('remoteRepository', candidate.remoteRepository)
          if (candidate.repositoryId) setter('repositoryId', candidate.repositoryId)
          if (candidate.mirrorAll) setter('mirrorAll', true)
        }
        if (candidate.mavenCommand) setter('mavenCommand', candidate.mavenCommand)
        setNotice(`已识别 ${candidate.relativePath || candidate.path}，请保存配置。`)
        setDetections(null)
      }

      async function detect() {
        if (!workspace) {
          setNotice('请先选择一个工作区，再自动识别 Maven 配置。')
          return
        }
        setDetecting(true)
        setNotice('')
        try {
          const result = await api('/maven/detect', { workspace })
          const candidates = result.candidates || []
          setDetections(candidates)
          if (candidates.length === 1) applyDetection(candidates[0])
          else if (candidates.length === 0) setNotice('没有找到 settings.xml 或 Maven Wrapper。')
        } catch (detectError) {
          setNotice(detectError.message)
        } finally {
          setDetecting(false)
        }
      }

      if (loading) return h('div', { className: 'cc-center' }, h(Spinner, { label: '读取 Maven 配置…' }))
      if (!data) {
        return h('div', { className: 'cc-config' },
          h('div', { className: 'cc-banner cc-banner-error' }, h(Icon, { name: 'alert', size: 16 }), h('span', null, error)))
      }
      const effective = data.effective || {}
      const draftStorage = storage || { mode: 'local', git: {} }
      const storedStorage = data.storage?.settings || draftStorage
      const draftMode = draftStorage.mode || 'local'
      const gitDraft = draftStorage.git || {}
      const gitDefaults = storageDefaults.git || {}
      const lastSync = storedStorage.lastSync
      let storageBadge = {
        label: '本地配置',
        tone: 'muted',
        title: `配置保存在本机：${data.localPath || data.configPath || ''}`,
      }
      if (storedStorage.mode === 'git') {
        if (lastSync?.ok === false) {
          storageBadge = { label: '同步失败', tone: 'bad', title: lastSync.message || '上次同步失败' }
        } else if (lastSync?.ok && lastSync.pushed) {
          storageBadge = { label: '已推送', tone: 'ok', title: `上次同步：${lastSync.message || '已推送'} · ${lastSync.at || ''}` }
        } else if (lastSync?.ok && lastSync.changed) {
          storageBadge = { label: '已提交', tone: 'warn', title: `上次同步：${lastSync.message || '已提交到本地'} · ${lastSync.at || ''}` }
        } else if (lastSync?.ok) {
          storageBadge = { label: '已同步', tone: 'ok', title: `上次同步：${lastSync.message || '配置没有变化'} · ${lastSync.at || ''}` }
        } else {
          storageBadge = { label: '待同步', tone: 'warn', title: '保存配置后会提交到 Git 仓库；也可以点下方「立即同步」' }
        }
      }
      const activePath = data.storage?.activePath || data.configPath || ''
      const localPath = storagePaths.localPath || data.localPath || data.configPath || ''

      function formatSyncTime(value) {
        if (!value) return ''
        const date = new Date(value)
        if (Number.isNaN(date.getTime())) return String(value)
        return date.toLocaleString('zh-CN', {
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        })
      }

      function storageInput(key, label, placeholder, help, wide = false) {
        return h('label', { className: 'cc-config-field' + (wide ? ' cc-config-span2' : ''), key: `storage-${key}` },
          h('span', null, label),
          h('input', {
            type: 'text',
            value: gitDraft[key] ?? '',
            placeholder: placeholder || gitDefaults[key] || '',
            onChange: event => setGitField(key, event.target.value),
            'aria-label': `配置同步${label}`,
          }),
          h('small', null, help))
      }

      function fieldInput(field, scope) {
        const values = scope === 'global' ? globalValues : override
        const value = values[field.key] ?? ''
        const placeholder = scope === 'global'
          ? field.placeholder
          : String(globalValues[field.key] ?? data.defaults?.[field.key] ?? field.placeholder)
        return h('label', { className: `cc-config-field ${scope === 'workspace' ? 'is-override' : ''}`, key: `${scope}-${field.key}` },
          h('span', null, field.label),
          h('input', {
            type: field.key === 'timeoutSeconds' ? 'number' : 'text',
            value,
            placeholder,
            min: field.key === 'timeoutSeconds' ? 30 : undefined,
            max: field.key === 'timeoutSeconds' ? 7200 : undefined,
            onChange: event => (scope === 'global'
              ? setGlobalField(field.key, event.target.value)
              : setOverrideField(field.key, event.target.value)),
            'aria-label': `${scope === 'global' ? '默认' : '当前工作区'}${field.label}`,
          }),
          h('small', null, field.help))
      }

      return h('div', { className: 'cc-config' },
        h('div', { className: 'cc-config-head' },
          h('div', null,
            h('span', { className: 'cc-search-kicker' }, 'Maven 配置'),
            h('h2', null, '构建参数与仓库地址'),
            h('p', { className: 'cc-muted' }, '默认配置对所有工作区生效；当前工作区可以覆盖。空白覆盖项表示继承默认。')),
          h('div', { className: 'cc-config-head-actions' },
            h('span', {
              className: 'cc-storage-badge',
              'data-tone': storageBadge.tone,
              title: storageBadge.title,
            }, storageBadge.label),
            h(Button, {
              size: 'sm',
              icon: 'search',
              onClick: detect,
              disabled: detecting || !workspace,
            }, detecting ? '识别中…' : '自动识别 Maven 配置'),
            h('span', { className: 'cc-config-path', title: activePath }, activePath))),
        notice ? h('div', { className: 'cc-config-detect-note' }, h(Icon, { name: 'sparkle', size: 14 }), h('span', null, notice)) : null,
        saveNotice ? h('div', { className: `cc-config-save-note is-${saveNotice.tone}` },
          h(Icon, { name: saveNotice.tone === 'warn' ? 'alert' : 'check', size: 14 }),
          h('span', null, saveNotice.text)) : null,
        detections && detections.length > 1 ? h('div', { className: 'cc-config-detect' },
          h('div', { className: 'cc-config-detect-head' },
            h('strong', null, `找到 ${detections.length} 个可识别配置`),
            h('button', { type: 'button', className: 'cc-link-button', onClick: () => setDetections(null) }, '关闭')),
          detections.slice(0, 8).map(candidate => h('button', {
            type: 'button',
            key: `${candidate.path}:${candidate.kind || 'settings'}`,
            className: 'cc-config-detect-row',
            onClick: () => applyDetection(candidate),
          },
          h('span', { className: 'cc-config-detect-path' }, candidate.relativePath || candidate.path),
          h('span', { className: 'cc-config-detect-meta' },
            candidate.localRepository || '无本地仓库',
            candidate.remoteRepository ? ` · ${candidate.remoteRepository}` : '',
            candidate.kind === 'maven-wrapper' ? ' · Maven Wrapper' : '')))) : null,
        (() => {
          const providers = Array.isArray(aiCatalog?.providers) ? aiCatalog.providers : []
          const providerEntry = providers.find(item => item.id === aiProvider) || null
          const models = Array.isArray(providerEntry?.models) ? providerEntry.models : []
          const current = aiCatalog?.current || null
          const currentLabel = current
            ? `${current.provider}/${current.model}${current.reasoningEffort ? `（推理强度 ${current.reasoningEffort}）` : ''}`
            : ''
          const dirty = Boolean(aiProvider && aiModel && (!current || current.provider !== aiProvider || current.model !== aiModel))
          return h('section', { className: 'cc-config-card cc-ai-model-card' },
            h('div', { className: 'cc-config-section-head' },
              h('h3', null, 'AI 模型'),
              h('span', {
                className: 'cc-storage-badge',
                'data-tone': aiCatalog ? (aiCatalog.ai ? 'ok' : 'warn') : 'muted',
                title: aiCatalog?.ai ? 'AI 功能可用' : '未检测到可用的默认模型或 LLM 服务',
              }, aiCatalog ? (aiCatalog.ai ? 'AI 可用' : 'AI 不可用') : (aiLoading ? '读取中…' : '未知'))),
            h('p', { className: 'cc-config-help' },
              '插件里的 AI 写提交说明、冲突解决建议、页面模拟模拟数据都使用 DSH 的默认模型。这里可以查看当前模型并切换；修改的是 DSH 全局默认模型，之后新建的会话也生效。'),
            h('div', { className: 'cc-ai-model-current' },
              h(Icon, { name: 'sparkle', size: 14 }),
              h('span', null, '当前默认模型：'),
              h('strong', null, currentLabel || '未设置'),
              current?.reasoningEffort ? h('span', { className: 'cc-muted' }, `推理强度 ${current.reasoningEffort}`) : null),
            aiLoading && !aiCatalog
              ? h('div', { className: 'cc-ai-model-empty' }, h(Spinner, { label: '读取可用模型…' }))
              : !aiCatalog
                ? h('div', { className: 'cc-ai-model-empty' },
                  h('span', { className: 'cc-muted' }, '暂时拿不到模型列表。'),
                  h(Button, { size: 'sm', icon: 'refresh', onClick: loadAiModels, disabled: aiLoading }, aiLoading ? '读取中…' : '重试'))
                : providers.length === 0
                  ? h('div', { className: 'cc-ai-model-empty' }, h('span', { className: 'cc-muted' }, 'DSH 没有返回可选模型，请先在 DSH 设置里配置模型提供方。'))
                  : h('div', { className: 'cc-ai-model-picker' },
                    h('label', { className: 'cc-ai-model-field' },
                      h('span', null, '提供方'),
                      h('select', {
                        value: aiProvider,
                        onChange: event => pickAiProvider(event.target.value),
                        'aria-label': '选择模型提供方',
                      }, providers.map(item => h('option', { key: item.id, value: item.id }, item.label && item.label !== item.id ? `${item.label}（${item.id}）` : item.id)))),
                    h('label', { className: 'cc-ai-model-field' },
                      h('span', null, '模型'),
                      h('select', {
                        value: aiModel,
                        onChange: event => { setAiModel(event.target.value); setAiNotice(null) },
                        'aria-label': '选择模型',
                        disabled: models.length === 0,
                      }, models.length === 0
                        ? h('option', { value: '' }, providerEntry?.error ? `模型列表读取失败：${providerEntry.error}` : '没有可选模型')
                        : models.map(item => h('option', { key: item.id, value: item.id }, item.label && item.label !== item.id ? `${item.label}（${item.id}）` : item.id)))),
                    h(Button, {
                      size: 'sm',
                      tone: dirty ? 'primary' : undefined,
                      icon: 'sparkle',
                      onClick: switchAiModel,
                      disabled: aiSaving || !aiProvider || !aiModel || !dirty,
                    }, aiSaving ? '切换中…' : (dirty ? '切换模型' : '当前模型'))),
            providerEntry?.error ? h('div', { className: 'cc-ai-model-warn' }, h(Icon, { name: 'alert', size: 13 }), h('span', null, `该提供方的模型列表读取失败：${providerEntry.error}`)) : null,
            aiNotice ? h('div', { className: `cc-ai-model-note is-${aiNotice.tone}` },
              h(Icon, { name: aiNotice.tone === 'ok' ? 'check' : 'alert', size: 13 }),
              h('span', null, aiNotice.text)) : null)
        })(),
        h('section', { className: 'cc-config-card' },
          h('div', { className: 'cc-config-section-head' },
            h('h3', null, '默认配置'),
            h('span', { className: 'cc-muted' }, `远程仓库默认：${data.defaults.remoteRepository}`)),
          h('div', { className: 'cc-config-grid' },
            CONFIG_FIELDS.map(field => fieldInput(field, 'global'))),
          h('div', { className: 'cc-config-switches' },
            CONFIG_BOOLEANS.map(field => h('label', { className: 'cc-config-check', key: field.key },
              h('input', {
                type: 'checkbox',
                checked: globalValues[field.key] === true,
                onChange: event => setGlobalField(field.key, event.target.checked),
              }),
              h('span', null, h('strong', null, field.label), h('small', null, field.help)))))),
        h('section', { className: 'cc-config-card' },
          h('div', { className: 'cc-config-section-head' },
            h('h3', null, '当前工作区覆盖'),
            h('span', { className: 'cc-muted' }, workspace || '未选择工作区')),
          h('div', { className: 'cc-config-grid' },
            CONFIG_FIELDS.map(field => fieldInput(field, 'workspace'))),
          h('div', { className: 'cc-config-switches' },
            CONFIG_BOOLEANS.map(field => h('label', { className: 'cc-config-check', key: field.key },
              h('span', null, h('strong', null, field.label), h('small', null, field.help)),
              h('select', {
                value: override[field.key] === undefined ? '' : String(override[field.key]),
                onChange: event => {
                  const value = event.target.value
                  setOverrideField(field.key, value === '' ? '' : value === 'true')
                },
                'aria-label': `当前工作区${field.label}`,
              },
              h('option', { value: '' }, '继承默认'),
              h('option', { value: 'true' }, '开启'),
              h('option', { value: 'false' }, '关闭'))))),
          h('div', { className: 'cc-config-reset' },
            h(Button, { size: 'sm', onClick: () => setOverride({}), disabled: !workspace }, '恢复继承默认'))),
        h('section', { className: 'cc-config-card cc-config-storage' },
          h('div', { className: 'cc-config-section-head' },
            h('h3', null, '配置同步到 Git'),
            h('span', { className: 'cc-muted' }, storedStorage.mode === 'git'
              ? `远端仓库${storedStorage.git?.remote ? ` · ${storedStorage.git.remote}` : '（未填远端）'} · 分支 ${storedStorage.git?.branch || 'main'}`
              : '默认保存在本机用户目录')),
          h('p', { className: 'cc-config-help' },
            '切到 Git 仓库后，配置文件存到下面这个仓库目录里的 JSON 文件，保存配置时自动 commit，开启自动推送还会 push 到远端，多台机器共用同一份 Maven 配置。'
            + '目录不存在会自动创建：远端有提交就 clone，空仓库就 init。凭据用本机已有的 git 配置（SSH key / credential helper），插件不保存账号密码。'
            + '隐藏仓库与「无需优选」标记也保存在同一份配置文件里，改动后 30 秒无新操作自动提交 / 推送。'),
          h('div', { className: 'cc-storage-modes', role: 'group', 'aria-label': '配置存储方式' },
            h('button', {
              type: 'button',
              className: 'cc-storage-mode' + (draftMode === 'local' ? ' is-active' : ''),
              onClick: () => setStorageMode('local'),
            }, h(Icon, { name: 'file', size: 13 }), '本地文件'),
            h('button', {
              type: 'button',
              className: 'cc-storage-mode' + (draftMode === 'git' ? ' is-active' : ''),
              onClick: () => setStorageMode('git'),
            }, h(Icon, { name: 'branch', size: 13 }), 'Git 仓库')),
          draftMode === 'local'
            ? h('div', { className: 'cc-storage-local' },
              h('span', null, '当前本机配置文件：'),
              h('code', null, localPath))
            : h(React.Fragment, null,
              h('div', { className: 'cc-config-grid cc-storage-grid' },
                storageInput('remote', '仓库地址', 'https://github.com/you/codecommit-config.git（留空只建本地仓库）',
                  '远端 Git 地址（https 或 ssh），留空只使用本地仓库目录', true),
                storageInput('branch', '分支', gitDefaults.branch || 'main', '首次 clone 后切到这个分支'),
                storageInput('dir', '本地目录', gitDefaults.dir || '',
                  '仓库克隆 / 初始化的目录，必须为空目录或已有 git 仓库', true),
                storageInput('fileName', '配置文件名', gitDefaults.fileName || 'config.json',
                  '仓库根目录下的 .json 文件名'),
                storageInput('authorName', '提交人姓名', gitDefaults.authorName || '',
                  '只写进提交记录，不修改本机 git 全局配置'),
                storageInput('authorEmail', '提交人邮箱', gitDefaults.authorEmail || '',
                  '只写进提交记录，不修改本机 git 全局配置'),
                storageInput('message', '提交说明', gitDefaults.message || '',
                  '每次自动提交使用的 commit message')),
              h('div', { className: 'cc-config-switches' },
                h('label', { className: 'cc-config-check' },
                  h('input', {
                    type: 'checkbox',
                    checked: gitDraft.autoPush !== false,
                    onChange: event => setGitField('autoPush', event.target.checked),
                  }),
                  h('span', null,
                    h('strong', null, '同步时自动 push 到远端'),
                    h('small', null, '关闭则只提交到本地仓库；没填仓库地址时也会跳过推送')))),
              testResult ? h('div', { className: 'cc-storage-test' + (testResult.ok ? ' is-ok' : ' is-bad') },
                h(Icon, { name: testResult.ok ? 'check' : 'alert', size: 13 }),
                h('span', null, testResult.message),
                testResult.gitVersion ? h('span', { className: 'cc-muted' }, testResult.gitVersion) : null) : null,
              lastSync ? h('div', { className: 'cc-storage-last' },
                `上次同步：${formatSyncTime(lastSync.at) || '未知时间'} · `
                + `${lastSync.ok ? (lastSync.changed ? (lastSync.pushed ? '已提交并推送' : '已提交到本地') : '配置没有变化') : '失败'}`
                + ` · ${lastSync.message || '无说明'}`
                + (lastSync.commit ? ` · ${lastSync.commit}` : '')
                + (lastSync.branch ? ` · ${lastSync.branch}` : '')) : null),
          h('div', { className: 'cc-storage-actions' },
            draftMode === 'git' ? h(Button, {
              size: 'sm',
              icon: 'check',
              onClick: testStorage,
              disabled: testing || saving || syncing,
            }, testing ? '测试中…' : '测试连接') : null,
            draftMode === 'git' ? h(Button, {
              size: 'sm',
              icon: 'cloud',
              onClick: syncNow,
              disabled: syncing || saving || storedStorage.mode !== 'git',
              title: storedStorage.mode === 'git'
                ? '立即把当前配置提交并推送到远端'
                : '先保存配置切到 Git 仓库，之后才能立即同步',
            }, syncing ? '同步中…' : '立即同步') : null,
            h('span', { className: 'cc-muted cc-storage-target' },
              draftMode === 'git'
                ? `目标配置文件：${storedStorage.mode === 'git' ? activePath : '(保存后确定)'}`
                : `本机配置：${localPath}`)),
          h('div', { className: 'cc-syncfiles' },
            h('div', { className: 'cc-syncfiles-head' },
              h('strong', null, storedStorage.mode === 'git' ? '同步到 Git 的文件' : '插件数据文件'),
              h('span', { className: 'cc-muted' }, '不建议修改文件路径和文件名')),
            ...(Array.isArray(data.syncFiles?.synced) ? data.syncFiles.synced : []).map(item => h('div', { className: 'cc-syncfile', key: item.key },
              h('span', { className: 'cc-syncfile-label' }, item.label),
              h('code', null, item.path))),
            ...(Array.isArray(data.syncFiles?.localOnly) ? data.syncFiles.localOnly : []).map(item => h('div', { className: 'cc-syncfile is-local', key: item.key },
              h('span', { className: 'cc-syncfile-label' }, `${item.label} · 不进 Git`),
              h('code', null, item.path))),
            h('p', { className: 'cc-config-help' },
              '以上文件由插件自动读写：改动路径或文件名会让不同机器上的配置、常用表对不上，甚至互相覆盖，所以不建议改。数据库连接密码只存本机，不会同步。'))),
        error ? h('div', { className: 'cc-banner cc-banner-error' },
          h(Icon, { name: 'alert', size: 16 }), h('span', null, error)) : null,
        h('div', { className: 'cc-config-effective' },
          h(Icon, { name: 'package', size: 15 }),
          h('span', null, `生效命令：${effective.mavenCommand} ${effective.mavenGoals}`),
          h('span', { className: 'cc-muted' }, `本地仓库 ${effective.localRepository} · 远程 ${effective.remoteRepository}`)),
        h('div', { className: 'cc-config-footer' },
          h('span', { className: 'cc-muted' }, draftMode === 'git'
            ? `保存时自动提交到配置仓库${gitDraft.autoPush !== false && String(gitDraft.remote || '').trim() ? '并推送远端' : ''}${storedStorage.mode === 'git' ? `（${activePath}）` : '；首次保存会创建 / 克隆仓库'}。`
            : '配置保存在本机用户目录，不写入任何仓库。'),
          h(Button, { tone: 'primary', icon: 'check', onClick: save, disabled: saving },
            saving
              ? (draftMode === 'git' ? '保存并同步中…' : '保存中…')
              : (draftMode === 'git' ? '保存并同步' : '保存配置'))))
    }

    /**
     * Live view of a branch job: the progress bar plus every step the server
     * has reported so far (local credential search/verification, fetch, fast
     * forward). Failed jobs keep their steps on screen with a red mark.
     */
    function BranchJobProgress({ job }) {
      if (!job) return null
      const steps = job.steps || []
      const finished = job.status === 'done'
      const failed = job.status === 'failed'
      const running = job.status !== 'done' && job.status !== 'failed'
      const doneCount = steps.filter(step => step.state === 'done').length
      const pct = finished ? 100 : Math.min(95, Math.round((doneCount / Math.max(steps.length, 4)) * 100))
      const active = [...steps].reverse().find(step => step.state === 'running')
      const title = job.kind === 'sync' ? '同步落后分支' : '更新分支'
      const headline = finished
        ? (job.kind === 'sync' ? '同步完成' : '更新完成')
        : failed ? (job.error || '处理失败') : (active?.label || '准备中…')
      const mark = step => step.state === 'done' ? '✓'
        : step.state === 'failed' ? '✗'
          : step.state === 'warn' ? '!'
            : step.state === 'miss' ? '–' : '…'
      return h('div', { className: 'cc-job-progress', role: 'status', 'aria-live': 'polite' },
        h('div', { className: 'cc-batch-progress' },
          h('div', { className: 'cc-batch-progress-head' },
            h('span', null, `${title}：${headline}`),
            h('span', { className: 'cc-batch-progress-pct' }, finished ? '100%' : running ? `${pct}%` : '')),
          h('div', {
            className: 'cc-batch-progress-track',
            role: 'progressbar',
            'aria-valuemin': 0,
            'aria-valuemax': 100,
            'aria-valuenow': pct,
          }, h('i', {
            className: running ? 'is-waiting' : '',
            style: { width: `${Math.max(pct, running ? 6 : 0)}%` },
          }))),
        steps.length > 0 ? h('ul', { className: 'cc-job-steps' },
          steps.map(step => h('li', { key: step.key, className: `is-${step.state}` },
            h('span', { className: 'cc-job-step-mark', 'aria-hidden': 'true' }, mark(step)),
            h('span', { className: 'cc-job-step-body' },
              h('span', null, step.label),
              step.detail ? h('small', null, step.detail) : null)))) : null)
    }

    function BranchDialog({ state, onClose, onCheckout, onUpdate, onSync, onCreate }) {
      const [query, setQuery] = useState('')
      const [stash, setStash] = useState(false)
      const [menu, setMenu] = useState(null)
      // { from, name, checkout, busy, error } — kept next to the dialog instead
      // of a `prompt()` so a rejected name does not throw the form away.
      const [creator, setCreator] = useState(null)
      const data = state.data
      const current = data?.current || ''
      const tracking = data?.tracking || {}

      // Right-click menus elsewhere in the panel close on the next pointerdown;
      // this one has to do the same or it stays glued to the dialog.
      useEffect(() => {
        if (!menu) return undefined
        const dismiss = () => setMenu(null)
        window.addEventListener('pointerdown', dismiss)
        window.addEventListener('blur', dismiss)
        return () => {
          window.removeEventListener('pointerdown', dismiss)
          window.removeEventListener('blur', dismiss)
        }
      }, [menu])

      /**
       * `落后 3 · 领先 1` — what makes a stale cherry-pick source obvious.
       * A branch without an upstream is *unknown*, not in sync: saying nothing
       * there is what made the menu claim 已是最新 for a branch that had never
       * been compared to anything.
       */
      function trackingLabel(branch) {
        const info = tracking[branch]
        if (!info) return ''
        if (info.gone) return '上游已删除'
        if (!info.upstream) return '无上游'
        const parts = []
        if (info.behind) parts.push(`落后 ${info.behind}`)
        if (info.ahead) parts.push(`领先 ${info.ahead}`)
        return parts.join(' · ').replace(/^$/, '已同步')
      }

      /** Only real drift earns the warning colour; 无上游/已同步 stay quiet. */
      function trackingBadge(branch) {
        const text = trackingLabel(branch)
        if (!text) return null
        const info = tracking[branch] || {}
        const drifting = Boolean(info.behind || info.ahead || info.gone)
        return h('span', {
          className: 'cc-branch-track' + (drifting ? '' : ' is-quiet'),
          title: '按上次 fetch 的结果；右键拉取会重新核对',
        }, text)
      }

      async function submitCreate() {
        if (!creator || creator.busy) return
        const name = creator.name.trim()
        if (!name) {
          setCreator(current => (current ? { ...current, error: '请填写新分支名。' } : null))
          return
        }
        setCreator(current => (current ? { ...current, busy: true, error: '' } : null))
        try {
          await onCreate({ name, from: creator.from, checkout: creator.checkout })
          setCreator(null)
        } catch (createError) {
          // Stay in the form: the name is the thing that has to be fixed.
          setCreator(current => (current ? { ...current, busy: false, error: createError.message } : null))
        }
      }

      const keyword = query.trim().toLowerCase()
      const local = (data?.local || []).filter(branch => !keyword || branch.toLowerCase().includes(keyword))
      const remote = (data?.remote || [])
        .map(branch => branch.startsWith('origin/') ? branch.slice('origin/'.length) : branch)
        .filter(branch => !(data?.local || []).includes(branch))
        .filter(branch => !keyword || branch.toLowerCase().includes(keyword))

      let content
      if (state.loading) {
        content = h('div', { className: 'cc-center' }, h(Spinner, { label: '读取分支…' }))
      } else if (state.error) {
        content = h('div', { className: 'cc-banner cc-banner-error' },
          h(Icon, { name: 'alert', size: 16 }), h('span', null, state.error))
      } else if (data?.unsupported) {
        content = h('div', { className: 'cc-config-empty' }, data.message)
      } else {
        content = h(React.Fragment, null,
          h('label', { className: 'cc-file-search cc-branch-search' },
            h(Icon, { name: 'search', size: 13 }),
            h('input', {
              value: query,
              onChange: event => setQuery(event.target.value),
              placeholder: '搜索本地或远程分支',
              'aria-label': '搜索分支',
              autoFocus: true,
            })),
          h('label', { className: 'cc-branch-stash' },
            h('input', { type: 'checkbox', checked: stash, onChange: event => setStash(event.target.checked) }),
            h('span', null, '切换前先暂存未提交的改动（含未跟踪文件），切换后自动恢复')),
          h('div', { className: 'cc-branch-list' },
            local.map(branch => h('button', {
              type: 'button',
              key: `local-${branch}`,
              className: 'cc-branch-row' + (branch === current ? ' is-current' : ''),
              title: '右键可以新建分支或拉取最新；标记按上次 fetch 的结果',
              // A disabled button swallows right-click, and the current branch
              // is exactly the one you most often want to update.
              onClick: () => {
                if (!state.busy && branch !== current) onCheckout(branch, { stash })
              },
              onContextMenu: event => {
                event.preventDefault()
                event.stopPropagation()
                if (!state.busy) setMenu({ branch, from: branch, label: branch, remote: false, x: event.clientX, y: event.clientY })
              },
            },
            h(Icon, { name: 'branch', size: 14 }),
            h('span', null, branch),
            trackingBadge(branch),
            h('em', null, branch === current
              ? '当前'
              : state.busy === `update|${branch}`
                ? '更新中…'
                : state.busy === branch ? '切换中…' : '本地'),
            branch === current ? h(Icon, { name: 'check', size: 14 }) : null)),
            remote.map(branch => h('button', {
              type: 'button',
              key: `remote-${branch}`,
              className: 'cc-branch-row is-remote',
              title: '右键可以基于这个远程分支新建本地分支',
              onClick: () => onCheckout(branch, { stash }),
              onContextMenu: event => {
                event.preventDefault()
                event.stopPropagation()
                if (!state.busy) setMenu({ branch, from: `origin/${branch}`, label: `origin/${branch}`, remote: true, x: event.clientX, y: event.clientY })
              },
              disabled: Boolean(state.busy),
            },
            h(Icon, { name: 'cloud', size: 14 }),
            h('span', null, branch),
            h('em', null, state.busy === branch ? '切换中…' : '远程')))))
      }

      const behindSyncCount = (data?.local || []).filter(branch => {
        const info = tracking[branch] || {}
        return (info.behind || 0) > 0 && !(info.ahead > 0) && !info.gone
      }).length
      const progressBlock = state.progress
        ? h(BranchJobProgress, { job: state.progress })
        : null

      return h('div', { className: 'cc-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': '切换分支' },
        h('div', { className: 'cc-overlay-card cc-branch-card' },
          h('div', { className: 'cc-overlay-head' },
            h('div', null,
              h('strong', null, '切换分支'),
              h('p', null, shortPath(state.repo))),
            h('button', { type: 'button', className: 'cc-icon-btn', onClick: onClose, 'aria-label': '关闭分支对话框' },
              h(Icon, { name: 'close', size: 17 }))),
          h('div', { className: 'cc-branch-body' }, content, progressBlock),
          h('div', { className: 'cc-branch-footer' },
            h('span', { className: 'cc-muted' }, '右键本地分支：从这里新建分支，或拉取最新（先 fetch 再快进，不切换分支）；标记是上次 fetch 的结果。'),
            h('div', { className: 'cc-inline-actions' },
              h(Button, {
                onClick: () => onSync?.(),
                disabled: Boolean(state.busy) || !(data?.local || []).length,
                title: '先 fetch 一次，再把所有落后的本地分支一起快进到上游；领先或分叉的分支不会动',
              }, state.busy === 'sync'
                ? '同步中…'
                : `同步落后分支${behindSyncCount ? `（${behindSyncCount}）` : ''}`),
              h(Button, { onClick: onClose }, '关闭')))),
        creator ? h('div', { className: 'cc-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': '新建分支' },
          h('form', {
            className: 'cc-overlay-card cc-branch-card cc-branch-create',
            onSubmit: event => {
              event.preventDefault()
              void submitCreate()
            },
          },
          h('div', { className: 'cc-overlay-head' },
            h('div', null,
              h('strong', null, '新建分支'),
              h('p', null, `基于 ${creator.label || creator.from} 当前的提交，不会动它的分支指针`)),
            h('button', {
              type: 'button', className: 'cc-icon-btn', 'aria-label': '关闭新建分支',
              onClick: () => setCreator(null),
            }, h(Icon, { name: 'close', size: 17 }))),
          h('div', { className: 'cc-branch-body' },
            h('label', { className: 'cc-config-field' },
              h('span', null, '新分支名'),
              h('input', {
                value: creator.name,
                placeholder: '例如 feat/xxx',
                'aria-label': '新分支名',
                autoFocus: true,
                spellCheck: false,
                onChange: event => {
                  const name = event.target.value
                  setCreator(current => (current ? { ...current, name, error: '' } : null))
                },
              })),
            h('label', { className: 'cc-config-check' },
              h('input', {
                type: 'checkbox',
                checked: creator.checkout,
                onChange: event => {
                  const checkout = event.target.checked
                  setCreator(current => (current ? { ...current, checkout } : null))
                },
              }),
              h('span', null,
                h('strong', null, '创建后切换过去'),
                h('small', null, '工作区有未提交改动时 Git 可能拒绝切换，分支仍然会建好。'))),
            creator.error
              ? h('div', { className: 'cc-banner cc-banner-error', role: 'alert' },
                h(Icon, { name: 'alert', size: 16 }), h('span', null, creator.error))
              : null),
          h('div', { className: 'cc-branch-footer' },
            h('span', { className: 'cc-muted' }, `起点：${creator.label || creator.from}`),
            h('div', { className: 'cc-inline-actions' },
              h(Button, { onClick: () => setCreator(null) }, '取消'),
              h(Button, { tone: 'primary', onClick: submitCreate, disabled: creator.busy }, creator.busy ? '创建中…' : '创建'))))) : null,
        menu ? h('div', {
          className: 'cc-context-menu',
          role: 'menu',
          'aria-label': `${menu.branch} 的分支操作`,
          style: {
            left: Math.max(8, Math.min(menu.x, window.innerWidth - 250)),
            top: Math.max(8, Math.min(menu.y, window.innerHeight - 230)),
          },
          onPointerDown: event => event.stopPropagation(),
          onContextMenu: event => { event.preventDefault(); event.stopPropagation() },
        },
        h('span', { className: 'cc-context-title' }, menu.branch),
        h('button', {
          type: 'button',
          className: 'cc-context-item',
          role: 'menuitem',
          disabled: Boolean(state.busy),
          title: `基于 ${menu.branch} 的当前提交新建一个分支，不切换、不改它的提交`,
          onClick: () => {
            const { from, label } = menu
            setMenu(null)
            setCreator({ from, label, name: '', checkout: false, busy: false, error: '' })
          },
        }, '从这里新建分支…'),
        menu.remote ? null : h('button', {
          type: 'button',
          className: 'cc-context-item',
          role: 'menuitem',
          // Never gated on the numbers from when the dialog opened: git's
          // ahead/behind only knows what the last fetch saw, so "behind 0" can
          // simply mean "nobody looked recently". The server fetches first and
          // then answers, which is the only honest way to say 已是最新.
          disabled: Boolean(state.busy),
          title: tracking[menu.branch]?.upstream
            ? `先 fetch，再把 ${menu.branch} 快进到 ${tracking[menu.branch].upstream}，不切换分支`
            : '先 fetch，再按同名的远程分支快进，不切换分支',
          onClick: () => {
            const target = menu.branch
            setMenu(null)
            onUpdate?.(target)
          },
        }, state.busy === `update|${menu.branch}` ? '拉取中…' : '拉取最新（快进）'),
        h('span', { className: 'cc-context-hint' },
          menu.remote
            ? `新分支会从 ${menu.label} 当前的提交开始，并跟踪它。`
            : tracking[menu.branch]?.upstream
              ? `会先 fetch ${tracking[menu.branch].upstream}，落后就快进；分叉时不会强推。`
              : '这个分支没配上游：会先 fetch，再按同名的远程分支比较；分叉时不会强推。')) : null)
    }

    const BATCH_BRANCH_LABELS = {
      switched: '已切换',
      created: '已新建',
      already: '跳过',
      existed: '跳过',
      skipped: '跳过',
      failed: '失败',
    }

    /**
     * Put a multi-selection of repos onto one branch.
     *
     * `switch` also creates the branch where a repo does not have it yet, from
     * that repo's own HEAD — otherwise "switch all to feature/x" would fail on
     * every module that never had it, which is the normal case in a multi-module
     * project. `create` only fills the gaps and leaves HEAD alone.
     */
    function BatchBranchDialog({ repos, onClose, onDone }) {
      const [branch, setBranch] = useState('')
      const [running, setRunning] = useState('')
      const [result, setResult] = useState(null)
      const [error, setError] = useState('')
      const [stash, setStash] = useState(false)

      const gitRepos = repos.filter(repo => repo.kind === 'git')
      const svnRepos = repos.filter(repo => repo.kind !== 'git')
      const currents = [...new Set(gitRepos.map(repo => repo.branch).filter(Boolean))]
      const counts = result?.counts || {}
      const summary = result
        ? Object.keys(BATCH_BRANCH_LABELS)
          .filter(key => (counts[key] || 0) > 0)
          .map(key => `${BATCH_BRANCH_LABELS[key]} ${counts[key]}`)
          .join(' · ')
        : ''

      async function run(mode) {
        if (running) return
        const name = branch.trim()
        if (!name) {
          setError('请填写分支名。')
          return
        }
        if (gitRepos.length === 0) {
          setError('选中的仓库都不是 Git 工作副本。')
          return
        }
        setError('')
        setResult(null)
        setRunning(mode)
        try {
          const data = await api('/branch/batch', {
            repos: gitRepos.map(repo => repo.path),
            branch: name,
            mode,
            stash,
          })
          setResult(data)
        } catch (batchError) {
          setError(batchError.message)
        } finally {
          setRunning('')
        }
      }

      const close = () => (result ? onDone() : onClose())

      return h('div', { className: 'cc-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': '批量分支' },
        h('div', { className: 'cc-overlay-card cc-batch-branch-card' },
          h('div', { className: 'cc-overlay-head' },
            h('div', null,
              h('strong', null, '批量分支'),
              h('p', null, `${gitRepos.length} 个 Git 仓库${currents.length ? ` · 当前 ${currents.join(' / ')}` : ''}`)),
            h('button', { type: 'button', className: 'cc-icon-btn', onClick: close, 'aria-label': '关闭批量分支' },
              h(Icon, { name: 'close', size: 17 }))),
          h('div', { className: 'cc-branch-body' },
            h('label', { className: 'cc-config-field' },
              h('span', null, '分支名'),
              h('input', {
                value: branch,
                placeholder: '例如 feat/20261214-xxx',
                'aria-label': '要统一切换或新建的分支名',
                autoFocus: true,
                spellCheck: false,
                onChange: event => {
                  const value = event.target.value
                  setBranch(value)
                  setError('')
                },
              })),
            h('p', { className: 'cc-muted' },
              '统一切换：本地已有就切过去，没有就从各仓库当前分支新建再切过去；已经在目标分支上的跳过。'
              + ' 只新建：缺的补上、已有的跳过，一律不切换工作区。'),
            svnRepos.length > 0
              ? h('p', { className: 'cc-muted' }, `其中 ${svnRepos.length} 个是 SVN 工作副本，会直接跳过。`)
              : null,
            h('label', { className: 'cc-branch-stash' },
              h('input', { type: 'checkbox', checked: stash, onChange: event => setStash(event.target.checked) }),
              h('span', null, '切换前自动暂存未提交的改动（含未跟踪文件），切换后恢复；恢复冲突时留在 stash，需手动处理')),
            error ? h('div', { className: 'cc-banner cc-banner-error', role: 'alert' },
              h(Icon, { name: 'alert', size: 16 }), h('span', null, error)) : null,
            result ? h(React.Fragment, null,
              h('div', { className: 'cc-fd-head' },
                h('span', { className: 'cc-fd-status' }, result.branch),
                h('span', { className: 'cc-muted' }, summary || '没有可处理的结果。')),
              h('div', { className: 'cc-batch-branch-list' },
                result.results.map(entry => h('div', {
                  key: entry.repo,
                  className: 'cc-batch-branch-row is-' + (entry.action === 'failed' || entry.stashConflict ? 'failed'
                    : entry.action === 'switched' || entry.action === 'created' ? 'ok' : 'skip'),
                },
                h('strong', { title: entry.repo }, entry.name),
                h('span', { className: 'cc-batch-branch-state' }, BATCH_BRANCH_LABELS[entry.action] || entry.action),
                h('span', { className: 'cc-batch-branch-msg' }, entry.message || ''))))) : null),
          h('div', { className: 'cc-branch-footer' },
            h('span', { className: 'cc-muted' }, result ? '结果按仓库列出，失败的可以逐个处理后再跑。' : '两个动作都只动分支，不会提交或推送。'),
            h('div', { className: 'cc-inline-actions' },
              h(Button, { onClick: close }, '关闭'),
              h(Button, {
                onClick: () => run('create'),
                disabled: Boolean(running) || gitRepos.length === 0,
              }, running === 'create' ? '新建中…' : '只在缺少时新建'),
              h(Button, {
                tone: 'primary',
                onClick: () => run('switch'),
                disabled: Boolean(running) || gitRepos.length === 0,
              }, running === 'switch' ? '处理中…' : '统一切换到同名分支')))))
    }

    /**
     * Fetch every selected repo once and fast-forward all behind local
     * branches. One repo's fetch failure stays on that row; the rest continue.
     */
    /**
     * Start a progress-tracked branch job and poll until it settles.
     * `onUpdate(job)` fires on every poll so the dialog renders steps live.
     */
    async function runBranchJob(startPath, body, onUpdate) {
      const started = await api(startPath, body)
      const id = started?.id
      if (!id) throw new Error('服务端没有返回任务编号。')
      let job = null
      for (let attempt = 0; attempt < 2400; attempt += 1) {
        job = await api('/branch/job', { id })
        onUpdate?.(job)
        if (job.status !== 'running') return job
        await new Promise(resolve => setTimeout(resolve, 250))
      }
      throw new Error('分支任务长时间没有结束，请稍后重试。')
    }

    /** One-line current status inside batch rows: the active or latest step. */
    function summarizeJobSteps(job) {
      const steps = job?.steps || []
      if (steps.length === 0) return job?.error || '处理中…'
      const active = [...steps].reverse().find(step => step.state === 'running')
      const pick = active || steps[steps.length - 1]
      return pick.label || pick.detail || '处理中…'
    }

    /**
     * Batch branch sync runs a fetch per repository in a client-side loop. To
     * survive switching plugins mid-run, the job lives here instead of inside
     * the dialog component: the dialog only renders its snapshot and can be
     * unmounted / remounted without aborting the loop or losing its progress.
     */
    const batchSyncStore = {
      signature: '',
      state: null,
      orphan: false,
      onDone: null,
      listeners: new Set(),
      subscribe(listener) {
        this.listeners.add(listener)
        return () => { this.listeners.delete(listener) }
      },
      update(next) {
        this.state = next
        for (const listener of [...this.listeners]) listener()
      },
      reset() {
        this.signature = ''
        this.state = null
        this.orphan = false
        for (const listener of [...this.listeners]) listener()
      },
    }
    function ensureBatchSyncJob(repos) {
      const signature = repos.map(repo => repo.path).join('|')
      const existing = batchSyncStore.state
      if (existing && batchSyncStore.signature === signature && !(batchSyncStore.orphan && !existing.running)) {
        batchSyncStore.orphan = false
        return
      }
      batchSyncStore.signature = signature
      batchSyncStore.orphan = false
      batchSyncStore.state = {
        rows: repos.map(repo => ({
          path: repo.path,
          name: repo.name,
          kind: repo.kind,
          status: repo.kind === 'git' ? 'idle' : 'skipped',
          note: repo.kind === 'git' ? '等待同步' : 'SVN 工作副本，跳过',
        })),
        running: false,
        error: '',
      }
    }
    function noteBatchSyncClosed() {
      if (batchSyncStore.state?.running) batchSyncStore.orphan = true
      else batchSyncStore.reset()
    }
    function patchBatchSyncRow(path, next) {
      const state = batchSyncStore.state
      if (!state) return
      batchSyncStore.update({
        ...state,
        rows: state.rows.map(row => (row.path === path ? { ...row, ...next } : row)),
      })
    }
    async function startBatchSyncJob() {
      const current = batchSyncStore.state
      if (!current || current.running) return
      batchSyncStore.orphan = false
      batchSyncStore.update({ ...current, running: true, error: '' })
      for (const row of current.rows) {
        if (row.kind !== 'git') {
          patchBatchSyncRow(row.path, { status: 'skipped', note: 'SVN 工作副本，跳过' })
          continue
        }
        patchBatchSyncRow(row.path, { status: 'running', note: '查找本机凭据并拉取远程…' })
        try {
          const job = await runBranchJob('/branch/sync/start', { repo: row.path }, snapshot => {
            patchBatchSyncRow(row.path, { note: summarizeJobSteps(snapshot) })
          })
          if (job.status !== 'done') {
            const failure = new Error(job.error || '同步失败')
            failure.code = job.errorCode
            throw failure
          }
          const result = job.result || {}
          const counts = result.counts || {}
          const updated = (result.branches || []).filter(item => item.status === 'updated')
          const notes = []
          if (updated.length > 0) {
            const names = updated.slice(0, 4).map(item => `${item.branch} ↑${item.behind}`).join('、')
            notes.push(`更新 ${updated.length} 个分支：${names}${updated.length > 4 ? ' 等' : ''}`)
          }
          if (counts.diverged) notes.push(`分叉 ${counts.diverged} 个未动`)
          if (counts.failed) notes.push(`失败 ${counts.failed} 个`)
          if (counts.skipped) notes.push(`跳过 ${counts.skipped} 个`)
          if (updated.length === 0 && !counts.diverged && !counts.failed) {
            notes.push(`已是最新（${counts.synced || 0} 个分支）`)
          }
          patchBatchSyncRow(row.path, {
            status: updated.length > 0 ? 'done'
              : counts.failed || counts.diverged ? 'warn' : 'same',
            note: notes.join(' · '),
          })
        } catch (syncError) {
          patchBatchSyncRow(row.path, { status: 'failed', note: syncError.message })
        }
      }
      if (!batchSyncStore.state) return
      batchSyncStore.update({ ...batchSyncStore.state, running: false })
      batchSyncStore.onDone?.()
    }

    function BatchSyncDialog({ repos, onClose, onDone }) {
      ensureBatchSyncJob(repos)
      const [, bump] = useState(0)
      const onDoneRef = useRef(onDone)
      onDoneRef.current = onDone
      useEffect(() => {
        batchSyncStore.onDone = () => onDoneRef.current?.()
        return batchSyncStore.subscribe(() => bump(value => value + 1))
      }, [])
      const state = batchSyncStore.state
      const rows = state.rows
      const running = state.running
      const error = state.error

      const gitRepos = rows.filter(row => row.kind === 'git')
      const settled = rows.filter(row => ['done', 'warn', 'same', 'failed', 'skipped'].includes(row.status)).length
      const pct = Math.round((settled / (rows.length || 1)) * 100)
      const activeRow = rows.find(row => row.status === 'running') || null

      function start() {
        void startBatchSyncJob()
      }

      const statusLabel = status => status === 'running' ? '同步中'
        : status === 'done' ? '已同步'
          : status === 'same' ? '已是最新'
            : status === 'warn' ? '有未同步项'
              : status === 'failed' ? '失败'
                : status === 'skipped' ? '跳过' : '等待'

      return h('div', { className: 'cc-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': '批量同步分支' },
        h('div', { className: 'cc-overlay-card cc-batch-branch-card' },
          h('div', { className: 'cc-overlay-head' },
            h('div', null,
              h('strong', null, '批量同步分支'),
              h('p', null, `${gitRepos.length} 个 Git 仓库：每个仓库 fetch 一次，再把所有落后的本地分支快进到上游`)),
            h('button', { type: 'button', className: 'cc-icon-btn', onClick: onClose, 'aria-label': '关闭批量同步' },
              h(Icon, { name: 'close', size: 17 }))),
          h('div', { className: 'cc-branch-body' },
            error ? h('div', { className: 'cc-banner cc-banner-error', role: 'alert' },
              h(Icon, { name: 'alert', size: 16 }), h('span', null, error)) : null,
            running ? h('div', { className: 'cc-batch-progress', role: 'status', 'aria-live': 'polite' },
              h('div', { className: 'cc-batch-progress-head' },
                h('span', null, `正在同步 ${settled}/${rows.length}${activeRow ? ` · ${activeRow.name}` : ''}`),
                h('span', { className: 'cc-batch-progress-pct' }, `${pct}%`)),
              h('div', {
                className: 'cc-batch-progress-track',
                role: 'progressbar',
                'aria-valuemin': 0,
                'aria-valuemax': 100,
                'aria-valuenow': pct,
              }, h('i', { style: { width: `${Math.max(pct, activeRow ? 4 : 0)}%` } })),
              activeRow ? h('small', { className: 'cc-batch-progress-note' }, activeRow.note) : null) : null,
            h('div', { className: 'cc-batch-branch-list' },
              rows.map(row => h('div', {
                key: row.path,
                className: 'cc-batch-branch-row is-' + (
                  row.status === 'failed' || row.status === 'warn' ? 'failed'
                    : row.status === 'done' ? 'ok' : 'skip'
                ),
              },
              h('strong', { title: row.path }, row.name),
              h('span', { className: 'cc-batch-branch-state' }, statusLabel(row.status)),
              h('span', { className: 'cc-batch-branch-msg', title: row.note }, row.note)))))),
          h('div', { className: 'cc-branch-footer' },
            h('span', { className: 'cc-muted' }, running
              ? `已处理 ${settled}/${rows.length}`
              : '只快进落后且没有本地领先提交的分支；领先/分叉的分支不会被动。'),
            h('div', { className: 'cc-inline-actions' },
              h(Button, { onClick: onClose }, '关闭'),
              h(Button, {
                tone: 'primary',
                icon: 'cloud',
                onClick: start,
                disabled: running || gitRepos.length === 0,
              }, running ? '同步中…' : `开始同步 ${gitRepos.length} 个仓库`))))
    }

    function MavenDialog({ repo, onClose, onDone }) {
      const [plan, setPlan] = useState(null)
      const [job, setJob] = useState(null)
      const [loading, setLoading] = useState(true)
      const [starting, setStarting] = useState(false)
      const [error, setError] = useState('')
      const logRef = useRef(null)

      useEffect(() => {
        let active = true
        setLoading(true)
        setError('')
        api('/maven/plan', { repo })
          .then(result => {
            if (!active) return
            setPlan(result)
            if (result.job) setJob(result.job)
          })
          .catch(planError => { if (active) setError(planError.message) })
          .finally(() => { if (active) setLoading(false) })
        return () => { active = false }
      }, [repo])

      useEffect(() => {
        if (!job || job.status !== 'running') return undefined
        let active = true
        const timer = setInterval(async () => {
          try {
            const next = await api('/maven/status', { job: job.id })
            if (active) setJob(next)
          } catch (pollError) {
            if (active) setError(pollError.message)
          }
        }, 1000)
        return () => {
          active = false
          clearInterval(timer)
        }
      }, [job?.id, job?.status])

      useEffect(() => {
        if (!job || job.status === 'running') return undefined
        onDone?.()
        return undefined
      }, [job?.status])

      useEffect(() => {
        if (!logRef.current) return
        logRef.current.scrollTop = logRef.current.scrollHeight
      }, [job?.log])

      async function start() {
        setStarting(true)
        setError('')
        try {
          const result = await api('/maven/start', { repo })
          setJob(result.job)
        } catch (startError) {
          setError(startError.message)
        } finally {
          setStarting(false)
        }
      }

      async function cancel() {
        if (!job) return
        try {
          setJob(await api('/maven/cancel', { job: job.id }))
        } catch (cancelError) {
          setError(cancelError.message)
        }
      }

      const status = job?.status || ''
      const statusLabel = status === 'running' ? '构建中'
        : status === 'success' ? '成功'
          : status === 'failed' ? '失败'
            : status === 'cancelled' ? '已取消' : '未开始'
      const log = String(job?.log || '')
      const logLines = log.split('\n').slice(-500).join('\n')
      const running = status === 'running'

      return h('div', { className: 'cc-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Maven install' },
        h('div', { className: 'cc-overlay-card cc-maven-card' },
          h('div', { className: 'cc-overlay-head' },
            h('div', null,
              h('strong', null, 'Maven install'),
              h('p', null, shortPath(repo))),
            h('div', { className: 'cc-maven-head-actions' },
              h('span', { className: 'cc-maven-status', 'data-status': status || 'idle' }, statusLabel),
              h('button', { type: 'button', className: 'cc-icon-btn', onClick: onClose, 'aria-label': '关闭 Maven 窗口' },
                h(Icon, { name: 'close', size: 17 })))),
          h('div', { className: 'cc-maven-body' },
            error ? h('div', { className: 'cc-banner cc-banner-error', style: { margin: 0 } },
              h(Icon, { name: 'alert', size: 16 }), h('span', null, error)) : null,
            job?.error ? h('div', { className: 'cc-banner cc-banner-error', style: { margin: 0 } },
              h(Icon, { name: 'alert', size: 16 }), h('span', null, job.error)) : null,
            loading ? h('div', { className: 'cc-center' }, h(Spinner, { label: '读取 Maven 配置…' }))
              : plan ? h(React.Fragment, null,
                h('div', { className: 'cc-maven-command' },
                  h('span', { className: 'cc-muted' }, '执行命令'),
                  h('code', null, `${plan.plan.command} ${(job?.args || plan.plan.args).join(' ')}`)),
                h('div', { className: 'cc-maven-grid' },
                  h('div', null, h('span', null, '工作目录'), h('strong', null, plan.repo)),
                  h('div', null, h('span', null, '目标'), h('strong', null, plan.plan.goals.join(' '))),
                  h('div', null, h('span', null, '本地仓库'), h('strong', null, plan.plan.localRepository || '默认')),
                  h('div', null, h('span', null, '远程仓库'), h('strong', null, plan.plan.remoteRepository || '默认')),
                  h('div', null, h('span', null, '超时'), h('strong', null, `${plan.plan.timeoutSeconds} 秒`))),
                h('p', { className: 'cc-muted cc-maven-note' },
                  plan.plan.remoteRepository
                    ? `运行时会生成临时 settings.xml，把仓库地址注入${plan.plan.mirrorAll ? '，并作为 mirrorOf=* 镜像' : ''}。`
                    : '未配置远程仓库，将使用 Maven 自身的 settings.xml。'),
                job ? h('pre', { className: 'cc-maven-log', ref: logRef }, logLines || '等待 Maven 输出…') : null) : null),
          h('div', { className: 'cc-maven-footer' },
            h('span', { className: 'cc-muted' }, running ? '关闭窗口不会终止构建。' : '输出最多保留最近 500 行。'),
            h('div', { className: 'cc-inline-actions' },
              h(Button, { onClick: onClose }, '关闭'),
              running ? h(Button, { tone: 'danger', onClick: cancel }, '取消构建') : null,
              !running ? h(Button, {
                tone: 'primary',
                icon: 'package',
                onClick: start,
                disabled: starting || loading || Boolean(error && !plan),
              }, starting ? '启动中…' : job ? '重新运行' : '开始 install') : null))))
    }

    /**
     * Everything the repository contains, as a tree. No diff, no status, no
     * checkbox — this is the "where does this file live" view, so it only needs
     * a path list and a preview.
     */
    const PACK_TIME_RANGES = [
      { key: 'all', label: '全部打包', hint: '不限修改时间', ms: null },
      { key: '30d', label: '30 天', hint: '30 天内修改', ms: 30 * 24 * 60 * 60 * 1000 },
      { key: '15d', label: '15 天', hint: '15 天内修改', ms: 15 * 24 * 60 * 60 * 1000 },
      { key: '7d', label: '7 天', hint: '7 天内修改', ms: 7 * 24 * 60 * 60 * 1000 },
      { key: '3d', label: '3 天', hint: '3 天内修改', ms: 3 * 24 * 60 * 60 * 1000 },
      { key: '1d', label: '1 天', hint: '1 天内修改', ms: 24 * 60 * 60 * 1000 },
      { key: '12h', label: '12 小时', hint: '12 小时内修改', ms: 12 * 60 * 60 * 1000 },
      { key: '6h', label: '6 小时', hint: '6 小时内修改', ms: 6 * 60 * 60 * 1000 },
      { key: '1h', label: '1 小时', hint: '1 小时内修改', ms: 60 * 60 * 1000 },
      { key: 'custom', label: '任意时间段', hint: '自选起止时间', custom: true },
    ]

    function packRangeBounds(preset, fromValue, toValue, now = Date.now()) {
      if (preset === 'custom') {
        const parse = value => {
          if (!value) return null
          const time = new Date(value).getTime()
          return Number.isFinite(time) ? time : Number.NaN
        }
        const since = parse(fromValue)
        const until = parse(toValue)
        if (Number.isNaN(since) || Number.isNaN(until)) {
          return { since: null, until: null, label: '任意时间段', error: '时间格式不正确。' }
        }
        if (since === null && until === null) {
          return { since: null, until: null, label: '任意时间段', error: '请填写开始时间或结束时间。' }
        }
        if (since !== null && until !== null && since > until) {
          return { since: null, until: null, label: '任意时间段', error: '开始时间不能晚于结束时间。' }
        }
        return { since, until, label: '任意时间段', error: '' }
      }
      const option = PACK_TIME_RANGES.find(item => item.key === preset) || PACK_TIME_RANGES[0]
      if (!option.ms) return { since: null, until: null, label: option.label, error: '' }
      return { since: now - option.ms, until: null, label: option.label, error: '' }
    }

    function packFileMatches(mtime, bounds) {
      const time = Number(mtime) || 0
      if (bounds.since === null && bounds.until === null) return true
      if (!time) return false
      if (bounds.since !== null && time < bounds.since) return false
      if (bounds.until !== null && time > bounds.until) return false
      return true
    }

    function FilesPackDialog({ files, selectedFiles, packing, onClose, onConfirm }) {
      const [preset, setPreset] = useRemembered('filesPack.preset', 'all')
      const [from, setFrom] = useRemembered('filesPack.from', '')
      const [to, setTo] = useRemembered('filesPack.to', '')
      const now = Date.now()
      const bounds = packRangeBounds(preset, from, to, now)
      const mtimeByPath = useMemo(() => {
        const map = new Map()
        for (const file of files || []) map.set(file.path, Number(file.mtime) || 0)
        return map
      }, [files])
      const counts = useMemo(() => {
        const result = {}
        for (const option of PACK_TIME_RANGES) {
          if (option.custom) continue
          const range = packRangeBounds(option.key, '', '', now)
          let count = 0
          for (const path of selectedFiles) {
            if (packFileMatches(mtimeByPath.get(path), range)) count += 1
          }
          result[option.key] = count
        }
        let custom = 0
        if (!bounds.error) {
          for (const path of selectedFiles) {
            if (packFileMatches(mtimeByPath.get(path), bounds)) custom += 1
          }
        }
        result.custom = custom
        return result
      }, [selectedFiles, mtimeByPath, preset, from, to])

      useEffect(() => {
        const onKey = event => {
          if (event.key === 'Escape' && !packing) onClose()
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [packing, onClose])

      const matched = counts[preset] || 0
      const blocked = packing || Boolean(bounds.error) || matched === 0

      return h('div', {
        className: 'cc-overlay',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': '选择修改时间段打包',
        onClick: event => { if (event.target === event.currentTarget && !packing) onClose() },
      },
      h('div', { className: 'cc-overlay-card cc-pack-card' },
        h('div', { className: 'cc-overlay-head' },
          h('div', null,
            h('strong', null, '按文件修改时间打包到桌面'),
            h('p', null, `已勾选 ${formatCount(selectedFiles.size)} 个文件 · 选择纳入打包的修改时间范围`)),
          h('button', {
            type: 'button',
            className: 'cc-icon-btn',
            onClick: onClose,
            disabled: packing,
            'aria-label': '关闭打包时间选择',
          }, h(Icon, { name: 'close', size: 17 }))),
        h('div', { className: 'cc-pack-body' },
          h('div', { className: 'cc-pack-ranges' },
            PACK_TIME_RANGES.map(option => h('button', {
              key: option.key,
              type: 'button',
              className: 'cc-pack-range' + (preset === option.key ? ' is-active' : ''),
              'aria-pressed': preset === option.key,
              title: option.hint,
              onClick: () => setPreset(option.key),
            },
            h('b', null, option.label),
            h('small', null, option.custom
              ? '自选起止'
              : `${formatCount(counts[option.key] || 0)} 个文件`)))),
          preset === 'custom' ? h('div', { className: 'cc-pack-custom' },
            h('label', null,
              h('span', null, '开始时间'),
              h('input', {
                type: 'datetime-local',
                value: from,
                onChange: event => setFrom(event.target.value),
              })),
            h('label', null,
              h('span', null, '结束时间'),
              h('input', {
                type: 'datetime-local',
                value: to,
                onChange: event => setTo(event.target.value),
              })),
            h('p', { className: 'cc-muted' }, '按本机本地时间比较文件修改时间；起止时间可只填一端，另一端留空表示不限。')) : null,
          h('p', { className: 'cc-pack-hint' + (bounds.error ? ' is-error' : '') },
            bounds.error || (matched > 0
              ? `将打包 ${formatCount(matched)} 个文件（${bounds.label}）到桌面「前端_年月日-时分」文件夹，保留相对路径和修改时间。`
              : '当前范围内没有已选文件，换个时间范围或选择「全部打包」。'))),
        h('div', { className: 'cc-maven-footer' },
          h('span', { className: 'cc-muted' }, packing ? '正在打包…' : '文件名按打包时刻生成，不改动仓库里的文件'),
          h('div', { className: 'cc-inline-actions' },
            h(Button, { onClick: onClose, disabled: packing }, '取消'),
            h(Button, {
              tone: 'primary',
              disabled: blocked,
              onClick: () => {
                if (blocked) return
                onConfirm({ since: bounds.since, until: bounds.until })
              },
            }, packing ? '打包中…' : `打包 ${formatCount(matched)} 个文件`)))))
    }

    function FilesPane({ repo, onOpenFile, refreshTick }) {
      const [data, setData] = useRemembered('files.data', null)
      const [loading, setLoading] = useRemembered('files.loading', true)
      const [error, setError] = useRemembered('files.error', '')
      const [query, setQuery] = useRemembered('files.query', '')
      const [freshFilter, setFreshFilter] = useRemembered('files.freshFilter', '')
      const [collapsed, setCollapsed] = useRemembered('files.collapsed', () => new Set())
      const [visible, setVisible] = useRemembered('files.visible', 300)
      const [menu, setMenu] = useState(null)
      const [selectedFiles, setSelectedFiles] = useRemembered('files.selected', () => new Set())
      const [packDialogOpen, setPackDialogOpen] = useRemembered('files.packDialogOpen', false)
      const [packing, setPacking] = useRemembered('files.packing', false)
      const [note, setNote] = useRemembered('files.note', null)
      const [focusTick, setFocusTick] = useState(0)

      // Files change outside the plugin (editor saves, new files), so re-read
      // the listing when the window regains focus, not only on the 25s scan.
      useEffect(() => {
        let lastBump = 0
        const bump = () => {
          if (document.visibilityState && document.visibilityState !== 'visible') return
          const now = Date.now()
          if (now - lastBump < 1500) return
          lastBump = now
          setFocusTick(tick => tick + 1)
        }
        window.addEventListener('focus', bump)
        document.addEventListener('visibilitychange', bump)
        return () => {
          window.removeEventListener('focus', bump)
          document.removeEventListener('visibilitychange', bump)
        }
      }, [])

      useEffect(() => {
        // First load for a repository resets the view; later refreshes (tab
        // remount, scan tick, window focus) only update the listing and keep
        // the filter, folded folders and checked files. This is what makes a
        // file added or edited after the page opened show up.
        const sameRepo = filesRuntime.key === repo.path && Boolean(rememberedState.get('files.data'))
        const reset = !sameRepo
        filesRuntime.key = repo.path
        let active = true
        if (reset) {
          setLoading(true)
          setError('')
          setData(null)
          setQuery('')
          setFreshFilter('')
          setCollapsed(new Set())
          setSelectedFiles(new Set())
          setPackDialogOpen(false)
          setPacking(false)
        }
        api('/files', { repo: repo.path })
          .then(result => {
            if (!active) return
            const files = (result.files || []).map(path => ({ path, name: shortPath(path) }))
            setData(result)
            setError('')
            if (reset) {
              setCollapsed(defaultCollapsed(buildFileTree(files), files.length))
            } else {
              const existing = new Set(files.map(file => file.path))
              setSelectedFiles(current => {
                let changed = false
                const next = new Set()
                for (const path of current) {
                  if (existing.has(path)) next.add(path)
                  else changed = true
                }
                return changed ? next : current
              })
            }
          })
          .catch(fileError => { if (active) setError(fileError.message) })
          .finally(() => { if (active) setLoading(false) })
        return () => { active = false }
      }, [repo.path, refreshTick, focusTick])

      useEffect(() => {
        if (!menu) return undefined
        const dismiss = () => setMenu(null)
        const onKey = event => { if (event.key === 'Escape') setMenu(null) }
        window.addEventListener('pointerdown', dismiss)
        window.addEventListener('keydown', onKey)
        return () => {
          window.removeEventListener('pointerdown', dismiss)
          window.removeEventListener('keydown', onKey)
        }
      }, [menu])

      useEffect(() => {
        if (!note) return undefined
        const timer = setTimeout(() => setNote(null), 4000)
        return () => clearTimeout(timer)
      }, [note])

      const files = useMemo(
        () => (data?.files || []).map(path => ({
          path,
          name: shortPath(path),
          mtime: data?.modified?.[path] || 0,
        })),
        [data],
      )
      const needle = query.trim().toLowerCase()
      const freshKeys = FRESH_BUCKETS.map(bucket => bucket.key).concat([FRESH_OLD.key])
      const freshActive = freshKeys.includes(freshFilter) ? freshFilter : ''
      const freshCounts = useMemo(() => {
        const counts = {}
        for (const key of freshKeys) counts[key] = 0
        for (const file of files) {
          for (const key of freshKeys) {
            if (matchesFreshFilter(file.mtime, key)) counts[key] += 1
          }
        }
        return counts
      }, [files])
      const treeRoot = useMemo(() => buildFileTree(files), [files])
      const listState = useMemo(() => {
        if (needle || freshActive) {
          const freshMatch = freshActive ? file => matchesFreshFilter(file.mtime, freshActive) : null
          const kept = filterFileTree(treeRoot, needle, freshMatch)
          if (!kept) return { rows: [], total: 0, counts: new Map() }
          const counts = countTree(kept)
          return { rows: flattenTree(kept, counts, new Set()), total: counts.get('')?.count || 0, counts }
        }
        const counts = countTree(treeRoot)
        return { rows: flattenTree(treeRoot, counts, collapsed), total: files.length, counts }
      }, [treeRoot, files, needle, freshActive, collapsed])
      const visibleRows = listState.rows.slice(0, visible)
      const allCollapsed = collapsed.size > 0

      const filteredFiles = useMemo(
        () => files.filter(file => (!needle || file.path.toLowerCase().includes(needle))
          && matchesFreshFilter(file.mtime, freshActive)),
        [files, needle, freshActive],
      )
      const selectedCounts = useMemo(() => {
        const counts = new Map()
        for (const path of selectedFiles) {
          let index = path.lastIndexOf('/')
          while (index > 0) {
            const dir = path.slice(0, index)
            counts.set(dir, (counts.get(dir) || 0) + 1)
            index = path.lastIndexOf('/', index - 1)
          }
        }
        return counts
      }, [selectedFiles, files])
      const allFilteredSelected = filteredFiles.length > 0
        && filteredFiles.every(file => selectedFiles.has(file.path))
      const someFilteredSelected = filteredFiles.some(file => selectedFiles.has(file.path))

      function setFileChecked(path, checked) {
        setSelectedFiles(current => {
          if (checked === current.has(path)) return current
          const next = new Set(current)
          if (checked) next.add(path)
          else next.delete(path)
          return next
        })
      }

      function setDirChecked(dirPath, checked) {
        const prefix = `${dirPath}/`
        setSelectedFiles(current => {
          const next = new Set(current)
          for (const file of files) {
            if (!file.path.startsWith(prefix)) continue
            if (checked) next.add(file.path)
            else next.delete(file.path)
          }
          return next
        })
      }

      function toggleFilteredChecked(checked) {
        setSelectedFiles(current => {
          const next = new Set(current)
          for (const file of filteredFiles) {
            if (checked) next.add(file.path)
            else next.delete(file.path)
          }
          return next
        })
      }

      function clearFileSelection() {
        setSelectedFiles(new Set())
      }

      async function packSelected(range = {}) {
        if (selectedFiles.size === 0 || packing) return
        setPackDialogOpen(false)
        setPacking(true)
        setNote({ tone: 'ok', text: '正在按所选修改时间段打包…' })
        try {
          const result = await api('/files/pack', {
            repo: repo.path,
            paths: [...selectedFiles],
            since: range.since ?? undefined,
            until: range.until ?? undefined,
          })
          setNote({
            tone: 'ok',
            text: `已打包 ${formatCount(result.count)} 个文件到 ${result.directory}`
              + (result.filteredOut ? `（${result.filteredOut} 个不在所选时间段，已跳过）` : '')
              + (result.missingCount ? `（${result.missingCount} 个文件不存在，已跳过）` : ''),
            path: result.directory,
          })
        } catch (packError) {
          setNote({ tone: 'error', text: `打包失败：${packError.message}` })
        } finally {
          setPacking(false)
        }
      }

      const toggleDir = key => setCollapsed(current => {
        const next = new Set(current)
        if (next.has(key)) next.delete(key)
        else next.add(key)
        return next
      })
      const toggleAllDirs = () => {
        if (allCollapsed) {
          setCollapsed(new Set())
          return
        }
        const next = new Set()
        const walk = node => {
          for (const child of node.dirs.values()) {
            next.add(child.path)
            walk(child)
          }
        }
        walk(treeRoot)
        setCollapsed(next)
      }

      async function revealFile(file) {
        const result = await revealInFileManager(joinRepoPath(repo.path, file.path), file.name)
        if (result.ok) {
          setNote({ tone: 'ok', text: result.message })
          return
        }
        const dir = String(file.path).split('/').slice(0, -1).join('/')
        if (dir) {
          const folder = await api('/reveal', { path: joinRepoPath(repo.path, dir) })
          if (folder?.opened) {
            setNote({ tone: 'ok', text: `文件不在了，已打开所在目录 ${dir}` })
            return
          }
        }
        setNote({ tone: 'error', text: result.message })
      }

      async function copyPath(file) {
        try {
          await navigator.clipboard.writeText(joinRepoPath(repo.path, file.path))
          setNote({ tone: 'ok', text: '已复制完整路径' })
        } catch {
          setNote({ tone: 'error', text: '复制失败，请检查剪贴板权限。' })
        }
      }

      return h('div', { className: 'cc-pane cc-files-pane' },
        h('div', { className: 'cc-pane-toolbar' },
          h('div', { className: 'cc-files-summary' },
            loading ? '正在读取文件列表…'
              : error ? null
                : h(React.Fragment, null,
                  h('strong', null, needle || freshActive
                    ? `匹配 ${formatCount(listState.total)} 个文件`
                    : `共 ${formatCount(data?.totalFiles || 0)} 个文件`),
                  freshActive
                    ? h('span', { className: 'cc-fresh-filtertag' },
                      `修改时间：${(FRESH_BUCKETS.concat([FRESH_OLD]).find(item => item.key === freshActive) || {}).label || freshActive}`,
                      h('button', {
                        type: 'button',
                        onClick: () => setFreshFilter(''),
                        title: '清除修改时间筛选',
                        'aria-label': '清除修改时间筛选',
                      }, '×'))
                    : null,
                  data?.truncated
                    ? h('span', { className: 'cc-search-truncated' }, '只列出了一部分，仓库太大')
                    : null,
                  data?.warning ? h('span', { className: 'cc-muted' }, data.warning) : null)),
          h('div', { className: 'cc-toolbar-right' },
            h('button', {
              type: 'button',
              className: 'cc-path-toggle',
              onClick: toggleAllDirs,
              disabled: loading || Boolean(error) || listState.rows.length === 0,
              title: allCollapsed ? '展开所有目录' : '收起所有目录',
            }, allCollapsed ? '全部展开' : '全部收起'),
            h('label', { className: 'cc-file-search' },
              h(Icon, { name: 'search', size: 13 }),
              h('input', {
                value: query,
                onChange: event => {
                  setQuery(event.target.value)
                  setVisible(300)
                },
                placeholder: '按路径筛选',
                'aria-label': '按路径筛选文件',
              })))),
        h('div', { className: 'cc-files-pickbar' },
          h('label', {
            className: 'cc-files-pickall',
            title: needle
              ? '全选当前筛选出的文件'
              : '全选文件列表里的全部文件（忽略折叠状态）',
          },
          h('input', {
            type: 'checkbox',
            checked: allFilteredSelected,
            ref: element => { if (element) element.indeterminate = !allFilteredSelected && someFilteredSelected },
            onChange: event => toggleFilteredChecked(event.target.checked),
            disabled: loading || Boolean(error) || filteredFiles.length === 0,
            'aria-label': needle ? '全选筛选结果' : '全选全部文件',
          }),
          h('span', null, needle || freshActive ? `全选筛选结果（${formatCount(filteredFiles.length)}）` : `全选（${formatCount(files.length)}）`)),
          h('span', { className: 'cc-files-picked' },
            selectedFiles.size > 0
              ? `已选 ${formatCount(selectedFiles.size)} 个文件`
              : '勾选文件后打包到桌面「前端_时间」文件夹'),
          h('div', { className: 'cc-files-pickactions' },
            selectedFiles.size > 0
              ? h('button', {
                type: 'button',
                className: 'cc-path-toggle',
                onClick: clearFileSelection,
                disabled: packing,
              }, '清空勾选')
              : null,
            h(Button, {
              size: 'sm',
              tone: 'primary',
              onClick: () => setPackDialogOpen(true),
              disabled: selectedFiles.size === 0 || packing,
              title: '选择按文件修改时间的范围，把勾选的文件复制到桌面「前端_时间」文件夹',
            }, packing ? '打包中…' : '打包到桌面'))),
        h('div', { className: 'cc-fresh-legend', 'aria-label': '按修改时间筛选' },
          h('button', {
            type: 'button',
            className: 'cc-fresh-legend-title' + (!freshActive ? ' is-active' : ''),
            'aria-pressed': !freshActive,
            onClick: () => setFreshFilter(''),
            title: '显示全部修改时间',
          }, '修改时间'),
          FRESH_BUCKETS.concat([FRESH_OLD]).map(bucket => {
            const active = freshActive === bucket.key
            const total = freshCounts[bucket.key] || 0
            return h('button', {
              key: bucket.key,
              type: 'button',
              className: 'cc-fresh-legend-item' + (active ? ' is-active' : '') + (total === 0 ? ' is-empty' : ''),
              'aria-pressed': active,
              title: active ? `取消筛选「${bucket.label}」` : `只看${bucket.label}修改的文件（${formatCount(total)} 个）`,
              onClick: () => {
                setFreshFilter(current => current === bucket.key ? '' : bucket.key)
                setVisible(300)
              },
            },
            h('span', { className: `cc-fresh-dot is-${bucket.key}` }),
            h('span', null, bucket.label),
            h('span', { className: 'cc-fresh-count' }, formatCount(total)))
          }),
          freshActive ? h('button', {
            type: 'button',
            className: 'cc-fresh-clear',
            onClick: () => setFreshFilter(''),
          }, '显示全部') : null),
        note
          ? h('div', {
            className: 'cc-search-note cc-files-note' + (note.tone === 'error' ? ' is-error' : ''),
            role: 'status',
          }, h(Icon, { name: note.tone === 'error' ? 'alert' : 'check', size: 14 }),
          h('span', null, note.text),
          note.path ? h('button', {
            type: 'button',
            className: 'cc-path-toggle',
            onClick: () => { void api('/reveal', { path: note.path }).then(result => { if (!result?.opened) setNote({ tone: 'error', text: result?.reason || '打开文件夹失败' }) }).catch(error => setNote({ tone: 'error', text: error.message })) },
          }, '打开文件夹') : null)
          : null,
        loading
          ? h('div', { className: 'cc-center cc-search-loading' }, h(Spinner, { label: '正在读取文件列表…' }))
          : error
            ? h('div', { className: 'cc-banner cc-banner-error' },
              h(Icon, { name: 'alert', size: 16 }), h('span', null, error))
            : files.length === 0
              ? h(Empty, { icon: 'file', title: '这个仓库里没有文件', children: '空仓库，或者文件都被忽略了。' })
              : listState.rows.length === 0
                ? h(Empty, { icon: 'search', title: '没有匹配的文件' },
                  needle && freshActive
                    ? '当前路径关键词和修改时间筛选同时生效，清除其中一个再试试。'
                    : needle
                      ? '换一个路径片段试试。'
                      : '所选修改时间段内没有文件，点「显示全部」恢复。')
                : h('div', { className: 'cc-files cc-files-tree', role: 'tree', 'aria-label': `${repo.name} 的全部文件` },
                  visibleRows.map(row => {
                    if (row.kind === 'dir') {
                      const open = Boolean(needle || freshActive) || !collapsed.has(row.key)
                      const stats = listState.counts.get(row.path)
                      const count = stats?.count || 0
                      const fresh = freshnessOf(stats?.newest)
                      const picked = selectedCounts.get(row.path) || 0
                      const dirChecked = count > 0 && picked >= count
                      const dirPartial = picked > 0 && picked < count
                      return h('div', {
                        key: `dir:${row.key}`,
                        className: 'cc-dir-row' + (dirChecked ? ' is-selected' : dirPartial ? ' is-partial' : ''),
                        role: 'treeitem',
                        'aria-expanded': String(open),
                        style: { paddingLeft: `${10 + row.depth * 14}px` },
                      },
                      h('input', {
                        type: 'checkbox',
                        className: 'cc-file-check',
                        checked: dirChecked,
                        ref: element => { if (element) element.indeterminate = dirPartial },
                        onChange: event => setDirChecked(row.path, event.target.checked),
                        onClick: event => event.stopPropagation(),
                        onKeyDown: event => event.stopPropagation(),
                        disabled: count === 0,
                        'aria-label': `勾选 ${row.path} 下的全部 ${count} 个文件`,
                        title: picked > 0 && !dirChecked
                          ? `已选 ${picked} / ${count} 个 · 点击勾选该目录全部文件`
                          : `勾选 ${row.path} 下的全部 ${count} 个文件`,
                      }),
                      h('button', {
                        type: 'button',
                        className: 'cc-dir-toggle' + (open ? ' is-open' : ''),
                        onClick: () => toggleDir(row.key),
                        'aria-label': open ? `收起 ${row.path}` : `展开 ${row.path}`,
                      }, h(Icon, { name: 'chevron', size: 13 })),
                      h('span', { className: 'cc-dir-icon' }, h(Icon, { name: 'folder', size: 14 })),
                      h('span', {
                        className: `cc-fresh-dot is-${fresh.key}`,
                        title: `${fresh.label}有改动（最新：${ageLabel(stats?.newest)}）`,
                      }),
                      h('button', {
                        type: 'button',
                        className: 'cc-dir-name',
                        title: `${row.path} — 点击${open ? '收起' : '展开'}`,
                        onClick: () => toggleDir(row.key),
                      },
                      h('span', { className: 'cc-dir-label' }, row.label),
                      h('span', { className: 'cc-dir-count' }, `${formatCount(count)} 个文件`)),
                      h('button', {
                        type: 'button',
                        className: 'cc-icon-btn',
                        title: '在资源管理器中显示这个目录',
                        'aria-label': `在资源管理器中显示 ${row.path}`,
                        onClick: () => { void revealInFileManager(joinRepoPath(repo.path, row.path), row.label).then(result => setNote({ tone: result.ok ? 'ok' : 'error', text: result.message })) },
                      }, h(Icon, { name: 'folder', size: 14 })))
                    }
                    const file = row.file
                    const fresh = freshnessOf(file.mtime)
                    const checked = selectedFiles.has(file.path)
                    return h('div', {
                      key: `file:${file.path}`,
                      className: 'cc-file-row' + (checked ? ' is-checked' : ''),
                      role: 'treeitem',
                      style: { paddingLeft: `${10 + row.depth * 14}px` },
                      onContextMenu: event => {
                        event.preventDefault()
                        event.stopPropagation()
                        setMenu({ file, x: event.clientX, y: event.clientY })
                      },
                    },
                    h('input', {
                      type: 'checkbox',
                      className: 'cc-file-check',
                      checked,
                      onChange: event => setFileChecked(file.path, event.target.checked),
                      onClick: event => event.stopPropagation(),
                      onKeyDown: event => event.stopPropagation(),
                      'aria-label': `勾选 ${file.path}`,
                      title: '勾选后用于打包到桌面',
                    }),
                    h('span', { className: 'cc-result-icon' }, h(Icon, { name: 'file', size: 15 })),
                    h('span', {
                      className: `cc-fresh-dot is-${fresh.key}`,
                      title: `${fresh.label} · ${ageLabel(file.mtime)}`,
                    }),
                    h('button', {
                      type: 'button',
                      className: 'cc-file-name',
                      title: `${file.path}\n${fresh.label} · ${ageLabel(file.mtime)}（右键可打开所在文件夹）`,
                      onClick: () => onOpenFile?.(file.path, file.name),
                    }, h('span', { className: 'cc-file-base' }, file.name)),
                    h('span', { className: `cc-fresh-age is-${fresh.key}` }, ageLabel(file.mtime)),
                    h('button', {
                      type: 'button',
                      className: 'cc-icon-btn',
                      title: '在资源管理器中显示这个文件',
                      'aria-label': `在资源管理器中显示 ${file.path}`,
                      onClick: () => { void revealFile(file) },
                    }, h(Icon, { name: 'folder', size: 14 })))
                  }),
                  listState.rows.length > visibleRows.length
                    ? h('div', { className: 'cc-list-more' },
                      h(Button, {
                        size: 'sm',
                        onClick: () => setVisible(current => current + 300),
                      }, `再显示 300 行（还有 ${formatCount(listState.rows.length - visibleRows.length)} 行）`))
                    : null),
        menu ? h('div', {
          className: 'cc-context-menu',
          role: 'menu',
          'aria-label': `${menu.file.name} 的文件操作`,
          style: {
            left: Math.max(8, Math.min(menu.x, window.innerWidth - 250)),
            top: Math.max(8, Math.min(menu.y, window.innerHeight - 190)),
          },
          onClick: event => event.stopPropagation(),
          onPointerDown: event => event.stopPropagation(),
          onContextMenu: event => { event.preventDefault(); event.stopPropagation() },
        },
        h('span', { className: 'cc-context-title' }, menu.file.name),
        h('button', {
          type: 'button',
          className: 'cc-context-item',
          role: 'menuitem',
          onClick: () => { setMenu(null); void revealFile(menu.file) },
        }, '在资源管理器中显示'),
        h('button', {
          type: 'button',
          className: 'cc-context-item',
          role: 'menuitem',
          onClick: () => { setMenu(null); void copyPath(menu.file) },
        }, '复制完整路径'),
        h('span', { className: 'cc-context-sep' }),
        h('button', {
          type: 'button',
          className: 'cc-context-item',
          role: 'menuitem',
          onClick: () => { setMenu(null); onOpenFile?.(menu.file.path, menu.file.name) },
        }, '打开预览'),
        h('span', { className: 'cc-context-hint cc-context-path' }, joinRepoPath(repo.path, menu.file.path))) : null,
        packDialogOpen ? h(FilesPackDialog, {
          files,
          selectedFiles,
          packing,
          onClose: () => { if (!packing) setPackDialogOpen(false) },
          onConfirm: range => { void packSelected(range) },
        }) : null)
    }

    const HISTORY_PAGE = 80

    function HistoryPane({ repo, showToast, onRefresh, onConflicts, refreshTick = 0 }) {
      const [data, setData] = useRemembered('history.data', null)
      const [commits, setCommits] = useRemembered('history.commits', [])
      const [selected, setSelected] = useRemembered('history.selected', null)
      const [detail, setDetail] = useRemembered('history.detail', null)
      const [diffMode, setDiffMode] = useRemembered('history.diffMode', 'split')
      const [loading, setLoading] = useRemembered('history.loading', true)
      const [loadingMore, setLoadingMore] = useRemembered('history.loadingMore', false)
      const [detailLoading, setDetailLoading] = useRemembered('history.detailLoading', false)
      const [error, setError] = useRemembered('history.error', '')
      const [query, setQuery] = useRemembered('history.query', '')
      const [search, setSearch] = useRemembered('history.search', '')
      const [branch, setBranch] = useRemembered('history.branch', '')
      const [branchOptions, setBranchOptions] = useRemembered('history.branchOptions', [])
      const [rollback, setRollback] = useState(null)
      const seq = useRef(0)
      const rollbackSeq = useRef(0)

      useEffect(() => {
        if (!rollback) return undefined
        const onKey = event => {
          if (event.key !== 'Escape') return
          if (rollback.busy) return
          rollbackSeq.current += 1
          setRollback(null)
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [rollback])

      // Typing in the search box must not fire one `git log` per keystroke;
      // a short settle time keeps it one query per word. The search runs in
      // git over the whole history, not over the page the panel holds.
      useEffect(() => {
        const timer = setTimeout(() => setSearch(query.trim()), 280)
        return () => clearTimeout(timer)
      }, [query])

      useEffect(() => {
        // Remounting on plugin switch keeps the chosen branch/filter/search;
        // only a different repository starts the history fresh.
        const key = `${repo.path}|${repo.kind}`
        if (historyRuntime.branchKey === key) return undefined
        historyRuntime.branchKey = key
        setBranch('')
        setQuery('')
        setSearch('')
        setBranchOptions([])
        if (repo.kind !== 'git') return undefined
        let active = true
        api('/branches', { repo: repo.path })
          .then(result => {
            if (!active) return
            const locals = result.local || []
            const remotes = result.remote || []
            setBranchOptions([
              { value: '', label: '当前分支', hint: result.current || 'HEAD' },
              ...locals.map(name => ({ value: name, label: name, hint: '本地分支' })),
              ...remotes.map(name => ({ value: name, label: name, hint: '远程分支' })),
            ])
          })
          .catch(() => { if (active) setBranchOptions([{ value: '', label: '当前分支', hint: 'HEAD' }]) })
        return () => { active = false }
      }, [repo.path, repo.kind])

      async function loadHistory(options = {}) {
        const append = options.append === true
        const skip = append ? commits.length : 0
        const id = ++seq.current
        if (append) setLoadingMore(true)
        else {
          setLoading(true)
          setError('')
        }
        try {
          const result = await api('/history', {
            repo: repo.path,
            limit: HISTORY_PAGE,
            skip,
            branch: repo.kind === 'git' && branch ? branch : undefined,
            query: repo.kind === 'git' && search ? search : undefined,
          })
          if (id !== seq.current) return
          const page = result.commits || []
          setData({
            branch: result.branch || '',
            hasMore: Boolean(result.hasMore),
            total: result.total,
            query: result.query || '',
          })
          setCommits(current => {
            if (!append) return page
            const seen = new Set(current.map(commit => commit.hash))
            return [...current, ...page.filter(commit => !seen.has(commit.hash))]
          })
          if (!append) setSelected(page[0] || null)
        } catch (historyError) {
          if (id === seq.current && !append) setError(historyError.message)
        } finally {
          if (id === seq.current) {
            setLoading(false)
            setLoadingMore(false)
          }
        }
      }

      useEffect(() => {
        // Re-entering the panel with the same repo/filters: the loaded page
        // and chosen commit are still in the store (a fetch that was in
        // flight while unmounted keeps writing there too), so do not reload
        // and jump back to the first commit.
        const key = `${repo.path}|${repo.kind}|${branch}|${repo.kind === 'git' ? search : ''}`
        // A new manual refresh (header 刷新) forces a reload even when this
        // page was already loaded for the same repo/branch/search.
        const forced = historyRuntime.refreshKey !== refreshTick
        // A fetch interrupted by unmount leaves its loading flag true in the
        // store (the stale response is dropped by `seq`), so only a loaded
        // page that is not stuck mid-flight allows skipping the reload.
        if (!forced
          && historyRuntime.listKey === key
          && rememberedState.get('history.data')
          && !rememberedState.get('history.loading')) {
          if (rememberedState.get('history.loadingMore')) setLoadingMore(false)
          return undefined
        }
        historyRuntime.refreshKey = refreshTick
        historyRuntime.listKey = key
        setCommits([])
        setSelected(null)
        setDetail(null)
        void loadHistory()
        return () => { seq.current += 1 }
        // SVN filters the loaded page client-side, so retyping must not reload.
      }, [repo.path, branch, repo.kind === 'git' ? search : '', refreshTick])

      useEffect(() => {
        if (!selected) {
          setDetail(null)
          historyRuntime.detailKey = ''
          return undefined
        }
        const key = `${repo.path}|${selected.hash}`
        const forced = historyRuntime.detailRefreshKey !== refreshTick
        if (!forced && historyRuntime.detailKey === key && rememberedState.get('history.detail')) {
          if (rememberedState.get('history.detailLoading')) setDetailLoading(false)
          return undefined
        }
        historyRuntime.detailKey = key
        historyRuntime.detailRefreshKey = refreshTick
        let active = true
        setDetailLoading(true)
        api('/commit-detail', {
          repo: repo.path,
          hash: selected.hash,
          revision: selected.hash,
        })
          .then(result => { if (active) setDetail(result) })
          .catch(detailError => { if (active) setError(detailError.message) })
          .finally(() => { if (active) setDetailLoading(false) })
        return () => { active = false }
      }, [repo.path, selected?.hash, refreshTick])

      // SVN log has no search option here, so it keeps the old in-memory
      // filter; git answers from the server over its full history.
      const visible = (repo.kind === 'svn' && query.trim())
        ? commits.filter(commit => {
          const keyword = query.trim().toLowerCase()
          return `${commit.subject} ${commit.author} ${commit.hash}`.toLowerCase().includes(keyword)
        })
        : commits

      function openRollback(commit, event) {
        event.preventDefault()
        event.stopPropagation()
        if (repo.kind !== 'git') return
        setSelected(commit)
        const seqId = ++rollbackSeq.current
        setRollback({ commit, loading: true, plan: null, action: '', error: '', busy: false })
        api('/commit-rollback/plan', { repo: repo.path, hash: commit.hash })
          .then(plan => {
            if (seqId !== rollbackSeq.current) return
            setRollback(current => (
              current && current.commit.hash === commit.hash
                ? { ...current, loading: false, plan, action: plan.recommended || '' }
                : current
            ))
          })
          .catch(planError => {
            if (seqId !== rollbackSeq.current) return
            setRollback(current => (
              current && current.commit.hash === commit.hash
                ? { ...current, loading: false, error: planError.message }
                : current
            ))
          })
      }

      function closeRollback() {
        if (rollback?.busy) return
        rollbackSeq.current += 1
        setRollback(null)
      }

      async function runRollback() {
        if (!rollback?.plan || rollback.busy || !rollback.action) return
        const option = rollback.plan.actions.find(item => item.action === rollback.action)
        if (!option?.available) return
        setRollback(current => (current ? { ...current, busy: true, error: '' } : current))
        try {
          const result = await api('/commit-rollback', {
            repo: repo.path,
            hash: rollback.plan.commit.hash,
            action: rollback.action,
          })
          setRollback(null)
          showToast?.(result.message || `${option.shortLabel || '回滚'}完成。`, result.conflicted ? 'error' : 'success')
          await onRefresh?.()
          if (result.conflicted) onConflicts?.()
          else await loadHistory()
        } catch (rollbackError) {
          setRollback(current => (current ? { ...current, busy: false, error: rollbackError.message } : current))
        }
      }

      const rollbackPlan = rollback?.plan || null
      const rollbackOption = rollbackPlan?.actions.find(item => item.action === rollback.action) || null
      const rollbackCommitLabel = rollback
        ? `${rollback.commit.shortHash || rollback.commit.hash} · ${rollback.commit.subject || '无说明'}`
        : ''

      return h(React.Fragment, null, h('div', { className: 'cc-history' },
        h('div', { className: 'cc-history-list' },
          h('div', { className: 'cc-history-list-head' },
            h('div', null,
              h('strong', null, '提交记录'),
              h('span', { className: 'cc-muted' }, data?.branch || '当前分支')),
            h('span', { className: 'cc-muted' }, data?.query
              ? `匹配 ${data.total ?? commits.length} 条`
              : `${commits.length}${data?.hasMore ? '+' : ''} 条`)),
          repo.kind === 'git' && branchOptions.length > 1 ? h('div', { className: 'cc-history-filter' },
            h(SearchableSelect, {
              className: 'cc-history-branch',
              value: branch,
              options: branchOptions,
              onChange: setBranch,
              icon: 'branch',
              ariaLabel: '查看哪个分支的提交记录',
              placeholder: '当前分支',
              searchPlaceholder: '搜索分支…',
              emptyText: '没有这个分支',
            })) : null,
          h('label', { className: 'cc-file-search cc-history-search' },
            h(Icon, { name: 'search', size: 13 }),
            h('input', {
              value: query,
              onChange: event => setQuery(event.target.value),
              placeholder: repo.kind === 'git' ? '搜索提交说明、作者或哈希（全历史）' : '搜索提交说明、作者或哈希',
              'aria-label': '搜索提交记录',
            })),
          loading ? h('div', { className: 'cc-center' }, h(Spinner, { label: search ? '搜索提交记录…' : '读取提交记录…' }))
            : error ? h('div', { className: 'cc-config-empty' }, error)
              : visible.length === 0 ? h('div', { className: 'cc-config-empty' },
                data?.query ? `没有匹配「${data.query}」的提交。` : '没有提交记录。')
                : h(React.Fragment, null,
                  h('div', { className: 'cc-commit-list' },
                    visible.map(commit => h('button', {
                      type: 'button',
                      key: commit.hash,
                      className: 'cc-commit-row' + (selected?.hash === commit.hash ? ' is-active' : ''),
                      title: repo.kind === 'git' ? '点击查看详情，右键可以回滚这次提交' : '点击查看详情',
                      onClick: () => setSelected(commit),
                      onContextMenu: event => openRollback(commit, event),
                    },
                    h('span', { className: 'cc-commit-subject' }, commit.subject || `r${commit.hash}`),
                    h('span', { className: 'cc-commit-meta' },
                      h('span', null, commit.author || '未知作者'),
                      h('code', null, commit.shortHash || commit.hash),
                      h('span', null, String(commit.date || '').slice(0, 10)))))),
                  data?.hasMore ? h('button', {
                    type: 'button',
                    className: 'cc-history-more',
                    disabled: loadingMore,
                    onClick: () => { void loadHistory({ append: true }) },
                  }, loadingMore ? '加载中…' : `加载更早的提交（已显示 ${commits.length} 条）`) : null),
        ),
        h('div', { className: 'cc-history-detail' },
          !selected ? h(Empty, { icon: 'history', title: '选择一条提交查看详情' })
            : detailLoading ? h('div', { className: 'cc-center' }, h(Spinner, { label: '读取提交详情…' }))
              : detail ? h(React.Fragment, null,
                h('div', { className: 'cc-commit-detail-head' },
                  h('div', null,
                    h('h3', null, detail.commit.subject || `提交 ${detail.commit.shortHash}`),
                    h('p', null, `${detail.commit.author || '未知作者'} · ${detail.commit.date || ''}`),
                    h('div', { className: 'cc-commit-refs' },
                      h('code', null, detail.commit.shortHash || detail.commit.hash),
                      ...(detail.commit.refs || []).map(ref => h('span', { key: ref }, ref)))),
                  h('div', { className: 'cc-commit-detail-tools' },
                    h('span', { className: 'cc-muted' }, `${detail.files?.length || 0} 个文件`),
                    h('div', { className: 'cc-view-switch' },
                      h('button', {
                        type: 'button', className: diffMode === 'split' ? 'is-active' : '',
                        onClick: () => setDiffMode('split'),
                      }, '并排'),
                      h('button', {
                        type: 'button', className: diffMode === 'unified' ? 'is-active' : '',
                        onClick: () => setDiffMode('unified'),
                      }, '单栏')))),
                detail.files?.length ? h('div', { className: 'cc-commit-files' },
                  detail.files.map(file => h('div', { className: 'cc-commit-file', key: `${file.status}:${file.path}` },
                    h('span', { className: 'cc-commit-file-status' }, file.status),
                    h('span', null, file.path)))) : null,
                h('div', { className: 'cc-commit-diff' },
                  h(PatchDiff, {
                    patch: detail.patch,
                    mode: diffMode,
                    leftLabel: '父提交',
                    rightLabel: '本次提交',
                    emptyText: '这次提交没有文本改动。',
                    compact: true,
                  }))) : null)),
        rollback ? h('div', {
          className: 'cc-overlay',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': '回滚提交',
          onContextMenu: event => { event.preventDefault(); event.stopPropagation() },
        },
        h('div', { className: 'cc-overlay-card cc-rollback-card' },
          h('div', { className: 'cc-overlay-head' },
            h('div', null,
              h('strong', null, '回滚提交'),
              h('p', null, rollbackCommitLabel)),
            h('button', {
              type: 'button',
              className: 'cc-icon-btn',
              onClick: closeRollback,
              disabled: Boolean(rollback.busy),
              'aria-label': '关闭回滚对话框',
            }, h(Icon, { name: 'close', size: 17 }))),
          rollback.loading
            ? h('div', { className: 'cc-center' }, h(Spinner, { label: '正在检查提交和仓库状态…' }))
            : rollback.error && !rollbackPlan
              ? h('div', { className: 'cc-rollback-body' },
                h('div', { className: 'cc-banner cc-banner-error' }, h(Icon, { name: 'alert', size: 15 }), h('span', null, rollback.error)),
                h('div', { className: 'cc-confirm-actions' },
                  h(Button, { onClick: closeRollback }, '关闭')))
              : rollbackPlan ? h('div', { className: 'cc-rollback-body' },
                h('div', { className: 'cc-rollback-summary' },
                  h('span', { className: 'cc-muted' },
                    `${rollbackPlan.branch || '当前分支'} · 之后还有 ${formatCount(rollbackPlan.afterCount || 0)} 个提交${rollbackPlan.pushed || rollbackPlan.headPushed ? ' · 已在远程' : ''}`),
                  !rollbackPlan.clean || rollbackPlan.untrackedCount > 0
                    ? h('span', { className: 'cc-rollback-tag is-dirty' }, `工作区有 ${formatCount(rollbackPlan.dirtyCount)} 处未提交改动`)
                    : h('span', { className: 'cc-rollback-tag is-clean' }, '工作区干净')),
                h('div', { className: 'cc-rollback-options', role: 'radiogroup', 'aria-label': '选择回滚方式' },
                  rollbackPlan.actions.map(option => h('label', {
                    key: option.action,
                    className: 'cc-rollback-option'
                      + (rollback.action === option.action ? ' is-active' : '')
                      + (option.available ? '' : ' is-disabled')
                      + (option.danger ? ' is-danger' : ''),
                  },
                  h('input', {
                    type: 'radio',
                    name: 'cc-rollback-action',
                    value: option.action,
                    checked: rollback.action === option.action,
                    disabled: !option.available || Boolean(rollback.busy),
                    onChange: () => setRollback(current => (current ? { ...current, action: option.action, error: '' } : current)),
                  }),
                  h('div', { className: 'cc-rollback-option-main' },
                    h('strong', null,
                      option.label,
                      option.available && option.action === rollbackPlan.recommended
                        ? h('span', { className: 'cc-rollback-recommend' }, '推荐')
                        : null),
                    h('p', null, option.available ? option.description : option.reason))))),
                rollbackOption?.danger
                  ? h('div', { className: 'cc-rollback-warning' },
                    h(Icon, { name: 'alert', size: 14 }),
                    h('div', null,
                      h('strong', null, `将丢弃 ${rollbackPlan.branch || '当前分支'} 在此提交之后的 ${formatCount(rollbackPlan.afterCount || 0)} 个提交。`),
                      h('span', null, '回滚前会自动创建一个 codecommit-backup-时间 备份分支，并先暂存未提交的改动（含未跟踪文件），之后可以在分支列表里找回原状态。'),
                      (rollbackPlan.pushed || rollbackPlan.headPushed)
                        ? h('span', null, '相关提交已经存在于远程分支：本次只回滚本地，不会强推；需要同步远端时请确认后再手动处理。')
                        : null))
                  : rollbackOption?.action === 'revert'
                    ? h('div', { className: 'cc-rollback-note' }, '不会改写已有历史，适合已经推送到远程的提交；遇到冲突会切到「解决冲突」页继续处理。')
                    : rollbackOption?.action === 'reset-soft'
                      ? h('div', { className: 'cc-rollback-note' }, `之后的 ${formatCount(rollbackPlan.afterCount || 0)} 个提交会变成暂存区里的改动，代码不会丢，可以重新检查后再提交。`)
                      : rollbackOption?.action === 'undo'
                        ? h('div', { className: 'cc-rollback-note' }, '只撤销最新一次提交，所有改动保留在工作区，不会丢代码。')
                        : null,
                rollback.error
                  ? h('div', { className: 'cc-banner cc-banner-error', role: 'alert' },
                    h(Icon, { name: 'alert', size: 15 }), h('span', null, rollback.error))
                  : null,
                h('div', { className: 'cc-confirm-actions' },
                  h(Button, { onClick: closeRollback, disabled: Boolean(rollback.busy) }, '取消'),
                  h(Button, {
                    tone: rollbackOption?.danger ? 'danger' : 'primary',
                    disabled: Boolean(rollback.busy) || !rollbackOption?.available,
                    title: rollbackOption?.available ? undefined : '请选择可用的回滚方式',
                    onClick: () => { void runRollback() },
                  }, rollback.busy ? '处理中…' : rollbackOption?.danger ? '确认回滚并丢弃提交' : `确认${rollbackOption?.shortLabel || '回滚'}`)))
              : null)) : null)
    }

    function CompareDialog({ repo, onClose, onDone, onToast, onSyncState }) {
      const [branches, setBranches] = useRemembered('compare.branches', null)
      const [target, setTarget] = useRemembered('compare.target', '')
      const [compare, setCompare] = useRemembered('compare.compare', null)
      const [selected, setSelected] = useRemembered('compare.selected', () => new Set())
      const [loading, setLoading] = useRemembered('compare.loading', true)
      const [comparing, setComparing] = useRemembered('compare.comparing', false)
      const [picking, setPicking] = useState(false)
      const [error, setError] = useRemembered('compare.error', '')
      const [menu, setMenu] = useState(null)
      const [marking, setMarking] = useState('')
      const [statusFilter, setStatusFilter] = useRemembered('compare.statusFilter', 'all')
      const [authorFilter, setAuthorFilter] = useRemembered('compare.authorFilter', 'all')
      const [nameQuery, setNameQuery] = useRemembered('compare.nameQuery', '')
      const [sinceDate, setSinceDate] = useRemembered('compare.sinceDate', DEFAULT_COMPARE_SINCE)
      const [untilDate, setUntilDate] = useRemembered('compare.untilDate', '')
      const [range, setRange] = useRemembered('compare.range', DEFAULT_COMPARE_RANGE)
      // Hover preview of the touched files, keyed by commit hash in `fileCache`.
      const [fileTip, setFileTip] = useState(null)
      const fileCache = useRef(new Map())

      // A new comparison makes the previous filters meaningless. A remount on
      // the same repo/target (plugin switch) keeps them.
      useEffect(() => {
        const key = `${repo}|${target}`
        if (compareRuntime.filterKey === key) return
        compareRuntime.filterKey = key
        setStatusFilter('all')
        setAuthorFilter('all')
        setNameQuery('')
        setSinceDate(DEFAULT_COMPARE_SINCE)
        setUntilDate('')
        setRange(DEFAULT_COMPARE_RANGE)
        setFileTip(null)
      }, [repo, target])

      useEffect(() => {
        if (!menu) return undefined
        const close = () => setMenu(null)
        const onKey = event => { if (event.key === 'Escape') setMenu(null) }
        window.addEventListener('click', close)
        window.addEventListener('keydown', onKey)
        window.addEventListener('resize', close)
        return () => {
          window.removeEventListener('click', close)
          window.removeEventListener('keydown', onKey)
          window.removeEventListener('resize', close)
        }
      }, [menu])

      useEffect(() => {
        if (compareRuntime.branchKey === repo && rememberedState.get('compare.branches')) return undefined
        compareRuntime.branchKey = repo
        let active = true
        setLoading(true)
        api('/branches', { repo })
          .then(result => {
            if (!active) return
            setBranches(result)
            const current = result.current
            const first = [...(result.local || []), ...(result.remote || [])]
              .map(branch => branch.replace(/^origin\//, ''))
              .find(branch => branch && branch !== current)
            setTarget(first || '')
          })
          .catch(branchError => { if (active) setError(branchError.message) })
          .finally(() => { if (active) setLoading(false) })
        return () => { active = false }
      }, [repo])

      useEffect(() => {
        if (!target) return undefined
        const key = `${repo}|${target}|${range === 'all' ? '' : sinceDate}|${range}`
        if (compareRuntime.compareKey === key && rememberedState.get('compare.compare')) return undefined
        compareRuntime.compareKey = key
        let active = true
        setComparing(true)
        setError('')
        // The window is applied by git as well, so a branch with 15k unique
        // commits only ships the ones the user is actually looking at.
        api('/branch/compare', { repo, branch: target, since: range === 'all' ? '' : sinceDate })
          .then(result => {
            if (!active) return
            setCompare(result)
            // Nothing is preselected: the footer count then always matches what
            // the user actually ticked. `全选未优选` is one click away.
            setSelected(new Set())
          })
          .catch(compareError => { if (active) setError(compareError.message) })
          .finally(() => { if (active) setComparing(false) })
        return () => { active = false }
      }, [repo, target, sinceDate, range])

      const options = branches
        ? [...new Set([...(branches.local || []), ...(branches.remote || [])]
          .map(branch => branch.replace(/^origin\//, '')))]
          .filter(branch => branch && branch !== branches.current)
          .map(branch => ({ value: branch, label: branch, hint: '切换到该分支的提交进行优选' }))
        : []

      async function pick() {
        if (!compare || selected.size === 0) return
        setPicking(true)
        setError('')
        try {
          const result = await api('/cherry-pick', {
            repo,
            commits: compare.commits.filter(commit => selected.has(commit.hash)).map(commit => commit.hash),
          })
          await onDone(result, repo)
        } catch (pickError) {
          setError(pickError.message)
        } finally {
          setPicking(false)
        }
      }

      async function toggleSkip(commit) {
        setMenu(null)
        if (!commit || marking) return
        setMarking(commit.hash)
        try {
          const result = await api('/skip-commit', {
            repo,
            hash: commit.hash,
            skipped: !commit.skipped,
          })
          setCompare(current => (current ? {
            ...current,
            commits: (current.commits || []).map(item => (
              item.hash === commit.hash ? { ...item, skipped: result.skipped } : item
            )),
          } : current))
          if (result.skipped) {
            setSelected(current => {
              const next = new Set(current)
              next.delete(commit.hash)
              return next
            })
          }
          onSyncState?.(result.sync)
          const delayNote = preferenceDelayText(result.sync)
          if (delayNote) {
            onToast?.(
              `已${result.skipped ? '标记' : '取消'}「无需优选」，${delayNote}。`,
              'info',
            )
          }
        } catch (skipError) {
          setError(skipError.message)
        } finally {
          setMarking('')
        }
      }

      /**
       * Preview the files a commit touches. Positioned next to the eye button,
       * flipping above it when there is no room below. Results are cached per
       * commit so moving the mouse along the list never re-runs git.
       */
      async function showFileTip(commit, event) {
        const rect = event.currentTarget.getBoundingClientRect()
        const placeAbove = window.innerHeight - rect.bottom < 220
        const style = {
          left: Math.max(8, Math.min(rect.right - 300, window.innerWidth - 316)),
          maxHeight: Math.max(140, placeAbove ? rect.top - 16 : window.innerHeight - rect.bottom - 16),
          ...(placeAbove
            ? { bottom: window.innerHeight - rect.top + 6 }
            : { top: rect.bottom + 6 }),
        }
        const cached = fileCache.current.get(commit.hash)
        if (cached) {
          setFileTip({ hash: commit.hash, style, ...cached })
          return
        }
        setFileTip({ hash: commit.hash, style, loading: true })
        try {
          const result = await api('/commit-files', { repo, hash: commit.hash })
          const payload = {
            files: result.files || [],
            total: result.total ?? (result.files || []).length,
            added: result.added ?? 0,
            removed: result.removed ?? 0,
          }
          fileCache.current.set(commit.hash, payload)
          setFileTip(current => (current && current.hash === commit.hash
            ? { hash: commit.hash, style, ...payload }
            : current))
        } catch (tipError) {
          setFileTip(current => (current && current.hash === commit.hash
            ? { hash: commit.hash, style, error: tipError.message }
            : current))
        }
      }

      function hideFileTip(hash) {
        setFileTip(current => (current && current.hash === hash ? null : current))
      }

      const commits = compare?.commits || []
      // The server only returns the selected window, so "how many commits the
      // target branch has on us" has to come from the branch counts.
      const totalUnique = Math.max(compare?.behind || 0, commits.length)
      const pickedCount = commits.filter(commit => commit.picked).length
      const likelyCount = commits.filter(commit => commit.likelyPicked && !commit.picked).length
      const skippedCount = commits.filter(commit => commit.skipped).length
      const mergeCount = commits.filter(commit => commit.isMerge).length
      const menuCommit = menu ? commits.find(commit => commit.hash === menu.hash) : null

      const authorOptions = useMemo(() => {
        const counts = new Map()
        for (const commit of commits) {
          const author = String(commit.author || '').trim() || '（未知）'
          counts.set(author, (counts.get(author) ?? 0) + 1)
        }
        const rows = [...counts.entries()].sort((left, right) => (
          right[1] - left[1] || left[0].localeCompare(right[0])
        ))
        return [
          { value: 'all', label: '全部提交人', hint: `${commits.length} 个提交` },
          ...rows.map(([author, count]) => ({ value: author, label: author, badge: String(count) })),
        ]
      }, [commits])

      const statusOptions = useMemo(() => ([
        { value: 'all', label: '全部状态', hint: `${commits.length} 个提交` },
        { value: 'unpicked', label: '未优选', hint: '需要优选的提交', badge: String(commits.filter(commit => !commit.picked && !commit.likelyPicked && !commit.isMerge).length) },
        { value: 'picked', label: '已优选', hint: '内容已在当前分支', badge: String(pickedCount) },
        { value: 'likely', label: '疑似已优选', hint: '内容相近，可能有细微差异', badge: String(likelyCount) },
        { value: 'skipped', label: '无需优选', hint: '已手动标记跳过', badge: String(skippedCount) },
        { value: 'merge', label: 'Merge remote-tracking', hint: '合并提交，不能直接优选', badge: String(mergeCount) },
      ]), [commits, pickedCount, likelyCount, skippedCount, mergeCount])

      const filteredCommits = useMemo(() => {
        const keyword = nameQuery.trim().toLowerCase()
        return commits.filter(commit => {
          if (statusFilter === 'picked' && !commit.picked) return false
          if (statusFilter === 'likely' && !(commit.likelyPicked && !commit.picked)) return false
          if (statusFilter === 'unpicked' && (commit.picked || commit.likelyPicked || commit.isMerge)) return false
          if (statusFilter === 'skipped' && !commit.skipped) return false
          if (statusFilter === 'merge' && !commit.isMerge) return false
          if (authorFilter !== 'all' && (String(commit.author || '').trim() || '（未知）') !== authorFilter) return false
          const day = String(commit.date || '').slice(0, 10)
          // The start of the window is already applied by git (`--since`), so
          // only the end date is filtered here - otherwise a commit near
          // midnight could pass one filter and fail the other.
          if (untilDate && (!day || day > untilDate)) return false
          if (keyword) {
            const haystack = `${commit.subject} ${commit.shortHash} ${commit.hash} ${commit.author}`
            if (!haystack.toLowerCase().includes(keyword)) return false
          }
          return true
        })
      }, [commits, statusFilter, authorFilter, nameQuery, sinceDate, untilDate])

      // The three-month window is the default view, not a user filter: it keeps
      // a 15k-commit branch list usable while the header still reports how much
      // is hidden. Anything the user narrows on top of it counts as a filter.
      const filtersActive = statusFilter !== 'all' || authorFilter !== 'all'
        || Boolean(nameQuery.trim()) || Boolean(untilDate) || range === 'custom'
      const narrowed = filtersActive || filteredCommits.length !== totalUnique

      function applyRange(next) {
        const preset = COMPARE_RANGES.find(item => item.value === next)
        setRange(next)
        setSinceDate(preset?.months ? monthsAgo(preset.months) : '')
        setUntilDate('')
      }

      function resetFilters() {
        setStatusFilter('all')
        setAuthorFilter('all')
        setNameQuery('')
        setRange(DEFAULT_COMPARE_RANGE)
        setSinceDate(DEFAULT_COMPARE_SINCE)
        setUntilDate('')
      }

      const pickableVisible = filteredCommits
        .filter(commit => !commit.picked && !commit.likelyPicked && !commit.skipped && !commit.isMerge)
      const allPickableSelected = pickableVisible.length > 0
        && pickableVisible.every(commit => selected.has(commit.hash))

      // Selecting survives filtering, so point out picks the filter is hiding.
      const hiddenSelectedCount = useMemo(() => {
        const visible = new Set(filteredCommits.map(commit => commit.hash))
        let count = 0
        for (const hash of selected) if (!visible.has(hash)) count += 1
        return count
      }, [filteredCommits, selected])

      return h('div', { className: 'cc-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': '分支代码优选' },
        menu ? h('div', {
          className: 'cc-context-menu',
          role: 'menu',
          style: {
            left: Math.max(8, Math.min(menu.x, window.innerWidth - 214)),
            top: Math.max(8, Math.min(menu.y, window.innerHeight - 92)),
          },
          onClick: event => event.stopPropagation(),
          onContextMenu: event => { event.preventDefault(); event.stopPropagation() },
        },
        h('button', {
          type: 'button',
          className: 'cc-context-item',
          role: 'menuitem',
          disabled: Boolean(marking) || !menuCommit,
          onClick: () => toggleSkip(menuCommit),
        }, menuCommit?.skipped ? '取消「无需优选」' : '标记「无需优选」'),
        h('span', { className: 'cc-context-hint' }, '标记后变灰、不参与全选，仍可手动勾选。')) : null,
        fileTip ? h('div', { className: 'cc-file-tip', role: 'tooltip', style: fileTip.style },
          fileTip.loading
            ? h('div', { className: 'cc-file-tip-empty' }, '正在读取改动文件…')
            : fileTip.error
              ? h('div', { className: 'cc-file-tip-empty' }, fileTip.error)
              : h(React.Fragment, null,
                h('div', { className: 'cc-file-tip-head' },
                  h('b', null, `${fileTip.total} 个文件`),
                  h('span', null, `+${fileTip.added} / -${fileTip.removed}`)),
                fileTip.total === 0
                  ? h('div', { className: 'cc-file-tip-empty' }, '这个提交没有文件改动。')
                  : fileTip.files.slice(0, 20).map(file => h('div', {
                    className: 'cc-file-tip-row',
                    key: file.path,
                  },
                  h('span', {
                    className: 'cc-file-tip-status'
                      + (file.status === 'A' ? ' is-add' : file.status === 'D' ? ' is-del' : ' is-mod'),
                  }, file.status === 'A' ? 'A' : file.status === 'D' ? 'D' : 'M'),
                  // The file name is what identifies the change; the directory is
                  // secondary but must still be readable, so both wrap instead of
                  // ending in "…/szcg/…" which says nothing.
                  h('span', { className: 'cc-file-tip-path' },
                    h('b', { className: 'cc-file-tip-base' }, shortPath(file.path)),
                    h('span', { className: 'cc-file-tip-dir' }, dirOf(file.path))),
                  h('span', { className: 'cc-file-tip-count' }, `+${file.added} -${file.removed}`))),
                fileTip.total > 20
                  ? h('div', { className: 'cc-file-tip-empty' }, `……还有 ${fileTip.total - 20} 个文件`)
                  : null)) : null,
        h('div', { className: 'cc-overlay-card cc-compare-card' },
          h('div', { className: 'cc-overlay-head' },
            h('div', null,
              h('strong', null, '分支代码优选'),
              h('p', null, '把目标分支独有的提交 cherry-pick 到当前分支')),
            h('button', { type: 'button', className: 'cc-icon-btn', onClick: onClose, 'aria-label': '关闭优选对话框' },
              h(Icon, { name: 'close', size: 17 }))),
          h('div', { className: 'cc-compare-body' },
            loading ? h('div', { className: 'cc-center' }, h(Spinner, { label: '读取分支…' }))
              : error && !compare ? h('div', { className: 'cc-banner cc-banner-error' },
                h(Icon, { name: 'alert', size: 16 }), h('span', null, error))
                : h(React.Fragment, null,
                  h('div', { className: 'cc-compare-select-row' },
                    h('span', null, '目标分支'),
                    h(SearchableSelect, {
                      className: 'cc-compare-select',
                      value: target,
                      options,
                      onChange: setTarget,
                      icon: 'branch',
                      placeholder: '选择目标分支',
                      ariaLabel: '目标分支',
                      searchPlaceholder: '搜索分支…',
                      emptyText: '没有其他分支',
                    })),
                  compare ? h(React.Fragment, null,
                    h('div', { className: 'cc-compare-summary' },
                      h('span', null, `当前：${compare.current}`),
                      h('span', null, `目标：${compare.target}`),
                      h('span', { className: 'cc-compare-count' }, `目标领先 ${compare.behind} · 当前领先 ${compare.ahead}`)),
                    totalUnique === 0
                      ? h('div', { className: 'cc-config-empty' }, '目标分支没有当前分支缺少的提交。')
                      : h(React.Fragment, null,
                        h('div', { className: 'cc-compare-filters' },
                          h('div', { className: 'cc-filter-row' },
                            h(SearchableSelect, {
                              className: 'cc-filter-select cc-filter-status',
                              value: statusFilter,
                              options: statusOptions,
                              onChange: setStatusFilter,
                              icon: 'history',
                              placeholder: '优选状态',
                              ariaLabel: '优选状态',
                              searchPlaceholder: '搜索状态…',
                            }),
                            h(SearchableSelect, {
                              className: 'cc-filter-select cc-filter-author',
                              value: authorFilter,
                              options: authorOptions,
                              onChange: setAuthorFilter,
                              icon: 'commit',
                              placeholder: '全部提交人',
                              ariaLabel: '提交人',
                              searchPlaceholder: '搜索提交人…',
                              emptyText: '没有匹配的提交人',
                            }),
                            h('div', { className: 'cc-range-presets', role: 'group', 'aria-label': '提交时间范围' },
                              COMPARE_RANGES.map(item => h('button', {
                                key: item.value,
                                type: 'button',
                                className: 'cc-range-chip' + (range === item.value ? ' is-active' : ''),
                                'aria-pressed': range === item.value ? 'true' : 'false',
                                onClick: () => applyRange(item.value),
                              }, item.label))),
                            h('div', { className: 'cc-filter-dates' },
                              h('input', {
                                type: 'date',
                                className: 'cc-filter-date',
                                value: sinceDate,
                                max: untilDate || undefined,
                                onChange: event => {
                                  setRange('custom')
                                  setSinceDate(event.target.value)
                                },
                                'aria-label': '起始提交时间',
                                title: '起始提交时间',
                              }),
                              h('span', { className: 'cc-filter-tilde' }, '~'),
                              h('input', {
                                type: 'date',
                                className: 'cc-filter-date',
                                value: untilDate,
                                min: sinceDate || undefined,
                                onChange: event => {
                                  setRange('custom')
                                  setUntilDate(event.target.value)
                                },
                                'aria-label': '截止提交时间',
                                title: '截止提交时间',
                              })))),
                        h('div', { className: 'cc-filter-search' },
                          h(Icon, { name: 'search', size: 13 }),
                          h('input', {
                            type: 'text',
                            value: nameQuery,
                            placeholder: '搜索提交名称、哈希或提交人…',
                            onChange: event => setNameQuery(event.target.value),
                            'aria-label': '搜索提交名称',
                          }),
                          nameQuery
                            ? h('button', {
                              type: 'button',
                              className: 'cc-filter-clear-input',
                              onClick: () => setNameQuery(''),
                              'aria-label': '清除搜索词',
                            }, h(Icon, { name: 'close', size: 12 }))
                            : null),
                        filtersActive
                          ? h('button', {
                            type: 'button',
                            className: 'cc-link-button cc-filter-reset',
                            onClick: resetFilters,
                          }, `清空筛选（显示 ${filteredCommits.length} / ${compare.commits.length}）`)
                          : null,
                        h('div', {
                          className: 'cc-compare-commits',
                          // A fixed tooltip would drift away from its row.
                          onScroll: () => setFileTip(null),
                        },
                          h('div', { className: 'cc-compare-commits-head' },
                            h('strong', null, filteredCommits.length === totalUnique
                              ? `目标分支独有提交（${totalUnique}）`
                              : `显示 ${filteredCommits.length} / ${totalUnique}`),
                            h('button', {
                              type: 'button',
                              className: 'cc-link-button',
                              disabled: pickableVisible.length === 0,
                              onClick: () => setSelected(current => {
                                if (pickableVisible.length === 0) return current
                                const next = new Set(current)
                                if (allPickableSelected) {
                                  for (const commit of pickableVisible) next.delete(commit.hash)
                                } else {
                                  for (const commit of pickableVisible) next.add(commit.hash)
                                }
                                return next
                              }),
                            }, allPickableSelected
                              ? '取消全选'
                              : pickedCount + likelyCount + skippedCount + mergeCount > 0
                                ? (narrowed ? '全选可见未优选' : '全选未优选')
                                : (narrowed ? '全选可见' : '全选'))),
                          filteredCommits.length === 0
                            ? h('div', { className: 'cc-config-empty' },
                              commits.length === 0
                                ? '这个时间范围内没有目标分支独有的提交，把范围调大试试。'
                                : '没有符合筛选条件的提交。')
                            : filteredCommits.map(commit => h('label', {
                          key: commit.hash,
                          className: 'cc-compare-commit'
                            + (selected.has(commit.hash) ? ' is-selected' : '')
                            + (commit.picked ? ' is-picked' : '')
                            + (!commit.picked && commit.likelyPicked ? ' is-likely' : '')
                            + (commit.skipped ? ' is-skipped' : '')
                            + (commit.isMerge && !commit.picked ? ' is-merge' : ''),
                          title: commit.skipped
                            ? '已标记「无需优选」，默认不勾选。右键可取消标记。'
                            : commit.picked
                              ? '这个提交的内容已经在当前分支里了（patch 完全一致），仍可手动勾选。'
                              : commit.likelyPicked
                                ? '当前分支上有同作者、同标题、改动文件完全相同的提交，应该是优选过但内容有细微差异（例如解决过冲突），仍可手动勾选。'
                                : commit.isMerge
                                  ? '这是一个合并提交，cherry-pick 需要 -m 指定主线，会把整条分支的改动一起带过来。默认不勾选。'
                                  : '右键可标记「无需优选」。',
                          onContextMenu: event => {
                            event.preventDefault()
                            event.stopPropagation()
                            setMenu({ hash: commit.hash, x: event.clientX, y: event.clientY })
                          },
                        },
                        h('input', {
                          type: 'checkbox',
                          checked: selected.has(commit.hash),
                          onChange: () => setSelected(current => {
                            const next = new Set(current)
                            if (next.has(commit.hash)) next.delete(commit.hash)
                            else next.add(commit.hash)
                            return next
                          }),
                        }),
                        h('span', { className: 'cc-compare-commit-main' },
                          h('strong', null, commit.subject),
                          h('small', null,
                            `${commit.shortHash} · ${commit.author} · ${String(commit.date || '').slice(0, 10)}`,
                            commit.picked ? h('em', { className: 'cc-picked-tag' }, '已优选') : null,
                            !commit.picked && commit.likelyPicked
                              ? h('em', { className: 'cc-picked-tag cc-likely-tag' }, '疑似已优选') : null,
                            commit.skipped ? h('em', { className: 'cc-picked-tag cc-skip-tag' }, '无需优选') : null,
                            commit.isMerge ? h('em', { className: 'cc-picked-tag cc-merge-tag' }, 'Merge remote-tracking') : null)),
                        h('button', {
                          type: 'button',
                          className: 'cc-file-eye',
                          tabIndex: -1,
                          'aria-label': '查看这个提交修改的文件',
                          onClick: event => {
                            event.preventDefault()
                            event.stopPropagation()
                          },
                          // The row is a <label>; without stopping the click the
                          // checkbox would toggle when the eye is pressed.
                          onMouseEnter: event => showFileTip(commit, event),
                          onMouseLeave: () => hideFileTip(commit.hash),
                        }, h(Icon, { name: 'eye', size: 13 }))))))) : null,
                  error ? h('div', { className: 'cc-banner cc-banner-error' },
                    h(Icon, { name: 'alert', size: 16 }), h('span', null, error)) : null)),
          h('div', { className: 'cc-compare-footer' },
            h('span', { className: 'cc-muted' }, comparing
              ? '正在对比…'
              : h(React.Fragment, null,
                pickedCount + likelyCount + skippedCount + mergeCount > 0
                  ? `${
                    [
                      pickedCount ? `${pickedCount} 个已优选` : '',
                      likelyCount ? `${likelyCount} 个疑似已优选` : '',
                      skippedCount ? `${skippedCount} 个无需优选` : '',
                      mergeCount ? `${mergeCount} 个合并提交` : '',
                    ].filter(Boolean).join(' · ')
                  }（灰色，仍可勾选）`
                  : '优选会直接在当前分支上创建 cherry-pick 提交。',
                hiddenSelectedCount > 0
                  ? h('em', { className: 'cc-footer-note' }, `另有 ${hiddenSelectedCount} 个已勾选提交被筛选隐藏，仍会被优选。`)
                  : null)),
            h('div', { className: 'cc-inline-actions' },
              h(Button, { onClick: onClose }, '关闭'),
              h(Button, {
                tone: 'primary',
                icon: 'sparkle',
                onClick: pick,
                disabled: picking || comparing || selected.size === 0,
              }, picking ? '优选中…' : `优选 ${selected.size} 个提交`)))))
    }

    // Multi-repo cherry-pick. Each repo keeps its own source branch, but the
    // common branch names are picked up automatically so the usual "everyone
    // follows sh-main" case needs no setup. Commits are never picked blindly:
    // the dialog first reads each repo's unpicked commits, then only runs the
    // ones the user ticked.
    function BatchPickDialog({
      repos, resume, onClose, onDone, onResolveConflict, onPendingSave, onPendingClear,
    }) {
      const initialRow = repo => ({
        path: repo.path,
        name: repo.name,
        current: repo.branch || '',
        options: [],
        source: '',
        error: '',
        status: 'idle',
        note: '等待读取分支…',
        commits: null,
        selected: [],
      })
      const resumeMap = useMemo(() => {
        const map = new Map()
        for (const item of resume?.remaining || []) {
          if (item?.path) map.set(item.path, item)
        }
        return map
      }, [resume])
      const [rows, setRows] = useRemembered('batchPick.rows', () => repos.map(initialRow))
      const [loadedCount, setLoadedCount] = useRemembered('batchPick.loadedCount', 0)
      const [loading, setLoading] = useRemembered('batchPick.loading', true)
      const [readTotal, setReadTotal] = useRemembered('batchPick.readTotal', 0)
      const [readDone, setReadDone] = useRemembered('batchPick.readDone', 0)
      const [preparing, setPreparing] = useRemembered('batchPick.preparing', false)
      const [running, setRunning] = useRemembered('batchPick.running', false)
      const [error, setError] = useRemembered('batchPick.error', '')
      const [conflictRepo, setConflictRepo] = useRemembered('batchPick.conflictRepo', '')
      const [query, setQuery] = useState('')
      const [timePreset, setTimePreset] = useState('all')
      const [dateFrom, setDateFrom] = useState('')
      const [dateTo, setDateTo] = useState('')
      const alive = useRef(true)
      const autoRead = useRef(false)
      useEffect(() => () => { alive.current = false }, [])

      function closeDialog() {
        // Only an explicit close asks a running pick loop to stop after the
        // current repository; unmounting because the plugin was switched away
        // keeps it running in the background.
        batchPickRuntime.closed = true
        if (rememberedState.get('batchPick.running')) batchPickRuntime.stopRequested = true
        onClose()
      }

      useEffect(() => {
        const signature = `${repos.map(repo => repo.path).join('|')}::${resume?.savedAt || ''}`
        if (!batchPickRuntime.closed && batchPickRuntime.loadKey === signature && rememberedState.get('batchPick.loading') === false) {
          return undefined
        }
        batchPickRuntime.closed = false
        batchPickRuntime.loadKey = signature
        let active = true
        setRows(repos.map(initialRow))
        setLoadedCount(0)
        setLoading(true)
        setError('')
        setPreparing(false)
        setRunning(false)
        setConflictRepo('')
        const load = async () => {
          const loaded = new Map()
          const total = repos.length
          let finished = 0
          const queue = [...repos]
          const worker = async () => {
            while (active && queue.length > 0) {
              const repo = queue.shift()
              let row = initialRow(repo)
              try {
                const data = await api('/branches', { repo: repo.path })
                const names = [...new Set([...(data.local || []), ...(data.remote || [])]
                  .map(branch => branch.replace(/^origin\//, '')))]
                  .filter(branch => branch && branch !== data.current)
                row = {
                  ...initialRow(repo),
                  current: data.current || repo.branch || '',
                  options: names,
                  note: names.length ? '等待读取提交' : '没有可选的源分支',
                }
              } catch (branchError) {
                row = {
                  ...initialRow(repo),
                  error: branchError.message,
                  note: '读取分支失败',
                }
              }
              if (!active) return
              loaded.set(repo.path, row)
              finished += 1
              setLoadedCount(finished)
              // Render each repo as soon as its branches arrive instead of
              // leaving the list empty until the slowest repo answers.
              setRows(repos.map(repoItem => loaded.get(repoItem.path) || initialRow(repoItem)))
            }
          }
          // A slow repo (big Maven module) must not hold back the other 29.
          await Promise.all(Array.from({ length: Math.min(4, total) }, worker))
          if (!active) return
          const all = repos.map(repo => loaded.get(repo.path) || initialRow(repo))
          const usable = all.filter(row => row.options.length > 0)
          const common = usable.length > 0
            ? usable.reduce(
              (acc, row) => acc.filter(branch => row.options.includes(branch)),
              usable[0].options,
            )
            : []
          const preferred = ['sh-main', 'master', 'main', 'develop', 'dev']
            .find(branch => common.includes(branch)) || common[0] || ''
          setRows(all.map(row => {
            const saved = resumeMap.get(row.path)
            const savedSource = saved?.source && row.options.includes(saved.source) ? saved.source : ''
            return {
              ...row,
              source: savedSource || (row.options.includes(preferred) ? preferred : (row.options[0] || '')),
              fromResume: Boolean(saved),
            }
          }))
          setLoading(false)
        }
        void load()
        return () => { active = false }
      }, [])

      // Once every repo's source branch is resolved, read all pending commits
      // right away so the picker becomes one ready-to-tick list, no extra click.
      useEffect(() => {
        if (loading || autoRead.current) return
        autoRead.current = true
        const pending = rows.some(row => (
          row.source && !row.error && row.commits === null && row.status !== 'empty'
        ))
        if (pending) void readCommits()
        else if (rememberedState.get('batchPick.preparing')) setPreparing(false)
      }, [loading])

      const patch = (path, next) => setRows(current => current.map(row => (
        row.path === path ? { ...row, ...next } : row
      )))

      const pendingRead = rows.filter(row => (
        row.source && !row.error && row.commits === null && row.status !== 'empty'
      ))
      const selectedCount = rows.reduce((sum, row) => sum + (row.selected?.length || 0), 0)
      const selectedRepoCount = rows.filter(row => (row.selected?.length || 0) > 0).length
      const totalSelectable = rows.reduce((sum, row) => sum + (row.commits?.length || 0), 0)
      const allSelectable = rows.filter(row => row.commits?.length > 0)
      const runTargets = rows.filter(row => (row.selected?.length || 0) > 0)
      const settledRun = runTargets.filter(row => row.status === 'done' || row.status === 'failed').length
      const doneRepoCount = rows.filter(row => row.status === 'done').length

      // Phase 1b: read each repo's compare result and keep only the commits
      // that still need picking. Nothing is ticked automatically.
      async function readCommits() {
        const targets = rows.filter(row => (
          row.source && !row.error && row.commits === null && row.status !== 'empty'
        ))
        if (targets.length === 0) return
        setPreparing(true)
        setError('')
        setReadTotal(targets.length)
        setReadDone(0)
        const queue = [...targets]
        let finished = 0
        const worker = async () => {
          while (alive.current && queue.length > 0) {
            const row = queue.shift()
            patch(row.path, {
              status: 'reading',
              note: `读取 ${row.source} 的未优选提交…`,
            })
            try {
              const compare = await api('/branch/compare', { repo: row.path, branch: row.source })
              if (!alive.current) return
              const all = compare.commits || []
              const candidates = all.filter(commit => (
                !commit.picked && !commit.likelyPicked && !commit.skipped && !commit.isMerge
              ))
              const skipped = all.length - candidates.length
              // A resumed batch comes back with its previous ticks intact, but
              // only for hashes that still need picking (already-applied ones
              // were filtered out above).
              const saved = row.fromResume ? resumeMap.get(row.path) : null
              const restored = saved?.hashes?.length
                ? candidates
                  .filter(commit => saved.hashes.includes(commit.hash))
                  .map(commit => commit.hash)
                : []
              patch(row.path, {
                commits: candidates,
                selected: restored,
                status: candidates.length ? 'ready' : 'empty',
                note: candidates.length
                  ? `待优选 ${candidates.length} 个提交${skipped ? `（跳过 ${skipped} 个已优选/无需/合并）` : ''}${restored.length ? `（已恢复勾选 ${restored.length} 个）` : ''}`
                  : '没有待优选的提交',
              })
            } catch (readError) {
              if (!alive.current) return
              patch(row.path, {
                commits: null,
                selected: [],
                status: 'failed',
                note: `读取提交失败：${readError.message}`,
              })
            }
            finished += 1
            if (alive.current) setReadDone(finished)
          }
        }
        await Promise.all(Array.from({ length: Math.min(3, targets.length) }, worker))
        if (!alive.current) return
        setPreparing(false)
      }

      function toggleCommit(path, hash) {
        setRows(current => current.map(row => {
          if (row.path !== path) return row
          const has = row.selected.includes(hash)
          return {
            ...row,
            selected: has ? row.selected.filter(item => item !== hash) : [...row.selected, hash],
          }
        }))
      }

      function toggleHashes(path, hashes) {
        if (!hashes.length) return
        setRows(current => current.map(row => {
          if (row.path !== path) return row
          const selected = new Set(row.selected || [])
          const every = hashes.every(hash => selected.has(hash))
          hashes.forEach(hash => {
            if (every) selected.delete(hash)
            else selected.add(hash)
          })
          return { ...row, selected: [...selected] }
        }))
      }

      // Time presets mirror how people ask for "recent work": the list is
      // scrolled by the shift that just landed, not by exact calendars.
      const TIME_PRESETS = [
        { value: 'all', label: '不限时间' },
        { value: 'today', label: '今天' },
        { value: '24h', label: '24 小时内', hours: 24 },
        { value: '3d', label: '3 天内', hours: 72 },
        { value: '7d', label: '7 天内', hours: 168 },
        { value: '30d', label: '30 天内', hours: 720 },
        { value: 'custom', label: '自定义日期…' },
      ]
      let timeMin = -Infinity
      let timeMax = Infinity
      if (timePreset === 'today') {
        const start = new Date()
        start.setHours(0, 0, 0, 0)
        timeMin = start.getTime()
      } else if (timePreset === 'custom') {
        if (dateFrom) {
          const from = new Date(`${dateFrom}T00:00:00`)
          if (!Number.isNaN(from.getTime())) timeMin = from.getTime()
        }
        if (dateTo) {
          const to = new Date(`${dateTo}T23:59:59.999`)
          if (!Number.isNaN(to.getTime())) timeMax = to.getTime()
        }
      } else {
        const preset = TIME_PRESETS.find(item => item.value === timePreset)
        if (preset?.hours) timeMin = Date.now() - preset.hours * 60 * 60 * 1000
      }
      const timeActive = timePreset !== 'all'
        && !(timePreset === 'custom' && !dateFrom && !dateTo)
      const timeMatches = commit => {
        if (!timeActive) return true
        const at = Date.parse(commit.date || '')
        return !Number.isNaN(at) && at >= timeMin && at <= timeMax
      }
      // Filter matches repo name too, so typing `ztb` narrows to that module.
      const queryText = query.trim().toLowerCase()
      const repoQueryHit = row => Boolean(queryText)
        && String(row.name || '').toLowerCase().includes(queryText)
      const commitMatches = (row, commit) => {
        const textOk = !queryText || repoQueryHit(row)
          || [commit.subject, commit.shortHash, commit.hash, commit.author]
            .some(value => String(value || '').toLowerCase().includes(queryText))
        return textOk && timeMatches(commit)
      }
      const filtered = Boolean(queryText) || timeActive
      const groups = rows.map(row => {
        const all = row.commits || []
        return { row, all, shown: all.filter(commit => commitMatches(row, commit)) }
      }).filter(group => {
        if (!filtered) return true
        if (group.all.length > 0) return group.shown.length > 0
        return repoQueryHit(group.row)
      })
      const selectedHashesByRow = new Map(rows.map(row => [row.path, new Set(row.selected || [])]))
      const visiblePairs = groups.flatMap(group => group.shown
        .map(commit => ({ path: group.row.path, hash: commit.hash })))
      const visibleTotal = visiblePairs.length
      const visibleSelectedCount = visiblePairs
        .filter(pair => selectedHashesByRow.get(pair.path)?.has(pair.hash)).length
      const everyVisibleSelected = visibleTotal > 0 && visibleSelectedCount === visibleTotal

      function toggleVisibleSelection() {
        if (!visibleTotal) return
        const hashesByPath = new Map()
        groups.forEach(group => {
          if (!group.shown.length) return
          hashesByPath.set(group.row.path, group.shown.map(commit => commit.hash))
        })
        setRows(current => current.map(row => {
          const hashes = hashesByPath.get(row.path)
          if (!hashes) return row
          const selected = new Set(row.selected || [])
          const every = hashes.every(hash => selected.has(hash))
          hashes.forEach(hash => {
            if (every) selected.delete(hash)
            else selected.add(hash)
          })
          return { ...row, selected: [...selected] }
        }))
      }

      function pendingEntryOf(row, hashes) {
        return {
          path: row.path,
          name: row.name,
          source: row.source || '',
          hashes,
        }
      }

      async function start() {
        const targets = rows.filter(row => (row.selected?.length || 0) > 0)
        if (targets.length === 0) return
        const hashesOf = row => (row.commits
          ? row.commits.filter(commit => row.selected.includes(commit.hash)).map(commit => commit.hash)
          : [...row.selected])
        const token = ++batchPickRuntime.runToken
        batchPickRuntime.stopRequested = false
        setRunning(true)
        setError('')
        setConflictRepo('')
        let stopped = false
        for (let index = 0; index < targets.length; index += 1) {
          const row = targets[index]
          if (batchPickRuntime.runToken !== token || batchPickRuntime.stopRequested) {
            const rest = targets.slice(index)
              .map(next => pendingEntryOf(next, hashesOf(next)))
              .filter(entry => entry.hashes.length > 0)
            if (rest.length) onPendingSave?.(rest)
            setRunning(false)
            batchPickRuntime.stopRequested = false
            onDone?.()
            return
          }
          const hashes = hashesOf(row)
          patch(row.path, {
            status: 'running',
            note: `优选中 ${hashes.length} 个提交…`,
          })
          try {
            const result = await api('/cherry-pick', { repo: row.path, commits: hashes })
            if (result?.conflicted || result?.ok === false) {
              // A conflict leaves the repo mid-cherry-pick; running the next one
              // would only spread the damage, so stop and hand control back.
              patch(row.path, { status: 'failed', note: '优选中途冲突，需要先解决', selected: [] })
              setConflictRepo(row.path)
              setError(`${row.name} 优选时发生冲突，请先在这个仓库解决冲突，再继续其它仓库。`)
              // The conflicted repo finishes through the normal "继续优选"
              // banner once its files are resolved; only the repos behind it
              // go into the parked queue.
              const rest = targets.slice(index + 1)
                .map(next => pendingEntryOf(next, hashesOf(next)))
                .filter(entry => entry.hashes.length > 0)
              if (rest.length) onPendingSave?.(rest)
              else onPendingClear?.()
              stopped = true
              break
            }
            patch(row.path, {
              status: 'done',
              note: `已优选 ${result?.picked?.length || hashes.length} 个提交`,
              selected: [],
            })
          } catch (pickError) {
            patch(row.path, { status: 'failed', note: pickError.message, selected: [] })
            setConflictRepo('')
            setError(`${row.name} 优选失败：${pickError.message}`)
            // A plain failure can simply be retried, so the failed repo stays
            // first in the parked queue along with everything behind it.
            const rest = targets.slice(index)
              .map(next => pendingEntryOf(next, hashesOf(next)))
              .filter(entry => entry.hashes.length > 0)
            if (rest.length) onPendingSave?.(rest)
            else onPendingClear?.()
            stopped = true
            break
          }
        }
        if (batchPickRuntime.runToken !== token) return
        if (!stopped) onPendingClear?.()
        setRunning(false)
        onDone?.()
      }

      const noteText = row => {
        if (row.error) return `读取分支失败：${row.error}`
        if (row.status === 'reading') return row.note || '读取提交中…'
        if (row.status === 'running') return row.note || '优选中…'
        if (row.status === 'ready') return `待优选 ${row.commits?.length || 0} 个提交`
        if (row.status === 'empty') return '没有待优选的提交'
        if (row.status === 'done') return row.note || '已优选'
        if (row.status === 'failed') return row.note || '失败'
        return row.note || '等待'
      }

      // One overview bar covers all three slow phases: branch discovery,
      // reading commit records, and the cherry-pick run itself.
      const total = rows.length || 1
      const readingRow = rows.find(row => row.status === 'reading') || null
      const runningRow = rows.find(row => row.status === 'running') || null
      const activePhase = loading || preparing || running
      const progressValue = loading ? loadedCount : preparing ? readDone : settledRun
      const progressTotal = loading ? total : preparing ? (readTotal || 1) : (runTargets.length || 1)
      const progressPct = Math.max(0, Math.min(100, Math.round((progressValue / progressTotal) * 100)))
      const progressText = loading
        ? `正在读取仓库分支 ${loadedCount}/${rows.length}`
        : preparing
          ? `正在读取待优选提交 ${readDone}/${readTotal}${readingRow ? ` · ${readingRow.name}` : ''}`
          : `正在优选 ${settledRun}/${runTargets.length}${runningRow ? ` · ${runningRow.name}` : ''}`
      const progressDetail = loading
        ? '分支读取完成后会自动读取各仓库的待优选提交'
        : preparing
          ? (readingRow?.note || '读取完成后直接在一个列表里勾选要优选的提交')
          : (runningRow?.note || '')

      const primaryDisabled = activePhase
        || (pendingRead.length === 0 && selectedCount === 0)
      const primaryLabel = loading
        ? '读取分支中…'
        : preparing
          ? '读取提交中…'
          : running
            ? '优选中…'
            : pendingRead.length > 0
              ? `读取提交记录 ${pendingRead.length} 个仓库`
              : selectedCount > 0
                ? `开始优选 ${selectedCount} 个提交（${selectedRepoCount} 个仓库）`
                : allSelectable.length === 0 && rows.length > 0 && rows.every(row => !row.source)
                  ? '没有可优选的仓库'
                  : '请先勾选要优选的提交'
      const primaryIcon = !activePhase && pendingRead.length > 0 ? 'search' : 'sparkle'
      const primaryAction = activePhase ? undefined : pendingRead.length > 0 ? readCommits : start
      const footerLeft = loading
        ? `正在读取分支 ${loadedCount}/${rows.length}`
        : preparing
          ? `已读取 ${readDone}/${readTotal} 个仓库`
          : running
            ? `已处理 ${settledRun}/${runTargets.length}${doneRepoCount ? ` · 已优选 ${doneRepoCount} 个仓库` : ''}`
            : pendingRead.length > 0
              ? `已勾选 ${selectedCount} 个提交 · 还有 ${pendingRead.length} 个仓库未读取提交`
              : `已勾选 ${selectedCount} 个提交 · ${selectedRepoCount} 个仓库`

      const checkboxDisabled = running || preparing || loading

      return h('div', {
        className: 'cc-overlay',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': '批量优选',
      },
      h('div', { className: 'cc-overlay-card cc-maven-card' },
        h('div', { className: 'cc-overlay-head' },
          h('div', null,
            h('strong', null, '批量优选'),
            h('p', null, resume
              ? `${rows.length} 个仓库，继续上次未完成的批量优选（按上次勾选恢复）`
              : `${rows.length} 个仓库，把各自源分支上未优选的提交 cherry-pick 到当前分支`)),
          h('button', {
            type: 'button',
            className: 'cc-icon-btn',
            onClick: closeDialog,
            'aria-label': '关闭批量优选',
          }, h(Icon, { name: 'close', size: 17 }))),
        h('div', { className: 'cc-maven-body' },
          error ? h('div', { className: 'cc-banner cc-banner-error', style: { margin: 0 } },
            h(Icon, { name: 'alert', size: 16 }),
            h('span', null, error),
            conflictRepo ? h('div', { className: 'cc-banner-actions' },
              h(Button, {
                size: 'sm',
                tone: 'primary',
                onClick: () => onResolveConflict?.(conflictRepo),
              }, '去解决冲突')) : null) : null,
          activePhase ? h('div', { className: 'cc-batch-progress', role: 'status', 'aria-live': 'polite' },
            h('div', { className: 'cc-batch-progress-head' },
              h('span', null, progressText),
              h('span', { className: 'cc-batch-progress-pct' },
                loading && loadedCount === 0 ? '准备中' : `${progressPct}%`)),
            h('div', {
              className: 'cc-batch-progress-track',
              role: 'progressbar',
              'aria-valuemin': 0,
              'aria-valuemax': 100,
              'aria-valuenow': progressPct,
            }, h('i', {
              className: progressValue === 0 ? 'is-waiting' : '',
              style: { width: `${Math.max(progressPct, progressValue === 0 ? 8 : 2)}%` },
            })),
            progressDetail ? h('small', { className: 'cc-batch-progress-note' }, progressDetail) : null) : null,
          rows.length > 0 && !loading
            ? h('div', { className: 'cc-batch-toolbar cc-pick-toolbar' },
              h('div', { className: 'cc-pick-filters' },
                h('div', { className: 'cc-pick-search' },
                  h(Icon, { name: 'search', size: 13 }),
                  h('input', {
                    type: 'text',
                    value: query,
                    placeholder: '筛选提交：标题 / 哈希 / 作者 / 仓库',
                    disabled: running,
                    onChange: event => setQuery(event.target.value),
                    'aria-label': '筛选提交',
                  }),
                  query ? h('button', {
                    type: 'button',
                    onClick: () => setQuery(''),
                    'aria-label': '清除筛选',
                  }, '×') : null),
                h('select', {
                  className: 'cc-pick-time',
                  value: timePreset,
                  disabled: running,
                  onChange: event => setTimePreset(event.target.value),
                  'aria-label': '按提交时间筛选',
                  title: '按提交时间筛选',
                }, TIME_PRESETS.map(preset => h('option', { key: preset.value, value: preset.value }, preset.label))),
                timePreset === 'custom' ? h('div', { className: 'cc-pick-dates' },
                  h('input', {
                    type: 'date',
                    value: dateFrom,
                    max: dateTo || undefined,
                    disabled: running,
                    onChange: event => setDateFrom(event.target.value),
                    'aria-label': '提交起始日期',
                  }),
                  h('span', { className: 'cc-muted' }, '至'),
                  h('input', {
                    type: 'date',
                    value: dateTo,
                    min: dateFrom || undefined,
                    disabled: running,
                    onChange: event => setDateTo(event.target.value),
                    'aria-label': '提交结束日期',
                  })) : null),
              h('span', { className: 'cc-muted cc-pick-count' },
                `已勾选 ${selectedCount} 个提交 · ${selectedRepoCount} 个仓库${filtered ? ` · 筛选出 ${visibleTotal}/${totalSelectable}` : ''}`),
              h('button', {
                type: 'button',
                className: 'cc-link-button',
                disabled: checkboxDisabled || totalSelectable === 0,
                onClick: toggleVisibleSelection,
              }, everyVisibleSelected
                ? '清除全选'
                : filtered
                  ? `全选筛选结果（${visibleTotal}）`
                  : `全选全部未优选（${totalSelectable}）`))
            : null,
          rows.length === 0
            ? h('div', { className: 'cc-center' }, h('p', { className: 'cc-muted' }, '没有选择仓库。'))
            : h('div', { className: 'cc-pick-unified' },
              groups.length === 0
                ? h('div', { className: 'cc-pick-empty' }, '没有匹配筛选条件的提交。')
                : groups.map(({ row, all, shown }) => {
                  const selectedSet = selectedHashesByRow.get(row.path) || new Set()
                  const shownSelected = shown.filter(commit => selectedSet.has(commit.hash)).length
                  const everyShown = shown.length > 0 && shownSelected === shown.length
                  return h('section', { key: row.path, className: 'cc-pick-group' },
                    h('div', {
                      className: 'cc-pick-group-head' + (row.status === 'running' ? ' is-running' : ''),
                    },
                    h(Icon, { name: 'branch', size: 12 }),
                    h('b', { className: 'cc-pick-group-name', title: row.path }, row.name),
                    h('small', {
                      className: 'cc-pick-group-branch',
                      title: `当前分支 ${row.current || '未知'}`,
                    }, row.current || '未知'),
                    h('select', {
                      className: 'cc-pick-source',
                      value: row.source,
                      disabled: running || preparing || loading || !row.options.length,
                      onChange: event => patch(row.path, {
                        source: event.target.value,
                        commits: null,
                        selected: [],
                        status: 'idle',
                        fromResume: false,
                        note: '源分支已变更，需重新读取提交',
                      }),
                      'aria-label': `${row.name} 的源分支`,
                    },
                    row.options.length
                      ? row.options.map(branch => h('option', { key: branch, value: branch }, branch))
                      : h('option', { value: '' }, loading ? '读取中…' : '无可用分支')),
                    h('span', {
                      className: 'cc-pick-group-note',
                      'data-status': row.status,
                      title: row.note,
                    },
                    row.status === 'reading' || row.status === 'running'
                      ? h('i', { className: 'cc-pick-spinner', 'aria-hidden': 'true' })
                      : null,
                    noteText(row)),
                    all.length > 0
                      ? h('button', {
                        type: 'button',
                        className: 'cc-link-button cc-pick-toggle',
                        disabled: checkboxDisabled,
                        title: filtered ? '只切换当前筛选出来的提交' : '切换该仓库全部待优选提交',
                        onClick: () => toggleHashes(row.path, shown.map(commit => commit.hash)),
                      }, everyShown ? '取消全选' : `全选 ${shown.length}`)
                      : null),
                    all.length > 0
                      ? shown.map(commit => h('label', {
                        key: commit.hash,
                        className: 'cc-compare-commit' + (selectedSet.has(commit.hash) ? ' is-selected' : ''),
                        title: `${commit.hash}\n${commit.subject}`,
                      },
                      h('input', {
                        type: 'checkbox',
                        checked: selectedSet.has(commit.hash),
                        disabled: checkboxDisabled,
                        onChange: () => toggleCommit(row.path, commit.hash),
                      }),
                      h('span', { className: 'cc-compare-commit-main' },
                        h('strong', null, commit.subject),
                        h('small', null,
                          `${commit.shortHash} · ${commit.author} · ${String(commit.date || '').slice(0, 10)}`))))
                      : null)
                })),
          h('p', { className: 'cc-muted cc-maven-note' },
            '读取完成后所有仓库的待优选提交汇总在同一列表里，直接勾选后点「开始优选」；已优选、疑似已优选、标记无需优选、合并提交都会被跳过。任一仓库冲突会立刻停下。')),
        h('div', { className: 'cc-maven-footer' },
          h('span', { className: 'cc-muted' }, footerLeft),
          h('div', { className: 'cc-inline-actions' },
            h(Button, { onClick: closeDialog }, '关闭'),
            h(Button, {
              tone: 'primary',
              icon: primaryIcon,
              onClick: primaryAction,
              disabled: primaryDisabled,
            }, primaryLabel)))))
    }

    // Sequential install across the selected repos, then one .rar update package
    // built from every target folder that produced an artifact.
    // `git pull --ff-only` cannot combine two histories. Rather than dumping
    // git's English hint wall into a toast, ask which way to reconcile.
    function UpdateDivergedDialog({ state, onClose, onApply, busy }) {
      const ahead = Number(state.ahead) || 0
      const behind = Number(state.behind) || 0
      return h('div', { className: 'cc-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': '更新分叉处理' },
        h('div', { className: 'cc-overlay-card cc-diverged-card' },
          h('div', { className: 'cc-overlay-head' },
            h('div', null,
              h('strong', null, '本地和远端分叉了'),
              h('p', null, `${state.name} · ${state.upstream || '上游分支'}`)),
            h('button', { type: 'button', className: 'cc-icon-btn', onClick: onClose, 'aria-label': '关闭更新处理' },
              h(Icon, { name: 'close', size: 17 }))),
          h('div', { className: 'cc-diverged-body' },
            h('div', { className: 'cc-diverged-counts' },
              h('div', null, h('b', null, String(ahead)), h('span', null, '个本地提交未推送')),
              h('div', null, h('b', null, String(behind)), h('span', null, '个远端提交未拉取'))),
            h('p', { className: 'cc-muted cc-diverged-lead' },
              '两边都有新提交，快进（--ff-only）做不到。选一种方式把远端提交接进来：'),
            h('div', { className: 'cc-diverged-options' },
              h('button', {
                type: 'button',
                className: 'cc-diverged-option is-primary',
                disabled: busy,
                onClick: () => onApply('rebase'),
              },
              h('b', null, '变基到远端'),
              h('small', null, '把本地提交重放到远端之上，历史保持一条直线；本地提交的哈希会变。')),
              h('button', {
                type: 'button',
                className: 'cc-diverged-option',
                disabled: busy,
                onClick: () => onApply('merge'),
              },
              h('b', null, '合并远端'),
              h('small', null, '生成一个合并提交，保留两边历史；适合已经共享出去的分支。'))),
            state.git ? h('pre', { className: 'cc-diverged-raw' }, state.git) : null),
          h('div', { className: 'cc-maven-footer' },
            h('span', { className: 'cc-muted' }, busy ? '正在执行…' : '有未提交改动时先提交或暂存，否则 Git 会拒绝。'),
            h('div', { className: 'cc-inline-actions' },
              h(Button, { onClick: onClose, disabled: busy }, '取消')))))
    }

    function BatchMavenDialog({ repos, batchId, onClose, onDone, onStarted, onOpenFile, onHandoff }) {
      const [batch, setBatch] = useState(null)
      const [id, setId] = useState(batchId || '')
      const [packDir, setPackDir] = useState('')
      const [packName, setPackName] = useState('')
      const [starting, setStarting] = useState(false)
      const [cancelling, setCancelling] = useState(false)
      const [repacking, setRepacking] = useState(false)
      const [restarting, setRestarting] = useState(false)
      const [fixing, setFixing] = useState('')
      const [diagnosis, setDiagnosis] = useState(null)
      const [handoff, setHandoff] = useState('')
      const [diagState, setDiagState] = useState('idle')
      const [diagError, setDiagError] = useState('')
      const [diagTick, setDiagTick] = useState(0)
      const [onlyErrors, setOnlyErrors] = useState(false)
      const [revealNote, setRevealNote] = useState('')
      const [error, setError] = useState('')
      const [plan, setPlan] = useState(null)
      const [planState, setPlanState] = useState('idle')
      const logRef = useRef(null)

      const rows = batch?.rows || (repos || []).map(repo => ({
        path: repo.path,
        name: repo.name,
        status: 'idle',
        note: '等待',
        log: '',
      }))
      const running = batch ? batch.status === 'running' : false
      const finished = rows.filter(row => row.status === 'done' || row.status === 'failed').length
      const activeRow = rows.find(row => row.status === 'running')
      const logRow = activeRow
        || [...rows].reverse().find(row => row.status === 'failed' && row.log)
        || [...rows].reverse().find(row => row.log)
        || null
      const lastLog = logRow?.log || ''
      // A failed install buries the one useful line under a few hundred [INFO]
      // ones; the filter keeps the compile error in view.
      const logErrorLines = String(lastLog).split('\n')
        .filter(line => /\[ERROR\]|BUILD FAILURE|^\[WARNING\]/.test(line))
      const shownLog = onlyErrors
        ? logErrorLines.join('\n')
        : String(lastLog).split('\n').slice(-300).join('\n')
      const hasFailed = rows.some(row => row.status === 'failed')
      const failedNames = rows.filter(row => row.status === 'failed').map(row => row.name).join('、')
      const packed = batch?.packed || null
      const total = rows.length || 1
      // One repo reached this dialog from the detail toolbar, not from the
      // batch picker; the same queue and packer run, only the wording changes.
      const single = rows.length === 1
      const rowName = rows[0]?.name || ''
      // A failed install is a normal outcome, not a dead end: either rebuild the
      // rows that failed, or pack the modules that did compile.
      const finishedAll = Boolean(batch) && !running
      const failedOnly = finishedAll && !packed
      const failedRows = rows.filter(row => row.status === 'failed')

      // When a build ends with failures, show only the error lines by default;
      // the full log is one checkbox away.
      useEffect(() => {
        if (finishedAll && hasFailed) setOnlyErrors(true)
      }, [finishedAll, hasFailed, id])
      const packing = running && String(batch?.note || '').includes('打包')
      const failedDiagnosis = diagnosis?.rows?.length ? diagnosis.rows[0].diagnosis : null
      // The diagnosis is per repo; links and upstream rows follow the first
      // failed repo the card is describing.
      const diagRow = diagnosis?.rows?.length ? diagnosis.rows[0] : null
      const diagIssues = failedDiagnosis?.issues || []
      const upstreamFix = failedDiagnosis?.fixes?.find(fix => fix.upstreams) || null
      const diagUpstreams = upstreamFix?.upstreams || []
      // After the queue starts the order is baked into the rows, so the plan is
      // only needed for the preview.
      const activePlan = plan || batch?.plan || null
      const stepOf = new Map((activePlan?.steps || []).map(step => [step.path, step]))

      useEffect(() => {
        if (!id) return undefined
        let active = true
        let timer = null
        const tick = async () => {
          try {
            const next = await api('/batch/maven/status', { id })
            if (!active) return
            setBatch(next)
            if (next.status === 'running') {
              timer = setTimeout(tick, 1200)
            } else {
              onDone?.()
            }
          } catch (pollError) {
            if (!active) return
            setError(pollError.message)
            timer = setTimeout(tick, 3000)
          }
        }
        void tick()
        return () => {
          active = false
          clearTimeout(timer)
        }
      }, [id])

      useEffect(() => {
        if (!logRef.current) return
        logRef.current.scrollTop = logRef.current.scrollHeight
      }, [lastLog])

      // Which repo is whose parent is only visible in the poms, so read them
      // before the queue starts. The order is what keeps a child from compiling
      // against the parent's previous jar.
      const repoKey = (repos || []).map(repo => repo.path).join('|')
      useEffect(() => {
        if (id || !repoKey || (repos || []).length < 2) {
          setPlan(null)
          setPlanState('idle')
          return undefined
        }
        let active = true
        setPlanState('loading')
        api('/batch/maven/plan', { repos: (repos || []).map(repo => ({ repo: repo.path, name: repo.name })) })
          .then(result => {
            if (!active) return
            setPlan(result)
            setPlanState('ready')
          })
          .catch(() => {
            if (!active) return
            setPlan(null)
            setPlanState('error')
          })
        return () => { active = false }
      }, [id, repoKey])

      // Ask why it failed as soon as the queue stops without a package. The
      // diagnosis is what turns "构建失败" into a fix the user can click.
      useEffect(() => {
        if (!failedOnly || !id) {
          setDiagnosis(null)
          setDiagState('idle')
          setDiagError('')
          return undefined
        }
        let active = true
        // The card takes seconds (a workspace-wide grep for each missing
        // symbol). Without an explicit loading state the panel looked like it
        // had no diagnosis feature at all.
        setDiagState('loading')
        setDiagError('')
        api('/batch/maven/diagnose', { id })
          .then(result => {
            if (!active) return
            setDiagnosis(result)
            setDiagState('ready')
          })
          .catch(diagnoseFailure => {
            if (!active) return
            setDiagnosis(null)
            setDiagState('error')
            setDiagError(diagnoseFailure.message)
          })
        return () => { active = false }
      }, [failedOnly, id, diagTick])

      async function start() {
        setStarting(true)
        setError('')
        try {
          const created = await api('/batch/maven/start', {
            repos: (repos || []).map(repo => ({ repo: repo.path, name: repo.name })),
            directory: packDir.trim() || undefined,
            name: packName.trim() || undefined,
          })
          setBatch(created)
          setId(created.id)
          onStarted?.(created.id)
        } catch (startError) {
          setError(startError.message)
        } finally {
          setStarting(false)
        }
      }

      async function cancel() {
        if (!id) return
        setCancelling(true)
        try {
          setBatch(await api('/batch/maven/cancel', { id }))
        } catch (cancelError) {
          setError(cancelError.message)
        } finally {
          setCancelling(false)
        }
      }

      /** Rebuild only the rows that failed; the good ones are already built. */
      async function retryFailed() {
        setRestarting(true)
        setError('')
        try {
          const targets = failedRows.length > 0 ? failedRows : rows
          const created = await api('/batch/maven/start', {
            repos: targets.map(row => ({ repo: row.path, name: row.name })),
            directory: (batch?.directory || packDir.trim()) || undefined,
            name: (batch?.name || packName.trim()) || undefined,
          })
          setBatch(created)
          setId(created.id)
          onStarted?.(created.id)
        } catch (retryError) {
          setError(retryError.message)
        } finally {
          setRestarting(false)
        }
      }

      /**
       * Rerun the failed repos with one of the fixes the diagnosis proposed:
       * force snapshot refresh, clean rebuild, compile one module, or delete the
       * stale local artifact first. The server maps the id to the actual `mvn`
       * arguments.
       *
       * `build-upstream` is different: it queues the repos that define the
       * missing symbols *before* this one, each pulled to the newest commit and
       * installing into ~/.m2, and keeps them out of the update package.
       */
      async function applyFix(fix) {
        if (!fix || fixing) return
        setFixing(fix.id)
        setError('')
        try {
          const targets = diagnosis?.rows?.length ? diagnosis.rows : failedRows
          const upstreams = fix.upstreams || []
          const queue = [
            ...upstreams.map(item => ({
              repo: item.repo,
              name: item.name,
              pull: true,
              pack: false,
            })),
            ...targets.map(row => ({
              repo: row.path,
              name: row.name,
              // The dependency repos are built with their own defaults; only this
              // repo gets the fix (and `build-upstream` needs no arguments here).
              fix: upstreams.length > 0
                ? undefined
                : { id: fix.id, label: fix.label, artifact: fix.purge || undefined, module: fix.module || undefined },
            })),
          ]
          const created = await api('/batch/maven/start', {
            repos: queue,
            directory: (batch?.directory || packDir.trim()) || undefined,
            name: (batch?.name || packName.trim()) || undefined,
          })
          setBatch(created)
          setId(created.id)
          onStarted?.(created.id)
        } catch (fixError) {
          setError(fixError.message)
        } finally {
          setFixing('')
        }
      }

      /**
       * Show the finished archive in the OS file manager.
       *
       * The host's own opener runs inside Electron main, so it does not depend
       * on this Node process being allowed to start a GUI program — the previous
       * implementation spawned `explorer.exe` here, reported success before
       * knowing, and produced literally nothing when the spawn was refused.
       * The route stays as a fallback for hosts that expose no session API.
       */
      async function revealArchive(target) {
        setError('')
        setRevealNote('')
        const host = await hostRevealPath(target)
        if (host.ok) {
          setRevealNote('已在资源管理器里选中这个文件')
          return
        }
        const hostReason = host.reason
        try {
          const result = await api('/reveal', { path: target })
          if (result?.opened) {
            setRevealNote('已让资源管理器打开这个文件')
            return
          }
          setError([result?.reason || '无法打开文件夹。', hostReason && `宿主：${hostReason}`].filter(Boolean).join(' '))
        } catch (revealError) {
          setError([revealError.message, hostReason && `宿主：${hostReason}`].filter(Boolean).join(' '))
        }
      }

      /** Last resort when the shell exposes no navigation: leave the prompt on the clipboard. */
      async function handoffByClipboard(prompt) {
        try {
          await navigator.clipboard.writeText(prompt)
        } catch {
          return { ok: false, message: '复制排查内容失败，请手动新建会话后粘贴。' }
        }
        return { ok: true, copied: true }
      }

      /**
       * Hand the failure to a DSH conversation instead of asking a model here.
       * A plugin-side model has no tools: it can only guess. The session has
       * read, grep, mvn and edit, so it gets the facts and does the work.
       */
      async function handToSession() {
        if (!id || handoff === 'loading') return
        setHandoff('loading')
        setError('')
        try {
          const data = await api('/batch/maven/handoff', { id })
          const outcome = onHandoff
            ? await onHandoff(data)
            : await handoffByClipboard(data.prompt)
          if (outcome && outcome.ok === false) throw new Error(outcome.message || '新开会话失败')
          onClose?.()
        } catch (handoffFailure) {
          setHandoff(handoffFailure.message || '准备排查内容失败')
        }
      }

      /** Ship the modules that compiled, without rebuilding the broken one. */
      async function repack() {
        if (!id) {
          setError('先跑一次构建再打包。')
          return
        }
        setRepacking(true)
        setError('')
        try {
          setBatch(await api('/batch/maven/repack', { id }))
        } catch (repackError) {
          setError(repackError.message)
        } finally {
          setRepacking(false)
        }
      }

      const statusText = status => status === 'done' ? '成功'
        : status === 'failed' ? '失败'
          : status === 'running' ? '构建中' : '等待'

      const headline = single
        ? (!batch ? `${rowName} · 构建后打包`
          : running ? (packing ? '打包中…' : `构建并打包中${activeRow ? ` · ${activeRow.note || '构建中…'}` : ''}`)
            : batch.status === 'cancelled' ? '构建已取消'
              : packed ? `已构建并打包 ${packed.files.length} 个产物`
                : '构建失败，没有出包')
        : (!batch ? `${rows.length} 个包按依赖顺序 install`
          : running ? (packing ? `打包中… ${finished}/${rows.length}`
            : `构建中 ${finished}/${rows.length}${activeRow ? ` · ${activeRow.name}` : ''}`)
            : batch.status === 'cancelled' ? '构建已取消'
              : `已完成 ${finished}/${rows.length}`)

      return h('div', {
        className: 'cc-overlay',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': single ? 'Maven install 并打包' : '批量 Maven install',
      },
      h('div', { className: 'cc-overlay-card cc-maven-card' },
        h('div', { className: 'cc-overlay-head' },
          h('div', null,
            h('strong', null, single ? 'Maven install + 打包' : '批量 Maven install'),
            h('p', null, single
              ? `${headline} · 产物打到 桌面\\更新包`
              : `${headline} · 结束后把 target 产物打成 .rar 更新包`)),
          h('div', { className: 'cc-maven-head-actions' },
            h('span', {
              className: 'cc-maven-status',
              'data-status': !batch ? 'idle' : batch.status === 'done' ? (packed ? 'success' : 'failed') : batch.status,
            }, !batch ? '未开始' : batch.status === 'running' ? (packing ? '打包中' : '构建中') : batch.status === 'done' ? (packed ? '已打包' : '已结束') : '已取消'),
            h('button', {
              type: 'button',
              className: 'cc-icon-btn',
              onClick: onClose,
              'aria-label': '关闭批量构建',
            }, h(Icon, { name: 'close', size: 17 })))),
        h('div', { className: 'cc-maven-body' },
          error ? h('div', { className: 'cc-banner cc-banner-error', style: { margin: 0 } },
            h(Icon, { name: 'alert', size: 16 }), h('span', null, error)) : null,
          batch?.error ? h('div', { className: 'cc-banner cc-banner-error', style: { margin: 0 } },
            h(Icon, { name: 'alert', size: 16 }), h('span', null, batch.error)) : null,
          failedOnly && diagState === 'loading' ? h('div', { className: 'cc-diagnose is-loading' },
            h('div', { className: 'cc-diagnose-head' },
              h(Icon, { name: 'clock', size: 15 }),
              h('strong', null, '正在分析失败原因…'),
              h('span', { className: 'cc-muted' }, '读日志、找缺失符号的定义')),
            h('div', { className: 'cc-diag-progress' }, h('i', null)),
            h('p', { className: 'cc-muted' },
              `在 ${failedRows.map(row => row.name).join('、') || '失败仓库'} 里逐个核对；`
              + '仓库大的话要十几秒。分析完这里会出现问题代码和能直接点的修复，先别关窗口。')) : null,
          failedOnly && diagState === 'error' ? h('div', { className: 'cc-diagnose' },
            h('div', { className: 'cc-diagnose-head' },
              h(Icon, { name: 'alert', size: 15 }),
              h('strong', null, '没能完成诊断'),
              h(Button, { size: 'sm', onClick: () => setDiagTick(tick => tick + 1) }, '重试')),
            h('p', null, diagError || '诊断请求失败。'),
            h('p', { className: 'cc-muted cc-diagnose-note' },
              '日志还在下面；也可以先用「重新构建」或「用现有产物打包」。')) : null,
          failedOnly && failedDiagnosis ? h('div', { className: 'cc-diagnose' },
            h('div', { className: 'cc-diagnose-head' },
              h(Icon, { name: 'alert', size: 15 }),
              h('strong', null, failedDiagnosis.title),
              diagnosis.rows.length > 1
                ? h('span', { className: 'cc-muted' }, `另 ${diagnosis.rows.length - 1} 个仓库也失败了`)
                : null),
            h('p', null, failedDiagnosis.detail),
            diagIssues.length > 0 ? h('div', { className: 'cc-diag-block' },
              h('div', { className: 'cc-diag-label' },
                `问题代码（${diagIssues.length} 处`
                + `${diagIssues.some(issue => issue.insideRepo !== false) ? '，点击打开' : '，文件不在本仓库'}）`),
              h('div', { className: 'cc-diag-list' },
                diagIssues.slice(0, 8).map(issue => {
                  // javac can point at a file that lives in another checkout; a
                  // link there used to fail with "文件路径必须是仓库内的相对路径".
                  const inRepo = issue.insideRepo !== false
                  const where = !inRepo && issue.module ? `${issue.module} · ${issue.path}` : issue.path
                  return h('button', {
                    type: 'button',
                    key: `${issue.path}:${issue.line}:${issue.column}`,
                    className: 'cc-diag-file' + (inRepo ? '' : ' is-outside'),
                    title: inRepo
                      ? `${issue.path}:${issue.line}:${issue.column}`
                      : `${issue.file}:${issue.line} — 这个文件不在当前仓库，先在定义它的仓库或模块里构建`,
                    disabled: !onOpenFile || !inRepo,
                    onClick: () => onOpenFile?.({
                      repo: diagRow.path,
                      path: issue.path,
                      name: String(issue.path).split('/').pop(),
                      line: issue.line,
                      query: issue.symbol || '',
                    }),
                  },
                  h('span', { className: 'cc-diag-file-msg' },
                    issue.message || (issue.symbol ? `找不到符号 ${issue.symbol}` : '编译错误')),
                  h('code', null, `${where}:${issue.line}:${issue.column}`),
                  issue.symbol ? h('span', { className: 'cc-diag-file-sym' }, issue.symbol) : null)
                }))) : null,
            diagUpstreams.length > 0 ? h('div', { className: 'cc-diag-block' },
              h('div', { className: 'cc-diag-label' }, '缺失的类在另一个仓库（点击查看定义）'),
              h('div', { className: 'cc-diag-list' },
                diagUpstreams.map(item => h('button', {
                  type: 'button',
                  key: item.repo,
                  className: 'cc-diag-file',
                  disabled: !onOpenFile,
                  onClick: () => onOpenFile?.({
                    repo: item.repo,
                    path: item.path,
                    name: String(item.path).split('/').pop(),
                    line: item.line,
                    query: item.symbol,
                  }),
                },
                h('span', { className: 'cc-diag-file-msg' }, `${item.symbol} 定义在 ${item.name}`),
                h('code', null, `${item.path}:${item.line}`))))) : null,
            h('div', { className: 'cc-diagnose-fixes' },
              failedDiagnosis.fixes.map(fix => h('button', {
                type: 'button',
                key: fix.id,
                className: 'cc-diagnose-fix' + (fix.recommended ? ' is-primary' : ''),
                disabled: Boolean(fixing) || restarting,
                title: fix.detail,
                onClick: () => { void applyFix(fix) },
              },
              h('b', null, fixing === fix.id ? '正在重跑…' : fix.label),
              h('small', null, fix.detail)))),
            h('p', { className: 'cc-muted cc-diagnose-note' },
              '修复会重跑一次构建，命令打在下面的日志第一行；不保证成功，但比手动改配置要快。'),
            h('div', { className: 'cc-diag-handoff' },
              h('div', { className: 'cc-diag-handoff-main' },
                h('span', { className: 'cc-diag-label' }, '让 DSH 自己排查'),
                h('small', { className: 'cc-muted' },
                  '把错误行、报错文件行和候选修复整理成一段话，在仓库所属的工作区里开新会话——'
                  + '那边能读代码、跑 mvn、直接改，不用在这里再输一遍。')),
              h(Button, {
                size: 'sm',
                icon: 'sparkle',
                onClick: () => { void handToSession() },
                disabled: handoff === 'loading',
              }, handoff === 'loading' ? '准备中…' : '在新会话里排查')),
            handoff && handoff !== 'loading'
              ? h('div', { className: 'cc-banner cc-banner-error', style: { margin: 0 } },
                h(Icon, { name: 'alert', size: 15 }), h('span', null, handoff))
              : null)
            :           failedOnly ? h('div', { className: 'cc-banner cc-banner-warn', style: { margin: 0 } },
            h(Icon, { name: 'alert', size: 16 }),
            h('span', null,
              failedRows.length > 0 ? `构建失败的仓库：${failedRows.map(row => row.name).join('、')}。` : '',
              '失败多半是编译错误：改完点「重新构建」。如果出错的模块不是这次要发的，'
                + '可以直接用其余模块刚编好的产物打包——出错模块自己的 jar 是上一次构建留下的。')) : null,
          batch ? h('div', { className: 'cc-task-track' },
            h('span', {
              className: 'cc-task-bar',
              style: { width: `${Math.round((finished / total) * 100)}%` },
            })) : null,
          !batch && planState === 'loading'
            ? h('div', { className: 'cc-maven-plan is-loading' },
              h(Icon, { name: 'clock', size: 14 }),
              h('span', null, '正在读 pom.xml，确认这几个包的继承和依赖关系…'))
            : null,
          !batch && plan && plan.steps.length > 1
            ? h('div', { className: 'cc-maven-plan' },
              h('div', { className: 'cc-maven-plan-head' },
                h(Icon, { name: 'git', size: 14 }),
                h('strong', null, plan.related > 0 ? 'Maven 包树 · 按依赖顺序构建' : 'Maven 包树 · 彼此独立'),
                h('span', { className: 'cc-muted' }, plan.related > 0
                  ? `${plan.related} 个包有继承或依赖关系，父包先 install`
                  : '没有继承或依赖关系，按勾选顺序构建')),
              h('div', { className: 'cc-maven-plan-list' },
                plan.steps.map(step => h('div', {
                  key: step.path,
                  className: 'cc-maven-plan-row',
                  style: { paddingLeft: `${8 + step.depth * 16}px` },
                },
                h('span', { className: 'cc-maven-step' }, `#${step.order}`),
                h('span', { className: 'cc-maven-plan-name', title: step.artifactId ? `${step.groupId}:${step.artifactId}:${step.version}` : step.path },
                  step.name),
                step.modules > 0
                  ? h('span', { className: 'cc-maven-plan-mods' }, `${step.modules} 个模块`)
                  : null,
                step.relations.length > 0
                  ? h('span', {
                    className: 'cc-maven-plan-rel',
                    title: step.relations.map(item => item.label).join(' · '),
                  }, step.relations.map(item => item.label).join(' · '))
                  : h('span', { className: 'cc-maven-plan-rel is-plain' }, '独立包')))),
              plan.warnings?.length
                ? h('div', { className: 'cc-banner cc-banner-warn', style: { margin: '7px 0 0' } },
                  h(Icon, { name: 'alert', size: 14 }), h('span', null, plan.warnings.join(' ')))
                : null,
              h('p', { className: 'cc-maven-plan-note' },
                '选中的包默认都按「不是最新」处理：按上面的顺序逐个 clean install，'
                + '让依赖方拿到这次刚打的 jar，最后再把要发的产物打成更新包。'))
            : null,
          h('div', { className: 'cc-pick-list' },
            rows.map(row => {
              const step = !batch ? stepOf.get(row.path) : null
              return h('div', { key: row.path, className: 'cc-pick-row' },
                h('div', { className: 'cc-pick-name' },
                  h('b', null,
                    step ? h('span', { className: 'cc-maven-step' }, `#${step.order}`) : null,
                    row.name),
                  h('small', { title: row.path }, [
                    row.fix ? `修复：${row.fix.label} · ` : '',
                    step?.relations?.length ? `依赖 ${step.relations.length} 个包 · ` : '',
                    row.pullNote ? `${row.pullNote} · ` : '',
                    row.pack === false ? '依赖模块（不打包） · ' : '',
                    row.note,
                  ].join(''))),
                h('span', {
                  className: 'cc-maven-status',
                  'data-status': row.status === 'done' ? 'success' : row.status,
                }, statusText(row.status)))
            })),
          h('div', { className: 'cc-pack-options' },
            h('label', null,
              h('span', null, '输出目录'),
              h('input', {
                value: packDir,
                onChange: event => setPackDir(event.target.value),
                placeholder: '留空 = 桌面\\更新包',
                disabled: running || Boolean(batch),
              })),
            h('label', null,
              h('span', null, '文件名'),
              h('input', {
                value: packName,
                onChange: event => setPackName(event.target.value),
                placeholder: '留空 = 更新包-年月日-时分',
                disabled: running || Boolean(batch),
              }))),
          packed ? h('div', { className: 'cc-pack-result' },
            h('div', null,
              h('b', null, `已打包 ${packed.files.length} 个产物`),
              packed.empty?.length
                ? h('small', null, ` · ${packed.empty.length} 个仓库没有产物，已跳过`)
                : null,
              batch?.forcedPack
                ? h('small', null, ' · 用的是现有产物，失败模块可能是旧包')
                : null,
              failedRows.length > 0
                ? h('small', { className: 'cc-pack-failednote' }, ` · 失败未打包：${failedNames}`)
                : null),
            h('code', { title: packed.archive }, packed.archive),
            h(Button, {
              size: 'sm',
              icon: 'folder',
              onClick: () => { void revealArchive(packed.archive) },
            }, '打开文件夹')) : null,
          packed && revealNote
            ? h('small', { className: 'cc-muted cc-pack-note' }, revealNote)
            : null,
          lastLog
            ? h(React.Fragment, null,
              h('div', { className: 'cc-log-head' },
                h('label', { className: 'cc-log-filter' },
                  h('input', {
                    type: 'checkbox',
                    checked: onlyErrors,
                    onChange: event => setOnlyErrors(event.target.checked),
                  }),
                  h('span', null, `只看错误（${logErrorLines.length} 行）`)),
                logRow
                  ? h('span', {
                    className: 'cc-log-row' + (logRow.status === 'failed' ? ' is-failed' : ''),
                    title: logRow.path,
                  }, `${logRow.status === 'failed' ? '失败仓库' : '当前日志'}：${logRow.name}`)
                  : null),
              h('pre', { className: 'cc-maven-log', ref: logRef },
                shownLog || (onlyErrors ? '这段日志里没有 [ERROR] 行。' : '等待 Maven 输出…')))
            : null),
        h('div', { className: 'cc-maven-footer' },
          h('span', { className: 'cc-muted' },
            running
              ? '关闭窗口不会终止构建，底部任务条可以随时回到这里。'
              : failedOnly
                ? (failedRows.length > 0
                  ? `${failedRows.length} 个仓库构建失败。`
                  : '构建没有成功，也没有出包。')
                : single
                  ? '构建成功后自动打包；构建失败就没有更新包。'
                  : '失败的仓库不会进更新包，成功的照常打包。'),
          h('div', { className: 'cc-inline-actions' },
            h(Button, { onClick: onClose }, running ? '收起到后台' : '关闭'),
            running ? h(Button, {
              tone: 'danger',
              onClick: cancel,
              disabled: cancelling,
            }, cancelling ? '取消中…' : '取消构建') : null,
            !batch ? h(Button, {
              tone: 'primary',
              icon: 'package',
              onClick: start,
              disabled: starting || running,
            }, starting ? '启动中…' : '开始 install + 打包') : null,
            failedOnly ? h(Button, {
              icon: 'refresh',
              onClick: retryFailed,
              disabled: restarting || repacking,
              title: '只重跑构建失败的仓库',
            }, restarting ? '启动中…' : '重新构建') : null,
            failedOnly ? h(Button, {
              tone: 'primary',
              icon: 'package',
              onClick: repack,
              disabled: restarting || repacking,
              title: '不重新构建，直接打包 target 里现有的产物',
            }, repacking ? '打包中…' : '用现有产物打包') : null,
            finishedAll && packed ? h(Button, {
              tone: 'primary',
              icon: 'check',
              onClick: onClose,
            }, '完成') : null))))
    }

    function TaskBar({ tasks, dismissed, onOpenBatch, onOpenMaven, onDismiss }) {
      const batch = tasks?.batch || null
      const maven = tasks?.maven || []
      // A finished batch must not hide a repo that is still installing alone.
      const showBatch = Boolean(batch && batch.id !== dismissed
        && (batch.status === 'running' || maven.length === 0))
      if (!showBatch && maven.length === 0) return null

      const batchRunning = Boolean(showBatch) && batch.status === 'running'
      const running = batchRunning || maven.length > 0
      const done = showBatch ? batch.rows.filter(row => row.status === 'done' || row.status === 'failed').length : 0
      const total = showBatch ? batch.rows.length : 0
      const percent = total ? Math.round((done / total) * 100) : 0
      const tone = running ? 'running'
        : batch?.status === 'cancelled' ? 'warn'
          : batch?.packed ? 'ok' : 'warn'

      const label = showBatch
        ? (batchRunning
          ? `Maven 更新包 · ${batch.note || `构建中 ${done}/${total}`}`
          : batch.status === 'cancelled' ? 'Maven 更新包 · 已取消'
            : batch.packed ? `Maven 更新包 · 已打包 ${batch.packed.files.length} 个产物`
              : 'Maven 更新包 · 已结束')
        : `${shortPath(maven[0].repo)} · Maven install${maven.length > 1 ? ` 等 ${maven.length} 个` : ''}`

      const sub = showBatch
        ? (batchRunning
          ? `${done}/${total}${batch.current ? ` · ${batch.current}` : ''}`
          : (batch.packed?.archive || batch.error || ''))
        : '构建中…'

      return h('div', { className: 'cc-taskbar' },
        h('div', { className: 'cc-taskbar-card', 'data-tone': tone },
          h('span', { className: 'cc-taskbar-dot', 'aria-hidden': 'true' }),
          h('div', { className: 'cc-taskbar-copy' },
            h('b', null, label),
            sub ? h('small', { title: sub }, sub) : null),
          showBatch && batchRunning
            ? h('div', { className: 'cc-taskbar-track' },
              h('span', { className: 'cc-taskbar-fill', style: { width: `${percent}%` } }))
            : null,
          h('div', { className: 'cc-taskbar-actions' },
            h(Button, {
              size: 'sm',
              icon: 'folder',
              onClick: () => {
                if (showBatch) onOpenBatch(batch)
                else onOpenMaven(maven[0].repo)
              },
            }, '查看'),
            !running
              ? h('button', {
                type: 'button',
                className: 'cc-icon-btn',
                'aria-label': '移除任务条',
                onClick: () => onDismiss(showBatch ? batch.id : ''),
              }, h(Icon, { name: 'close', size: 13 }))
              : null)))
    }

    function BatchPanel({
      repos, selection, message, setMessage, busy,
      onOpenRepo, onToggleRepo, onToggleAll, onToggleFile, onResolveConflict,
      onDiff, onIgnore, onCommit, onCommitPush, onPush, onClear,
      onBatchPick, onBatchMaven, onBatchBranch, onBatchSync,
      onAiMessage, aiError, onOpenInPageSim,
    }) {
      const selectedCount = repos.reduce((sum, repo) => sum + (selection[repo.path]?.size || 0), 0)
      const conflictCount = repos.reduce((sum, repo) => sum + (repo.counts?.conflicted || 0), 0)
      const pushable = repos.some(repo => (
        repo.kind === 'git'
        && ((repo.ahead || 0) > 0 || (!repo.upstream && repo.hasCommits))
      ))
      const blocked = conflictCount > 0 || selectedCount === 0 || !message.trim() || Boolean(busy)

      return h('div', { className: 'cc-batch-view' },
        h('div', { className: 'cc-batch-head' },
          h('div', null,
            h('span', { className: 'cc-search-kicker' }, '多仓库批量提交'),
            h('h2', null, `${repos.length} 个仓库一起提交`),
            h('p', { className: 'cc-muted' },
              `已选择 ${selectedCount} 个文件${conflictCount ? ` · ${conflictCount} 处冲突待解决` : ''} · 所有仓库使用同一条提交说明`)),
          h('div', { className: 'cc-inline-actions' },
            h(Button, {
              size: 'sm',
              icon: 'sparkle',
              onClick: onBatchPick,
              disabled: Boolean(busy),
              title: '把这些仓库的未优选提交一起 cherry-pick 到各自当前分支',
            }, '批量优选'),
            h(Button, {
              size: 'sm',
              icon: 'package',
              onClick: onBatchMaven,
              disabled: Boolean(busy),
              title: '依次 install，构建结束后打成一个 .rar 更新包',
            }, 'Maven 更新包'),
            h(Button, {
              size: 'sm',
              icon: 'branch',
              onClick: onBatchBranch,
              disabled: Boolean(busy),
              title: '把选中的仓库统一切到同名分支，缺少的从各自当前分支新建',
            }, '批量分支'),
            h(Button, {
              size: 'sm',
              icon: 'cloud',
              onClick: onBatchSync,
              disabled: Boolean(busy),
              title: '每个仓库 fetch 一次，把所有落后的本地分支快进到上游',
            }, '批量同步'),
            h(Button, { size: 'sm', onClick: onClear }, '清除多选'))),
        conflictCount > 0 ? h('div', { className: 'cc-banner cc-banner-warn' },
          h(Icon, { name: 'alert', size: 16 }),
          h('span', null, '选中的仓库里有冲突，批量提交已暂停。可以逐个打开仓库解决。')) : null,
        h('div', { className: 'cc-batch-list' },
          repos.map(repo => h(BatchRepo, {
            key: repo.path,
            repo,
            selected: selection[repo.path] || new Set(),
            busy,
            onOpen: () => onOpenRepo(repo.path),
            onRemove: () => onToggleRepo(repo.path),
            onToggleAll: () => onToggleAll(repo.path),
            onToggleFile: file => onToggleFile(repo.path, file.path),
            onResolve: () => onResolveConflict(repo.path),
            onDiff: file => onDiff(file, repo.path),
            onIgnore: file => onIgnore(file, repo.path),
            onOpenInPageSim: file => onOpenInPageSim?.(joinRepoPath(repo.path, file.path)),
          }))),
        h('div', { className: 'cc-batch-commit' },
          h('textarea', {
            className: 'cc-message',
            value: message,
            onChange: event => setMessage(event.target.value),
            placeholder: '批量提交说明（必填），例如：修复多个模块的订单金额边界',
            rows: 3,
            'aria-label': '批量提交说明',
          }),
          h('div', { className: 'cc-commit-assist' },
            h(Button, {
              size: 'sm',
              icon: 'sparkle',
              onClick: onAiMessage,
              disabled: Boolean(busy) || selectedCount === 0,
              title: '让当前 DSH 模型读取这些仓库已勾选文件的改动，写一条统一的提交说明（手动触发，不会自动提交）',
            }, busy === 'batch-ai' ? 'AI 正在读改动…' : 'AI 写提交说明'),
            aiError ? h('span', { className: 'cc-commit-assist-error' }, aiError) : null),
          h('div', { className: 'cc-commit-actions' },
            h('span', { className: 'cc-muted' }, `共 ${repos.length} 个仓库，已选 ${selectedCount} 个文件`),
            h('div', { className: 'cc-action-buttons' },
              h(Button, {
                icon: 'push',
                onClick: onPush,
                disabled: !pushable || Boolean(busy) || conflictCount > 0,
                title: pushable ? '推送这些仓库' : '没有待推送的提交',
              }, busy === 'batch-push' ? '推送中…' : '推送'),
              h(Button, {
                icon: 'commit',
                onClick: onCommit,
                disabled: blocked,
              }, busy === 'batch-commit' ? '批量提交中…' : '批量提交'),
              h(Button, {
                tone: 'primary',
                icon: 'commit',
                onClick: onCommitPush,
                disabled: blocked,
              }, busy === 'batch-commit-push' ? '提交并推送中…' : '批量提交并推送')))))
    }

    function BatchRepo({
      repo, selected, busy, onOpen, onRemove, onToggleAll, onToggleFile,
      onResolve, onDiff, onIgnore, onOpenInPageSim,
    }) {
      const [fileMenu, setFileMenu] = useState(null)
      useEffect(() => {
        if (!fileMenu) return undefined
        const close = () => setFileMenu(null)
        const onKey = event => { if (event.key === 'Escape') close() }
        window.addEventListener('pointerdown', close)
        window.addEventListener('keydown', onKey)
        return () => {
          window.removeEventListener('pointerdown', close)
          window.removeEventListener('keydown', onKey)
        }
      }, [fileMenu])
      const files = repo.files || []
      const committable = files.filter(file => !file.conflicted)
      const allSelected = committable.length > 0 && committable.every(file => selected.has(file.path))
      const visibleFiles = files.slice(0, 150)
      return h('section', { className: 'cc-batch-repo' },
        h('div', { className: 'cc-batch-repo-head' },
          h('div', { className: 'cc-batch-repo-title' },
            h('h3', null, repo.name),
            h('p', { title: repo.path }, repo.path)),
          h('div', { className: 'cc-batch-repo-badges' },
            h(Chip, { tone: repo.kind === 'git' ? 'info' : 'warn' }, repo.kind === 'git' ? 'Git' : 'SVN'),
            repo.branch ? h(Chip, null, repo.branch) : null,
            h(Chip, { tone: (repo.counts?.changed || 0) > 0 ? 'warn' : 'neutral' }, `${repo.counts?.changed || 0} 个文件`),
            (repo.counts?.conflicted || 0) > 0 ? h(Chip, { tone: 'warn' }, `${repo.counts.conflicted} 处冲突`) : null,
            repo.kind === 'git' && (repo.ahead || 0) > 0 ? h(Chip, { tone: 'info' }, `↑${repo.ahead}`) : null),
          h('div', { className: 'cc-inline-actions' },
            h(Button, { size: 'sm', onClick: onOpen }, '打开'),
            h(Button, { size: 'sm', onClick: onRemove }, '移出'),
            committable.length > 0 ? h(Button, { size: 'sm', onClick: onToggleAll }, allSelected ? '取消全选' : '全选') : null)),
        !repo.ok ? h('div', { className: 'cc-banner cc-banner-error', style: { margin: '0 12px 8px' } },
          h(Icon, { name: 'alert', size: 15 }), h('span', null, repo.error || '无法读取仓库。')) : null,
        (repo.counts?.conflicted || 0) > 0 ? h('div', { className: 'cc-batch-conflict' },
          h(Icon, { name: 'alert', size: 15 }),
          h('span', null, '这个仓库还有冲突，解决后才能批量提交。'),
          h(Button, { size: 'sm', onClick: onResolve }, '去解决')) : null,
        files.length === 0
          ? h('div', { className: 'cc-batch-empty' }, repo.clean ? '没有未提交的修改。' : '没有可提交的文件。')
          : h('div', { className: 'cc-batch-files' },
            visibleFiles.map(file => h('div', {
              key: file.path,
              className: 'cc-batch-file' + (selected.has(file.path) ? ' is-selected' : '') + (file.conflicted ? ' is-conflict' : ''),
              onContextMenu: event => {
                event.preventDefault()
                event.stopPropagation()
                setFileMenu({ file, x: event.clientX, y: event.clientY })
              },
            },
            file.conflicted
              ? h('span', { className: 'cc-check cc-check-lock' }, h(Icon, { name: 'alert', size: 13 }))
              : h('input', {
                type: 'checkbox',
                className: 'cc-check',
                checked: selected.has(file.path),
                onChange: () => onToggleFile(file),
                'aria-label': `选择 ${file.path}`,
              }),
            h(StatusBadge, { file }),
            h('button', {
              type: 'button',
              className: 'cc-file-name',
              title: file.path,
              onClick: () => (file.conflicted ? onResolve() : onDiff(file)),
            },
            h('span', { className: 'cc-file-base' }, shortPath(file.path)),
            h('span', { className: 'cc-file-dir' }, dirOf(file.path))),
            h('span', { className: 'cc-file-flags' },
              file.conflicted ? h('span', { className: 'cc-flag cc-flag-danger' }, '冲突')
                : file.untracked ? h('span', { className: 'cc-flag cc-flag-info' }, '未跟踪')
                  : file.staged ? h('span', { className: 'cc-flag cc-flag-ok' }, '已暂存') : null),
            !file.conflicted ? h('button', {
              type: 'button',
              className: 'cc-icon-btn',
              title: '忽略此文件',
              'aria-label': `忽略 ${file.path}`,
              onClick: () => onIgnore(file),
            }, h(Icon, { name: 'eyeOff', size: 14 })) : null))),
        files.length > visibleFiles.length
          ? h('div', { className: 'cc-batch-more' }, `只显示前 ${visibleFiles.length} 个文件；打开仓库可查看全部。`)
          : null,
        fileMenu ? h('div', {
          className: 'cc-context-menu',
          role: 'menu',
          'aria-label': `${shortPath(fileMenu.file.path)} 的文件操作`,
          style: {
            left: Math.max(8, Math.min(fileMenu.x, window.innerWidth - 240)),
            top: Math.max(8, Math.min(fileMenu.y, window.innerHeight - 220)),
          },
          onClick: event => event.stopPropagation(),
          onPointerDown: event => event.stopPropagation(),
          onContextMenu: event => { event.preventDefault(); event.stopPropagation() },
        },
        h('span', { className: 'cc-context-title' }, shortPath(fileMenu.file.path)),
        isSimulatableHtml(fileMenu.file.path) && fileMenu.file.status !== 'D' ? h('button', {
          type: 'button',
          className: 'cc-context-item',
          role: 'menuitem',
          disabled: fileMenu.file.conflicted,
          title: '切到「页面模拟」并直接用当前文件启动预览（保留已有模拟规则）',
          onClick: () => {
            const target = fileMenu
            setFileMenu(null)
            onOpenInPageSim?.(target.file)
          },
        }, '页面模拟查看') : null,
        h('button', {
          type: 'button',
          className: 'cc-context-item',
          role: 'menuitem',
          onClick: () => { setFileMenu(null); onDiff(fileMenu.file) },
        }, '查看差异'),
        h('span', { className: 'cc-context-sep' }),
        h('button', {
          type: 'button',
          className: 'cc-context-item',
          role: 'menuitem',
          disabled: fileMenu.file.conflicted,
          onClick: () => { const target = fileMenu; setFileMenu(null); onIgnore(target.file) },
        }, '忽略此文件…')) : null)
    }

    function BatchReport({ report, onClose }) {
      return h('div', { className: 'cc-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': '批量操作结果' },
        h('div', { className: 'cc-overlay-card cc-batch-report' },
          h('div', { className: 'cc-overlay-head' },
            h('div', null,
              h('strong', null, report.onlyPush ? '批量推送结果' : '批量提交结果'),
              h('p', null, report.push ? '已包含推送' : '只提交，未推送')),
            h('button', { type: 'button', className: 'cc-icon-btn', onClick: onClose, 'aria-label': '关闭批量结果' },
              h(Icon, { name: 'close', size: 17 }))),
          h('div', { className: 'cc-batch-report-list' },
            report.results.map(entry => h('div', {
              key: entry.repo.path,
              className: 'cc-batch-report-row',
            },
            h('span', { className: 'cc-batch-report-name' }, entry.repo.name),
            h('span', { className: entry.ok ? 'cc-batch-ok' : 'cc-batch-fail' },
              entry.ok ? '成功' : `失败：${entry.error}`),
            entry.pushError ? h('span', { className: 'cc-batch-fail' }, `推送失败：${entry.pushError}`) : null,
            entry.push?.bootstrapped
              ? h('span', { className: 'cc-muted' }, `（远程原为空项目，先建了默认分支 ${entry.push.bootstrapped}）`)
              : null,
            entry.push?.unsupported ? h('span', { className: 'cc-muted' }, entry.push.message) : null))),
          h('div', { className: 'cc-batch-report-footer' },
            h(Button, { tone: 'primary', onClick: onClose }, '知道了'))))
    }

    function SearchHints() {
      return h('div', { className: 'cc-search-hints' },
        h('div', { className: 'cc-hint-card' },
          h('span', { className: 'cc-hint-icon' }, h(Icon, { name: 'file', size: 18 })),
          h('strong', null, '文件名、通配符、接口路径'),
          h('p', null, 'service、src/api、README；Control*Action 按通配符匹配；'
            + '/yichang/basicinfo_index/getbannernotice 找不到同名文件时改按接口路径找 Controller。')),
        h('div', { className: 'cc-hint-card' },
          h('span', { className: 'cc-hint-icon' }, h(Icon, { name: 'search', size: 18 })),
          h('strong', null, '再按内容找'),
          h('p', null, '切到“内容”，搜索所有仓库里未被忽略的代码和文本。')),
        h('div', { className: 'cc-hint-card' },
          h('span', { className: 'cc-hint-icon' }, h(Icon, { name: 'eyeOff', size: 18 })),
          h('strong', null, '忽略垃圾文件'),
          h('p', null, '在变更列表点“忽略”，写入 .gitignore 或 svn:ignore。')))
    }

    function SearchPane({ workspace, repos, scanning, upDepth = 0, onUpDepth, scanRoot = '', upDepthApplied = 0 }) {
      const [mode, setMode] = useRemembered('search.mode', 'name')
      const [query, setQuery] = useRemembered('search.query', '')
      const [repoFilter, setRepoFilter] = useRemembered('search.repoFilter', '')
      const [data, setData] = useRemembered('search.data', null)
      const [loading, setLoading] = useState(false)
      const [error, setError] = useState('')
      const viewerHistory = useViewerHistory('search')
      // Right-clicking a hit is how people ask for "把我在资源管理器里带到这个文件".
      const [menu, setMenu] = useState(null)
      const [note, setNote] = useState(null)
      const inputRef = useRef(null)

      useEffect(() => {
        inputRef.current?.focus()
        // Only a real workspace switch clears the search; remounting after
        // switching plugins keeps the query, mode and last results.
        if (searchRuntime.workspace === workspace) return
        searchRuntime.workspace = workspace
        setQuery('')
        setRepoFilter('')
        setData(null)
        setError('')
        viewerHistory.close()
        setMenu(null)
        setNote(null)
      }, [workspace])

      useEffect(() => {
        if (!menu) return undefined
        const dismiss = () => setMenu(null)
        window.addEventListener('pointerdown', dismiss)
        window.addEventListener('blur', dismiss)
        return () => {
          window.removeEventListener('pointerdown', dismiss)
          window.removeEventListener('blur', dismiss)
        }
      }, [menu])

      useEffect(() => {
        if (!note) return undefined
        const timer = setTimeout(() => setNote(null), 4000)
        return () => clearTimeout(timer)
      }, [note])

      useEffect(() => {
        if (repoFilter && !repos.some(repo => repo.path === repoFilter)) {
          setRepoFilter('')
        }
      }, [repos, repoFilter])

      useEffect(() => {
        const text = query.trim()
        const queryKey = `${workspace}|${mode}|${text}|${repoFilter}`
        if (!text) {
          searchRuntime.queryKey = queryKey
          setData(null)
          setLoading(false)
          setError('')
          return undefined
        }
        if (mode === 'content' && text.length < 2) {
          searchRuntime.queryKey = queryKey
          setData(null)
          setLoading(false)
          setError('内容搜索请至少输入 2 个字符。')
          return undefined
        }
        // Coming back from another plugin with the same query keeps the hits
        // already on screen instead of flashing the spinner and searching again.
        if (searchRuntime.queryKey === queryKey && rememberedState.get('search.data')) return undefined
        searchRuntime.queryKey = queryKey
        const controller = new AbortController()
        const timer = setTimeout(async () => {
          setLoading(true)
          setError('')
          try {
            const result = await api('/search', {
              workspace,
              query: text,
              mode,
              repo: repoFilter || undefined,
            }, controller.signal)
            setData(result)
          } catch (searchError) {
            if (searchError.name !== 'AbortError') {
              setError(searchError.message)
              setData(null)
            }
          } finally {
            if (!controller.signal.aborted) setLoading(false)
          }
        }, 260)
        return () => {
          clearTimeout(timer)
          controller.abort()
        }
      }, [query, mode, repoFilter, workspace])

      // Endpoint hits carry the request path, which the snippet usually does not
      // contain literally (the segments are split across class and method
      // annotations), so mark the last segment instead of the whole query.
      const markQuery = data?.fallback === 'endpoint'
        ? (String(data.query || '').split('/').filter(Boolean).pop() || data.query)
        : data?.query || query.trim()

      function openResult(item) {
        viewerHistory.open({
          repo: item.repo,
          path: item.path,
          name: item.name,
          line: item.line || 1,
          query: markQuery,
        })
      }

      /**
       * Show a hit in the OS file manager.
       *
       * Same two lanes as the archive reveal: the host's own opener runs in
       * Electron main, so it works even when this process may not start a GUI
       * program; `/reveal` is the fallback. The failing reason is surfaced
       * instead of swallowed — a silent button is worse than an error.
       */
      async function revealResult(item) {
        setNote(null)
        const target = joinRepoPath(item.repo, item.path)
        const result = await revealInFileManager(target, item.name)
        if (result.ok) {
          setNote({ tone: 'ok', text: result.message })
          return
        }
        // The hit may point at a file that is gone (stale index, deleted in the
        // working copy). Opening the folder still gets the user there.
        if (item.dir) {
          const folder = await api('/reveal', { path: joinRepoPath(item.repo, item.dir) })
          if (folder?.opened) {
            setNote({ tone: 'ok', text: `文件不在了，已打开所在目录 ${item.dir}` })
            return
          }
        }
        setNote({ tone: 'error', text: result.message })
      }

      async function copyResultPath(item) {
        try {
          await navigator.clipboard.writeText(joinRepoPath(item.repo, item.path))
          setNote({ tone: 'ok', text: '已复制完整路径' })
        } catch {
          setNote({ tone: 'error', text: '复制失败，请检查剪贴板权限。' })
        }
      }

      return h('div', { className: 'cc-search-page' },
        h('div', { className: 'cc-search-hero' },
          h('span', { className: 'cc-search-kicker' }, '工作区文件搜索'),
          h('h2', null, '搜索文件'),
          h('p', { className: 'cc-search-intro' },
            !workspace
              ? '选择一个工作区后开始查找'
              : upDepth > 0
                ? `从 ${shortPath(scanRoot || workspace)} 往下查（工作区上移 ${upDepth} 层）`
                : `在 ${shortPath(workspace)} 的所有 Git / SVN 仓库中查找`),
          h('div', { className: 'cc-search-box' },
            h(Icon, { name: 'search', size: 18, className: 'cc-search-box-icon' }),
            h('input', {
              ref: inputRef,
              value: query,
              onChange: event => setQuery(event.target.value),
              placeholder: mode === 'name' ? '文件名、通配符（Control*Action）或接口路径（/a/b/c）…' : '输入要搜索的代码内容…',
              'aria-label': mode === 'name' ? '按文件名搜索' : '按内容搜索',
              spellCheck: false,
            }),
            query ? h('button', {
              type: 'button',
              className: 'cc-search-clear',
              onClick: () => { setQuery(''); inputRef.current?.focus() },
              'aria-label': '清空搜索',
            }, h(Icon, { name: 'close', size: 14 })) : null,
            h('div', { className: 'cc-search-modes', role: 'tablist', 'aria-label': '搜索方式' },
              h('button', {
                type: 'button',
                role: 'tab',
                'aria-selected': mode === 'name',
                className: 'cc-search-mode' + (mode === 'name' ? ' is-active' : ''),
                onClick: () => setMode('name'),
              }, h(Icon, { name: 'file', size: 13 }), '文件名'),
              h('button', {
                type: 'button',
                role: 'tab',
                'aria-selected': mode === 'content',
                className: 'cc-search-mode' + (mode === 'content' ? ' is-active' : ''),
                onClick: () => setMode('content'),
              }, h(Icon, { name: 'search', size: 13 }), '内容'))),
          h('div', { className: 'cc-search-options' },
            h(SearchableSelect, {
              className: 'cc-scope-select',
              value: repoFilter,
              options: [
                { value: '', label: `全部仓库（${repos.length}）`, hint: '在全部仓库中搜索' },
                ...repos.map(item => ({
                  value: item.path,
                  label: item.name,
                  hint: item.path,
                  badge: item.kind === 'git' ? 'GIT' : 'SVN',
                })),
              ],
              onChange: setRepoFilter,
              icon: 'folder',
              ariaLabel: '搜索范围',
              searchPlaceholder: '搜索仓库…',
              emptyText: '没有匹配的仓库',
            }),
            h(SearchableSelect, {
              className: 'cc-updepth-select',
              value: String(upDepth),
              options: UP_DEPTH_OPTIONS,
              onChange: value => onUpDepth?.(Number(value)),
              icon: 'folder',
              ariaLabel: '扫描起始层级',
              searchPlaceholder: '层数…',
              emptyText: '没有可选层数',
            }),
            h('span', { className: 'cc-muted' },
              scanning
                ? '正在扫描仓库…'
                : upDepthApplied > 0
                  ? `${repos.length} 个仓库 · 扫描起点已上移 ${upDepthApplied} 层`
                  : `${repos.length} 个仓库可搜索`))),
        h('div', { className: 'cc-search-body' },
          !workspace ? h(Empty, { icon: 'folder', title: '还没有选择工作区' })
            : loading ? h('div', { className: 'cc-center cc-search-loading' }, h(Spinner, { label: '正在搜索…' }))
              : error ? h('div', { className: 'cc-banner cc-banner-error' }, h(Icon, { name: 'alert', size: 16 }), h('span', null, error))
                : !query.trim() ? h(SearchHints)
                  : data ? h('div', { className: 'cc-search-results-wrap' },
                    h('div', { className: 'cc-search-meta' },
                      h('strong', null, data.totalMatches === 0
                        ? '没有找到结果'
                        : data.fallback === 'endpoint'
                          ? `按接口路径找到 ${formatCount(data.totalMatches)} 处`
                          : `找到 ${formatCount(data.totalMatches)} 个${mode === 'name' ? '文件' : '匹配'}`),
                      data.fallback === 'endpoint'
                        ? h('span', { className: 'cc-muted' }, '没有同名文件，改按接口路径匹配')
                        : null,
                      h('span', { className: 'cc-muted' }, `${data.searchedRepos} 个仓库 · ${data.elapsedMs} ms`),
                      data.totalMatches > 0
                        ? h('span', { className: 'cc-muted cc-search-tip' }, '右键结果可在资源管理器里打开')
                        : null,
                      data.truncated ? h('span', { className: 'cc-search-truncated' }, '仅显示前 200 条，请缩小关键词') : null),
                    note
                      ? h('div', {
                        className: 'cc-search-note' + (note.tone === 'error' ? ' is-error' : ''),
                        role: 'status',
                      }, h(Icon, { name: note.tone === 'error' ? 'alert' : 'check', size: 14 }), h('span', null, note.text))
                      : null,
                    data.results.length === 0
                      ? h(Empty, { icon: 'search', title: '没有匹配结果', children: '换一个文件名片段或内容关键词试试。' })
                      : h('div', { className: 'cc-search-results' },
                        data.results.map(item => h('button', {
                          type: 'button',
                          key: `${item.repo}:${item.path}:${item.line || 0}`,
                          className: 'cc-search-result',
                          title: `${joinRepoPath(item.repo, item.path)}（右键可打开所在文件夹）`,
                          onClick: () => openResult(item),
                          onContextMenu: event => {
                            event.preventDefault()
                            event.stopPropagation()
                            setMenu({
                              item,
                              x: event.clientX,
                              y: event.clientY,
                            })
                          },
                        },
                        h('span', { className: 'cc-result-icon' }, h(Icon, { name: 'file', size: 16 })),
                        h('span', { className: 'cc-result-main' },
                          h('span', { className: 'cc-result-title' },
                            h('strong', null, MarkText({ text: item.name, query: markQuery })),
                            item.line ? h('span', { className: 'cc-result-line' }, `第 ${item.line} 行`) : null),
                          item.text ? h('span', { className: 'cc-result-snippet' }, MarkText({ text: item.text, query: markQuery })) : null,
                          h('span', { className: 'cc-result-path' }, item.path)),
                        h('span', { className: 'cc-result-repo' }, item.repoName))))) : null),
        menu ? h('div', {
          className: 'cc-context-menu',
          role: 'menu',
          'aria-label': `${menu.item.name} 的结果操作`,
          style: {
            left: Math.max(8, Math.min(menu.x, window.innerWidth - 250)),
            top: Math.max(8, Math.min(menu.y, window.innerHeight - 190)),
          },
          onClick: event => event.stopPropagation(),
          onPointerDown: event => event.stopPropagation(),
          onContextMenu: event => { event.preventDefault(); event.stopPropagation() },
        },
        h('span', { className: 'cc-context-title' }, menu.item.name),
        h('button', {
          type: 'button',
          className: 'cc-context-item',
          role: 'menuitem',
          onClick: () => { setMenu(null); void revealResult(menu.item) },
        }, '在资源管理器中显示'),
        h('button', {
          type: 'button',
          className: 'cc-context-item',
          role: 'menuitem',
          onClick: () => { setMenu(null); void copyResultPath(menu.item) },
        }, '复制完整路径'),
        h('span', { className: 'cc-context-sep' }),
        h('button', {
          type: 'button',
          className: 'cc-context-item',
          role: 'menuitem',
          onClick: () => { setMenu(null); openResult(menu.item) },
        }, '在此预览'),
        h('span', { className: 'cc-context-hint cc-context-path' }, joinRepoPath(menu.item.repo, menu.item.path))) : null,
        viewerHistory.state ? h(FileViewer, {
          state: viewerHistory.state,
          onClose: viewerHistory.close,
          onBack: viewerHistory.back,
          canBack: viewerHistory.canBack,
          onJump: target => viewerHistory.jump({
            repo: target.repo,
            path: target.path,
            name: target.name,
            line: target.line || 1,
            query: target.word || '',
            ...(target.jar ? {
              jar: target.jar,
              jarEntry: target.jarEntry,
              jarName: target.repoName || '',
              virtualPath: target.path,
              matchWord: target.word || '',
            } : {}),
          }),
        }) : null)
    }

    function FileViewer({ state, onClose, onJump, onSaved, onBack, canBack }) {
      const jarMode = Boolean(state.jar)
      const viewerKey = jarMode
        ? `${state.jar}!${state.jarEntry}`
        : `${state.repo}|${state.path}`
      const scrollKey = `${viewerKey}|${state.line || 1}|${state.query || ''}`
      const [data, setData] = useState(null)
      const [loading, setLoading] = useState(true)
      const [error, setError] = useState('')
      const [copied, setCopied] = useState(false)
      const [lookup, setLookup] = useState(null)
      const [editing, setEditing] = useState(false)
      const [draft, setDraft] = useState('')
      const [saving, setSaving] = useState(false)
      const [saveError, setSaveError] = useState('')
      const [saved, setSaved] = useState(false)
      // null = off, otherwise { loading, error, lines }
      const [blame, setBlame] = useState(null)
      const highlightRef = useRef(null)
      const bodyRef = useRef(null)
      const editorRef = useRef(null)
      const editorBoxRef = useRef(null)
      const gutterRef = useRef(null)
      const highlightLayerRef = useRef(null)
      const [composing, setComposing] = useState(false)
      const find = useFind()
      const needle = find.open ? find.needle : ''
      // A keyword carried over from the file search stays marked after the bar is
      // closed; only the user's own query drives the counter and the jumping.
      const viewNeedle = needle || String(state.query || '').trim().toLowerCase()
      const hits = useMemo(() => {
        const rows = data?.lines || []
        const counts = needle ? rows.map(line => findOffsets(line, needle).length) : []
        const bases = []
        let acc = 0
        for (const count of counts) {
          bases.push(acc)
          acc += count
        }
        return { counts, bases, total: acc }
      }, [data, needle])
      const hitRow = needle
        ? activeHitRow({ needle, counts: hits.counts, bases: hits.bases, active: find.active })
        : -1
      const lang = useMemo(() => detectLang(state.path), [state.path])
      const tokens = useMemo(
        () => (data?.lines ? hlLines(data.lines, lang) : null),
        [data, lang],
      )
      // Editing needs the whole file: a truncated preview (5000 lines or 1.5MB
      // cut off) would save a short file over the real one. Binary is refused
      // for the same reason, and by the service as well.
      const original = useMemo(() => (data?.lines || []).join('\n'), [data])
      const editable = !jarMode && Boolean(data) && !data.binary && !data.tooLarge
        && data.lineCount <= (data.lines?.length || 0)
      const editBlockedReason = !data || editable ? ''
        : data.binary ? '二进制文件不支持在面板编辑。'
          : data.tooLarge ? '文件超过 1.5MB，面板不会读取全文，也不能编辑。'
            : '文件行数太多，预览只加载了前 5000 行，编辑会截断文件。'
      const dirty = editing && draft !== original
      const draftLines = useMemo(() => draft.split('\n'), [draft])
      // Rows are cached per line count: typing inside a line must not rebuild a
      // 5000-span gutter on every keystroke.
      const gutterRows = useMemo(
        () => Array.from({ length: Math.max(draftLines.length, 1) }, (_, index) => h('span', { key: index }, index + 1)),
        [draftLines.length],
      )
      // Colour the text under the caret layer. Re-lexing the whole file on every
      // keystroke is fine for normal sources but not for a 4000-line generated
      // one, so the editor falls back to plain text past this size (the owner of
      // HL_MAX_LINES stays the viewer, which renders once).
      const highlighted = useMemo(
        () => (draftLines.length <= 1_500 ? hlLines(draftLines, lang) : null),
        [draftLines, lang],
      )

      /**
       * The caret is painted by the textarea, the glyphs by the coloured layer:
       * they only agree when both use the same font, line height, letter
       * spacing, padding and tab size. Declaring those twice is what broke it —
       * 1.45.1 shipped the font only on the layer, and a host stylesheet can
       * outrank a class rule on the textarea at any time. So: pin our metrics
       * inline on the textarea (inline beats a class rule; only !important
       * wins), then mirror whatever actually computed onto the layer, and let
       * the gutter numbers take the row height as a CSS variable.
       */
      function syncEditorMetrics() {
        const input = editorRef.current
        const layer = highlightLayerRef.current
        if (!input || !layer) return
        input.style.font = '11.5px/18px "Cascadia Code", Consolas, "Microsoft YaHei", monospace'
        // The shorthand resets these two, which is why they come after it.
        input.style.fontVariantLigatures = 'none'
        input.style.fontKerning = 'normal'
        input.style.letterSpacing = 'normal'
        input.style.wordSpacing = 'normal'
        input.style.padding = '10px 12px 12px'
        input.style.tabSize = '4'
        const cs = window.getComputedStyle(input)
        for (const property of [
          'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'fontVariantLigatures',
          'letterSpacing', 'wordSpacing', 'textTransform', 'textIndent', 'tabSize',
          'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
        ]) {
          layer.style[property] = cs[property]
        }
        const row = Number.parseFloat(cs.lineHeight)
        // `line-height: normal` has no number to copy; pin the textarea to an
        // 18px row instead, otherwise both layers fall back to their own maths.
        const rowHeight = Number.isFinite(row) && row > 0 ? row : 18
        if (!(Number.isFinite(row) && row > 0)) input.style.lineHeight = '18px'
        layer.style.lineHeight = `${rowHeight}px`
        editorBoxRef.current?.style.setProperty('--cc-editor-row', `${rowHeight}px`)
      }

      // Self-healing scroll sync: whatever moved the textarea (wheel, caret
      // reveal, React writing a new value), the layer is re-offset from the
      // textarea's own scroll offsets instead of trusting a single event.
      function syncEditorScroll() {
        const input = editorRef.current
        if (!input) return
        if (gutterRef.current) gutterRef.current.style.transform = `translateY(${-input.scrollTop}px)`
        if (highlightLayerRef.current) {
          highlightLayerRef.current.style.transform = `translate(${-input.scrollLeft}px, ${-input.scrollTop}px)`
        }
      }

      // Metrics are read once per edit session (they cannot change between
      // keystrokes unless the theme/font settings do), the scroll offset after
      // every render because the textarea may have moved it while re-rendering.
      useLayoutEffect(() => {
        if (!editing) return
        syncEditorMetrics()
        syncEditorScroll()
        // A late webfont changes the glyph advance of both layers at once; the
        // row template is what has to be re-read after it lands.
        let alive = true
        document.fonts?.ready.then(() => { if (alive) syncEditorMetrics() })
        return () => { alive = false }
      }, [editing])

      useLayoutEffect(() => {
        if (editing) syncEditorScroll()
      }, [editing, draft])

      // Last line of defence: the textarea can move without a scroll event the
      // plugin hears about (caret reveal while typing, IME, a value write from
      // React). Watching the offsets for the duration of the edit session means
      // the coloured layer can never stay behind the caret.
      useEffect(() => {
        if (!editing) return undefined
        let frame = 0
        let top = null
        let left = null
        const tick = () => {
          const input = editorRef.current
          if (input && (input.scrollTop !== top || input.scrollLeft !== left)) {
            top = input.scrollTop
            left = input.scrollLeft
            syncEditorScroll()
          }
          frame = window.requestAnimationFrame(tick)
        }
        frame = window.requestAnimationFrame(tick)
        return () => window.cancelAnimationFrame(frame)
      }, [editing])

      useEffect(() => {
        if (!canBack || typeof onBack !== 'function') return undefined
        const onKey = event => {
          if (!event.altKey || event.key !== 'ArrowLeft') return
          event.preventDefault()
          onBack()
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [canBack, onBack])

      // Mouse side buttons (X1 = button 3) are "back" in browsers. Swallow the
      // event so the webview does not navigate away and drive the same
      // navigation stack as the "← 返回" button.
      useEffect(() => {
        const isBackButton = event => event.button === 3
        const swallow = event => {
          if (!isBackButton(event)) return
          event.preventDefault()
          event.stopPropagation()
        }
        const goBack = event => {
          if (!isBackButton(event)) return
          event.preventDefault()
          event.stopPropagation()
          if (canBack && typeof onBack === 'function') onBack()
        }
        window.addEventListener('mousedown', swallow, true)
        window.addEventListener('mouseup', goBack, true)
        window.addEventListener('auxclick', swallow, true)
        return () => {
          window.removeEventListener('mousedown', swallow, true)
          window.removeEventListener('mouseup', goBack, true)
          window.removeEventListener('auxclick', swallow, true)
        }
      }, [canBack, onBack])

      useEffect(() => {
        let active = true
        // A switch to another plugin unmounts the viewer. Restore an unsaved
        // edit draft so the user finds the same text when they come back.
        const restored = viewerDrafts.get(viewerKey)
        setLoading(true)
        setError('')
        setLookup(null)
        setEditing(Boolean(restored?.editing))
        setDraft(restored?.editing ? restored.draft : '')
        setSaveError('')
        setBlame(null)
        const request = jarMode
          ? api('/jar/source', { jar: state.jar, entry: state.jarEntry })
          : api('/file', { repo: state.repo, path: state.path })
        request
          .then(result => {
            if (!active) return
            setData(result)
            if (!restored?.editing) setDraft((result.lines || []).join('\n'))
          })
          .catch(fileError => { if (active) setError(fileError.message) })
          .finally(() => { if (active) setLoading(false) })
        return () => { active = false }
      }, [state.repo, state.path, state.jar, state.jarEntry, jarMode])

      useEffect(() => {
        if (!data || !editing) return
        if (draft !== original) {
          if (viewerDrafts.size > 18) viewerDrafts.clear()
          viewerDrafts.set(viewerKey, { editing, draft })
        } else {
          viewerDrafts.delete(viewerKey)
        }
      }, [data, editing, draft, original, viewerKey])

      useEffect(() => {
        if (!data || needle) return
        const saved = viewerScrolls.get(scrollKey)
        if (saved > 0) {
          if (bodyRef.current) bodyRef.current.scrollTop = saved
          return undefined
        }
        const timer = setTimeout(() => highlightRef.current?.scrollIntoView({ block: 'center' }), 60)
        return () => clearTimeout(timer)
      }, [data, state.line, needle])

      // A search hit wins over the "jumped here from a search result" line: the
      // user just pressed Enter, that is what they want to see.
      useEffect(() => {
        if (!needle || hitRow < 0) return
        const node = bodyRef.current?.children[hitRow]
        node?.scrollIntoView({ block: 'center' })
      }, [needle, hitRow, find.active, data])

      async function copyPath() {
        try {
          await navigator.clipboard.writeText(jarMode ? `${state.jar}!${state.jarEntry}` : `${state.repo}\\${state.path}`)
          setCopied(true)
          setTimeout(() => setCopied(false), 1600)
        } catch {
          setCopied(false)
        }
      }

      function wordAtPoint(event, text) {
        const element = event.currentTarget
        let offset = null
        try {
          const doc = element.ownerDocument
          let range = doc.caretRangeFromPoint?.(event.clientX, event.clientY)
          if (!range && doc.caretPositionFromPoint) {
            const point = doc.caretPositionFromPoint(event.clientX, event.clientY)
            if (point) {
              range = doc.createRange()
              range.setStart(point.offsetNode, point.offset)
            }
          }
          if (range) {
            const full = doc.createRange()
            full.selectNodeContents(element)
            full.setEnd(range.startContainer, range.startOffset)
            offset = full.toString().length
          }
        } catch {
          offset = null
        }
        if (offset === null) return ''
        const identifier = /[A-Za-z_$][A-Za-z0-9_$]*/g
        let match
        while ((match = identifier.exec(text))) {
          const end = match.index + match[0].length
          if (offset >= match.index && offset <= end) return match[0]
        }
        return ''
      }

      async function lookupDefinition(word, lineNumber, lineText) {
        setLookup({ loading: true, word, results: [], error: '', scope: 'repo', note: '' })
        try {
          const result = await api('/definition', {
            repo: state.repo,
            path: jarMode ? state.virtualPath : state.path,
            virtualPath: jarMode ? state.virtualPath : undefined,
            jar: jarMode ? state.jar : undefined,
            jarEntry: jarMode ? state.jarEntry : undefined,
            line: lineNumber,
            word,
            lineText: lineText || '',
          })
          const direct = pickDirectDefinition(result.definitions, {
            repo: state.repo,
            path: jarMode ? (state.virtualPath || state.path) : state.path,
            jar: jarMode ? state.jar : '',
            jarEntry: jarMode ? state.jarEntry : '',
            word,
            lineText: lineText || '',
          })
          if (direct) {
            onJump(direct)
            setLookup(null)
            return
          }
          setLookup({
            loading: false,
            word,
            results: result.definitions,
            scope: result.scope,
            note: result.jarWarning || '',
            error: '',
          })
        } catch (lookupError) {
          setLookup({
            loading: false,
            word,
            results: [],
            scope: 'repo',
            note: '',
            error: lookupError.message,
          })
        }
      }

      async function toggleBlame() {
        if (blame?.loading) return
        if (blame?.lines || blame?.error) {
          setBlame(null)
          return
        }
        setBlame({ loading: true, error: '', lines: [] })
        try {
          const result = await api('/blame', { repo: state.repo, path: state.path })
          setBlame({ loading: false, error: '', lines: result.lines || [] })
        } catch (blameError) {
          setBlame({ loading: false, error: blameError.message, lines: [] })
        }
      }

      function startEdit() {
        setDraft(original)
        setSaveError('')
        setSaved(false)
        setEditing(true)
      }

      function cancelEdit() {
        setDraft(original)
        setSaveError('')
        setEditing(false)
      }

      /**
       * Write the editor back. Only lines cross the wire: the service rejoins
       * them with the file's own EOL and trailing newline, so saving one line of
       * a CRLF file does not reformat every other line.
       */
      async function saveFile() {
        if (saving) return
        setSaving(true)
        setSaveError('')
        try {
          await api('/file/save', {
            repo: state.repo,
            path: state.path,
            lines: draft.split('\n'),
            eol: data.eol || '\n',
            finalNewline: data.finalNewline !== false,
          })
          const fresh = await api('/file', { repo: state.repo, path: state.path })
          setData(fresh)
          setDraft((fresh.lines || []).join('\n'))
          setBlame(null)
          setEditing(false)
          setSaved(true)
          setTimeout(() => setSaved(false), 1800)
          onSaved?.()
        } catch (saveFailure) {
          setSaveError(saveFailure.message)
        } finally {
          setSaving(false)
        }
      }

      return h('div', { className: 'cc-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': '文件预览' },
        h('div', { className: 'cc-overlay-card cc-viewer-card' },
          h('div', { className: 'cc-overlay-head' },
            h('div', { className: 'cc-viewer-title' },
              h('strong', null, state.name || state.path),
              h('p', null, editing
                ? `${shortPath(state.repo)} · ${state.path} · 编辑中，Ctrl+S 保存`
                : jarMode
                  ? `${state.jarName || '三方 jar'} · 反编译预览 · ${state.path} · Ctrl+点击标识符继续跳转`
                  : `${shortPath(state.repo)} · ${state.path} · Ctrl+点击标识符跳转定义`)),
            h('div', { className: 'cc-viewer-actions' },
              saved ? h('span', { className: 'cc-viewer-saved' }, '已保存') : null,
              canBack ? h(Button, {
                size: 'sm',
                onClick: onBack,
                title: '回到跳转前的位置（Alt+← / 鼠标侧键返回）',
              }, '← 返回') : null,
              editing ? null : h('button', {
                type: 'button',
                className: 'cc-icon-btn' + (find.open ? ' is-active' : ''),
                title: '查找内容（Ctrl+F）',
                'aria-label': '查找内容',
                onClick: find.toggle,
              }, h(Icon, { name: 'search', size: 15 })),
              editing
                ? h(React.Fragment, null,
                  h(Button, {
                    size: 'sm',
                    onClick: cancelEdit,
                    disabled: saving,
                  }, dirty ? '放弃修改' : '取消'),
                  h(Button, {
                    size: 'sm',
                    tone: 'primary',
                    onClick: () => void saveFile(),
                    disabled: saving || !dirty,
                  }, saving ? '保存中…' : '保存'))
                : h(React.Fragment, null,
                  !jarMode && data && !data.binary && !data.tooLarge
                    ? h(Button, {
                      size: 'sm',
                      icon: 'history',
                      onClick: () => void toggleBlame(),
                      disabled: blame?.loading,
                      title: '显示每一行最后一次是谁、哪个提交改的（Git blame）',
                    }, blame?.loading ? '读取标注…' : blame?.lines ? '隐藏标注' : '标注')
                    : null,
                  jarMode ? null : h(Button, {
                    size: 'sm',
                    onClick: startEdit,
                    disabled: !editable,
                    title: editable ? '直接编辑并写回工作副本' : editBlockedReason,
                  }, '编辑'),
                  h(Button, { size: 'sm', onClick: copyPath }, copied ? '已复制' : '复制路径')),
              h('button', { type: 'button', className: 'cc-icon-btn', onClick: onClose, 'aria-label': '关闭文件预览' },
                h(Icon, { name: 'close', size: 17 })))),
          find.open && !editing ? h(FindBar, { find, total: hits.total, label: '在这个文件里查找（Ctrl+F）' }) : null,
          blame?.error && !editing ? h('div', { className: 'cc-banner cc-banner-error', style: { margin: '0 14px 8px' } },
            h(Icon, { name: 'alert', size: 15 }), h('span', null, blame.error)) : null,
          lookup && !editing ? h('div', { className: 'cc-definition-panel' },
            h('div', { className: 'cc-definition-head' },
              h('span', null, lookup.loading ? `正在查找 ${lookup.word} 的定义…` : `${lookup.word} 的定义`),
              lookup.loading ? h(Spinner) : null,
              lookup.results.length > 1
                ? h('span', { className: 'cc-muted' }, `${lookup.results.length} 处 · ${lookup.scope === 'workspace' ? '工作区' : '当前仓库'}`)
                : null,
              h('button', { type: 'button', className: 'cc-icon-btn', onClick: () => setLookup(null), 'aria-label': '关闭定义结果' },
                h(Icon, { name: 'close', size: 14 }))),
            lookup.error ? h('div', { className: 'cc-definition-empty' }, lookup.error) : null,
            !lookup.loading && !lookup.error && lookup.results.length === 0
              ? h('div', { className: 'cc-definition-empty' }, lookup.note
                || `没有找到「${lookup.word}」的定义（工作区源码和本地 Maven 依赖 jar 里都没有）。可以在文件搜索中按内容查找使用位置。`)
              : null,
            lookup.results.length > 1 ? h('div', { className: 'cc-definition-list' },
              lookup.results.map(definition => h('button', {
                type: 'button',
                key: `${definition.repo}:${definition.path}:${definition.line}:${definition.kind}`,
                className: 'cc-definition-item',
                onClick: () => {
                  setLookup(null)
                  onJump(definition)
                },
              },
              h('span', { className: 'cc-definition-kind' }, definition.kind),
              h('span', { className: 'cc-definition-main' },
                h('strong', null, `${definition.name}:${definition.line}`),
                h('span', null, definition.preview)),
              h('span', { className: 'cc-definition-repo' }, definition.repoName)))) : null) : null,
          editing ? h('div', { className: 'cc-viewer-edit' },
            saveError ? h('div', { className: 'cc-viewer-save-error' },
              h(Icon, { name: 'alert', size: 14 }), h('span', null, saveError),
              h('button', {
                type: 'button',
                className: 'cc-icon-btn',
                onClick: () => setSaveError(''),
                'aria-label': '关闭保存错误提示',
              }, h(Icon, { name: 'close', size: 13 }))) : null,
            h('div', { className: 'cc-editor' + (dirty ? ' is-dirty' : '') + (composing ? ' is-composing' : ''), ref: editorBoxRef },
              h('div', { className: 'cc-editor-gutter', 'aria-hidden': 'true' },
                h('div', { className: 'cc-editor-gutter-inner', ref: gutterRef }, gutterRows)),
              h('div', { className: 'cc-editor-code' },
                h('div', { className: 'cc-editor-highlight', 'aria-hidden': 'true' },
                  h('div', { className: 'cc-editor-highlight-inner', ref: highlightLayerRef },
                    draftLines.map((line, index) => h('div', { className: 'cc-editor-hline', key: index },
                      line === '' ? ' ' : renderCode(line, highlighted ? highlighted[index] : null, '', null))))),
                h('textarea', {
                  ref: editorRef,
                  className: 'cc-editor-input',
                  value: draft,
                  spellCheck: false,
                  wrap: 'off',
                  autoFocus: true,
                  'aria-label': '编辑文件内容',
                  onChange: event => setDraft(event.target.value),
                  onScroll: syncEditorScroll,
                  onCompositionStart: () => setComposing(true),
                  onCompositionEnd: () => setComposing(false),
                  onKeyDown: event => {
                    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
                      event.preventDefault()
                      void saveFile()
                      return
                    }
                    // Enter inside a markdown list keeps writing the list: same
                    // marker, ordered numbers climb, an empty item ends the list.
                    if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey && lang === 'md') {
                      const element = event.currentTarget
                      const start = element.selectionStart
                      if (start === element.selectionEnd) {
                        const lineStart = element.value.lastIndexOf('\n', start - 1) + 1
                        const marker = /^(\s*)([-*+]|\d{1,9}[.)])(\s+)(.*)$/.exec(element.value.slice(lineStart, start))
                        if (marker) {
                          event.preventDefault()
                          if (!marker[4].trim()) {
                            element.setRangeText('', lineStart, start, 'end')
                          } else {
                            const next = marker[2].replace(/\d+/, digits => String(Number(digits) + 1))
                            element.setRangeText(`\n${marker[1]}${next}${marker[3]}`, start, start, 'end')
                          }
                          setDraft(element.value)
                          return
                        }
                      }
                    }
                    // Tab inserts indentation instead of moving focus out of the
                    // editor: this is a code file, not a form field.
                    if (event.key === 'Tab' && !event.shiftKey) {
                      event.preventDefault()
                      const element = event.currentTarget
                      element.setRangeText('    ', element.selectionStart, element.selectionEnd, 'end')
                      setDraft(element.value)
                    }
                  },
                }))),
            h('div', { className: 'cc-editor-status' },
              h('span', null, `${draftLines.length} 行`),
              h('span', { className: 'cc-editor-sep' }, '·'),
              h('span', null, data?.eol === '\r\n' ? 'CRLF' : 'LF'),
              h('span', { className: 'cc-editor-sep' }, '·'),
              h('span', { className: dirty ? 'cc-editor-dirty' : 'cc-editor-clean' },
                dirty ? '有未保存的改动' : '未修改'),
              h('span', { className: 'cc-editor-hint' }, 'Ctrl+S 保存 · Tab 缩进'))) : loading ? h('div', { className: 'cc-center' }, h(Spinner, { label: '读取文件…' }))
            : error ? h('div', { className: 'cc-banner cc-banner-error', style: { margin: '14px' } },
              h(Icon, { name: 'alert', size: 16 }), h('span', null, error))
              : data?.binary ? h(Empty, { icon: 'file', title: '二进制文件', children: '这里不显示二进制内容。' })
                : data?.tooLarge ? h(Empty, { icon: 'file', title: '文件过大', children: '文件超过 1.5MB，未在面板中读取。' })
                  : h('div', {
                    className: 'cc-viewer-body',
                    ref: bodyRef,
                    onScroll: event => {
                      if (viewerScrolls.size > 80) viewerScrolls.clear()
                      viewerScrolls.set(scrollKey, event.currentTarget.scrollTop)
                    },
                  },
                    data?.lines?.map((line, index) => {
                      const number = index + 1
                      const target = number === state.line
                      const current = hitRow === index ? find.active - hits.bases[index] : -1
                      return h('div', {
                        key: number,
                        ref: target ? highlightRef : null,
                        className: 'cc-viewer-line' + (target ? ' is-target' : ''),
                      },
                      h('span', { className: 'cc-viewer-no' }, number),
                      blame?.lines ? (() => {
                        const info = blame.lines[index]
                        const label = !info
                          ? ''
                          : info.uncommitted
                            ? '未提交'
                            : `${info.author || '未知作者'} · ${String(info.date || '').slice(0, 10)} · ${info.shortHash}`
                        return h('span', {
                          className: 'cc-viewer-blame' + (info?.uncommitted ? ' is-dirty' : ''),
                          title: info
                            ? (info.uncommitted
                              ? '这行有尚未提交的本地修改'
                              : `${info.shortHash} ${info.author} ${String(info.date || '').slice(0, 10)}\n${info.summary || ''}`)
                            : '',
                        }, label)
                      })() : null,
                      h('span', {
                        className: 'cc-viewer-text',
                        title: 'Ctrl+点击标识符跳转定义',
                        onClick: event => {
                          if (!(event.ctrlKey || event.metaKey)) return
                          const word = wordAtPoint(event, line)
                          if (!word) return
                          event.preventDefault()
                          event.stopPropagation()
                          void lookupDefinition(word, number, line)
                        },
                      },
                      // An empty line still needs one character, otherwise the
                      // row box collapses and the line numbers drift.
                      line === '' ? ' '
                        : (viewNeedle
                          ? renderCode(line, tokens ? tokens[index] : null, viewNeedle, { current })
                          : renderCode(line, tokens ? tokens[index] : null, '', null))))
                    })),
          data && data.lineCount > data.lines.length
            ? h('div', { className: 'cc-viewer-more' }, `仅显示前 ${data.lines.length} 行，共 ${data.lineCount} 行`)
            : null))
    }

    const IGNORE_PRESET_OPTIONS = [
      { id: 'maven', label: 'Java / Maven 构建产物', hint: '/target/、*.class、*.jar、*.war、*.log、/logs/' },
      { id: 'ide', label: 'IDE 与系统杂项', hint: '/.idea/、*.iml、/.settings/、.DS_Store、Thumbs.db' },
      { id: 'node', label: '前端依赖与产物', hint: '/node_modules/、/dist/' },
    ]

    function IgnoreDialog({ state, onClose, onConfirm }) {
      const paths = state.files.map(file => file.path)
      const isGit = state.kind === 'git'
      const [presetChosen, setPresetChosen] = useState(() => new Set())
      const togglePreset = id => setPresetChosen(current => {
        const next = new Set(current)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
      })
      const dirs = state.dirs || []
      const extensions = state.extensions || []
      const [scope, setScope] = useState(state.defaultScope || 'file')
      const trackedFiles = state.files.filter(file => !file.untracked)
      const deletions = trackedFiles.filter(file => file.index === 'D')
      // A selection made only of "已暂存 删除" rows is the leftover of an earlier
      // stop-tracking: undo that, otherwise "ignore" has nothing left to do.
      const [mode, setMode] = useState(
        deletions.length > 0 && deletions.length === state.files.length ? 'restore' : 'keep',
      )
      // Pre-tick the most common extension: that is what "ignore by suffix" is
      // usually after, and the rule list right below makes the effect obvious.
      const [chosen, setChosen] = useState(() => new Set(extensions.length > 0 ? [extensions[0].ext] : []))
      const byExtension = scope === 'ext'
      const hasTracked = trackedFiles.length > 0 && !byExtension
      // Only a path Git does not track can be hidden by a rule.
      const ruleFiles = state.files.filter(file => file.untracked || file.index === 'A')
      const rules = byExtension
        ? [...chosen].map(ext => `*.${ext}`)
        : (scope === 'dir' ? dirs.map(dir => `/${dir}/`) : paths.map(path => `/${path}`))
      const toggleExt = ext => setChosen(current => {
        const next = new Set(current)
        if (next.has(ext)) next.delete(ext)
        else next.add(ext)
        return next
      })
      const title = byExtension
        ? '按后缀忽略文件'
        : (paths.length === 1 ? '忽略这个文件？' : `忽略选中的 ${paths.length} 个文件？`)
      const reverting = mode === 'restore' && !byExtension
      const writingRules = byExtension || presetChosen.size > 0 || (reverting ? ruleFiles.length > 0 : rules.length > 0)
      return h('div', { className: 'cc-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': '忽略文件' },
        h('div', { className: 'cc-overlay-card cc-ignore-card' },
          h('div', { className: 'cc-overlay-head' },
            h('div', null,
              h('strong', null, title),
              h('p', null, byExtension
                ? '按后缀写入规则，仓库里所有同名后缀的文件都不会再出现在变更列表里。'
                : '未跟踪的文件会从列表里消失；已跟踪的文件请选择处理方式。')),
            h('button', { type: 'button', className: 'cc-icon-btn', onClick: onClose, 'aria-label': '关闭忽略对话框' },
              h(Icon, { name: 'close', size: 17 }))),
          h('div', { className: 'cc-ignore-body' },
            state.pick ? h('div', { className: 'cc-ignore-options' },
              state.pick ? h('label', { className: 'cc-ignore-option' + (scope === 'file' ? ' is-checked' : '') },
                h('input', { type: 'radio', name: 'ignore-scope', checked: scope === 'file', onChange: () => setScope('file') }),
                h('span', null,
                  h('strong', null, paths.length === 1 ? '只忽略这个文件' : `逐个忽略这 ${paths.length} 个文件`),
                  h('small', null, `写入 ${paths.length} 条精确路径规则`))) : null,
              state.pick && dirs.length > 0 ? h('label', { className: 'cc-ignore-option' + (scope === 'dir' ? ' is-checked' : '') },
                h('input', { type: 'radio', name: 'ignore-scope', checked: scope === 'dir', onChange: () => setScope('dir') }),
                h('span', null,
                  h('strong', null, '忽略它们所在的目录'),
                  h('small', null, dirs.length === 1
                    ? `整个 ${dirs[0]} 目录都不会再出现`
                    : `${dirs.length} 个目录一起忽略，目录内的其他文件也会一并忽略`))) : null,
              extensions.length > 0 ? h('label', { className: 'cc-ignore-option' + (byExtension ? ' is-checked' : '') },
                h('input', { type: 'radio', name: 'ignore-scope', checked: byExtension, onChange: () => setScope('ext') }),
                h('span', null,
                  h('strong', null, '按后缀忽略'),
                  h('small', null, `${extensions.length} 种后缀可选，例如 ${extensions.slice(0, 2).map(item => `*.${item.ext}`).join('、')}`))) : null) : null,
            byExtension ? (extensions.length > 0
              ? h('div', { className: 'cc-ext-list', role: 'group', 'aria-label': '选择要忽略的后缀' },
                extensions.map(item => h('label', {
                  key: item.ext,
                  className: 'cc-ext-option' + (chosen.has(item.ext) ? ' is-checked' : ''),
                },
                h('input', { type: 'checkbox', checked: chosen.has(item.ext), onChange: () => toggleExt(item.ext) }),
                h('code', null, `*.${item.ext}`),
                h('span', { className: 'cc-ext-count' }, `${item.count} 个`))))
              : h('div', { className: 'cc-muted' }, '这些文件都没有后缀，无法按后缀忽略。')) : null,
            isGit ? h('div', { className: 'cc-ignore-presets' },
              h('span', { className: 'cc-ignore-label' }, '同时追加常用忽略模板（一起写入 .gitignore）'),
              h('div', { className: 'cc-preset-list' },
                IGNORE_PRESET_OPTIONS.map(preset => h('label', {
                  key: preset.id,
                  className: 'cc-ext-option' + (presetChosen.has(preset.id) ? ' is-checked' : ''),
                },
                h('input', {
                  type: 'checkbox',
                  checked: presetChosen.has(preset.id),
                  onChange: () => togglePreset(preset.id),
                }),
                h('span', null,
                  h('strong', null, preset.label),
                  h('small', null, preset.hint)))))) : null,
            h('div', { className: 'cc-ignore-preview' },
              h('span', { className: 'cc-ignore-label' },
                rules.length === 0 ? '还没有可写入的规则' : `将写入 ${rules.length} 条规则`),
              rules.length > 0 ? h('div', { className: 'cc-ignore-paths' },
                rules.slice(0, 8).map(rule => h('code', { key: rule }, rule)),
                rules.length > 8 ? h('span', { className: 'cc-muted' }, `还有 ${rules.length - 8} 条…`) : null) : null),
            state.tracked && byExtension ? h('div', { className: 'cc-banner cc-banner-warn', style: { margin: 0 } },
              h(Icon, { name: 'alert', size: 15 }),
              h('span', null, '选中的文件里有已被跟踪的。忽略规则对已跟踪文件不生效，请切到“只忽略这些文件”再选处理方式。')) : null,
            hasTracked ? h('div', { className: 'cc-ignore-mode' },
              h('span', { className: 'cc-ignore-label' },
                `${trackedFiles.length} 个文件已被仓库跟踪，忽略规则对它们不生效，选一种处理方式`),
              h('div', { className: 'cc-ignore-options' },
                h('label', { className: 'cc-ignore-option' + (mode === 'restore' ? ' is-checked' : '') },
                  h('input', { type: 'radio', name: 'ignore-mode', checked: mode === 'restore', onChange: () => setMode('restore') }),
                  h('span', null,
                    h('strong', null, deletions.length > 0 ? '撤销改动，把删除的文件放回仓库' : '撤销改动，恢复成上次提交的样子'),
                    h('small', null, deletions.length > 0
                      ? `这 ${deletions.length} 个文件已经不在索引里，恢复后重新被跟踪；其他文件的修改会一并丢弃`
                      : '本地对这个文件的修改会丢弃，之后它从变更列表里消失'))),
                h('label', { className: 'cc-ignore-option' + (mode === 'untrack' ? ' is-checked' : '') },
                  h('input', { type: 'radio', name: 'ignore-mode', checked: mode === 'untrack', onChange: () => setMode('untrack') }),
                  h('span', null,
                    h('strong', null, '从仓库移除跟踪'),
                    h('small', null, '本地文件保留；暂存区会留下删除记录，提交后文件才真正从仓库移除'))),
                h('label', { className: 'cc-ignore-option' + (mode === 'keep' ? ' is-checked' : '') },
                  h('input', { type: 'radio', name: 'ignore-mode', checked: mode === 'keep', onChange: () => setMode('keep') }),
                  h('span', null,
                    h('strong', null, deletions.length > 0 ? '保留删除记录，照常提交' : '只写忽略规则，先不动这些文件'),
                    h('small', null, deletions.length > 0
                      ? '删除记录留在暂存区，这次提交就会把文件从仓库删掉'
                      : '它们仍会出现在列表里，也会跟着提交')))),
              deletions.length > 0 ? h('div', { className: 'cc-ignore-hint' },
                h('span', null, `「已暂存 删除」是停止跟踪的结果：文件已从索引移除，只等这笔删除记录被提交。要退回来就选第一项。`)) : null) : null),
          h('div', { className: 'cc-ignore-footer' },
            h('span', { className: 'cc-muted' }, reverting
              ? '文件会回到上次提交的内容，这个文件上的本地修改不保留。'
              : '规则会写入仓库的忽略配置，不会自动提交。'),
            h('div', { className: 'cc-inline-actions' },
              h(Button, { onClick: onClose, disabled: state.busy }, '取消'),
              h(Button, {
                tone: 'primary',
                icon: reverting ? 'refresh' : 'eyeOff',
                disabled: state.busy || (!reverting && !writingRules),
                onClick: () => onConfirm(scope, mode, [...chosen], [...presetChosen]),
              }, state.busy ? '处理中…' : (reverting
                ? (writingRules ? '撤销改动并忽略' : '撤销改动')
                : '写入忽略规则'))))))
    }

    function ChangesPane({
      repo, files, filter, setFilter, selectedPaths, selectedCount, allCommittable, message, setMessage,
      busy, canPush, onToggle, onToggleMany, onToggleAll, onDiff, onOpenFile, onOpenInPageSim, onIgnore, onIgnoreByExt, onCommit, onCommitPush, onPush,
      onRestore, amendMode, amendInfo, onToggleAmend, onUndoLastCommit, refreshTick = 0,
    }) {
      const [query, setQuery] = useRemembered('changes.query', '')
      const [visible, setVisible] = useRemembered('changes.visible', 240)
      const [fileMenu, setFileMenu] = useState(null)
      const [pending, setPending] = useState(null)
      const [pendingOpen, setPendingOpen] = useState(false)
      // Folders are the unit people actually select and ignore, so the list is a
      // tree by default; flat stays one click away for a quick scan.
      const [tree, setTree] = useRemembered('changes.tree', true)
      const [collapsed, setCollapsed] = useRemembered('changes.collapsed', () => new Set())
      const [aiSuggest, setAiSuggest] = useState({ busy: false, risks: [], error: '', model: '' })
      useEffect(() => {
        const key = `${filter}|${query}`
        if (changesRuntime.filterKey === key) return
        changesRuntime.filterKey = key
        setVisible(240)
      }, [filter, query])
      useEffect(() => {
        setAiSuggest({ busy: false, risks: [], error: '', model: '' })
      }, [repo.path])
      async function suggestMessage() {
        if (aiSuggest.busy || !repo || selectedPaths.size === 0) return
        setAiSuggest({ busy: true, risks: [], error: '', model: '' })
        try {
          const result = await api('/ai/commit-message', { repo: repo.path, paths: [...selectedPaths] })
          if (result.message) setMessage(result.message)
          setAiSuggest({ busy: false, risks: result.risks || [], error: '', model: result.model || '' })
        } catch (suggestError) {
          setAiSuggest({ busy: false, risks: [], error: suggestError.message, model: '' })
        }
      }
      useEffect(() => {
        if (!fileMenu) return undefined
        const close = () => setFileMenu(null)
        const onKey = event => { if (event.key === 'Escape') close() }
        window.addEventListener('pointerdown', close)
        window.addEventListener('keydown', onKey)
        return () => {
          window.removeEventListener('pointerdown', close)
          window.removeEventListener('keydown', onKey)
        }
      }, [fileMenu])
      useEffect(() => {
        // Do not clear the filter/search when the pane remounts after a plugin
        // switch on the same repository.
        if (changesRuntime.repoKey === repo.path) return
        changesRuntime.repoKey = repo.path
        setQuery('')
        setVisible(240)
        // A clean worktree is exactly the case where the user cannot see what a
        // push would send, so open the list by default.
        setPendingOpen(files.length === 0)
      }, [repo.path])

      // Only git can have commits waiting for a push, and only when the branch is
      // ahead of its upstream (or has never been pushed).
      const hasPending = repo.kind === 'git'
        && ((repo.ahead || 0) > 0 || (!repo.upstream && repo.hasCommits))
      useEffect(() => {
        if (!hasPending) {
          setPending(null)
          return undefined
        }
        let cancelled = false
        setPending({ loading: true, error: '', data: null })
        api('/pending', { repo: repo.path, limit: 50 })
          .then(data => { if (!cancelled) setPending({ loading: false, error: '', data }) })
          .catch(error => { if (!cancelled) setPending({ loading: false, error: error.message, data: null }) })
        return () => { cancelled = true }
      }, [repo.path, repo.ahead, repo.branch, repo.upstream, hasPending, refreshTick])
      // Counts per status filter: the list can look "stuck empty" when the
      // remembered filter (e.g. 已暂存) simply has no files while 未暂存 does.
      const filterCounts = useMemo(() => {
        const counts = { all: files.length, conflict: 0, staged: 0, unstaged: 0 }
        for (const file of files) {
          if (file.conflicted) counts.conflict += 1
          if (file.staged) counts.staged += 1
          if (file.unstaged) counts.unstaged += 1
        }
        return counts
      }, [files])
      const sorted = useMemo(() => [...files].sort((left, right) => {
        if (left.conflicted !== right.conflicted) return left.conflicted ? -1 : 1
        return left.path.localeCompare(right.path)
      }), [files])
      const treeRoot = useMemo(() => buildFileTree(sorted), [sorted])
      // Only a repo switch resets the folding; refreshing the status must not
      // snap shut the folders the user just opened.
      useEffect(() => {
        if (changesRuntime.collapseKey === repo.path) return
        changesRuntime.collapseKey = repo.path
        setCollapsed(defaultCollapsed(buildFileTree(sorted), sorted.length))
      }, [repo.path])
      const needle = query.trim().toLowerCase()
      const listState = useMemo(() => {
        // Flat mode really has to drop the folder rows: keeping the tree and only
        // changing how the name renders makes the toggle look dead.
        if (!tree) {
          const list = needle
            ? sorted.filter(file => String(file.path || '').toLowerCase().includes(needle))
            : sorted
          return {
            rows: list.map(file => ({ kind: 'file', key: file.path, file, depth: 0 })),
            total: list.length,
          }
        }
        const root = needle ? filterFileTree(treeRoot, needle) : treeRoot
        if (!root) return { rows: [], total: 0 }
        const stats = measureTree(root, selectedPaths)
        return {
          rows: flattenTree(root, stats, needle ? new Set() : collapsed),
          total: stats.get('')?.count || 0,
        }
      }, [tree, treeRoot, sorted, needle, collapsed, selectedPaths])
      const rows = listState.rows
      const visibleRows = rows.slice(0, visible)
      const toggleDir = key => setCollapsed(current => {
        const next = new Set(current)
        if (next.has(key)) next.delete(key)
        else next.add(key)
        return next
      })
      const toggleAllDirs = () => {
        if (collapsed.size > 0) {
          setCollapsed(new Set())
          return
        }
        const next = new Set()
        const walk = node => {
          for (const child of node.dirs.values()) {
            next.add(child.path)
            walk(child)
          }
        }
        walk(treeRoot)
        setCollapsed(next)
      }
      const matchedCount = needle ? listState.total : files.length
      return h('div', { className: 'cc-pane' },
        h('div', { className: 'cc-pane-toolbar' },
          h('div', { className: 'cc-filters' },
            [['all', '全部'], ['unstaged', '未暂存'], ['staged', '已暂存'], ['conflict', '冲突']].map(([key, label]) =>
              h('button', {
                type: 'button',
                key,
                className: 'cc-filter' + (filter === key ? ' is-active' : ''),
                onClick: () => setFilter(key),
              }, label, h('span', { className: 'cc-filter-count' }, formatCount(filterCounts[key] || 0))))),
          h('div', { className: 'cc-toolbar-right' },
            h('button', {
              type: 'button',
              className: 'cc-path-toggle' + (tree ? ' is-active' : ''),
              onClick: () => setTree(current => !current),
              title: tree ? '切换为平铺列表' : '切换为按目录层级展示',
              'aria-pressed': tree ? 'true' : 'false',
            }, tree ? '层级' : '平铺'),
            tree ? h('button', {
              type: 'button',
              className: 'cc-path-toggle',
              onClick: toggleAllDirs,
              title: collapsed.size > 0 ? '展开所有目录' : '收起所有目录',
            }, collapsed.size > 0 ? '全部展开' : '全部收起') : null,
            h('label', { className: 'cc-file-search' },
              h(Icon, { name: 'search', size: 13 }),
              h('input', {
                value: query,
                onChange: event => setQuery(event.target.value),
                placeholder: '筛选文件',
                'aria-label': '筛选文件',
              })),
            h(Button, {
              size: 'sm',
              icon: 'eyeOff',
              onClick: () => onIgnore(files.filter(file => selectedPaths.has(file.path))),
              disabled: selectedCount === 0,
              title: '把选中的文件写入忽略规则',
            }, '忽略选中'),
            h(Button, {
              size: 'sm',
              icon: 'filter',
              onClick: () => onIgnoreByExt(),
              disabled: files.length === 0,
              title: '按文件后缀批量忽略，例如 *.xml、*.patch',
            }, '按后缀'),
            h(Button, { size: 'sm', onClick: onToggleAll, disabled: allCommittable === 0 }, selectedCount === allCommittable ? '取消全选' : `全选 ${allCommittable}`))),
        hasPending ? h('div', { className: 'cc-pending' },
          h('div', { className: 'cc-pending-head' },
            h('span', { className: 'cc-pending-icon' }, h(Icon, { name: 'push', size: 14 })),
            h('div', { className: 'cc-pending-title' },
              h('b', null, (repo.ahead || 0) > 0
                ? `待推送 ${repo.ahead} 个提交`
                : pending?.data?.firstPush && (pending.data.total || 0) > 0
                  ? `待推送 ${pending.data.total} 个提交（首次推送）`
                  : '还没有推送到远程'),
              h('small', null, pending?.data?.upstream
                ? `${pending.data.branch || repo.branch || 'HEAD'} → ${pending.data.upstream}`
                : `${repo.branch || '当前分支'} → 首次推送并设置上游`)),
            h('div', { className: 'cc-pending-actions' },
              h('button', {
                type: 'button',
                className: 'cc-link-button',
                onClick: () => setPendingOpen(current => !current),
              }, pendingOpen ? '收起' : '查看提交'),
              h(Button, {
                size: 'sm',
                icon: 'push',
                tone: 'primary',
                onClick: onPush,
                disabled: Boolean(busy),
              }, busy === 'push' ? '推送中…' : '推送'))),
          pendingOpen
            ? (pending?.loading
              ? h('div', { className: 'cc-pending-note' }, '正在读取待推送的提交…')
              : pending?.error
                ? h('div', { className: 'cc-pending-note cc-pending-error' }, pending.error)
                : (pending?.data?.commits || []).length === 0
                  ? h('div', { className: 'cc-pending-note' }, pending?.data?.firstPush
                    ? '这个分支的历史提交都已在远程，推送只会创建同名远程分支并设置上游。'
                    : '没有待推送的提交。')
                  : h('div', { className: 'cc-pending-list', role: 'list' },
                    pending.data.commits.map(commit => h('div', {
                      key: commit.hash,
                      className: 'cc-pending-row',
                      role: 'listitem',
                      title: `${commit.hash}\n${commit.subject}`,
                    },
                    h('code', { className: 'cc-pending-hash' }, commit.shortHash),
                    h('span', { className: 'cc-pending-subject' }, commit.subject),
                    h('span', { className: 'cc-pending-meta' },
                      `${commit.author} · ${String(commit.date || '').slice(0, 10)}`))),
                    pending.data.total > pending.data.commits.length
                      ? h('div', { className: 'cc-pending-note' },
                        `还有 ${pending.data.total - pending.data.commits.length} 个更早的提交，推送时会一起发送。`)
                      : null))
            : null) : null,
        sorted.length === 0
          ? h(Empty, {
            icon: 'check',
            title: repo.clean ? '工作区是干净的' : '这个筛选下没有文件',
            children: repo.clean
              ? (hasPending ? '没有未提交的修改，但还有提交没推到远程——上面可以直接推送。' : '没有未提交的修改。')
              : `当前筛选是「${({ all: '全部', unstaged: '未暂存', staged: '已暂存', conflict: '冲突' })[filter] || filter}」；这个仓库共有 ${formatCount(files.length)} 个改动（未暂存 ${formatCount(filterCounts.unstaged)} · 已暂存 ${formatCount(filterCounts.staged)} · 冲突 ${formatCount(filterCounts.conflict)}）。切换上面的筛选条件，或点右上角「刷新」重新读取状态。`,
          })
          : rows.length === 0
            ? h(Empty, { icon: 'search', title: '没有匹配的文件', children: '换一个文件名片段试试。' })
          : h('div', {
            className: 'cc-files' + (tree ? ' cc-files-tree' : ''),
            role: tree ? 'tree' : 'list',
          },
          visibleRows.map(row => {
            if (row.kind === 'dir') {
              const info = row.stats || { count: 0, selectable: 0, selected: 0, selectablePaths: [], allFiles: [] }
              const open = Boolean(needle) || !collapsed.has(row.key)
              const allSelected = info.selectable > 0 && info.selected === info.selectable
              const partial = info.selected > 0 && info.selected < info.selectable
              return h('div', {
                key: `dir:${row.key}`,
                className: 'cc-dir-row' + (allSelected ? ' is-selected' : (partial ? ' is-partial' : '')),
                role: 'treeitem',
                'aria-expanded': String(open),
                style: { paddingLeft: `${10 + row.depth * 14}px` },
              },
              h('button', {
                type: 'button',
                className: 'cc-dir-toggle' + (open ? ' is-open' : ''),
                onClick: () => toggleDir(row.key),
                'aria-label': open ? `收起 ${row.path}` : `展开 ${row.path}`,
              }, h(Icon, { name: 'chevron', size: 13 })),
              h(TreeCheck, {
                checked: allSelected,
                partial,
                disabled: info.selectable === 0,
                onChange: () => onToggleMany(info.selectablePaths, !allSelected),
                label: `选择 ${row.path} 下的 ${info.selectable} 个文件`,
              }),
              h('span', { className: 'cc-dir-icon' }, h(Icon, { name: 'folder', size: 14 })),
              h('button', {
                type: 'button',
                className: 'cc-dir-name',
                title: `${row.path} — 点击${open ? '收起' : '展开'}`,
                onClick: () => toggleDir(row.key),
              },
              h('span', { className: 'cc-dir-label' }, row.label),
              h('span', { className: 'cc-dir-count' }, `${formatCount(info.count)} 个文件`)),
              info.selected > 0
                ? h('span', { className: 'cc-dir-picked' }, `已选 ${formatCount(info.selected)}`)
                : null,
              h('button', {
                type: 'button',
                className: 'cc-icon-btn',
                title: info.selectable === 0 ? `${row.path} 下只有冲突文件` : `忽略 ${row.path} 整个目录`,
                'aria-label': `忽略 ${row.path}`,
                disabled: info.selectable === 0,
                onClick: () => onIgnore(info.allFiles),
              }, h(Icon, { name: 'eyeOff', size: 15 })))
            }
            const file = row.file
            return h('div', {
              key: `file:${file.path}`,
              className: 'cc-file-row' + (selectedPaths.has(file.path) ? ' is-selected' : '') + (file.conflicted ? ' is-conflict' : ''),
              role: 'treeitem',
              style: tree ? { paddingLeft: `${10 + row.depth * 14}px` } : undefined,
              onContextMenu: event => {
                event.preventDefault()
                event.stopPropagation()
                // Right-clicking a file in the tree is how people ask for
                // "把这两个文件撤回去" without hunting for a toolbar button.
                const path = file.path
                const scope = selectedPaths.has(path) && selectedCount > 1 ? [...selectedPaths] : [path]
                setFileMenu({ file, paths: scope, x: event.clientX, y: event.clientY })
              },
            },
            file.conflicted
              ? h('span', { className: 'cc-check cc-check-lock', title: '冲突文件请先在“解决冲突”中处理' }, h(Icon, { name: 'alert', size: 13 }))
              : h('input', {
                type: 'checkbox',
                className: 'cc-check',
                checked: selectedPaths.has(file.path),
                onChange: () => onToggle(file.path),
                'aria-label': `选择 ${file.path}`,
              }),
            h(StatusBadge, { file }),
            h('button', {
              type: 'button',
              className: 'cc-file-name' + (tree ? '' : ' is-full-path'),
              onClick: () => (file.conflicted ? null : onDiff(file)),
              title: file.path,
            },
            tree
              ? h('span', { className: 'cc-file-base' }, shortPath(file.path))
              : [
                dirOf(file.path)
                  ? h('span', { className: 'cc-file-dir cc-file-dir-lead', key: 'dir' }, `${dirOf(file.path)}/`)
                  : null,
                h('span', { className: 'cc-file-base', key: 'base' }, shortPath(file.path)),
              ]),
            h('span', { className: 'cc-file-flags' },
              file.conflicted ? h('span', { className: 'cc-flag cc-flag-danger' }, '冲突')
                : file.untracked ? h('span', { className: 'cc-flag cc-flag-info' }, '未跟踪')
                  : file.staged ? h('span', { className: 'cc-flag cc-flag-ok' }, '已暂存') : null,
              file.unstaged && !file.untracked && !file.conflicted ? h('span', { className: 'cc-flag' }, '未暂存') : null),
            file.conflicted ? null : h('button', {
              type: 'button',
              className: 'cc-icon-btn',
              title: '忽略此文件',
              'aria-label': `忽略 ${file.path}`,
              onClick: () => onIgnore(file),
            }, h(Icon, { name: 'eyeOff', size: 15 })),
            h('button', {
              type: 'button',
              className: 'cc-icon-btn',
              title: '查看差异',
              'aria-label': `查看 ${file.path} 的差异`,
              onClick: () => onDiff(file),
            }, h(Icon, { name: 'diff', size: 15 })))
          }),
          rows.length > visibleRows.length
            ? h('div', { className: 'cc-list-more' },
              h(Button, {
                size: 'sm',
                onClick: () => setVisible(current => current + 240),
              }, `再显示 240 行（还有 ${rows.length - visibleRows.length} 行）`)) : null,
          needle
            ? h('div', { className: 'cc-list-note' },
              `匹配 ${formatCount(matchedCount)} 个文件，共 ${formatCount(files.length)} 个`)
            : null),
        fileMenu ? h('div', {
          className: 'cc-context-menu',
          role: 'menu',
          'aria-label': `${shortPath(fileMenu.file.path)} 的文件操作`,
          style: {
            left: Math.max(8, Math.min(fileMenu.x, window.innerWidth - 240)),
            top: Math.max(8, Math.min(fileMenu.y, window.innerHeight - 300)),
          },
          onClick: event => event.stopPropagation(),
          onPointerDown: event => event.stopPropagation(),
          onContextMenu: event => { event.preventDefault(); event.stopPropagation() },
        },
        h('span', { className: 'cc-context-title' },
          `${shortPath(fileMenu.file.path)}${fileMenu.paths.length > 1 ? ` 等 ${fileMenu.paths.length} 个文件` : ''}`),
        h('button', {
          type: 'button',
          className: 'cc-context-item',
          role: 'menuitem',
          disabled: fileMenu.file.conflicted,
          title: fileMenu.file.conflicted ? '冲突文件请先在“解决冲突”里处理' : '用系统默认程序打开这个文件（不是看差异）',
          onClick: () => { setFileMenu(null); onOpenFile?.(fileMenu.file) },
        }, '打开文件'),
        isSimulatableHtml(fileMenu.file.path) && fileMenu.file.status !== 'D' ? h('button', {
          type: 'button',
          className: 'cc-context-item',
          role: 'menuitem',
          disabled: fileMenu.file.conflicted,
          title: '切到「页面模拟」并直接用当前文件启动预览（保留已有模拟规则）',
          onClick: () => { const target = fileMenu; setFileMenu(null); onOpenInPageSim?.(target.file) },
        }, '页面模拟查看') : null,
        h('button', {
          type: 'button',
          className: 'cc-context-item',
          role: 'menuitem',
          onClick: () => { setFileMenu(null); onDiff(fileMenu.file) },
        }, '查看差异'),
        h('span', { className: 'cc-context-sep' }),
        h('button', {
          type: 'button',
          className: 'cc-context-item',
          role: 'menuitem',
          disabled: repo.kind !== 'git' || fileMenu.file.conflicted || Boolean(busy),
          title: fileMenu.file.conflicted ? '冲突文件请先在“解决冲突”里处理' : '丢弃本地修改，回到远端分支上的同一个文件',
          onClick: () => {
            const target = fileMenu
            setFileMenu(null)
            onRestore?.(target.paths, 'upstream')
          },
        }, '回滚到远端版本'),
        h('button', {
          type: 'button',
          className: 'cc-context-item',
          role: 'menuitem',
          disabled: fileMenu.file.conflicted || Boolean(busy),
          title: '丢弃本地修改，回到这个文件上次提交时的内容',
          onClick: () => {
            const target = fileMenu
            setFileMenu(null)
            onRestore?.(target.paths, 'head')
          },
        }, '回滚到上次提交'),
        h('span', { className: 'cc-context-sep' }),
        h('button', {
          type: 'button',
          className: 'cc-context-item',
          role: 'menuitem',
          disabled: fileMenu.file.conflicted,
          onClick: () => { setFileMenu(null); onIgnore(fileMenu.file) },
        }, '忽略此文件…')) : null,
        h('div', { className: 'cc-commit-box' },
          amendMode ? h('div', { className: 'cc-amend-banner' },
            h(Icon, { name: 'alert', size: 14 }),
            h('span', null,
              `将修改上次提交 ${amendInfo?.hash || ''}${amendInfo?.subject ? `（${amendInfo.subject}）` : ''}：`
              + '本次勾选的文件和提交说明会替换它，不产生新提交。'),
            h('button', {
              type: 'button',
              className: 'cc-link-btn',
              onClick: onToggleAmend,
              disabled: Boolean(busy),
            }, '取消')) : null,
          h('textarea', {
            className: 'cc-message',
            value: message,
            onChange: event => setMessage(event.target.value),
            placeholder: '提交说明（必填），例如：修复登录页在窄屏下的布局',
            rows: 3,
            'aria-label': '提交说明',
          }),
          h('div', { className: 'cc-commit-assist' },
            h(Button, {
              size: 'sm',
              icon: 'sparkle',
              onClick: () => void suggestMessage(),
              disabled: aiSuggest.busy || selectedCount === 0 || Boolean(busy),
              title: '让当前 DSH 模型读取勾选文件的改动，写一句提交说明并检查风险（手动触发，不会自动提交）',
            }, aiSuggest.busy ? 'AI 正在读改动…' : 'AI 写提交说明'),
            aiSuggest.error ? h('span', { className: 'cc-commit-assist-error' }, aiSuggest.error) : null),
          aiSuggest.risks.length > 0 ? h('div', { className: 'cc-ai-risks' },
            h('div', { className: 'cc-ai-risks-head' },
              h(Icon, { name: 'alert', size: 13 }),
              h('strong', null, '提交前留意'),
              h('button', {
                type: 'button',
                className: 'cc-link-btn',
                onClick: () => setAiSuggest(current => ({ ...current, risks: [] })),
              }, '知道了')),
            h('ul', null, aiSuggest.risks.map((risk, index) => h('li', { key: index }, risk)))) : null,
          h('div', { className: 'cc-commit-actions' },
            h('div', { className: 'cc-commit-meta' },
              h('span', { className: 'cc-muted' }, selectedCount > 0 ? `已选择 ${selectedCount} 个文件` : '还没有选择文件'),
              repo.kind === 'git' ? h('div', { className: 'cc-commit-tools' },
                h('button', {
                  type: 'button',
                  className: 'cc-link-btn' + (amendMode ? ' is-active' : ''),
                  disabled: Boolean(busy) || !repo.hasCommits,
                  title: repo.hasCommits ? '把这次勾选的文件和说明并进上次提交（只对未推送的 HEAD 有效）' : '还没有提交可以修改',
                  onClick: onToggleAmend,
                }, amendMode ? '取消修改' : '修改上次提交…'),
                h('button', {
                  type: 'button',
                  className: 'cc-link-btn',
                  disabled: Boolean(busy) || !repo.hasCommits,
                  title: repo.hasCommits ? '退回上一个提交，文件改动保留在工作区（只对未推送的 HEAD 有效）' : '还没有提交可以撤销',
                  onClick: onUndoLastCommit,
                }, '撤销上次提交…')) : null),
            h('div', { className: 'cc-action-buttons' },
              h(Button, {
                icon: 'push',
                onClick: onPush,
                disabled: !canPush || Boolean(busy),
                title: canPush
                  ? (repo.ahead > 0 ? `推送到远程（${repo.ahead} 个提交）` : '首次推送并设置上游')
                  : '没有待推送的提交',
              }, busy === 'push' ? '推送中…' : '推送'),
              h(Button, {
                icon: 'commit',
                onClick: onCommit,
                disabled: selectedCount === 0 || !message.trim() || Boolean(busy),
              }, busy === 'commit' ? (amendMode ? '修改中…' : '提交中…') : amendMode ? '修改提交' : '提交'),
              h(Button, {
                tone: 'primary',
                icon: 'commit',
                onClick: onCommitPush,
                disabled: repo.kind === 'svn' || selectedCount === 0 || !message.trim() || Boolean(busy),
              }, busy === 'commit-push' ? (amendMode ? '修改并推送中…' : '提交并推送中…') : amendMode ? '修改并推送' : '提交并推送')))))
    }

    // ---------------------------------------------------------------------
    // IDEA 风格整文件三栏合并：左 = 当前分支完整文件，中 = 整份合并结果，
    // 右 = 传入分支完整文件。冲突段落在中间直接点按钮采用某一侧/手改，上下文全程可见。
    // ---------------------------------------------------------------------
    const MERGE_CHOICE_LABELS = { ours: '采用当前', theirs: '采用传入', both: '两侧都保留', custom: '手动合并' }

    function splitMergeLines(text) {
      return String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
    }

    function mergePreviewText(data, blocks, choices) {
      const source = splitMergeLines(data?.content || '')
      const byStart = new Map((blocks || []).map(block => [block.startLine - 1, block]))
      const out = []
      for (let i = 0; i < source.length;) {
        const block = byStart.get(i)
        if (!block) {
          out.push(source[i])
          i += 1
          continue
        }
        const choice = choices?.[block.index]
        const kind = choice?.choice || ''
        if (kind === 'ours') out.push(...(block.ours || []))
        else if (kind === 'theirs') out.push(...(block.theirs || []))
        else if (kind === 'both') out.push(...(block.ours || []), ...(block.theirs || []))
        else if (kind === 'custom') out.push(...String(choice?.text ?? '').split('\n'))
        else out.push(...source.slice(block.startLine - 1, block.endLine))
        i = block.endLine
      }
      return out.join('\n')
    }

    // 找到冲突段在一侧完整文件里的行范围（1-based，闭区间），用于高亮。
    function locateConflictRange(lines, needle, hint) {
      if (!needle || needle.length === 0) return null
      const n = needle.length
      let best = -1
      let bestDist = Infinity
      for (let i = 0; i + n <= lines.length; i += 1) {
        let same = true
        for (let j = 0; j < n; j += 1) {
          if (lines[i + j] !== needle[j]) { same = false; break }
        }
        if (!same) continue
        const dist = Math.abs(i - hint)
        if (dist < bestDist) { bestDist = dist; best = i }
        if (dist === 0) break
      }
      return best < 0 ? null : [best + 1, best + n]
    }

    // 用 LCS 找出新文件相对旧文件被改动的行（1-based）。文件过大（>800 万格）放弃着色防卡顿。
    function changedLineSet(oldLines, newLines) {
      const changed = new Set()
      if (!newLines || newLines.length === 0) return changed
      if (!oldLines || oldLines.length === 0) {
        for (let i = 1; i <= newLines.length; i += 1) changed.add(i)
        return changed
      }
      const n = oldLines.length
      const m = newLines.length
      if (n * m > 8_000_000) return changed
      const width = m + 1
      const table = new Uint16Array((n + 1) * width)
      for (let i = n - 1; i >= 0; i -= 1) {
        const row = i * width
        const next = row + width
        for (let j = m - 1; j >= 0; j -= 1) {
          if (oldLines[i] === newLines[j]) table[row + j] = table[next + j + 1] + 1
          else {
            const down = table[next + j]
            const right = table[row + j + 1]
            table[row + j] = down >= right ? down : right
          }
        }
      }
      let i = 0
      let j = 0
      while (i < n && j < m) {
        if (oldLines[i] === newLines[j]) { i += 1; j += 1; continue }
        const down = table[(i + 1) * width + j]
        const right = table[i * width + j + 1]
        if (down >= right) i += 1
        else { changed.add(j + 1); j += 1 }
      }
      while (j < m) { changed.add(j + 1); j += 1 }
      return changed
    }

    function FullFileMerge({ data, blocks, choices, onChoice, onCustom }) {
      const [editing, setEditing] = useState(null)
      const [draft, setDraft] = useState('')
      const [activeBlock, setActiveBlock] = useState(0)
      const oursScrollRef = useRef(null)
      const resultScrollRef = useRef(null)
      const theirsScrollRef = useRef(null)
      const barRefs = useRef(new Map())
      const syncLockRef = useRef(false)
      const syncTimerRef = useRef(null)

      useEffect(() => () => {
        if (syncTimerRef.current) clearTimeout(syncTimerRef.current)
      }, [])
      useEffect(() => {
        setEditing(null)
        setActiveBlock(0)
      }, [data.path])
      useEffect(() => {
        if (blocks.length === 0) setActiveBlock(0)
        else setActiveBlock(current => Math.min(current, blocks.length - 1))
      }, [blocks.length])

      const oursLines = data.sides?.ours === null || data.sides?.ours === undefined ? null : splitMergeLines(data.sides.ours)
      const theirsLines = data.sides?.theirs === null || data.sides?.theirs === undefined ? null : splitMergeLines(data.sides.theirs)
      const baseLines = typeof data.sides?.base === 'string' ? splitMergeLines(data.sides.base) : null
      const source = splitMergeLines(data.content || '')

      const { oursMarks, theirsMarks, oursChanged, theirsChanged, oursRanges, theirsRanges } = useMemo(() => {
        const oMarks = new Set()
        const tMarks = new Set()
        const oRanges = new Map()
        const tRanges = new Map()
        for (const block of blocks) {
          const hint = Math.max(0, block.startLine - 2)
          const oursRange = oursLines ? locateConflictRange(oursLines, block.ours || [], hint) : null
          if (oursRange) {
            oRanges.set(block.index, oursRange)
            for (let l = oursRange[0]; l <= oursRange[1]; l += 1) oMarks.add(l)
          }
          const theirsRange = theirsLines ? locateConflictRange(theirsLines, block.theirs || [], hint) : null
          if (theirsRange) {
            tRanges.set(block.index, theirsRange)
            for (let l = theirsRange[0]; l <= theirsRange[1]; l += 1) tMarks.add(l)
          }
        }
        const oChanged = baseLines && oursLines ? changedLineSet(baseLines, oursLines) : new Set()
        const tChanged = baseLines && theirsLines ? changedLineSet(baseLines, theirsLines) : new Set()
        return { oursMarks: oMarks, theirsMarks: tMarks, oursChanged: oChanged, theirsChanged: tChanged, oursRanges: oRanges, theirsRanges: tRanges }
      }, [data.sides?.base, data.sides?.ours, data.sides?.theirs, blocks])

      // 三栏滚动同步：按各自可滚动比例联动垂直 + 水平滚动。
      const syncScrollFrom = sourceRef => {
        if (syncLockRef.current) return
        const el = sourceRef.current
        if (!el) return
        syncLockRef.current = true
        const maxY = el.scrollHeight - el.clientHeight
        const maxX = el.scrollWidth - el.clientWidth
        const ratioY = maxY > 0 ? el.scrollTop / maxY : 0
        const ratioX = maxX > 0 ? el.scrollLeft / maxX : 0
        for (const ref of [oursScrollRef, resultScrollRef, theirsScrollRef]) {
          const target = ref.current
          if (!target || target === el) continue
          target.scrollTop = ratioY * Math.max(0, target.scrollHeight - target.clientHeight)
          target.scrollLeft = ratioX * Math.max(0, target.scrollWidth - target.clientWidth)
        }
        if (syncTimerRef.current) clearTimeout(syncTimerRef.current)
        syncTimerRef.current = setTimeout(() => { syncLockRef.current = false }, 80)
      }

      const goToBlock = step => {
        if (blocks.length === 0) return
        const next = (Math.min(activeBlock, blocks.length - 1) + step + blocks.length) % blocks.length
        setActiveBlock(next)
        const bar = barRefs.current.get(next)
        const container = resultScrollRef.current
        if (!bar || !container) return
        const top = bar.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop - 12
        container.scrollTo({ top: Math.max(0, top), behavior: 'smooth' })
      }

      const rows = []
      const byStart = new Map(blocks.map(block => [block.startLine - 1, block]))
      let lineNo = 0
      for (let i = 0; i < source.length;) {
        const block = byStart.get(i)
        if (!block) {
          lineNo += 1
          rows.push({ k: 'line', no: lineNo, text: source[i] })
          i += 1
          continue
        }
        const choice = choices?.[block.index] || { choice: '', text: '' }
        const kind = choice.choice || ''
        let picked = null
        if (kind === 'ours') picked = block.ours || []
        else if (kind === 'theirs') picked = block.theirs || []
        else if (kind === 'both') picked = [...(block.ours || []), ...(block.theirs || [])]
        else if (kind === 'custom') picked = String(choice.text ?? '').split('\n')
        rows.push({ k: 'bar', block, kind })
        if (editing === block.index) rows.push({ k: 'editor', block })
        if (picked) {
          if (picked.length === 0) rows.push({ k: 'removed', block, kind })
          for (const text of picked) {
            lineNo += 1
            rows.push({ k: 'block', no: lineNo, text, blockIndex: block.index, tone: kind })
          }
        } else {
          rows.push({ k: 'placeholder', block })
        }
        i = block.endLine
      }

      // 中间结果的来源与两侧引用标注：
      // - 冲突块：选中的那一侧在左右栏标箭头+本侧颜色（已采用）；未选中的冲突段保持琥珀色。
      // - 普通上下文行：和 base 相比只在某一侧变了的行，中栏按来源着色，并在该侧行号前标 ← / →。
      const usedOurs = new Set()
      const usedTheirs = new Set()
      const rangeToSet = (range, target) => {
        if (range) for (let l = range[0]; l <= range[1]; l += 1) target.add(l)
      }
      for (const block of blocks) {
        const kind = choices?.[block.index]?.choice || ''
        if (kind === 'ours' || kind === 'both') rangeToSet(oursRanges.get(block.index), usedOurs)
        if (kind === 'theirs' || kind === 'both') rangeToSet(theirsRanges.get(block.index), usedTheirs)
      }
      const findLineFrom = (lines, from, text) => {
        if (!lines) return -1
        for (let i = Math.max(0, from); i < lines.length; i += 1) if (lines[i] === text) return i
        return -1
      }
      let oursCursor = 0
      let theirsCursor = 0
      for (const row of rows) {
        if (row.k === 'bar') {
          const oRange = oursRanges.get(row.block.index)
          if (oRange && oursCursor < oRange[1]) oursCursor = oRange[1]
          const tRange = theirsRanges.get(row.block.index)
          if (tRange && theirsCursor < tRange[1]) theirsCursor = tRange[1]
          continue
        }
        if (row.k !== 'line') continue
        const oi = findLineFrom(oursLines, oursCursor, row.text)
        const ti = findLineFrom(theirsLines, theirsCursor, row.text)
        const oNo = oi >= 0 ? oi + 1 : null
        const tNo = ti >= 0 ? ti + 1 : null
        if (oi >= 0) oursCursor = oi + 1
        if (ti >= 0) theirsCursor = ti + 1
        const oCh = oNo !== null && oursChanged.has(oNo)
        const tCh = tNo !== null && theirsChanged.has(tNo)
        let from = ''
        if (oNo !== null && tNo === null) from = 'ours'
        else if (tNo !== null && oNo === null) from = 'theirs'
        else if (oCh && !tCh) from = 'ours'
        else if (tCh && !oCh) from = 'theirs'
        else if (oCh && tCh) from = 'both'
        if (from) row.from = from
        if ((from === 'ours' || from === 'both') && oNo !== null) usedOurs.add(oNo)
        if ((from === 'theirs' || from === 'both') && tNo !== null) usedTheirs.add(tNo)
      }

      function startEdit(block) {
        if (editing === block.index) {
          setEditing(null)
          return
        }
        const choice = choices?.[block.index]
        let initial
        if (choice?.choice === 'custom') initial = choice.text ?? ''
        else if (choice?.choice === 'ours') initial = (block.ours || []).join('\n')
        else if (choice?.choice === 'theirs') initial = (block.theirs || []).join('\n')
        else initial = [...(block.ours || []), ...(block.theirs || [])].join('\n')
        setDraft(initial)
        setEditing(block.index)
        setActiveBlock(block.index)
      }

      const blockButtons = (block, kind) => h('span', { className: 'cc-mf-btns' },
        h('button', {
          type: 'button',
          className: 'cc-mf-btn' + (kind === 'ours' ? ' is-active' : ''),
          title: '用当前分支（左侧）这段替换合并结果',
          onClick: () => { setActiveBlock(block.index); onChoice(block.index, 'ours') },
        }, '采用当前'),
        h('button', {
          type: 'button',
          className: 'cc-mf-btn' + (kind === 'theirs' ? ' is-active' : ''),
          title: '用传入分支（右侧）这段替换合并结果',
          onClick: () => { setActiveBlock(block.index); onChoice(block.index, 'theirs') },
        }, '采用传入'),
        h('button', {
          type: 'button',
          className: 'cc-mf-btn' + (kind === 'both' ? ' is-active' : ''),
          title: '当前和传入两侧内容都保留',
          onClick: () => { setActiveBlock(block.index); onChoice(block.index, 'both') },
        }, '两侧都保留'),
        h('button', {
          type: 'button',
          className: 'cc-mf-btn' + (kind === 'custom' ? ' is-active' : ''),
          title: '直接编辑这一段',
          onClick: () => startEdit(block),
        }, editing === block.index ? '收起编辑' : kind === 'custom' ? '手改这段' : '编辑这段'))

      const plainLine = (key, no, text, extraClass, arrow, gutter) => h('div', { key, className: 'cc-mf-line' + (extraClass || '') },
        gutter ? h('span', { className: 'cc-mf-use', 'aria-hidden': true }, arrow || '') : null,
        h('span', { className: 'cc-mf-no' }, no),
        h('span', { className: 'cc-mf-text' }, text === '' ? ' ' : text))

      const sideColumn = (tone, title, lines, marks, changed, used, scrollRef) => h('div', { className: 'cc-mf-col', 'data-tone': tone },
        h('div', { className: 'cc-mf-head' },
          h('span', { className: 'cc-mf-dot' }),
          h('strong', null, title),
          h('span', { className: 'cc-mf-meta' }, lines ? `${lines.length} 行` : '不可用'),
          h('span', { className: 'cc-mf-meta cc-mf-meta-right' }, used?.size ? `引用 ${used.size} 行` : '')),
        h('div', {
          className: 'cc-mf-scroll',
          ref: scrollRef,
          onScroll: () => syncScrollFrom(scrollRef),
        },
        lines
          ? lines.map((text, index) => {
            const no = index + 1
            const isUsed = used?.has(no)
            const cls = (marks.has(no) ? ' is-conflict' : '')
              + (changed.has(no) ? ' is-changed' : '')
              + (isUsed ? ' is-used' : '')
            return plainLine(index, no, text, cls, isUsed ? (tone === 'ours' ? '→' : '←') : '', true)
          })
          : h('div', { className: 'cc-mf-empty' }, '这一侧没有完整文件内容（文件可能是新增/删除或未能读取），只能通过冲突块处理。')))

      const chosenCount = blocks.filter(block => choices?.[block.index]?.choice).length
      const activeIndex = blocks.length ? Math.min(activeBlock, blocks.length - 1) : 0

      return h('div', { className: 'cc-mf-wrap' },
        h('div', { className: 'cc-mf-nav' },
          h('div', { className: 'cc-mf-legend' },
            h('span', { className: 'cc-mf-legend-item' }, h('i', { className: 'is-changed-ours' }), '当前改动'),
            h('span', { className: 'cc-mf-legend-item' }, h('i', { className: 'is-changed-theirs' }), '传入改动'),
            h('span', { className: 'cc-mf-legend-item' }, h('i', { className: 'is-conflict-mark' }), '冲突段'),
            h('span', { className: 'cc-mf-legend-item cc-mf-legend-arrow' }, '→ / ←', ' 中间已引用此侧'),
            baseLines ? null : h('span', { className: 'cc-mf-legend-note' }, '缺少共同祖先，只标冲突段')),
          h('div', { className: 'cc-mf-nav-actions' },
            h('span', { className: 'cc-mf-nav-count' }, blocks.length ? `冲突 ${activeIndex + 1} / ${blocks.length}` : '无冲突'),
            h('button', {
              type: 'button',
              className: 'cc-mf-nav-btn',
              disabled: blocks.length <= 1,
              onClick: () => goToBlock(-1),
              title: '跳到上一处冲突',
            }, '↑ 上一处'),
            h('button', {
              type: 'button',
              className: 'cc-mf-nav-btn',
              disabled: blocks.length <= 1,
              onClick: () => goToBlock(1),
              title: '跳到下一处冲突',
            }, '下一处 ↓'))),
        h('div', { className: 'cc-mf' },
          sideColumn('ours', '当前分支', oursLines, oursMarks, oursChanged, usedOurs, oursScrollRef),
          h('div', { className: 'cc-mf-col', 'data-tone': 'result' },
            h('div', { className: 'cc-mf-head' },
              h('strong', null, '合并结果'),
              h('span', { className: 'cc-mf-meta' }, `${lineNo} 行 · 点按钮替换或编辑这段`),
              h('span', { className: 'cc-mf-meta cc-mf-meta-right' }, `${chosenCount}/${blocks.length} 处已选`)),
            h('div', {
              className: 'cc-mf-scroll',
              ref: resultScrollRef,
              onScroll: () => syncScrollFrom(resultScrollRef),
            }, rows.map((row, index) => {
              if (row.k === 'bar') {
                return h('div', {
                  key: index,
                  ref: el => {
                    if (el) barRefs.current.set(row.block.index, el)
                    else barRefs.current.delete(row.block.index)
                  },
                  className: 'cc-mf-bar' + (activeIndex === row.block.index ? ' is-current' : ''),
                  'data-kind': row.kind || 'none',
                },
                h('span', { className: 'cc-mf-bar-label' }, `冲突 ${row.block.index + 1}`),
                row.kind
                  ? h('span', { className: 'cc-mf-bar-choice' }, MERGE_CHOICE_LABELS[row.kind] || row.kind)
                  : h('span', { className: 'cc-mf-bar-choice is-empty' }, `文件第 ${row.block.startLine}-${row.block.endLine} 行 · 未选择`),
                blockButtons(row.block, row.kind))
              }
              if (row.k === 'editor') {
                return h('div', { key: index, className: 'cc-mf-editor-wrap' },
                  h('textarea', {
                    className: 'cc-mf-editor',
                    value: draft,
                    rows: Math.max(4, Math.min(24, draft.split('\n').length + 1)),
                    spellCheck: false,
                    'aria-label': `第 ${row.block.index + 1} 处冲突的自定义结果`,
                    onChange: event => setDraft(event.target.value),
                    onKeyDown: event => {
                      if (event.key !== 'Tab') return
                      event.preventDefault()
                      const input = event.target
                      const at = input.selectionStart
                      const next = draft.slice(0, at) + '    ' + draft.slice(input.selectionEnd)
                      setDraft(next)
                      requestAnimationFrame(() => {
                        input.selectionStart = at + 4
                        input.selectionEnd = at + 4
                      })
                    },
                  }),
                  h('div', { className: 'cc-mf-editor-actions' },
                    h(Button, { size: 'sm', onClick: () => setEditing(null) }, '取消'),
                    h(Button, {
                      size: 'sm',
                      tone: 'primary',
                      onClick: () => {
                        onCustom(row.block.index, draft)
                        setEditing(null)
                      },
                    }, '保存这段')))
              }
              if (row.k === 'removed') {
                return h('div', { key: index, className: 'cc-mf-removed' },
                  `冲突 ${row.block.index + 1} · ${MERGE_CHOICE_LABELS[row.kind] || row.kind}：这一侧没有内容，这几行被删除`)
              }
              if (row.k === 'placeholder') {
                return h('div', { key: index, className: 'cc-mf-placeholder' },
                  h('span', null, `冲突 ${row.block.index + 1} 还没选择（当前 ${row.block.ours?.length || 0} 行 / 传入 ${row.block.theirs?.length || 0} 行）：点上方按钮让这段内容进入合并结果，或点「编辑这段」自己写。`))
              }
              if (row.k === 'block') {
                return plainLine(index, row.no, row.text, ` cc-mf-block-line is-${row.tone}`, '', false)
              }
              return plainLine(index, row.no, row.text, row.from ? ` is-from-${row.from}` : '', '', false)
            }))),
          sideColumn('theirs', '传入分支', theirsLines, theirsMarks, theirsChanged, usedTheirs, theirsScrollRef)))
    }

    function ConflictsPane({
      repo, conflictFiles, conflictState, choices, busy,
      onSelect, onChoice, onCustom, onApply, onAi, onWhole, onSetAll, onManual,
      onRebase, rebaseBusy,
    }) {
      const sequence = repo.sequence || (repo.rebaseInProgress ? 'rebase' : null)
      const sequenceHint = sequence ? SEQUENCE_HINTS[sequence] : null
      const unfinished = Boolean(sequence) && (repo.counts?.conflicted || 0) === 0
      const [focus, setFocus] = useRemembered('conflicts.focus', false)
      const [manualDraft, setManualDraft] = useRemembered('conflicts.manualDraft', null)
      const [manualBusy, setManualBusy] = useState(false)
      useEffect(() => {
        if (conflictFiles.length > 0) return
        setFocus(false)
        setManualDraft(null)
      }, [conflictFiles.length])
      useEffect(() => {
        // Editing a manual merge draft survives switching plugins; only
        // selecting another conflicted file clears it.
        if (!conflictsRuntime.draftReady) {
          conflictsRuntime.draftReady = true
          conflictsRuntime.draftPath = conflictState?.path ?? null
          return
        }
        if (conflictsRuntime.draftPath === (conflictState?.path ?? null)) return
        conflictsRuntime.draftPath = conflictState?.path ?? null
        setManualDraft(null)
      }, [conflictState?.path])
      async function applyManualDraft() {
        if (manualDraft === null || !conflictState?.path || manualBusy) return
        setManualBusy(true)
        try {
          const ok = await onManual?.(manualDraft)
          if (ok !== false) setManualDraft(null)
        } finally {
          setManualBusy(false)
        }
      }
      useEffect(() => {
        if (!focus) return undefined
        const onKey = event => {
          if (event.key !== 'Escape') return
          const target = event.target
          // 自定义输入框里按 Esc 只退出输入，不直接收起放大页面。
          if (target && typeof target.closest === 'function' && target.closest('textarea, input')) return
          setFocus(false)
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [focus])
      const queue = repo.sequenceQueue || []
      const rebaseBanner = sequenceHint
        ? h('div', { className: 'cc-rebase-banner' },
          h(Icon, { name: 'alert', size: 15 }),
          h('div', { className: 'cc-rebase-copy' },
            h('b', null, sequenceHint.title),
            h('span', null, sequenceHint.body),
            queue.length > 1
              ? h('span', { className: 'cc-rebase-queue' },
                `队列里还有 ${queue.length} 个提交：${queue.slice(0, 3).map(item => `${item.hash.slice(0, 7)} ${item.subject}`).join(' → ')}${queue.length > 3 ? ' …' : ''}。解决完当前这个会接着套下一个，同一个文件可能再次冲突。`)
              : null),
          h('div', { className: 'cc-inline-actions' },
            h(Button, { size: 'sm', disabled: rebaseBusy, onClick: () => onRebase?.('abort') }, `中止${SEQUENCE_LABELS[sequence]}`),
            sequence === 'merge' ? null : h(Button, {
              size: 'sm',
              tone: 'primary',
              disabled: rebaseBusy || !unfinished,
              title: unfinished ? undefined : '先把冲突文件都标记为已解决',
              onClick: () => onRebase?.('continue', { push: sequence === 'cherry-pick' }),
            }, rebaseBusy ? '处理中…' : (sequenceHint.continueLabel || sequenceHint.title))))
        : null

      if (conflictFiles.length === 0) {
        return h('div', { className: 'cc-conflict-wrap' }, rebaseBanner,
          h(Empty, { icon: 'check', title: '没有待解决的冲突', children: '这个仓库当前没有未合并的文件。' }))
      }
      const data = conflictState?.data
      const blocks = data?.blocks || []
      const allChosen = blocks.length > 0 && blocks.every(block => choices[block.index]?.choice)
      const list = h('div', { className: 'cc-conflict-list' },
        h('div', { className: 'cc-conflict-list-head' },
          h('span', null, `${conflictFiles.length} 个冲突文件`),
          h('span', { className: 'cc-muted' }, repo.kind === 'git' ? 'Git' : 'SVN')),
        conflictFiles.map(file => h('button', {
          type: 'button',
          key: file.path,
          className: 'cc-conflict-file' + (conflictState?.path === file.path ? ' is-active' : ''),
          onClick: () => onSelect(file.path),
          title: file.path,
        },
        h('span', { className: 'cc-conflict-file-icon' }, h(Icon, { name: 'alert', size: 14 })),
        // A Java class name is longer than the column, so both lines wrap instead
        // of clipping: "…Ord…" tells nobody which file is conflicted.
        h('span', { className: 'cc-conflict-file-name' }, shortPath(file.path)),
        h('span', { className: 'cc-conflict-file-dir' }, dirOf(file.path)))))

      let body
      if (!conflictState) {
        body = h(Empty, { icon: 'alert', title: '选择一个冲突文件' })
      } else if (conflictState.loading) {
        body = h('div', { className: 'cc-center' }, h(Spinner, { label: '读取冲突…' }))
      } else if (conflictState.error) {
        body = h('div', { className: 'cc-banner cc-banner-error' },
          h(Icon, { name: 'alert', size: 16 }), h('span', null, conflictState.error))
      } else {
        const head = h('div', { className: 'cc-conflict-head' },
          h('div', { className: 'cc-conflict-title' },
            h('h3', null, shortPath(data.path)),
            // 只给文件名时，几个模块里同名的 *Action.java 分不出来，所以同时把
            // 相对路径完整摊开（可折行，不裁剪）。
            h('p', { className: 'cc-conflict-path', title: data.path }, data.path),
            h('p', null, `${blocks.length} 处冲突${data.binary ? ' · 二进制文件' : ''}${data.tooLarge ? ' · 内容较长，已截断' : ''}`)),
          h('div', { className: 'cc-conflict-head-actions' },
            h(Button, {
              size: 'sm',
              icon: 'file',
              onClick: () => setManualDraft(mergePreviewText(data, blocks, choices)),
              disabled: Boolean(busy) || !data || data.binary || data.tooLarge,
              title: data?.tooLarge ? '文件大于 1.5MB，无法在面板中编辑'
                : data?.binary ? '二进制文件不支持手动编辑' : '直接编辑整份文件（像 IDEA 一样手改后应用）',
            }, '手动编辑'),
            h(Button, {
              size: 'sm',
              icon: focus ? 'shrink' : 'expand',
              onClick: () => setFocus(value => !value),
              title: focus ? '退出放大（Esc）' : '全宽放大处理当前冲突文件',
            }, focus ? '退出放大' : '放大处理'),
            h(Button, {
              size: 'sm', icon: 'sparkle', tone: 'ai', onClick: onAi,
              disabled: Boolean(busy) || data.binary || blocks.length === 0,
            }, 'AI 帮我解决')))

        const notice = data.binary || blocks.length === 0
          ? h('div', { className: 'cc-banner cc-banner-warn' },
            h(Icon, { name: 'alert', size: 16 }),
            h('span', null, data.binary ? '这是二进制文件，无法逐段合并。请选择整文件版本。' : '没有找到可解析的文本冲突块。可以整文件采用某一侧，或手动编辑。'),
            h('div', { className: 'cc-inline-actions' },
              h(Button, { size: 'sm', onClick: () => onWhole('ours'), disabled: Boolean(busy) }, '整文件采用当前'),
              h(Button, { size: 'sm', onClick: () => onWhole('theirs'), disabled: Boolean(busy) }, '整文件采用传入')))
          : h('div', { className: 'cc-conflict-tools' },
            h('span', { className: 'cc-conflict-tools-hint cc-muted' }, allChosen ? '所有冲突都已选择' : '逐段选择保留哪一侧'),
            h('div', { className: 'cc-inline-actions cc-conflict-tools-actions' },
              h(Button, { size: 'sm', onClick: () => onSetAll('ours') }, '全部采用当前'),
              h(Button, { size: 'sm', onClick: () => onSetAll('theirs') }, '全部采用传入')))

        const hasWholeSides = Boolean(data.sides && (typeof data.sides.ours === 'string' || typeof data.sides.theirs === 'string'))
        const blockNodes = hasWholeSides && !data.binary && blocks.length > 0
          ? h(FullFileMerge, { data, blocks, choices, onChoice, onCustom })
          : blocks.map(block => h(ConflictBlock, {
            key: block.index,
            block,
            choice: choices[block.index] || { choice: '', text: '' },
            onChoice: choice => onChoice(block.index, choice),
            onCustom: text => onCustom(block.index, text),
          }))

        const footer = h('div', { className: 'cc-conflict-footer' },
          h('div', { className: 'cc-muted' },
            data.sides?.base ? '已读取共同祖先版本，AI 会同时参考三方内容。' : '按行合并时保留文件原有换行风格。'),
          h('div', { className: 'cc-inline-actions' },
            h(Button, {
              onClick: () => onApply(true, 'theirs'),
              disabled: Boolean(busy) || blocks.length === 0,
              title: '不用逐段选，把这个文件所有冲突都采用传入分支（右侧）并直接标记已解决',
            }, '全部采用传入并应用'),
            h(Button, {
              onClick: () => onApply(false),
              disabled: !allChosen || Boolean(busy),
            }, busy === 'resolve' ? '应用中…' : '仅应用'),
            h(Button, {
              tone: 'primary', icon: 'check', onClick: () => onApply(true),
              disabled: !allChosen || Boolean(busy),
            }, busy === 'resolve' ? '应用中…' : '应用并标记已解决')))

        body = h('div', { className: 'cc-conflict-body' },
          h('div', { className: 'cc-conflict-inner' }, head, notice, blockNodes),
          footer)
      }

      const manualMarkers = manualDraft === null ? 0
        : (manualDraft.match(/^<<<<<<< /gm) || []).length
          + (manualDraft.match(/^>>>>>>> /gm) || []).length
      const manualOverlay = manualDraft === null ? null
        : h('div', { className: 'cc-manual-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': '手动编辑冲突文件' },
          h('div', { className: 'cc-manual-card' },
            h('div', { className: 'cc-manual-head' },
              h('div', { className: 'cc-manual-title' },
                h('strong', null, '手动编辑冲突文件'),
                h('span', { className: 'cc-manual-path', title: data?.path }, data?.path || '')),
              h('div', { className: 'cc-inline-actions' },
                h(Button, { size: 'sm', onClick: () => setManualDraft(null), disabled: manualBusy || busy === 'resolve' }, '取消'),
                h(Button, {
                  size: 'sm', tone: 'primary', icon: 'check',
                  onClick: applyManualDraft,
                  disabled: manualBusy || busy === 'resolve' || manualMarkers > 0,
                  title: manualMarkers > 0 ? '先删掉剩余的冲突标记' : undefined,
                }, busy === 'resolve' || manualBusy ? '应用中…' : '应用并标记已解决'))),
            h('div', { className: 'cc-manual-bar ' + (manualMarkers > 0 ? 'is-warn' : 'is-ok') },
              h('span', null, manualMarkers > 0
                ? `还有 ${manualMarkers} 行冲突标记（<<<<<<< 或 >>>>>>>），删掉标记并整理好代码后才能应用。`
                : '没有残留冲突标记，可以应用并标记为已解决。'),
              h('span', { className: 'cc-manual-hint' }, '整份文件可直接改，Tab 缩进 4 空格，Esc 取消')),
            h('textarea', {
              className: 'cc-manual-input',
              value: manualDraft,
              onChange: event => setManualDraft(event.target.value),
              onKeyDown: event => {
                if (event.key === 'Escape') {
                  event.preventDefault()
                  event.stopPropagation()
                  if (!manualBusy && busy !== 'resolve') setManualDraft(null)
                  return
                }
                if (event.key !== 'Tab') return
                event.preventDefault()
                const input = event.target
                const start = input.selectionStart
                const end = input.selectionEnd
                const next = manualDraft.slice(0, start) + '    ' + manualDraft.slice(end)
                setManualDraft(next)
                requestAnimationFrame(() => {
                  input.selectionStart = start + 4
                  input.selectionEnd = start + 4
                })
              },
              spellCheck: false,
              'aria-label': '冲突文件内容',
            })))

      return h('div', { className: 'cc-conflict-wrap' + (focus ? ' cc-conflict-focus' : '') },
        rebaseBanner,
        h('div', { className: 'cc-conflicts' }, focus ? null : list, body),
        manualOverlay)
    }

    // IDEA 风格三栏合并：左 = 当前分支，中 = 合并结果（可直接编辑），右 = 传入分支。
    // 点左右两侧的「采用」会把那一侧整块放进中间结果；直接在中间改则记为自定义。
    function ConflictBlock({ block, choice, onChoice, onCustom }) {
      const [full, setFull] = useState(false)
      const selected = choice?.choice || ''
      const ours = block.ours || []
      const theirs = block.theirs || []
      const both = [...ours, ...theirs]
      const resultText = selected === 'ours' ? ours.join('\n')
        : selected === 'theirs' ? theirs.join('\n')
          : selected === 'both' ? both.join('\n')
            : selected === 'custom' ? (choice?.text ?? '')
              : ''
      const resultLines = Math.max(3, Math.min(16, (resultText || '').split('\n').length))
      const choiceLabel = selected === 'ours' ? '采用当前'
        : selected === 'theirs' ? '采用传入'
          : selected === 'both' ? '两侧都保留'
            : selected === 'custom' ? '手动合并' : ''
      const sideLines = (lines, startLine) => (lines.length ? lines : ['（这一侧没有内容）'])
        .map((line, index) => h('div', { className: 'cc-code-line', key: index },
          h('span', { className: 'cc-line-no' }, startLine + index),
          h('span', { className: 'cc-line-text' }, line || ' ')))
      return h('section', {
        className: 'cc-block' + (selected ? ' is-chosen' : '') + (full ? ' cc-block-full' : ''),
        'aria-label': `第 ${block.index + 1} 处冲突`,
      },
      h('div', { className: 'cc-block-head' },
        h('span', { className: 'cc-block-index' }, `冲突 ${block.index + 1}`),
        h('span', { className: 'cc-muted' }, `文件第 ${block.startLine}-${block.endLine} 行`),
        selected
          ? h('span', { className: 'cc-block-choice' }, choiceLabel)
          : h('span', { className: 'cc-block-choice cc-block-choice-empty' }, '未选择，点左侧采用或直接编辑中间结果'),
        h('button', {
          type: 'button',
          className: 'cc-block-full-toggle' + (full ? ' is-active' : ''),
          onClick: () => setFull(v => !v),
          title: full ? '恢复到固定高度' : '展开整块内容，显示全部行',
        }, full ? '收起' : '看全文')),
      h('div', { className: 'cc-merge' },
        h('div', { className: 'cc-merge-pane', 'data-tone': 'ours' },
          h('div', { className: 'cc-merge-label' },
            h('span', { className: 'cc-side-dot', 'aria-hidden': true }),
            h('span', { className: 'cc-merge-name' }, `当前分支${block.labels?.ours ? ` · ${block.labels.ours}` : ''}`),
            h('button', {
              type: 'button',
              className: 'cc-merge-apply' + (selected === 'ours' ? ' is-active' : ''),
              onClick: () => onChoice('ours'),
              title: '把当前分支这一侧的内容放进中间结果',
            }, '采用 →')),
          h('pre', { className: 'cc-merge-code' }, sideLines(ours, block.oursStartLine))),
        h('div', { className: 'cc-merge-pane', 'data-tone': 'result' },
          h('div', { className: 'cc-merge-label' },
            h('span', { className: 'cc-merge-name' }, '合并结果'),
            h('span', { className: 'cc-merge-tip' }, '可直接编辑'),
            h('button', {
              type: 'button',
              className: 'cc-merge-apply' + (selected === 'both' ? ' is-active' : ''),
              onClick: () => onChoice('both'),
              title: '当前和传入两侧的内容都保留',
            }, '两侧都保留')),
          h('textarea', {
            className: 'cc-merge-editor',
            value: resultText,
            rows: full ? Math.max(resultLines, resultText.split('\n').length + 1) : resultLines,
            onChange: event => onCustom(event.target.value),
            onKeyDown: event => {
              if (event.key !== 'Tab') return
              event.preventDefault()
              const input = event.target
              const at = input.selectionStart
              const next = resultText.slice(0, at) + '    ' + resultText.slice(input.selectionEnd)
              onCustom(next)
              requestAnimationFrame(() => {
                input.selectionStart = at + 4
                input.selectionEnd = at + 4
              })
            },
            placeholder: '点左侧「采用」或右侧「采用」，也可以直接在这里写合并结果…',
            spellCheck: false,
            'aria-label': `第 ${block.index + 1} 处冲突的合并结果`,
          })),
        h('div', { className: 'cc-merge-pane', 'data-tone': 'theirs' },
          h('div', { className: 'cc-merge-label' },
            h('span', { className: 'cc-merge-name' }, `传入分支${block.labels?.theirs ? ` · ${block.labels.theirs}` : ''}`),
            h('button', {
              type: 'button',
              className: 'cc-merge-apply' + (selected === 'theirs' ? ' is-active' : ''),
              onClick: () => onChoice('theirs'),
              title: '把传入分支这一侧的内容放进中间结果',
            }, '← 采用')),
          h('pre', { className: 'cc-merge-code' }, sideLines(theirs, block.theirsStartLine)))),
      block.base?.length ? h('details', { className: 'cc-base' },
        h('summary', null, `共同祖先（${block.base.length} 行）`),
        h(SideCode, { tone: 'base', label: 'BASE', lines: block.base, startLine: block.baseStartLine || 1 })) : null)
    }

    function SideCode({ tone, label, lines, startLine }) {
      const safeLines = lines?.length ? lines : ['（这一侧没有内容）']
      return h('div', { className: 'cc-side', 'data-tone': tone },
        h('div', { className: 'cc-side-label' },
          h('span', { className: 'cc-side-dot', 'aria-hidden': true }), label),
        h('pre', { className: 'cc-side-code' },
          safeLines.map((line, index) => h('div', { className: 'cc-code-line', key: index },
            h('span', { className: 'cc-line-no' }, startLine + index),
            h('span', { className: 'cc-line-text' }, line || ' ')))))
    }

    // ---------------------------------------------------------------------
    // IDEA-style diff. Two columns, one fixed-height row per line pair, a line
    // number on each side, and a gutter that marks what happened to that row.
    // The panel used to print a unified patch, which forced the reader to
    // reconstruct the other side in their head. Unified mode stays one toggle
    // away because a narrow panel reads better as a single column.
    const SBS_ROW = 18
    const PATCH_STATUS = { added: '新增', deleted: '删除', renamed: '重命名', modified: '修改' }

    // The text a row is searched on. A rewritten row is matched on the new side
    // (that is what the reader is looking at); a deleted line only exists on the
    // old side. Counting one text per row keeps "3 / 17" stable across both
    // columns instead of listing every context line twice.
    function sbsHitText(row) {
      if (!row || row.kind === 'skip') return ''
      if (row.kind === 'del') return row.left ? row.left.text : ''
      return row.right ? row.right.text : (row.left ? row.left.text : '')
    }

    function activeHitRow(highlights) {
      if (!highlights || !highlights.needle || !highlights.counts) return -1
      const { counts, bases, active } = highlights
      for (let index = 0; index < counts.length; index += 1) {
        if (counts[index] === 0) continue
        if (active >= bases[index] && active < bases[index] + counts[index]) return index
      }
      return -1
    }

    function unifiedFromRows(rows) {
      const out = []
      for (const row of rows) {
        if (row.kind === 'skip') {
          out.push({ kind: 'skip', text: `省略 ${row.count} 行未改动`, no: null })
        } else if (row.kind === 'ctx') {
          out.push({ kind: 'ctx', text: row.left?.text ?? '', no: row.right?.no ?? row.left?.no ?? null })
        } else if (row.kind === 'change') {
          out.push({ kind: 'del', text: row.left?.text ?? '', no: row.left?.no ?? null })
          out.push({ kind: 'add', text: row.right?.text ?? '', no: row.right?.no ?? null })
        } else if (row.kind === 'del') {
          out.push({ kind: 'del', text: row.left?.text ?? '', no: row.left?.no ?? null })
        } else {
          out.push({ kind: 'add', text: row.right?.text ?? '', no: row.right?.no ?? null })
        }
      }
      return out
    }

    // #region word-diff
    // A changed row used to be painted as one solid red / green strip, so a
    // one-character edit in a long Java line read like the whole line was
    // rewritten. Split both versions into word tokens (words, whitespace,
    // single punctuation), trim the shared head/tail and run an LCS on what is
    // left - the tokens outside the LCS are the ones that really changed.
    const WORD_TOKEN = /[\p{L}\p{N}_$]+|\s+|[^\p{L}\p{N}_$\s]/gu

    function wordTokens(text) {
      const out = []
      WORD_TOKEN.lastIndex = 0
      let match
      while ((match = WORD_TOKEN.exec(text))) {
        out.push({ v: match[0], s: match.index, e: match.index + match[0].length })
      }
      return out
    }

    function changedRanges(tokens, head, changed) {
      const out = []
      for (let index = 0; index < changed.length; index += 1) {
        if (!changed[index]) continue
        const token = tokens[head + index]
        const last = out[out.length - 1]
        if (last && last[1] >= token.s) last[1] = token.e
        else out.push([token.s, token.e])
      }
      return out
    }

    /** Character ranges that actually changed between two versions of a line. */
    function inlineWordDiff(left, right) {
      const a = String(left ?? '')
      const b = String(right ?? '')
      if (a === b) return { left: [], right: [] }
      // Minified or generated one-line files: the whole line is "changed" and
      // an LCS would cost seconds for no readable gain.
      if (a.length > 4_000 || b.length > 4_000) return { left: [], right: [] }
      const A = wordTokens(a)
      const B = wordTokens(b)
      let head = 0
      while (head < A.length && head < B.length && A[head].v === B[head].v) head += 1
      let tailA = A.length
      let tailB = B.length
      while (tailA > head && tailB > head && A[tailA - 1].v === B[tailB - 1].v) {
        tailA -= 1
        tailB -= 1
      }
      const na = tailA - head
      const nb = tailB - head
      if (na === 0 && nb === 0) return { left: [], right: [] }
      const changedA = new Array(na).fill(true)
      const changedB = new Array(nb).fill(true)
      if (na > 0 && nb > 0 && na * nb <= 160_000) {
        const dp = []
        for (let i = 0; i <= na; i += 1) dp.push(new Uint32Array(nb + 1))
        for (let i = na - 1; i >= 0; i -= 1) {
          for (let j = nb - 1; j >= 0; j -= 1) {
            dp[i][j] = A[head + i].v === B[head + j].v
              ? dp[i + 1][j + 1] + 1
              : Math.max(dp[i + 1][j], dp[i][j + 1])
          }
        }
        let i = 0
        let j = 0
        while (i < na && j < nb) {
          if (A[head + i].v === B[head + j].v) {
            changedA[i] = false
            changedB[j] = false
            i += 1
            j += 1
          } else if (dp[i + 1][j] >= dp[i][j + 1]) {
            i += 1
          } else {
            j += 1
          }
        }
      }
      return {
        left: changedRanges(A, head, changedA),
        right: changedRanges(B, head, changedB),
      }
    }

    /** Per-row changed ranges for both sides of a diff. */
    function computeRowEmphasis(rows) {
      const left = new Array(rows.length).fill(null)
      const right = new Array(rows.length).fill(null)
      if (rows.length > 30_000) return { left, right }
      rows.forEach((row, index) => {
        if (row.kind !== 'change') return
        const diff = inlineWordDiff(row.left?.text, row.right?.text)
        if (diff.left.length) left[index] = diff.left
        if (diff.right.length) right[index] = diff.right
      })
      return { left, right }
    }
    // #endregion word-diff

    function SbsBody({ rows, leftLabel, rightLabel, maxHeight = 520, renderTools, highlights, lang, emphasis }) {
      const leftRef = useRef(null)
      const rightRef = useRef(null)
      const gutterRef = useRef(null)
      const height = Math.min(Math.max(rows.length * SBS_ROW + 4, SBS_ROW * 3), maxHeight)
      const needle = highlights?.needle || ''
      const hitRow = activeHitRow(highlights)

      // Each column is its own text stream, so a block comment opened on one
      // line keeps colouring the next ones even though the rows interleave.
      const sideTokens = useMemo(() => {
        if (!lang) return null
        const pick = (side, row) => {
          if (row.kind === 'skip') return ''
          const cell = side === 'left' ? row.left : row.right
          return cell ? cell.text : ''
        }
        return {
          left: hlLines(rows.map(row => pick('left', row)), lang),
          right: hlLines(rows.map(row => pick('right', row)), lang),
        }
      }, [rows, lang])

      const changes = useMemo(() => {
        const list = []
        rows.forEach((row, index) => {
          if (row.kind === 'change' || row.kind === 'del' || row.kind === 'add') list.push(index)
        })
        return list
      }, [rows])

      const follow = useCallback(source => {
        const from = source === 'left' ? leftRef.current : rightRef.current
        const to = source === 'left' ? rightRef.current : leftRef.current
        if (!from || !to) return
        // Assigning an identical value does not fire a scroll event, so the two
        // panes cannot ping-pong each other.
        if (to.scrollTop !== from.scrollTop) to.scrollTop = from.scrollTop
        if (to.scrollLeft !== from.scrollLeft) to.scrollLeft = from.scrollLeft
        if (gutterRef.current) gutterRef.current.style.transform = `translateY(${-from.scrollTop}px)`
      }, [])
      const onLeftScroll = useCallback(() => follow('left'), [follow])
      const onRightScroll = useCallback(() => follow('right'), [follow])

      // Park a search hit a third of the way down, the way an editor jumps.
      useEffect(() => {
        if (hitRow < 0) return
        const pane = leftRef.current
        if (!pane) return
        const target = Math.max(0, hitRow * SBS_ROW - Math.round(pane.clientHeight / 3))
        if (Math.abs(pane.scrollTop - target) < 1) return
        pane.scrollTop = target
        follow('left')
      }, [hitRow, highlights?.active, follow])

      // Park the target row a third of the way down, the way an editor jumps.
      function jump(direction) {
        const pane = leftRef.current
        if (!pane || changes.length === 0) return
        const line = Math.floor(pane.scrollTop / SBS_ROW)
        const next = direction > 0
          ? changes.find(index => index > line)
          : [...changes].reverse().find(index => index < line)
        if (next === undefined) return
        pane.scrollTop = Math.max(0, next * SBS_ROW - Math.round(pane.clientHeight / 3))
        follow('left')
      }

      const column = (side, ref, handler) => h('div', {
        className: `cc-sbs-col is-${side}`,
        ref,
        onScroll: handler,
        style: { height },
      }, rows.map((row, index) => {
        const cell = side === 'left' ? row.left : row.right
        if (row.kind === 'skip') {
          return h('div', { className: 'cc-sbs-line is-skip', key: `${side}:${index}` },
            h('span', { className: 'cc-sbs-no' }, ''),
            h('span', { className: 'cc-sbs-text' }, side === 'left' ? `⋯ 省略 ${row.count} 行未改动` : ''))
        }
        // The right column owns the hit numbering; the left column lights up its
        // whole row so the two sides never disagree about which pair is current.
        const current = index === hitRow && side === 'right'
          ? highlights.active - highlights.bases[index]
          : -1
        const wordRanges = emphasis ? emphasis[side]?.[index] : null
        return h('div', {
          className: `cc-sbs-line is-${side} is-${row.kind}${cell ? '' : ' is-void'}`,
          key: `${side}:${index}`,
        },
        h('span', { className: 'cc-sbs-no' }, cell ? cell.no : ''),
        h('span', { className: 'cc-sbs-text' }, cell
          ? renderCode(cell.text, sideTokens ? sideTokens[side][index] : null, needle, {
            current,
            allCurrent: index === hitRow && side === 'left',
            emphasis: wordRanges || undefined,
            emphasisClass: side === 'left' ? 'cc-word-del' : 'cc-word-add',
          })
          : ''))
      }))

      return h('div', { className: 'cc-sbs-wrap' },
        h('div', { className: 'cc-sbs-bar' },
          h('div', { className: 'cc-sbs-heads' },
            h('span', { className: 'cc-sbs-tag is-old' }, leftLabel || '原版本'),
            h('span', { className: 'cc-sbs-gap' }),
            h('span', { className: 'cc-sbs-tag is-new' }, rightLabel || '新版本')),
          renderTools ? renderTools({ jump, changes: changes.length }) : null),
        h('div', { className: 'cc-sbs' },
          column('left', leftRef, onLeftScroll),
          h('div', { className: 'cc-sbs-gutter' },
            h('div', {
              className: 'cc-sbs-marks',
              ref: gutterRef,
              style: { height: rows.length * SBS_ROW },
            }, rows.map((row, index) => h('span', { key: index, className: `cc-sbs-mark is-${row.kind}` })))),
          column('right', rightRef, onRightScroll)))
    }

    function FileDiff({ file, mode, leftLabel, rightLabel, compact, find, hitBase = 0 }) {
      const rows = file?.rows || []
      const path = file?.newPath || file?.oldPath || '未知路径'
      const added = file?.added ?? 0
      const removed = file?.removed ?? 0
      const needle = find?.needle || ''
      const uniRef = useRef(null)
      const unifiedRows = useMemo(() => unifiedFromRows(rows), [rows])
      // Colour by the file's own name; a rename still reads as its new path.
      const lang = useMemo(() => detectLang(path), [path])
      const rowEmphasis = useMemo(() => computeRowEmphasis(rows), [rows])
      const uniEmphasis = useMemo(() => {
        if (mode !== 'unified') return null
        const out = []
        rows.forEach((row, index) => {
          if (row.kind === 'change') {
            out.push(rowEmphasis.left[index] ? { ranges: rowEmphasis.left[index], className: 'cc-word-del' } : null)
            out.push(rowEmphasis.right[index] ? { ranges: rowEmphasis.right[index], className: 'cc-word-add' } : null)
          } else if (row.kind === 'ctx' || row.kind === 'skip') {
            out.push(null)
          } else if (row.kind === 'del') {
            out.push(rowEmphasis.left[index] ? { ranges: rowEmphasis.left[index], className: 'cc-word-del' } : null)
          } else {
            out.push(rowEmphasis.right[index] ? { ranges: rowEmphasis.right[index], className: 'cc-word-add' } : null)
          }
        })
        return out
      }, [rows, rowEmphasis, mode])
      const uniTokens = useMemo(
        () => (mode === 'unified' ? hlLines(unifiedRows.map(row => row.text || ''), lang) : null),
        [mode, unifiedRows, lang],
      )
      // One text per rendered line, so the counter and the marks can never
      // disagree about which line is "2 / 5".
      const texts = useMemo(
        () => (mode === 'unified' ? unifiedRows.map(row => row.text || '') : rows.map(sbsHitText)),
        [mode, rows, unifiedRows],
      )
      const highlights = useMemo(() => {
        if (!needle) return null
        const counts = texts.map(text => findOffsets(text, needle).length)
        const bases = []
        let acc = hitBase
        for (const count of counts) {
          bases.push(acc)
          acc += count
        }
        return { needle, counts, bases, active: find.active }
      }, [texts, needle, hitBase, find ? find.active : 0])
      const hitRow = activeHitRow(highlights)

      useEffect(() => {
        if (mode !== 'unified' || hitRow < 0) return
        const node = uniRef.current?.children[hitRow]
        node?.scrollIntoView({ block: 'center' })
      }, [mode, hitRow, highlights ? highlights.active : -1])

      const tools = ({ jump, changes }) => h('div', { className: 'cc-fd-tools' },
        h('span', { className: 'cc-fd-stat' },
          h('b', { className: 'is-add' }, `+${added}`),
          h('b', { className: 'is-del' }, `-${removed}`)),
        h('button', {
          type: 'button', className: 'cc-mini-btn', title: '上一个差异',
          disabled: changes === 0, onClick: () => jump(-1),
        }, '↑'),
        h('button', {
          type: 'button', className: 'cc-mini-btn', title: '下一个差异',
          disabled: changes === 0, onClick: () => jump(1),
        }, '↓'))

      const body = file?.binary
        ? h('div', { className: 'cc-fd-note' }, '二进制文件，内容有变化，但无法逐行比较。')
        : rows.length === 0
          ? h('div', { className: 'cc-fd-note' }, (file?.meta || []).join(' · ') || '这个文件没有文本改动。')
          : mode === 'unified'
            ? h('div', { className: 'cc-uni', ref: uniRef },
              unifiedRows.map((row, index) => h('div', {
                className: `cc-uni-line is-${row.kind}`,
                key: index,
              },
              h('span', { className: 'cc-uni-no' }, row.no ?? ''),
              h('span', { className: 'cc-uni-sign' }, row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : row.kind === 'skip' ? '⋯' : ' '),
              h('span', { className: 'cc-uni-text' }, renderCode(row.text || ' ', uniTokens ? uniTokens[index] : null, needle, {
                current: index === hitRow ? highlights.active - highlights.bases[index] : -1,
                emphasis: uniEmphasis?.[index]?.ranges,
                emphasisClass: uniEmphasis?.[index]?.className,
              })))))
            : h(SbsBody, {
              rows,
              lang,
              emphasis: rowEmphasis,
              leftLabel: leftLabel || (file?.oldPath ? shortPath(file.oldPath) : '（新文件）'),
              rightLabel: rightLabel || (file?.newPath ? shortPath(file.newPath) : '（已删除）'),
              maxHeight: compact ? 330 : Math.round((window.innerHeight || 900) * 0.52),
              renderTools: tools,
              highlights,
            })

      return h('div', { className: 'cc-fd' },
        h('div', { className: 'cc-fd-head' },
          h('span', { className: `cc-fd-status is-${file?.status || 'modified'}` }, PATCH_STATUS[file?.status] || '修改'),
          h('span', { className: 'cc-fd-path', title: path }, path),
          file?.status === 'renamed' && file?.oldPath
            ? h('span', { className: 'cc-fd-rename' }, `← ${file.oldPath}`) : null),
        body)
    }

    function PatchDiff({ patch, mode, leftLabel, rightLabel, emptyText, compact, find }) {
      const files = useMemo(
        () => (patch?.files || []).filter(file => file.rows?.length > 0 || file.binary),
        [patch],
      )
      const needle = find?.needle || ''
      // The counter is global across the patch, so every file card has to know
      // where its own share of the hits starts.
      const bases = useMemo(() => {
        const out = []
        let acc = 0
        for (const file of files) {
          out.push(acc)
          if (!needle) continue
          const rows = file.rows || []
          const texts = mode === 'unified'
            ? unifiedFromRows(rows).map(row => row.text || '')
            : rows.map(sbsHitText)
          for (const text of texts) acc += findOffsets(text, needle).length
        }
        return out
      }, [files, mode, needle])
      if (files.length === 0) {
        return h('div', { className: 'cc-fd-note' },
          emptyText || (patch && patch.files?.length ? '只有文件属性变化，没有内容改动。' : '这个文件与目标版本内容一致。'))
      }
      return h('div', { className: 'cc-patch' },
        files.map((file, index) => h(FileDiff, {
          key: `${file.oldPath || ''}>${file.newPath || ''}#${index}`,
          file,
          mode,
          compact,
          leftLabel,
          rightLabel,
          find,
          hitBase: bases[index],
        })),
        patch?.truncated ? h('div', { className: 'cc-fd-note' }, '差异太长，已截断显示。') : null)
    }

    // Total hits in a patch, counted exactly the way PatchDiff assigns bases.
    function countPatchHits(patch, mode, needle) {
      if (!needle) return 0
      const files = (patch?.files || []).filter(file => file.rows?.length > 0 || file.binary)
      let total = 0
      for (const file of files) {
        const rows = file.rows || []
        const texts = mode === 'unified'
          ? unifiedFromRows(rows).map(row => row.text || '')
          : rows.map(sbsHitText)
        for (const text of texts) total += findOffsets(text, needle).length
      }
      return total
    }

    function DiffOverlay({ state, onClose }) {
      const [mode, setMode] = useState('split')
      const find = useFind()
      const svnRepo = state.kind === 'svn'
      const needle = find.open ? find.needle : ''
      const total = useMemo(() => countPatchHits(state.patch, mode, needle), [state.patch, mode, needle])
      return h('div', { className: 'cc-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': '文件差异' },
        h('div', { className: 'cc-overlay-card cc-diff-card' },
          h('div', { className: 'cc-overlay-head' },
            h('div', null, h('strong', null, shortPath(state.path)), h('p', null, state.path)),
            h('div', { className: 'cc-overlay-tools' },
              h('button', {
                type: 'button',
                className: 'cc-icon-btn' + (find.open ? ' is-active' : ''),
                title: '查找内容（Ctrl+F）',
                'aria-label': '查找内容',
                onClick: find.toggle,
              }, h(Icon, { name: 'search', size: 15 })),
              h('div', { className: 'cc-view-switch' },
                h('button', {
                  type: 'button', className: mode === 'split' ? 'is-active' : '',
                  onClick: () => setMode('split'),
                }, '并排'),
                h('button', {
                  type: 'button', className: mode === 'unified' ? 'is-active' : '',
                  onClick: () => setMode('unified'),
                }, '单栏')),
              h('button', { type: 'button', className: 'cc-icon-btn', onClick: onClose, 'aria-label': '关闭差异' }, h(Icon, { name: 'close', size: 17 })))),
          find.open ? h(FindBar, { find, total, label: '在这份差异里查找（Ctrl+F）' }) : null,
          state.loading ? h('div', { className: 'cc-center' }, h(Spinner, { label: '读取差异…' }))
            : state.error ? h('div', { className: 'cc-banner cc-banner-error' }, h(Icon, { name: 'alert', size: 16 }), h('span', null, state.error))
              : state.binary ? h(Empty, { icon: 'file', title: '二进制文件', children: '这里不显示二进制内容。' })
                : h('div', { className: 'cc-diff-body' },
                  state.patch
                    ? h(PatchDiff, {
                      patch: state.patch,
                      mode,
                      leftLabel: svnRepo ? '版本库' : '暂存区',
                      rightLabel: svnRepo ? '工作副本' : '工作区',
                      emptyText: svnRepo
                        ? (state.patch?.files?.some(file => file.properties)
                          ? '这个文件只有属性变化（svn:ignore、svn:mime-type 之类），内容没有改动。'
                          : '这个文件和工作副本与版本库一致（已无未提交改动）。')
                        : '这个文件和暂存区内容一致。',
                      find: needle ? { needle, active: find.active } : null,
                    })
                    // A host that has not been restarted yet sends no row model;
                    // show the raw patch rather than an empty "no changes".
                    : h('pre', { className: 'cc-ai-preview' }, state.diff || '没有差异。'))))
    }

    function AiOverlay({ state, onClose, onApply, onRetry, busy }) {
      const [onlyChanges, setOnlyChanges] = useState(false)
      const diff = state.data?.diff || null
      const side = state.data?.side || null
      // Same row model as every other diff: the left column is the conflict file
      // with its markers intact, so the red rows show what the model replaced.
      const rows = side ? (onlyChanges ? collapseRows(side) : side) : []
      const find = useFind()
      const needle = find.open ? find.needle : ''
      const lang = useMemo(() => detectLang(state.data?.path), [state.data])
      const highlights = useMemo(() => {
        if (!needle) return null
        const counts = rows.map(row => findOffsets(sbsHitText(row), needle).length)
        const bases = []
        let acc = 0
        for (const count of counts) {
          bases.push(acc)
          acc += count
        }
        return { needle, counts, bases, active: find.active, total: acc }
      }, [rows, needle, find.active])
      return h('div', { className: 'cc-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'AI 冲突解决' },
        h('div', { className: 'cc-overlay-card cc-ai-card' },
          h('div', { className: 'cc-overlay-head' },
            h('div', { className: 'cc-ai-title' },
              h('span', { className: 'cc-ai-mark' }, h(Icon, { name: 'sparkle', size: 16 })),
              h('div', null, h('strong', null, 'AI 冲突解决'), h('p', null, '结果会先展示，确认后才写入文件'))),
            h('div', { className: 'cc-overlay-tools' },
              h('button', {
                type: 'button',
                className: 'cc-icon-btn' + (find.open ? ' is-active' : ''),
                title: '查找内容（Ctrl+F）',
                'aria-label': '查找内容',
                onClick: find.toggle,
              }, h(Icon, { name: 'search', size: 15 })),
              h('button', { type: 'button', className: 'cc-icon-btn', onClick: onClose, 'aria-label': '关闭 AI 结果' }, h(Icon, { name: 'close', size: 17 })))),
          find.open ? h(FindBar, { find, total: highlights?.total || 0, label: '在 AI 结果里查找（Ctrl+F）' }) : null,
          state.loading ? h('div', { className: 'cc-center cc-ai-loading' },
            h(Spinner, { label: '正在请求模型…' }),
            h('p', { className: 'cc-muted' }, '会把冲突文件和双方版本发送给当前选择的模型。')) : null,
          state.error ? h('div', { className: 'cc-banner cc-banner-error', style: { margin: '16px' } },
            h(Icon, { name: 'alert', size: 16 }),
            h('span', { className: 'cc-ai-error-text' }, state.error),
            onRetry ? h('button', {
              type: 'button',
              className: 'cc-ai-retry',
              onClick: onRetry,
              disabled: busy,
            }, '重试生成') : null) : null,
          state.data ? h('div', { className: 'cc-ai-body' },
            h('div', { className: 'cc-ai-summary' },
              h(Icon, { name: 'sparkle', size: 15 }),
              h('p', null, state.data.summary),
              h('span', { className: 'cc-chip' }, state.data.model)),
            side ? h('div', { className: 'cc-ai-diffhead' },
              h('span', { className: 'cc-ai-stat' },
                h('b', { className: 'is-add' }, `+${diff?.added ?? 0}`),
                h('b', { className: 'is-del' }, `-${diff?.removed ?? 0}`),
                h('span', null, '行相对原冲突文件')),
              h('div', { className: 'cc-inline-actions' },
                h('button', {
                  type: 'button',
                  className: 'cc-side-btn' + (onlyChanges ? ' is-active' : ''),
                  onClick: () => setOnlyChanges(value => !value),
                }, onlyChanges ? '显示全文' : '只看改动'))) : null,
            side && side.length > 0
              ? h('div', { className: 'cc-ai-diff' },
                h(SbsBody, {
                  rows,
                  lang,
                  leftLabel: '冲突原文',
                  rightLabel: 'AI 合并结果',
                  maxHeight: Math.round((window.innerHeight || 900) * 0.44),
                  highlights,
                }))
              : h('pre', { className: 'cc-ai-preview' }, state.data.content)) : null,
          state.data ? h('div', { className: 'cc-ai-footer' },
            h('span', { className: 'cc-muted' }, '请检查合并逻辑，尤其是删除、重命名和配置项。'),
            h('div', { className: 'cc-inline-actions' },
              h(Button, { onClick: onClose }, '取消'),
              h(Button, { tone: 'ai', icon: 'check', onClick: onApply, disabled: busy }, busy ? '应用中…' : '应用 AI 方案'))) : null))
    }

    // Only keep the changed rows plus a couple of neighbours; long stretches of
    // untouched code become one "省略 N 行" row so the decision stands out.
    // Works for both row shapes - a side row counts as untouched when its kind
    // is `ctx`.
    function collapseRows(rows, context = 2) {
      const keep = new Set()
      rows.forEach((row, index) => {
        if (row.kind === 'ctx') return
        for (let i = index - context; i <= index + context; i += 1) {
          if (i >= 0 && i < rows.length) keep.add(i)
        }
      })
      const out = []
      let skipped = 0
      rows.forEach((row, index) => {
        if (keep.has(index)) {
          if (skipped > 0) {
            out.push({ kind: 'skip', text: '', line: null, count: skipped })
            skipped = 0
          }
          out.push(row)
        } else {
          skipped += 1
        }
      })
      if (skipped > 0) out.push({ kind: 'skip', text: '', line: null, count: skipped })
      return out
    }

    function ConfirmOverlay({ state, onClose }) {
      return h('div', { className: 'cc-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': state.title },
        h('div', { className: 'cc-overlay-card cc-confirm-card' },
          h('div', { className: 'cc-overlay-head' },
            h('strong', null, state.title),
            h('button', { type: 'button', className: 'cc-icon-btn', onClick: onClose, 'aria-label': '取消' }, h(Icon, { name: 'close', size: 17 }))),
          h('p', { className: 'cc-confirm-body' }, state.body),
          h('div', { className: 'cc-confirm-actions' },
            h(Button, { onClick: onClose }, '取消'),
            h(Button, { tone: 'primary', onClick: state.onConfirm }, state.confirmLabel || '确认'))))
    }

    function PrecheckOverlay({ state, onClose, onContinue, onExclude }) {
      const findings = state.findings || []
      const flagged = new Set(findings.map(item => item.path))
      const hasRemaining = state.batch
        ? state.batch.some(job => job.paths.some(path => !flagged.has(path)))
        : (state.paths || []).some(path => !flagged.has(path))
      const danger = findings.some(item => item.severity === 'danger')
      const shown = findings.slice(0, 60)
      return h('div', { className: 'cc-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': '提交前检查' },
        h('div', { className: 'cc-overlay-card cc-precheck-card' },
          h('div', { className: 'cc-overlay-head' },
            h('div', null,
              h('strong', null, '提交前检查：这些文件要确认一下'),
              h('p', null, `${findings.length} 条提醒${danger ? '，其中有疑似明文密码/密钥' : ''}；只是提醒，可以排除它们或仍然提交。`)),
            h('button', { type: 'button', className: 'cc-icon-btn', onClick: onClose, 'aria-label': '取消' },
              h(Icon, { name: 'close', size: 16 }))),
          h('div', { className: 'cc-precheck-list' },
            shown.map((item, index) => h('div', {
              key: `${item.repoName || ''}:${item.path}:${item.code}:${index}`,
              className: 'cc-precheck-row',
              'data-severity': item.severity || 'warn',
            },
            h('div', { className: 'cc-precheck-path' },
              item.repoName ? h('span', { className: 'cc-muted' }, `${item.repoName} · `) : null,
              h('span', { className: 'cc-precheck-file' }, shortPath(item.path)),
              h('span', { className: 'cc-precheck-title' }, item.title || item.code)),
            h('div', { className: 'cc-precheck-detail' }, item.detail || ''))),
            findings.length > shown.length
              ? h('div', { className: 'cc-fd-note' }, `还有 ${findings.length - shown.length} 条提醒没有列出。`) : null),
          h('div', { className: 'cc-confirm-actions' },
            h(Button, { onClick: onClose }, '取消'),
            h(Button, {
              disabled: !hasRemaining,
              title: hasRemaining ? '取消勾选这些问题文件，只提交其余的' : '没有剩下可以提交的文件',
              onClick: onExclude,
            }, '排除这些问题文件后提交'),
            h(Button, { tone: 'primary', onClick: onContinue }, '仍然全部提交'))))
    }

    const css = `
      .cc-root, .cc-root * { box-sizing: border-box; }
      .cc-root {
        --cc-ink: var(--dsw-alias-label-primary, #1f2329);
        --cc-faint: var(--dsw-alias-label-secondary, #646a73);
        --cc-muted: var(--dsw-alias-label-secondary, #8a9099);
        --cc-surface: var(--dsw-alias-bg-base, #fff);
        --cc-raised: var(--dsw-alias-bg-layer-1, #fff);
        --cc-sunken: var(--dsw-alias-bg-layer-2, #f6f7f9);
        --cc-line: var(--dsw-alias-border-l1, rgba(31,35,41,.12));
        --cc-line-strong: var(--dsw-alias-border-l2, rgba(31,35,41,.2));
        --cc-accent: var(--dsw-alias-brand-primary, #2563eb);
        --cc-accent-soft: color-mix(in srgb, var(--cc-accent) 12%, transparent);
        --cc-ok: var(--dsw-alias-state-success-primary, #15803d);
        --cc-warn: var(--dsw-alias-state-warn-primary, #b45309);
        --cc-danger: var(--dsw-alias-state-error-primary, #b91c1c);
        --cc-info: var(--dsw-alias-state-idle-primary, #0f766e);
        --cc-ok-soft: color-mix(in srgb, var(--cc-ok) 11%, transparent);
        --cc-warn-soft: color-mix(in srgb, var(--cc-warn) 12%, transparent);
        --cc-danger-soft: color-mix(in srgb, var(--cc-danger) 11%, transparent);
        /* Find-in-view marking. Unlike --cc-warn (a brown that reads as "warning"
           on a light page) these two have to sit on top of green and red diff
           rows, so they stay saturated in both themes. */
        --cc-hit-soft: color-mix(in srgb, #f59e0b 38%, transparent);
        --cc-hit: #f59e0b;
        --cc-hit-ink: #241a00;
        --cc-hit-edge: color-mix(in srgb, #b45309 55%, transparent);
        /* Syntax colours, following IntelliJ Light so a Java developer's eye
           lands on the declaration without reading the line. Values are fixed
           on purpose: a colour-mix of --cc-ink would make every token grey. */
        --cc-tk-kw: #0033b3;
        --cc-tk-typ: #0b5cad;
        --cc-tk-fun: #00627a;
        --cc-tk-const: #871094;
        --cc-tk-str: #067d17;
        --cc-tk-num: #1750eb;
        --cc-tk-com: #8c8c8c;
        --cc-tk-ann: #9e880d;
        --cc-tk-tag: #0033b3;
        --cc-tk-attr: #00627a;
        --cc-tk-var: #1750eb;
        --cc-tk-punct: #7a7f87;
        --cc-info-soft: color-mix(in srgb, var(--cc-info) 11%, transparent);
        --cc-shadow: 0 18px 48px rgba(15,23,42,.18);
        color: var(--cc-ink);
        background: var(--cc-surface);
        font: 13px/1.45 "Segoe UI", "Microsoft YaHei", system-ui, sans-serif;
        width: 100%;
        height: 100%;
        min-height: 0;
        display: flex;
        overflow: hidden;
      }
      .cc-root button, .cc-root input, .cc-root textarea, .cc-root select { font: inherit; }
      /* The host follows the OS theme, so mirror IntelliJ's dark palette here
         rather than inventing a light-on-dark contrast of our own. */
      @media (prefers-color-scheme: dark) {
        .cc-root {
          --cc-tk-kw: #cc7832;
          --cc-tk-typ: #a9b7c6;
          --cc-tk-fun: #ffc66d;
          --cc-tk-const: #9876aa;
          --cc-tk-str: #6a8759;
          --cc-tk-num: #6897bb;
          --cc-tk-com: #7f8489;
          --cc-tk-ann: #bbb529;
          --cc-tk-tag: #e8bf6a;
          --cc-tk-attr: #bababa;
          --cc-tk-var: #c792ea;
          --cc-tk-punct: #9099a3;
        }
      }
      .cc-tk-kw { color: var(--cc-tk-kw); }
      .cc-tk-typ { color: var(--cc-tk-typ); }
      .cc-tk-fun { color: var(--cc-tk-fun); }
      .cc-tk-const { color: var(--cc-tk-const); font-style: italic; }
      .cc-tk-str { color: var(--cc-tk-str); }
      .cc-tk-num { color: var(--cc-tk-num); }
      .cc-tk-com { color: var(--cc-tk-com); }
      .cc-tk-ann { color: var(--cc-tk-ann); }
      .cc-tk-tag { color: var(--cc-tk-tag); }
      .cc-tk-attr { color: var(--cc-tk-attr); }
      .cc-tk-var { color: var(--cc-tk-var); }
      .cc-tk-punct { color: var(--cc-tk-punct); }
      /* Markdown weight/attitude. Monospace keeps the advance width when the
         face goes bold or italic, so these never shift the caret column. */
      .cc-tk-head { color: var(--cc-tk-kw); font-weight: 700; }
      .cc-tk-bold { color: var(--cc-ink); font-weight: 700; }
      .cc-tk-em { font-style: italic; }
      .cc-app { display: flex; flex-direction: column; flex: 1 1 auto; min-width: 0; min-height: 0; }
      .cc-header { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 12px 18px; border-bottom: 1px solid var(--cc-line); background: var(--cc-raised); flex: 0 0 auto; position: relative; z-index: 30; }
      .cc-title { display: flex; align-items: center; gap: 10px; min-width: 0; }
      .cc-title-mark { width: 34px; height: 34px; border-radius: 10px; display: inline-flex; align-items: center; justify-content: center; color: #fff; background: linear-gradient(135deg, #2563eb, #0f766e); flex: none; }
      .cc-title h1 { font-size: 15px; line-height: 1.2; margin: 0; font-weight: 700; letter-spacing: .01em; }
      .cc-title p { margin: 2px 0 0; color: var(--cc-muted); font-size: 11.5px; max-width: 46vw; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-view-tabs { display: inline-flex; align-items: center; gap: 2px; padding: 3px; border: 1px solid var(--cc-line); border-radius: 8px; background: var(--cc-sunken); flex: none; }
      .cc-view-tab { appearance: none; border: 0; background: transparent; color: var(--cc-muted); height: 27px; padding: 0 9px; border-radius: 6px; cursor: pointer; font-size: 11.5px; font-weight: 600; display: inline-flex; align-items: center; gap: 5px; }
      .cc-view-tab:hover { color: var(--cc-ink); }
      .cc-view-tab.is-active { background: var(--cc-raised); color: var(--cc-ink); box-shadow: 0 1px 2px rgba(15,23,42,.06); }
      .cc-header-actions { display: flex; align-items: center; gap: 8px; flex: none; }
      .cc-workspace { position: relative; display: inline-flex; align-items: center; gap: 6px; height: 32px; padding: 0 9px; border: 1px solid var(--cc-line); border-radius: 8px; background: var(--cc-surface); color: var(--cc-faint); }
      .cc-workspace select { appearance: none; border: 0; background: transparent; color: var(--cc-ink); max-width: 220px; padding: 0 17px 0 0; outline: none; cursor: pointer; font-size: 12.5px; }
      .cc-workspace-chevron { position: absolute; right: 7px; pointer-events: none; transform: rotate(90deg); }
      .cc-select { position: relative; min-width: 0; }
      .cc-select-trigger { display: flex; align-items: center; gap: 6px; height: 32px; max-width: 250px; padding: 0 9px; border: 1px solid var(--cc-line); border-radius: 8px; background: var(--cc-surface); color: var(--cc-muted); cursor: pointer; font-size: 12px; }
      .cc-select-trigger:hover { border-color: var(--cc-line-strong); background: color-mix(in srgb, var(--cc-ink) 3%, var(--cc-surface)); }
      .cc-select-trigger:focus-visible { outline: 2px solid var(--cc-accent); outline-offset: 1px; }
      .cc-select-value { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: left; color: var(--cc-ink); font-size: 12.5px; }
      .cc-select-chevron { flex: none; transform: rotate(90deg); transition: transform .14s ease; }
      .cc-select.is-open .cc-select-chevron { transform: rotate(-90deg); }
      .cc-select-pop { position: absolute; top: calc(100% + 7px); right: 0; width: 330px; max-width: min(360px, 86vw); background: var(--cc-raised); border: 1px solid var(--cc-line); border-radius: 10px; box-shadow: 0 18px 48px rgba(15,23,42,.2); z-index: 90; overflow: hidden; display: flex; flex-direction: column; }
      .cc-scope-select { width: 260px; max-width: 56vw; }
      .cc-scope-select .cc-select-trigger { width: 100%; max-width: none; }
      .cc-scope-select .cc-select-pop { left: 0; right: auto; }
      .cc-updepth-select { width: 132px; }
      .cc-updepth-select .cc-select-trigger { width: 100%; max-width: none; }
      .cc-updepth-select .cc-select-pop { left: 0; right: auto; width: 240px; }
      .cc-select-search { display: flex; align-items: center; gap: 6px; margin: 7px; padding: 0 8px; height: 31px; border: 1px solid var(--cc-line); border-radius: 7px; background: var(--cc-surface); color: var(--cc-muted); flex: none; }
      .cc-select-search:focus-within { border-color: var(--cc-accent); box-shadow: 0 0 0 2px var(--cc-accent-soft); }
      .cc-select-search input { flex: 1; min-width: 0; border: 0; outline: none; background: transparent; color: var(--cc-ink); font-size: 11.5px; }
      .cc-select-search input::placeholder { color: var(--cc-muted); }
      .cc-select-list { overflow: auto; max-height: 278px; padding: 4px; }
      .cc-select-option { width: 100%; border: 0; border-radius: 7px; background: transparent; color: var(--cc-ink); display: flex; align-items: center; gap: 7px; padding: 7px 8px; text-align: left; cursor: pointer; }
      .cc-select-option:hover { background: color-mix(in srgb, var(--cc-ink) 5%, transparent); }
      .cc-select-option.is-active { background: var(--cc-accent-soft); }
      .cc-select-option.is-active > svg { color: var(--cc-accent); }
      .cc-select-option-main { min-width: 0; flex: 1; display: flex; flex-direction: column; gap: 1px; }
      .cc-select-option-main strong { font-size: 12px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-select-option-main small { color: var(--cc-muted); font-size: 10px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-select-badge { flex: none; font-size: 9px; font-weight: 700; letter-spacing: .04em; color: var(--cc-muted); border: 1px solid var(--cc-line); border-radius: 4px; padding: 1px 4px; }
      .cc-select-empty { padding: 14px 10px; color: var(--cc-muted); font-size: 11.5px; text-align: center; }
      .cc-summary { display: flex; align-items: center; gap: 20px; padding: 9px 18px; border-bottom: 1px solid var(--cc-line); background: var(--cc-surface); overflow-x: auto; flex: none; }
      .cc-summary-item { display: inline-flex; align-items: baseline; gap: 5px; white-space: nowrap; }
      .cc-summary-item strong { font-size: 15px; line-height: 1; font-weight: 700; }
      .cc-summary-item span { font-size: 11.5px; color: var(--cc-muted); }
      .cc-summary-item[data-tone=warn] strong { color: var(--cc-warn); }
      .cc-summary-item[data-tone=danger] strong { color: var(--cc-danger); }
      .cc-summary-item[data-tone=info] strong { color: var(--cc-info); }
      .cc-summary-cache { margin-left: auto; font-size: 11px; }
      .cc-banner { display: flex; align-items: flex-start; gap: 8px; padding: 9px 14px; border-bottom: 1px solid var(--cc-line); font-size: 12.5px; flex: none; }
      .cc-banner-error { color: var(--cc-danger); background: var(--cc-danger-soft); }
      .cc-banner-warn { color: var(--cc-warn); background: var(--cc-warn-soft); }
      .cc-sequence-banner { align-items: center; }
      .cc-sequence-banner > span { flex: 1; min-width: 0; }
      .cc-banner > span { flex: 1; min-width: 0; }
      .cc-banner > button { border: 0; background: transparent; color: inherit; padding: 0; cursor: pointer; }
      .cc-ai-error-text { flex: 1 1 auto; min-width: 0; }
      .cc-ai-retry { flex: none; border: 0; background: transparent; color: inherit; font: inherit; font-weight: 650; text-decoration: underline; cursor: pointer; padding: 0 2px; }
      .cc-ai-retry:disabled { opacity: 0.5; cursor: default; }
      .cc-banner-actions { flex: none; display: flex; align-items: center; gap: 6px; }
      .cc-batch-resume-banner { align-items: center; flex-wrap: wrap; }
      .cc-batch-resume-banner > span { flex: 1 1 260px; }
      .cc-batch-resume-actions { flex: none; display: flex; align-items: center; gap: 6px; }
      .cc-layout { display: grid; grid-template-columns: 286px minmax(0, 1fr); flex: 1 1 auto; min-height: 0; overflow: hidden; }
      .cc-layout--search { grid-template-columns: minmax(0, 1fr); }
      .cc-changes-view { display: flex; flex-direction: column; min-height: 100%; }
      .cc-repos { display: flex; flex-direction: column; min-height: 0; border-right: 1px solid var(--cc-line); background: var(--cc-sunken); }
      .cc-repos-head { padding: 10px; border-bottom: 1px solid var(--cc-line); flex: none; display: flex; align-items: center; gap: 8px; }
      .cc-repos-head .cc-search { flex: 1; min-width: 0; }
      .cc-repos-all { display: inline-flex; align-items: center; gap: 5px; flex: none; font-size: 11px; color: var(--cc-muted); cursor: pointer; user-select: none; }
      .cc-repos-all input { width: 14px; height: 14px; margin: 0; accent-color: var(--cc-accent); cursor: pointer; }
      .cc-repos-tools { padding: 6px 10px; border-bottom: 1px solid var(--cc-line); flex: none; display: flex; align-items: center; gap: 7px; min-width: 0; }
      .cc-hidden-toggle { flex: 1; min-width: 0; height: 26px; padding: 0 8px; border: 1px solid var(--cc-line); border-radius: 7px; background: var(--cc-raised); color: var(--cc-muted); font-size: 11px; font-weight: 600; display: inline-flex; align-items: center; gap: 6px; cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .cc-hidden-toggle:hover { color: var(--cc-ink); border-color: var(--cc-line-strong); }
      .cc-hidden-toggle.is-active { color: var(--cc-accent); border-color: color-mix(in srgb, var(--cc-accent) 35%, var(--cc-line)); background: var(--cc-accent-soft); }
      .cc-hidden-toggle span { overflow: hidden; text-overflow: ellipsis; }
      .cc-pref-sync-pending { flex: none; font-size: 10px; font-weight: 700; color: var(--cc-warn); background: var(--cc-warn-soft); border-radius: 4px; padding: 2px 5px; white-space: nowrap; cursor: help; }
      .cc-repo.is-hidden { opacity: .58; border-style: dashed; border-color: var(--cc-line); }
      .cc-repo.is-hidden:hover, .cc-repo.is-hidden.is-active { opacity: .85; }
      .cc-repo-hidden-tag { flex: none; font-size: 9.5px; font-weight: 700; color: var(--cc-muted); background: color-mix(in srgb, var(--cc-ink) 7%, transparent); border-radius: 4px; padding: 1px 5px; }
      .cc-search { display: flex; align-items: center; gap: 7px; height: 32px; padding: 0 9px; border: 1px solid var(--cc-line); border-radius: 8px; background: var(--cc-raised); color: var(--cc-muted); }
      .cc-search input { flex: 1; min-width: 0; border: 0; outline: none; background: transparent; color: var(--cc-ink); font-size: 12.5px; }
      .cc-search input::placeholder { color: var(--cc-muted); }
      .cc-repo-list { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 7px; display: flex; flex-direction: column; gap: 3px; }
      .cc-repo { border: 1px solid transparent; background: transparent; text-align: left; padding: 8px 9px; border-radius: 9px; cursor: pointer; color: var(--cc-ink); display: flex; flex-direction: column; gap: 4px; }
      .cc-repo:hover { background: color-mix(in srgb, var(--cc-ink) 5%, transparent); }
      .cc-repo.is-active { background: var(--cc-raised); border-color: var(--cc-line); box-shadow: 0 1px 2px rgba(15,23,42,.04); }
      .cc-repo:focus-visible { outline: 2px solid var(--cc-accent); outline-offset: 1px; }
      .cc-repo-top { display: flex; align-items: center; gap: 7px; min-width: 0; }
      .cc-repo-check { width: 14px; height: 14px; flex: none; margin: 0; accent-color: var(--cc-accent); cursor: pointer; }
      .cc-repo-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--cc-muted); flex: none; }
      .cc-repo-dot[data-tone=ok] { background: var(--cc-ok); }
      .cc-repo-dot[data-tone=warn] { background: var(--cc-warn); }
      .cc-repo-dot[data-tone=danger] { background: var(--cc-danger); }
      .cc-repo-name { font-size: 12.5px; font-weight: 650; flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-kind { font-size: 9px; letter-spacing: .06em; font-weight: 700; padding: 1px 5px; border-radius: 4px; border: 1px solid var(--cc-line); color: var(--cc-muted); }
      .cc-kind[data-kind=git] { color: var(--cc-info); border-color: color-mix(in srgb, var(--cc-info) 35%, transparent); }
      .cc-kind[data-kind=svn] { color: var(--cc-warn); border-color: color-mix(in srgb, var(--cc-warn) 35%, transparent); }
      .cc-repo-meta { display: flex; align-items: center; gap: 5px; color: var(--cc-muted); font-size: 11px; min-width: 0; }
      .cc-repo-meta > span.cc-ellipsis { flex: 1; }
      .cc-repo-count { min-width: 18px; height: 18px; padding: 0 5px; border-radius: 9px; display: inline-flex; align-items: center; justify-content: center; background: var(--cc-warn-soft); color: var(--cc-warn); font-size: 10.5px; font-weight: 700; }
      .cc-repo-push { flex: none; color: var(--cc-info); font-size: 10px; font-weight: 650; background: var(--cc-info-soft); border-radius: 4px; padding: 1px 5px; }
      .cc-repo-fresh { flex: none; border-radius: 4px; padding: 1px 5px; font-size: 10px; font-weight: 650; line-height: 1.35; white-space: nowrap; }
      .cc-repo-fresh.is-half { color: #d1383d; background: color-mix(in srgb, #e5484d 15%, transparent); }
      .cc-repo-fresh.is-hour { color: #cf6212; background: color-mix(in srgb, #ef7226 16%, transparent); }
      .cc-repo-fresh.is-four { color: #9a7600; background: color-mix(in srgb, #d5a500 20%, transparent); }
      .cc-repo-fresh.is-twelve { color: #2f6fb5; background: color-mix(in srgb, #4a90e2 14%, transparent); }
      .cc-repo-fresh.is-day { color: #4f6b95; background: color-mix(in srgb, #6f8fbf 16%, transparent); }
      .cc-repo-error { color: var(--cc-danger); font-size: 10.5px; line-height: 1.3; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
      .cc-repo-actions { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
      .cc-batch-bar { flex: none; margin: 7px; padding: 7px 8px; border: 1px solid color-mix(in srgb, var(--cc-accent) 30%, var(--cc-line)); border-radius: 8px; background: var(--cc-accent-soft); color: var(--cc-accent); display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 11.5px; font-weight: 600; }
      .cc-batch-bar button { border: 0; background: transparent; color: var(--cc-accent); cursor: pointer; font-size: 11px; padding: 0; text-decoration: underline; }
      .cc-batch-bar-actions { display: flex; align-items: center; gap: 7px; }
      .cc-main { min-width: 0; min-height: 0; overflow: auto; background: var(--cc-surface); }
      .cc-repo-view { display: flex; flex-direction: column; min-height: 100%; }
      .cc-repo-head { padding: 16px 20px 0; display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
      .cc-repo-title h2 { margin: 0; font-size: 18px; line-height: 1.3; letter-spacing: -.01em; }
      .cc-repo-title p { margin: 3px 0 0; color: var(--cc-muted); font-size: 11.5px; word-break: break-all; max-width: 62vw; }
      .cc-repo-badges { display: flex; flex-wrap: wrap; gap: 5px; justify-content: flex-end; }
      .cc-chip { display: inline-flex; align-items: center; height: 21px; padding: 0 7px; border-radius: 5px; border: 1px solid var(--cc-line); color: var(--cc-faint); background: var(--cc-surface); font-size: 10.5px; white-space: nowrap; }
      .cc-chip[data-tone=info] { color: var(--cc-info); border-color: color-mix(in srgb, var(--cc-info) 30%, transparent); background: var(--cc-info-soft); }
      .cc-chip[data-tone=warn] { color: var(--cc-warn); border-color: color-mix(in srgb, var(--cc-warn) 30%, transparent); background: var(--cc-warn-soft); }
      .cc-tabs { display: flex; gap: 2px; padding: 12px 20px 0; border-bottom: 1px solid var(--cc-line); flex: none; }
      .cc-tab { appearance: none; border: 0; background: transparent; color: var(--cc-muted); padding: 8px 10px 9px; border-bottom: 2px solid transparent; cursor: pointer; font-size: 12.5px; font-weight: 600; display: inline-flex; align-items: center; gap: 6px; }
      .cc-tab:hover { color: var(--cc-ink); }
      .cc-tab.is-active { color: var(--cc-ink); border-bottom-color: var(--cc-accent); }
      .cc-tab-count { min-width: 18px; height: 18px; border-radius: 9px; background: color-mix(in srgb, var(--cc-ink) 7%, transparent); color: var(--cc-faint); font-size: 10px; display: inline-flex; align-items: center; justify-content: center; padding: 0 5px; }
      .cc-tab-count-danger { background: var(--cc-danger-soft); color: var(--cc-danger); }
      .cc-pane { padding: 14px 20px 22px; }
      .cc-pane-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; margin-bottom: 9px; }
      .cc-toolbar-right { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
      .cc-filters { display: flex; gap: 4px; flex-wrap: wrap; }
      .cc-filter { display: inline-flex; align-items: center; gap: 4px; border: 1px solid transparent; background: transparent; color: var(--cc-muted); padding: 4px 8px; border-radius: 6px; cursor: pointer; font-size: 11.5px; }
      .cc-filter:hover { color: var(--cc-ink); background: color-mix(in srgb, var(--cc-ink) 5%, transparent); }
      .cc-filter.is-active { color: var(--cc-ink); background: var(--cc-raised); border-color: var(--cc-line); font-weight: 600; }
      .cc-filter-count { font-size: 10px; font-weight: 500; color: var(--cc-muted); background: color-mix(in srgb, var(--cc-ink) 6%, transparent); border-radius: 999px; padding: 0 5px; line-height: 15px; min-width: 15px; text-align: center; }
      .cc-filter.is-active .cc-filter-count { color: var(--cc-ink); background: color-mix(in srgb, var(--cc-accent) 13%, transparent); }
      .cc-file-search { display: flex; align-items: center; gap: 5px; height: 27px; padding: 0 7px; border: 1px solid var(--cc-line); border-radius: 7px; background: var(--cc-surface); color: var(--cc-muted); }
      .cc-file-search input { width: 118px; border: 0; outline: none; background: transparent; color: var(--cc-ink); font-size: 11.5px; }
      .cc-file-search input::placeholder { color: var(--cc-muted); }
      .cc-list-more { display: flex; justify-content: center; padding: 9px; border-top: 1px solid var(--cc-line); background: var(--cc-raised); }
      .cc-list-note { padding: 6px 2px 0; color: var(--cc-muted); font-size: 10.5px; text-align: right; }
      .cc-files { border: 1px solid var(--cc-line); border-radius: 10px; overflow: hidden; background: var(--cc-raised); }
      .cc-files-summary { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; min-width: 0; font-size: 11.5px; }
      .cc-files-summary strong { font-size: 12.5px; }
      .cc-files-pickbar { display: flex; align-items: center; gap: 9px; flex-wrap: wrap; margin: 0 0 9px; padding: 6px 9px; border: 1px solid var(--cc-line); border-radius: 8px; background: var(--cc-raised); font-size: 11.5px; }
      .cc-files-pickall, .cc-files-group { display: inline-flex; align-items: center; gap: 5px; cursor: pointer; user-select: none; color: var(--cc-muted); white-space: nowrap; }
      .cc-files-pickall input, .cc-files-group input { width: 14px; height: 14px; margin: 0; accent-color: var(--cc-accent); cursor: pointer; }
      .cc-files-picked { flex: 1 1 160px; min-width: 0; color: var(--cc-muted); }
      .cc-files-pickactions { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; margin-left: auto; }
      .cc-file-check { width: 14px; height: 14px; flex: none; margin: 0; accent-color: var(--cc-accent); cursor: pointer; }
      .cc-file-row.is-checked { background: color-mix(in srgb, var(--cc-accent) 6%, transparent); }
      .cc-files-note { margin: 0 0 9px; display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
      .cc-pack-card { width: min(700px, 94%); }
      .cc-pack-body { padding: 13px 15px; display: flex; flex-direction: column; gap: 11px; overflow: auto; flex: 1 1 auto; min-height: 0; }
      .cc-pack-ranges { display: grid; grid-template-columns: repeat(auto-fit, minmax(108px, 1fr)); gap: 8px; }
      .cc-pack-range { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; padding: 9px 10px; border: 1px solid var(--cc-line); border-radius: 8px; background: var(--cc-surface); color: var(--cc-ink); cursor: pointer; text-align: left; }
      .cc-pack-range:hover { border-color: var(--cc-line-strong); background: color-mix(in srgb, var(--cc-ink) 3%, var(--cc-surface)); }
      .cc-pack-range.is-active { border-color: color-mix(in srgb, var(--cc-accent) 50%, var(--cc-line)); background: var(--cc-accent-soft); color: var(--cc-accent); }
      .cc-pack-range b { font-size: 12px; font-weight: 650; }
      .cc-pack-range small { color: var(--cc-muted); font-size: 10.5px; }
      .cc-pack-range.is-active small { color: inherit; opacity: .85; }
      .cc-pack-custom { display: flex; flex-wrap: wrap; gap: 10px; align-items: flex-end; padding: 10px; border: 1px solid var(--cc-line); border-radius: 8px; background: var(--cc-sunken); }
      .cc-pack-custom label { display: flex; flex-direction: column; gap: 4px; font-size: 11px; color: var(--cc-muted); }
      .cc-pack-custom input { height: 30px; padding: 0 8px; border: 1px solid var(--cc-line); border-radius: 6px; background: var(--cc-raised); color: var(--cc-ink); font-size: 12px; }
      .cc-pack-custom p { flex: 1 1 100%; margin: 0; font-size: 10.8px; line-height: 1.5; }
      .cc-pack-hint { margin: 0; font-size: 11.5px; color: var(--cc-muted); line-height: 1.55; }
      .cc-pack-hint.is-error { color: var(--cc-danger); }
      .cc-files-note { margin: 0 0 9px; }
      /* Recency ramp: red is the hottest file, grey is older than a day. The
         colours are fixed rather than theme vars because they mean "how new",
         not "which surface". */
      .cc-fresh-dot { width: 7px; height: 7px; border-radius: 50%; flex: none; background: var(--cc-faint); box-shadow: 0 0 0 1px color-mix(in srgb, var(--cc-ink) 12%, transparent) inset; }
      .cc-fresh-dot.is-hot { background: #e5484d; box-shadow: 0 0 0 2px rgba(229, 72, 77, .18); }
      .cc-fresh-dot.is-warm { background: #ef7226; }
      .cc-fresh-dot.is-day { background: #d5a500; }
      .cc-fresh-dot.is-recent { background: #4a90e2; }
      .cc-fresh-dot.is-old { background: #b3bac4; }
      .cc-fresh-age { flex: none; margin-left: auto; color: var(--cc-faint); font-size: 10.5px; font-variant-numeric: tabular-nums; }
      .cc-fresh-age.is-hot { color: #d1383d; }
      .cc-fresh-age.is-warm { color: #cf6212; }
      .cc-fresh-age.is-old { display: none; }
      .cc-fresh-legend { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin: 0 0 9px; padding: 4px 2px; font-size: 10.5px; color: var(--cc-muted); }
      .cc-fresh-legend-title { border: 0; background: transparent; padding: 2px 6px; border-radius: 999px; font: inherit; color: var(--cc-faint); cursor: pointer; }
      .cc-fresh-legend-title:hover { color: var(--cc-ink); background: color-mix(in srgb, var(--cc-ink) 6%, transparent); }
      .cc-fresh-legend-title.is-active { color: var(--cc-muted); font-weight: 600; }
      .cc-fresh-legend-item { display: inline-flex; align-items: center; gap: 5px; border: 1px solid transparent; background: transparent; padding: 2px 7px; border-radius: 999px; font: inherit; color: inherit; cursor: pointer; line-height: 1.5; }
      .cc-fresh-legend-item:hover { border-color: var(--cc-line); background: color-mix(in srgb, var(--cc-ink) 4%, transparent); color: var(--cc-ink); }
      .cc-fresh-legend-item.is-active { border-color: color-mix(in srgb, var(--cc-accent) 55%, var(--cc-line)); background: color-mix(in srgb, var(--cc-accent) 12%, transparent); color: var(--cc-ink); font-weight: 600; }
      .cc-fresh-legend-item.is-empty { opacity: .55; }
      .cc-fresh-count { font-size: 10px; color: var(--cc-faint); font-variant-numeric: tabular-nums; }
      .cc-fresh-legend-item.is-active .cc-fresh-count { color: var(--cc-accent); }
      .cc-fresh-clear { border: 0; background: transparent; padding: 2px 6px; border-radius: 999px; font: inherit; color: var(--cc-accent); cursor: pointer; }
      .cc-fresh-clear:hover { text-decoration: underline; }
      .cc-fresh-filtertag { display: inline-flex; align-items: center; gap: 4px; padding: 1px 4px 1px 8px; border-radius: 999px; background: color-mix(in srgb, var(--cc-accent) 12%, transparent); color: var(--cc-accent); font-size: 11px; }
      .cc-fresh-filtertag button { border: 0; background: transparent; color: inherit; cursor: pointer; padding: 0 4px; font-size: 13px; line-height: 1; border-radius: 50%; }
      .cc-fresh-filtertag button:hover { background: color-mix(in srgb, var(--cc-accent) 18%, transparent); }
      /* A folder icon on every row would be pure noise; it shows up when the
         pointer is on the row, which is when it is wanted. */
      .cc-files-pane .cc-file-row .cc-icon-btn { opacity: .35; transition: opacity .12s ease; }
      .cc-files-pane .cc-file-row:hover .cc-icon-btn, .cc-files-pane .cc-file-row .cc-icon-btn:focus-visible { opacity: 1; }
      .cc-file-row { display: flex; align-items: center; gap: 8px; min-height: 38px; padding: 5px 8px 5px 10px; border-bottom: 1px solid var(--cc-line); }
      .cc-file-row:last-child { border-bottom: 0; }
      .cc-file-row:hover { background: color-mix(in srgb, var(--cc-ink) 3.5%, transparent); }
      .cc-file-row.is-selected { background: color-mix(in srgb, var(--cc-accent) 5%, transparent); }
      .cc-file-row.is-conflict { background: color-mix(in srgb, var(--cc-danger) 4%, transparent); }
      .cc-dir-row { display: flex; align-items: center; gap: 7px; min-height: 34px; padding: 4px 8px 4px 10px; border-bottom: 1px solid var(--cc-line); background: color-mix(in srgb, var(--cc-ink) 2.5%, var(--cc-raised)); }
      .cc-dir-row:hover { background: color-mix(in srgb, var(--cc-ink) 5%, var(--cc-raised)); }
      .cc-dir-row.is-selected { background: color-mix(in srgb, var(--cc-accent) 7%, transparent); }
      .cc-dir-row.is-partial { background: color-mix(in srgb, var(--cc-accent) 3.5%, transparent); }
      .cc-dir-toggle { width: 18px; height: 18px; flex: none; border: 0; background: transparent; color: var(--cc-faint); cursor: pointer; display: inline-flex; align-items: center; justify-content: center; border-radius: 4px; }
      .cc-dir-toggle:hover { color: var(--cc-ink); background: color-mix(in srgb, var(--cc-ink) 7%, transparent); }
      .cc-dir-toggle svg { transition: transform .12s ease; }
      .cc-dir-toggle.is-open svg { transform: rotate(90deg); }
      .cc-dir-icon { display: inline-flex; flex: none; color: color-mix(in srgb, var(--cc-warn) 86%, var(--cc-muted)); }
      .cc-dir-name { border: 0; background: transparent; padding: 0; min-width: 0; flex: 1; display: flex; align-items: baseline; gap: 7px; text-align: left; cursor: pointer; color: var(--cc-ink); }
      .cc-dir-name:hover .cc-dir-label { text-decoration: underline; }
      .cc-dir-label { font-size: 12.5px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-dir-count { color: var(--cc-muted); font-size: 10.5px; flex: none; }
      .cc-dir-picked { color: var(--cc-accent); font-size: 10.5px; flex: none; }
      .cc-check { width: 15px; height: 15px; flex: none; accent-color: var(--cc-accent); cursor: pointer; }
      .cc-check-lock { display: inline-flex; align-items: center; justify-content: center; color: var(--cc-danger); }
      .cc-file-status { width: 20px; height: 20px; flex: none; border-radius: 5px; display: inline-flex; align-items: center; justify-content: center; font: 700 10.5px/1 Consolas, monospace; background: var(--cc-warn-soft); color: var(--cc-warn); }
      .cc-file-status[data-tone=conflict], .cc-file-status[data-tone=danger] { background: var(--cc-danger-soft); color: var(--cc-danger); }
      .cc-file-status[data-tone=info] { background: var(--cc-info-soft); color: var(--cc-info); }
      .cc-file-name { border: 0; background: transparent; padding: 0; text-align: left; min-width: 0; flex: 1; cursor: pointer; color: var(--cc-ink); display: flex; align-items: baseline; gap: 7px; }
      .cc-file-name:hover .cc-file-base { text-decoration: underline; }
      .cc-file-base { font-weight: 600; font-size: 12.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-file-dir { color: var(--cc-muted); font-size: 10.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 44%; direction: rtl; text-align: left; }
      .cc-file-name.is-full-path { gap: 0; }
      /* The lead prefix keeps its natural left-to-right order; the shared
         .cc-file-dir rule flips to rtl for tail truncation, which would put the
         trailing slash on the wrong side of the folder name. */
      .cc-file-dir-lead { max-width: 64%; font-size: 11px; direction: ltr; text-align: left; flex: 0 1 auto; }
      .cc-file-flags { display: flex; gap: 4px; flex: none; }
      .cc-flag { font-size: 9.5px; padding: 1px 5px; border-radius: 4px; background: color-mix(in srgb, var(--cc-ink) 6%, transparent); color: var(--cc-muted); white-space: nowrap; }
      .cc-flag-ok { background: var(--cc-ok-soft); color: var(--cc-ok); }
      .cc-flag-info { background: var(--cc-info-soft); color: var(--cc-info); }
      .cc-flag-danger { background: var(--cc-danger-soft); color: var(--cc-danger); }
      .cc-icon-btn { width: 26px; height: 26px; border-radius: 6px; border: 1px solid transparent; background: transparent; color: var(--cc-muted); display: inline-flex; align-items: center; justify-content: center; cursor: pointer; flex: none; }
      .cc-icon-btn:hover { background: color-mix(in srgb, var(--cc-ink) 7%, transparent); color: var(--cc-ink); }
      .cc-icon-btn:disabled { opacity: .35; cursor: default; background: transparent; color: var(--cc-muted); }
      /* The commit box is the only way out of the 变更 tab, so it floats: with a
         long file list the buttons used to sit below the fold and the panel
         looked like it had no submit at all. */
      .cc-commit-box { position: sticky; bottom: 0; z-index: 6; margin-top: 14px; border: 1px solid var(--cc-line); border-radius: 10px; background: var(--cc-raised); padding: 10px; box-shadow: 0 -8px 24px rgba(15,23,42,.08), 0 1px 2px rgba(15,23,42,.05); }
      .cc-pending { margin-bottom: 10px; border: 1px solid color-mix(in srgb, var(--cc-info) 26%, var(--cc-line)); border-radius: 10px; background: color-mix(in srgb, var(--cc-info) 5%, var(--cc-raised)); }
      .cc-pending-head { display: flex; align-items: center; gap: 8px; padding: 8px 10px; flex-wrap: wrap; }
      .cc-pending-icon { width: 22px; height: 22px; flex: none; border-radius: 6px; display: inline-flex; align-items: center; justify-content: center; background: var(--cc-info-soft); color: var(--cc-info); }
      .cc-pending-title { min-width: 0; flex: 1; display: flex; flex-direction: column; gap: 1px; }
      .cc-pending-title b { font-size: 12.5px; font-weight: 600; }
      .cc-pending-title small { color: var(--cc-muted); font-size: 10.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-pending-actions { display: flex; align-items: center; gap: 9px; flex: none; }
      .cc-pending-list { max-height: 224px; overflow: auto; border-top: 1px solid color-mix(in srgb, var(--cc-info) 18%, var(--cc-line)); }
      .cc-pending-row { display: flex; align-items: baseline; gap: 8px; padding: 5px 10px; border-bottom: 1px solid var(--cc-line); }
      .cc-pending-row:last-child { border-bottom: 0; }
      .cc-pending-row:hover { background: color-mix(in srgb, var(--cc-ink) 3.5%, transparent); }
      .cc-pending-hash { flex: none; font: 600 10.5px/1.5 Consolas, monospace; color: var(--cc-info); }
      .cc-pending-subject { min-width: 0; flex: 1; font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-pending-meta { flex: none; color: var(--cc-muted); font-size: 10px; }
      .cc-pending-note { padding: 7px 10px; color: var(--cc-muted); font-size: 10.5px; border-top: 1px solid color-mix(in srgb, var(--cc-info) 18%, var(--cc-line)); }
      .cc-pending-error { color: var(--cc-danger); }
      .cc-message { width: 100%; resize: vertical; min-height: 62px; max-height: 180px; border: 1px solid var(--cc-line); border-radius: 8px; padding: 8px 9px; outline: none; background: var(--cc-surface); color: var(--cc-ink); font-size: 12.5px; line-height: 1.5; }
      .cc-message:focus { border-color: var(--cc-accent); box-shadow: 0 0 0 2px var(--cc-accent-soft); }
      .cc-commit-assist { display: flex; align-items: center; gap: 8px; margin-top: 7px; flex-wrap: wrap; }
      .cc-commit-assist-error { color: var(--cc-danger); font-size: 11px; }
      .cc-ai-risks { margin-top: 7px; padding: 7px 10px; border: 1px solid color-mix(in srgb, var(--cc-warn) 35%, var(--cc-line)); border-radius: 8px; background: color-mix(in srgb, var(--cc-warn) 8%, var(--cc-raised)); font-size: 11.5px; line-height: 1.55; }
      .cc-ai-risks-head { display: flex; align-items: center; gap: 5px; color: var(--cc-warn); }
      .cc-ai-risks-head .cc-link-btn { margin-left: auto; }
      .cc-ai-risks ul { margin: 4px 0 0; padding-left: 18px; color: var(--cc-ink); }
      .cc-ai-risks li + li { margin-top: 2px; }
      .cc-commit-actions { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-top: 9px; flex-wrap: wrap; }
      .cc-action-buttons { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
      .cc-btn { appearance: none; border: 1px solid var(--cc-line); background: var(--cc-surface); color: var(--cc-ink); border-radius: 7px; height: 30px; padding: 0 11px; display: inline-flex; align-items: center; justify-content: center; gap: 5px; cursor: pointer; font-size: 12px; font-weight: 550; white-space: nowrap; transition: background .12s ease, border-color .12s ease; }
      .cc-btn:hover:not(:disabled) { background: color-mix(in srgb, var(--cc-ink) 5%, var(--cc-surface)); }
      .cc-btn:disabled { opacity: .45; cursor: not-allowed; }
      .cc-btn-sm { height: 27px; padding: 0 9px; font-size: 11.5px; }
      .cc-btn-primary { background: var(--cc-accent); border-color: var(--cc-accent); color: #fff; }
      .cc-btn-primary:hover:not(:disabled) { background: color-mix(in srgb, var(--cc-accent) 86%, #000); }
      .cc-btn-ai { color: var(--cc-accent); border-color: color-mix(in srgb, var(--cc-accent) 35%, transparent); background: var(--cc-accent-soft); }
      .cc-btn-ai:hover:not(:disabled) { background: color-mix(in srgb, var(--cc-accent) 18%, transparent); }
      .cc-btn-danger { color: var(--cc-danger); border-color: color-mix(in srgb, var(--cc-danger) 35%, transparent); }
      .cc-muted { color: var(--cc-muted); font-size: 11.5px; }
      .cc-empty { display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; gap: 7px; padding: 40px 22px; color: var(--cc-faint); min-height: 220px; }
      .cc-empty-icon { width: 52px; height: 52px; border-radius: 16px; display: inline-flex; align-items: center; justify-content: center; background: color-mix(in srgb, var(--cc-ink) 5%, transparent); color: var(--cc-muted); }
      .cc-empty strong { font-size: 13.5px; color: var(--cc-ink); }
      .cc-empty p { margin: 0; max-width: 340px; font-size: 11.8px; line-height: 1.55; }
      .cc-center { display: flex; align-items: center; justify-content: center; min-height: 200px; flex-direction: column; gap: 10px; }
      .cc-loading { display: inline-flex; align-items: center; gap: 9px; color: var(--cc-muted); font-size: 12px; }
      .cc-spinner { width: 16px; height: 16px; border-radius: 50%; border: 2px solid color-mix(in srgb, var(--cc-ink) 15%, transparent); border-top-color: var(--cc-accent); animation: cc-spin .8s linear infinite; }
      @keyframes cc-spin { to { transform: rotate(360deg); } }
      .cc-search-page { display: flex; flex-direction: column; min-height: 100%; background: var(--cc-surface); }
      .cc-search-hero { padding: 34px 28px 20px; border-bottom: 1px solid var(--cc-line); background: radial-gradient(circle at 50% 0%, var(--cc-accent-soft), transparent 62%); text-align: center; flex: none; }
      .cc-search-kicker { display: inline-block; color: var(--cc-accent); font-size: 10px; font-weight: 700; letter-spacing: .1em; text-transform: uppercase; }
      .cc-search-hero h2 { margin: 7px 0 0; font-size: 26px; line-height: 1.2; letter-spacing: -.02em; }
      .cc-search-intro { margin: 7px 0 0; color: var(--cc-muted); font-size: 12px; }
      .cc-search-box { display: flex; align-items: center; gap: 8px; max-width: 840px; height: 50px; margin: 18px auto 0; padding: 0 8px 0 13px; border: 1px solid var(--cc-line-strong); border-radius: 12px; background: var(--cc-surface); box-shadow: 0 8px 24px rgba(15,23,42,.07); color: var(--cc-muted); }
      .cc-search-box:focus-within { border-color: var(--cc-accent); box-shadow: 0 0 0 3px var(--cc-accent-soft), 0 8px 24px rgba(15,23,42,.07); }
      .cc-search-box input { flex: 1; min-width: 0; border: 0; outline: none; background: transparent; color: var(--cc-ink); font-size: 14px; }
      .cc-search-box input::placeholder { color: var(--cc-muted); }
      .cc-search-box-icon { flex: none; }
      .cc-search-clear { width: 24px; height: 24px; flex: none; display: inline-flex; align-items: center; justify-content: center; border: 0; border-radius: 6px; background: transparent; color: var(--cc-muted); cursor: pointer; }
      .cc-search-clear:hover { background: color-mix(in srgb, var(--cc-ink) 7%, transparent); color: var(--cc-ink); }
      .cc-search-modes { display: inline-flex; gap: 2px; padding: 3px; border-radius: 8px; background: var(--cc-sunken); flex: none; }
      .cc-search-mode { border: 0; background: transparent; color: var(--cc-muted); height: 30px; padding: 0 9px; border-radius: 6px; cursor: pointer; display: inline-flex; align-items: center; gap: 4px; font-size: 11.5px; font-weight: 600; }
      .cc-search-mode.is-active { background: var(--cc-raised); color: var(--cc-ink); box-shadow: 0 1px 2px rgba(15,23,42,.06); }
      .cc-search-options { display: flex; align-items: center; justify-content: center; gap: 12px; margin-top: 10px; flex-wrap: wrap; }
      .cc-search-scope { display: inline-flex; align-items: center; gap: 5px; color: var(--cc-muted); }
      .cc-search-scope select { max-width: 230px; border: 1px solid var(--cc-line); border-radius: 6px; background: var(--cc-surface); color: var(--cc-ink); font-size: 11px; padding: 3px 5px; outline: none; }
      .cc-search-body { width: 100%; max-width: 1040px; margin: 0 auto; padding: 18px 28px 44px; }
      .cc-search-hints { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; margin-top: 10px; }
      .cc-hint-card { border: 1px solid var(--cc-line); border-radius: 10px; padding: 14px; background: var(--cc-raised); display: flex; flex-direction: column; gap: 6px; }
      .cc-hint-icon { width: 32px; height: 32px; border-radius: 9px; background: var(--cc-accent-soft); color: var(--cc-accent); display: inline-flex; align-items: center; justify-content: center; }
      .cc-hint-card strong { font-size: 12.5px; }
      .cc-hint-card p { margin: 0; color: var(--cc-muted); font-size: 11.5px; line-height: 1.55; }
      .cc-search-loading { min-height: 220px; }
      .cc-search-meta { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 2px 2px 10px; font-size: 11.5px; }
      .cc-search-meta strong { font-size: 12.5px; }
      .cc-search-truncated { color: var(--cc-warn); background: var(--cc-warn-soft); border-radius: 4px; padding: 1px 6px; }
      .cc-search-tip { opacity: .8; }
      .cc-search-note { display: flex; align-items: flex-start; gap: 7px; margin: 0 0 10px; padding: 7px 10px; border-radius: 8px; background: var(--cc-ok-soft); color: var(--cc-ink); font-size: 11.5px; line-height: 1.5; }
      .cc-search-note.is-error { background: var(--cc-danger-soft); color: var(--cc-danger); }
      .cc-search-note span { min-width: 0; overflow-wrap: anywhere; }
      .cc-search-results { border: 1px solid var(--cc-line); border-radius: 10px; overflow: hidden; background: var(--cc-raised); }
      .cc-search-result { width: 100%; border: 0; border-bottom: 1px solid var(--cc-line); background: transparent; color: var(--cc-ink); display: grid; grid-template-columns: 25px minmax(0, 1fr) auto; align-items: center; gap: 9px; padding: 9px 11px; text-align: left; cursor: pointer; }
      .cc-search-result:last-child { border-bottom: 0; }
      .cc-search-result:hover { background: color-mix(in srgb, var(--cc-accent) 5%, transparent); }
      .cc-result-icon { width: 22px; height: 22px; border-radius: 6px; background: var(--cc-sunken); color: var(--cc-muted); display: inline-flex; align-items: center; justify-content: center; }
      .cc-result-main { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
      .cc-result-title { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
      .cc-result-title strong { font-size: 12.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-result-line { color: var(--cc-accent); font-size: 10.5px; flex: none; }
      .cc-result-snippet { color: var(--cc-faint); font: 11.5px/1.5 "Cascadia Code", Consolas, "Microsoft YaHei", monospace; white-space: pre; overflow: hidden; text-overflow: ellipsis; max-width: 100%; }
      .cc-result-path { color: var(--cc-muted); font-size: 10.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-result-repo { color: var(--cc-muted); border: 1px solid var(--cc-line); border-radius: 5px; padding: 1px 6px; font-size: 10px; white-space: nowrap; max-width: 160px; overflow: hidden; text-overflow: ellipsis; }
      .cc-mark { background: color-mix(in srgb, var(--cc-accent) 24%, transparent); color: inherit; border-radius: 2px; padding: 0 1px; }
      .cc-batch-view { padding: 16px 20px 34px; display: flex; flex-direction: column; gap: 12px; min-height: 100%; }
      .cc-batch-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 14px; flex-wrap: wrap; }
      .cc-batch-head h2 { margin: 4px 0 0; font-size: 20px; line-height: 1.25; letter-spacing: -.01em; }
      .cc-batch-head p { margin: 4px 0 0; font-size: 11.5px; }
      .cc-batch-list { display: flex; flex-direction: column; gap: 10px; }
      .cc-batch-repo { border: 1px solid var(--cc-line); border-radius: 11px; background: var(--cc-raised); overflow: hidden; }
      .cc-batch-repo-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; padding: 10px 12px; border-bottom: 1px solid var(--cc-line); flex-wrap: wrap; }
      .cc-batch-repo-title { min-width: 0; }
      .cc-batch-repo-title h3 { margin: 0; font-size: 14px; }
      .cc-batch-repo-title p { margin: 2px 0 0; color: var(--cc-muted); font-size: 10.5px; word-break: break-all; max-width: 58vw; }
      .cc-batch-repo-badges { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
      .cc-batch-conflict { display: flex; align-items: center; gap: 8px; margin: 8px 12px 0; padding: 7px 9px; border: 1px solid color-mix(in srgb, var(--cc-danger) 28%, var(--cc-line)); border-radius: 7px; background: var(--cc-danger-soft); color: var(--cc-danger); font-size: 11.5px; }
      .cc-batch-conflict > span { flex: 1; }
      .cc-batch-files { display: flex; flex-direction: column; }
      .cc-batch-file { display: flex; align-items: center; gap: 7px; min-height: 34px; padding: 4px 10px; border-bottom: 1px solid var(--cc-line); }
      .cc-batch-file:last-child { border-bottom: 0; }
      .cc-batch-file:hover { background: color-mix(in srgb, var(--cc-ink) 3.5%, transparent); }
      .cc-batch-file.is-selected { background: color-mix(in srgb, var(--cc-accent) 5%, transparent); }
      .cc-batch-file.is-conflict { background: color-mix(in srgb, var(--cc-danger) 4%, transparent); }
      .cc-batch-empty { padding: 14px 12px; color: var(--cc-muted); font-size: 11.5px; }
      .cc-batch-more { padding: 7px 12px; border-top: 1px solid var(--cc-line); color: var(--cc-muted); font-size: 10.5px; }
      .cc-batch-commit { position: sticky; bottom: 0; z-index: 5; border: 1px solid var(--cc-line); border-radius: 10px; background: var(--cc-raised); padding: 10px; box-shadow: 0 -8px 24px rgba(15,23,42,.06); }
      .cc-batch-report { width: min(640px, 94%); }
      .cc-batch-report-list { overflow: auto; padding: 4px 14px 10px; }
      .cc-batch-report-row { display: flex; flex-direction: column; gap: 2px; padding: 8px 0; border-bottom: 1px solid var(--cc-line); font-size: 11.5px; }
      .cc-batch-report-row:last-child { border-bottom: 0; }
      .cc-batch-report-name { font-weight: 650; font-size: 12px; }
      .cc-batch-ok { color: var(--cc-ok); }
      .cc-batch-fail { color: var(--cc-danger); }
      .cc-batch-report-footer { display: flex; justify-content: flex-end; padding: 8px 14px 14px; }
      .cc-config { width: 100%; max-width: 1120px; margin: 0 auto; padding: 18px 22px 38px; display: flex; flex-direction: column; gap: 12px; }
      .cc-config-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
      .cc-config-head-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; justify-content: flex-end; }
      .cc-config-head h2 { margin: 5px 0 0; font-size: 22px; line-height: 1.25; letter-spacing: -.01em; }
      .cc-config-head p { margin: 4px 0 0; font-size: 11.8px; line-height: 1.55; }
      .cc-config-path { max-width: 100%; color: var(--cc-muted); font: 10.5px/1.4 Consolas, monospace; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-config-detect-note { display: flex; align-items: center; gap: 7px; padding: 8px 10px; border: 1px solid color-mix(in srgb, var(--cc-accent) 30%, var(--cc-line)); border-radius: 8px; background: var(--cc-accent-soft); color: var(--cc-accent); font-size: 11.5px; }
      .cc-config-detect { border: 1px solid var(--cc-line); border-radius: 9px; background: var(--cc-raised); padding: 8px; display: flex; flex-direction: column; gap: 3px; }
      .cc-config-detect-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 2px 4px 5px; font-size: 11.5px; }
      .cc-config-detect-row { width: 100%; border: 1px solid transparent; border-radius: 7px; background: transparent; text-align: left; padding: 7px 8px; cursor: pointer; display: flex; flex-direction: column; gap: 2px; color: var(--cc-ink); }
      .cc-config-detect-row:hover { background: color-mix(in srgb, var(--cc-accent) 6%, transparent); border-color: var(--cc-line); }
      .cc-config-detect-path { font: 11px/1.4 Consolas, monospace; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-config-detect-meta { color: var(--cc-muted); font-size: 10px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-link-button { border: 0; background: transparent; color: var(--cc-accent); cursor: pointer; font-size: 11px; padding: 0; }
      .cc-config-card { border: 1px solid var(--cc-line); border-radius: 11px; background: var(--cc-raised); padding: 14px; display: flex; flex-direction: column; gap: 12px; }
      .cc-config-section-head { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
      .cc-config-section-head h3 { margin: 0; font-size: 14px; }
      .cc-config-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
      .cc-config-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
      .cc-config-field > span { font-size: 11px; font-weight: 650; color: var(--cc-faint); }
      .cc-config-field input { width: 100%; height: 32px; border: 1px solid var(--cc-line); border-radius: 7px; background: var(--cc-surface); color: var(--cc-ink); padding: 0 8px; outline: none; font-size: 12px; }
      .cc-config-field input:focus { border-color: var(--cc-accent); box-shadow: 0 0 0 2px var(--cc-accent-soft); }
      .cc-config-field input::placeholder { color: var(--cc-muted); }
      .cc-config-field small { color: var(--cc-muted); font-size: 10px; line-height: 1.4; }
      .cc-config-field.is-override input { border-color: color-mix(in srgb, var(--cc-accent) 35%, var(--cc-line)); }
      .cc-config-switches { display: flex; flex-wrap: wrap; gap: 10px 18px; }
      .cc-config-check { display: flex; align-items: flex-start; gap: 7px; min-width: 180px; cursor: pointer; }
      .cc-config-check input { margin-top: 2px; accent-color: var(--cc-accent); }
      .cc-config-check span { display: flex; flex-direction: column; gap: 1px; }
      .cc-config-check strong { font-size: 11.5px; }
      .cc-config-check small { color: var(--cc-muted); font-size: 10px; line-height: 1.4; }
      .cc-config-check select { margin-left: auto; height: 26px; border: 1px solid var(--cc-line); border-radius: 6px; background: var(--cc-surface); color: var(--cc-ink); font-size: 11px; }
      .cc-config-reset { display: flex; justify-content: flex-end; }
      .cc-config-effective { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 9px 11px; border: 1px solid color-mix(in srgb, var(--cc-accent) 25%, var(--cc-line)); border-radius: 8px; background: var(--cc-accent-soft); font-size: 11.5px; color: var(--cc-accent); }
      .cc-config-effective .cc-muted { color: var(--cc-muted); }
      .cc-config-footer { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
      .cc-config-empty { padding: 16px; color: var(--cc-muted); font-size: 12px; }
      .cc-storage-badge { display: inline-flex; align-items: center; height: 24px; padding: 0 9px; border-radius: 999px; border: 1px solid var(--cc-line); background: var(--cc-surface); color: var(--cc-muted); font-size: 10.5px; font-weight: 650; white-space: nowrap; }
      .cc-storage-badge[data-tone=ok] { color: var(--cc-ok); border-color: color-mix(in srgb, var(--cc-ok) 35%, var(--cc-line)); background: var(--cc-ok-soft); }
      .cc-storage-badge[data-tone=warn] { color: var(--cc-warn); border-color: color-mix(in srgb, var(--cc-warn) 40%, var(--cc-line)); background: var(--cc-warn-soft); }
      .cc-storage-badge[data-tone=bad] { color: var(--cc-danger); border-color: color-mix(in srgb, var(--cc-danger) 35%, var(--cc-line)); background: var(--cc-danger-soft); }
      .cc-ai-model-current { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; padding: 8px 10px; border: 1px solid color-mix(in srgb, var(--cc-accent) 25%, var(--cc-line)); border-radius: 8px; background: var(--cc-accent-soft); color: var(--cc-accent); font-size: 11.5px; }
      .cc-ai-model-current strong { color: var(--cc-ink); font-weight: 650; }
      .cc-ai-model-current .cc-muted { color: var(--cc-muted); }
      .cc-ai-model-picker { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.3fr) auto; gap: 10px; align-items: end; }
      .cc-ai-model-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
      .cc-ai-model-field > span { font-size: 11px; font-weight: 650; color: var(--cc-faint); }
      .cc-ai-model-field select { width: 100%; height: 32px; border: 1px solid var(--cc-line); border-radius: 7px; background: var(--cc-surface); color: var(--cc-ink); padding: 0 8px; outline: none; font-size: 12px; }
      .cc-ai-model-field select:focus { border-color: var(--cc-accent); box-shadow: 0 0 0 2px var(--cc-accent-soft); }
      .cc-ai-model-field select:disabled { opacity: .6; }
      .cc-ai-model-empty { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 11.5px; }
      .cc-ai-model-warn { display: flex; align-items: center; gap: 6px; color: var(--cc-warn); font-size: 11px; }
      .cc-ai-model-note { display: flex; align-items: center; gap: 7px; padding: 8px 10px; border: 1px solid var(--cc-line); border-radius: 8px; font-size: 11.5px; overflow-wrap: anywhere; }
      .cc-ai-model-note.is-ok { border-color: color-mix(in srgb, var(--cc-ok) 35%, var(--cc-line)); background: var(--cc-ok-soft); color: var(--cc-ok); }
      .cc-ai-model-note.is-bad { border-color: color-mix(in srgb, var(--cc-danger) 35%, var(--cc-line)); background: var(--cc-danger-soft); color: var(--cc-danger); }
      .cc-config-help { margin: 0; color: var(--cc-muted); font-size: 11.5px; line-height: 1.55; }
      .cc-config-save-note { display: flex; align-items: center; gap: 7px; padding: 8px 10px; border: 1px solid color-mix(in srgb, var(--cc-accent) 30%, var(--cc-line)); border-radius: 8px; background: var(--cc-accent-soft); color: var(--cc-accent); font-size: 11.5px; overflow-wrap: anywhere; }
      .cc-config-save-note.is-ok { border-color: color-mix(in srgb, var(--cc-ok) 35%, var(--cc-line)); background: var(--cc-ok-soft); color: var(--cc-ok); }
      .cc-config-save-note.is-warn { border-color: color-mix(in srgb, var(--cc-warn) 40%, var(--cc-line)); background: var(--cc-warn-soft); color: var(--cc-warn); }
      .cc-storage-modes { display: inline-flex; align-self: flex-start; padding: 2px; border: 1px solid var(--cc-line); border-radius: 8px; background: var(--cc-surface); gap: 2px; }
      .cc-storage-mode { border: 0; background: transparent; color: var(--cc-muted); height: 26px; padding: 0 10px; border-radius: 6px; font-size: 11.5px; font-weight: 650; display: inline-flex; align-items: center; gap: 5px; cursor: pointer; }
      .cc-storage-mode.is-active { background: var(--cc-accent-soft); color: var(--cc-accent); }
      .cc-storage-local { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 11px; color: var(--cc-muted); }
      .cc-storage-local code, .cc-storage-target { font: 10.5px/1.4 Consolas, monospace; color: var(--cc-muted); overflow-wrap: anywhere; }
      .cc-config-span2 { grid-column: span 2; }
      .cc-storage-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .cc-storage-test { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; padding: 8px 10px; border: 1px solid var(--cc-line); border-radius: 8px; background: var(--cc-surface); font-size: 11.5px; overflow-wrap: anywhere; }
      .cc-storage-test.is-ok { border-color: color-mix(in srgb, var(--cc-ok) 35%, var(--cc-line)); background: var(--cc-ok-soft); color: var(--cc-ok); }
      .cc-storage-test.is-bad { border-color: color-mix(in srgb, var(--cc-danger) 35%, var(--cc-line)); background: var(--cc-danger-soft); color: var(--cc-danger); }
      .cc-storage-last { color: var(--cc-muted); font-size: 10.5px; line-height: 1.5; overflow-wrap: anywhere; }
      .cc-syncfiles { display: flex; flex-direction: column; gap: 5px; border: 1px dashed var(--cc-line); border-radius: 9px; padding: 9px 10px; background: var(--cc-surface); }
      .cc-syncfiles-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; flex-wrap: wrap; font-size: 11.5px; }
      .cc-syncfiles-head strong { color: var(--cc-ink); }
      .cc-syncfile { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; font-size: 11px; color: var(--cc-muted); }
      .cc-syncfile code { font: 10.5px/1.45 Consolas, "Cascadia Code", monospace; color: var(--cc-ink); overflow-wrap: anywhere; }
      .cc-syncfile.is-local code { color: var(--cc-muted); }
      .cc-common { width: 100%; max-width: 1180px; margin: 0 auto; padding: 18px 24px 38px; display: flex; flex-direction: column; gap: 12px; }
      .cc-common-searchinput { height: 46px; font-size: 14.5px; padding: 0 14px; }
      .cc-dbtype-select .cc-select-trigger { width: 100%; max-width: none; height: 32px; border-radius: 7px; padding: 0 8px 0 9px; background: var(--cc-surface); }
      .cc-dbtype-select .cc-select-trigger > svg:first-child { color: var(--cc-accent); flex: none; }
      .cc-dbtype-select .cc-select-value { color: var(--cc-ink); font-size: 12px; }
      .cc-dbtype-select .cc-select-chevron { color: var(--cc-faint); flex: none; }
      .cc-dbtype-select.is-open .cc-select-trigger { border-color: var(--cc-accent); box-shadow: 0 0 0 2px var(--cc-accent-soft); }
      .cc-dbtype-select .cc-select-pop { left: 0; right: auto; width: 100%; min-width: 230px; }
      .cc-dbtype-select .cc-select-list { max-height: 220px; padding: 4px; }
      .cc-dbtype-select .cc-select-option { padding: 7px 8px; }
      .cc-dbtype-select .cc-select-option-main strong { font-size: 12.5px; }
      .cc-dbtype-select .cc-select-option-main small { font-size: 10.5px; }
      .cc-common-file { display: flex; align-items: center; gap: 6px; font-size: 10.5px; color: var(--cc-faint); }
      .cc-common-file code { font: 10.5px/1.4 Consolas, monospace; overflow-wrap: anywhere; }
      .cc-common-toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .cc-common-toolbar-gap { flex: 1 1 12px; }
      .cc-common-dbstate { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; color: var(--cc-muted); }
      .cc-common-dbstate.is-ok { color: var(--cc-ok); }
      .cc-common-notice { display: flex; align-items: flex-start; gap: 7px; padding: 8px 10px; border: 1px solid var(--cc-line); border-radius: 8px; font-size: 11.5px; line-height: 1.55; overflow-wrap: anywhere; }
      .cc-common-notice.is-ok { border-color: color-mix(in srgb, var(--cc-ok) 35%, var(--cc-line)); background: var(--cc-ok-soft); color: var(--cc-ok); }
      .cc-common-notice.is-error { border-color: color-mix(in srgb, var(--cc-danger) 35%, var(--cc-line)); background: var(--cc-danger-soft); color: var(--cc-danger); }
      .cc-common-card { border: 1px solid var(--cc-line); border-radius: 12px; background: var(--cc-raised); padding: 13px 14px; display: flex; flex-direction: column; gap: 10px; }
      .cc-common-textarea { width: 100%; min-height: 140px; border: 1px solid var(--cc-line); border-radius: 8px; background: var(--cc-surface); color: var(--cc-ink); padding: 8px 10px; font: 11.5px/1.6 Consolas, "Cascadia Code", monospace; outline: none; resize: vertical; }
      .cc-common-textarea:focus { border-color: var(--cc-accent); box-shadow: 0 0 0 3px var(--cc-accent-soft); }
      .cc-common-path { font: 10px/1.4 Consolas, monospace; overflow-wrap: anywhere; }
      .cc-common-list { display: flex; flex-direction: column; gap: 8px; }
      .cc-common-item { border: 1px solid var(--cc-line); border-radius: 11px; background: var(--cc-raised); padding: 9px 11px; display: flex; flex-direction: column; gap: 6px; }
      .cc-common-item.is-open { border-color: color-mix(in srgb, var(--cc-accent) 35%, var(--cc-line)); }
      .cc-common-item.is-selected { border-color: color-mix(in srgb, var(--cc-accent) 45%, var(--cc-line)); background: color-mix(in srgb, var(--cc-accent) 4%, var(--cc-raised)); }
      .cc-common-check { width: 14px; height: 14px; flex: none; margin: 0 2px 0 0; accent-color: var(--cc-accent); cursor: pointer; }
      .cc-common-check:disabled { cursor: default; opacity: .6; }
      .cc-common-selectinfo { font-size: 11.5px; font-weight: 650; color: var(--cc-accent); white-space: nowrap; }
      .cc-common-itemhead { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .cc-common-toggle { appearance: none; border: 0; background: transparent; padding: 0; display: inline-flex; align-items: center; gap: 5px; color: var(--cc-ink); cursor: pointer; font: inherit; min-width: 0; }
      .cc-common-chev { color: var(--cc-muted); transition: transform .15s ease; }
      .cc-common-chev.is-open { transform: rotate(90deg); }
      .cc-common-name { font-size: 13px; font-weight: 650; overflow-wrap: anywhere; }
      .cc-common-schema { font: 10.5px/1.4 Consolas, monospace; color: var(--cc-muted); padding: 1px 5px; border-radius: 5px; background: var(--cc-sunken); }
      .cc-common-source { font-size: 10px; padding: 2px 7px; border-radius: 999px; border: 1px solid var(--cc-line); color: var(--cc-muted); background: var(--cc-surface); }
      .cc-common-source[data-source=database] { color: var(--cc-ok); border-color: color-mix(in srgb, var(--cc-ok) 35%, var(--cc-line)); background: var(--cc-ok-soft); }
      .cc-common-source[data-source=code] { color: var(--cc-accent); border-color: color-mix(in srgb, var(--cc-accent) 35%, var(--cc-line)); background: var(--cc-accent-soft); }
      .cc-common-colcount { font-size: 10.5px; color: var(--cc-faint); }
      .cc-common-itemactions { margin-left: auto; display: inline-flex; align-items: center; gap: 10px; }
      .cc-common-itemactions .cc-link-button.is-danger { color: var(--cc-danger); }
      .cc-common-desc { margin: 0; font-size: 12px; line-height: 1.6; color: var(--cc-ink); overflow-wrap: anywhere; }
      .cc-common-detail { border-top: 1px dashed var(--cc-line); padding-top: 8px; display: flex; flex-direction: column; gap: 8px; }
      .cc-common-cols { display: flex; flex-direction: column; gap: 2px; max-height: 320px; overflow: auto; }
      .cc-common-colrow { display: grid; grid-template-columns: minmax(120px, 1.2fr) minmax(90px, 1fr) minmax(0, 2fr); gap: 8px; padding: 3px 4px; font-size: 11px; border-radius: 5px; }
      .cc-common-colrow.cc-common-colhead { font-weight: 650; color: var(--cc-muted); border-bottom: 1px solid var(--cc-line); border-radius: 0; }
      .cc-common-colrow code { font: 10.5px/1.45 Consolas, monospace; color: var(--cc-ink); overflow-wrap: anywhere; }
      .cc-common-coltype { color: var(--cc-accent); font: 10.5px/1.45 Consolas, monospace; overflow-wrap: anywhere; }
      .cc-common-colcomment { color: var(--cc-muted); overflow-wrap: anywhere; }
      .cc-common-meta { display: flex; align-items: center; gap: 6px 14px; flex-wrap: wrap; font-size: 10.5px; color: var(--cc-faint); overflow-wrap: anywhere; }
      .cc-common-more { display: flex; justify-content: center; padding: 4px 0; }
      @media (max-width: 760px) {
        .cc-common { padding: 12px 12px 28px; }
        .cc-common-colrow { grid-template-columns: minmax(90px, 1fr) minmax(70px, 1fr); }
        .cc-common-colcomment { grid-column: 1 / -1; }
      }
      .cc-third-page { width: 100%; max-width: 1180px; margin: 0 auto; padding: 18px 24px 34px; display: flex; flex-direction: column; gap: 12px; }
      .cc-third-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 14px; flex-wrap: wrap; }
      .cc-third-head-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; justify-content: flex-end; }
      .cc-third-kicker { display: inline-block; color: var(--cc-accent); font-size: 10px; font-weight: 700; letter-spacing: .1em; text-transform: uppercase; }
      .cc-third-head h2 { margin: 4px 0 0; font-size: 22px; line-height: 1.25; letter-spacing: -.01em; }
      .cc-third-intro { margin: 4px 0 0; max-width: 760px; color: var(--cc-muted); font-size: 11.8px; line-height: 1.55; }
      .cc-third-meta { color: var(--cc-muted); font-size: 11px; }
      .cc-third-stats { display: flex; align-items: stretch; gap: 8px; flex-wrap: wrap; }
      .cc-third-stat { display: flex; align-items: baseline; gap: 6px; padding: 7px 11px; border: 1px solid var(--cc-line); border-radius: 9px; background: var(--cc-raised); white-space: nowrap; }
      .cc-third-stat strong { font-size: 16px; line-height: 1; font-weight: 700; }
      .cc-third-stat span { font-size: 11px; color: var(--cc-muted); }
      .cc-third-stat[data-tone=accent] strong { color: var(--cc-accent); }
      .cc-third-stat[data-tone=ok] strong { color: var(--cc-ok); }
      .cc-third-stat[data-tone=bad] strong { color: var(--cc-danger); }
      .cc-third-body { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; align-items: start; }
      .cc-third-body.has-pick { grid-template-columns: minmax(0, 1fr) 232px; }
      .cc-third-main { min-width: 0; display: flex; flex-direction: column; gap: 12px; }
      .cc-third-tray { position: sticky; top: 12px; align-self: start; display: flex; flex-direction: column; max-height: min(340px, calc(100vh - 180px)); border: 1px solid var(--cc-line); border-radius: 11px; background: var(--cc-raised); overflow: hidden; box-shadow: 0 4px 16px rgba(15,23,42,.06); }
      .cc-third-tray-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 10px; border-bottom: 1px solid var(--cc-line); background: var(--cc-sunken); }
      .cc-third-tray-head strong { font-size: 11.5px; font-weight: 650; white-space: nowrap; }
      .cc-third-tray-head span { color: var(--cc-muted); font-size: 10px; white-space: nowrap; }
      .cc-third-tray-list { display: flex; flex-direction: column; gap: 2px; padding: 4px; overflow-y: auto; }
      .cc-third-tray-item { display: flex; align-items: center; gap: 6px; padding: 4px 6px; border-radius: 7px; }
      .cc-third-tray-item:hover { background: color-mix(in srgb, var(--cc-ink) 4%, transparent); }
      .cc-third-tray-main { min-width: 0; flex: 1; display: flex; flex-direction: column; gap: 1px; }
      .cc-third-tray-main strong { font-size: 11.5px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-third-tray-main span { font: 10px/1.4 Consolas, "Cascadia Code", monospace; color: var(--cc-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-third-tray-item.is-missing .cc-third-tray-main span { color: var(--cc-warn); }
      .cc-third-tray-remove { flex: none; border: 1px solid var(--cc-line); background: transparent; color: var(--cc-muted); border-radius: 5px; padding: 1px 6px; font-size: 10px; line-height: 1.5; cursor: pointer; white-space: nowrap; }
      .cc-third-tray-remove:hover:not(:disabled) { color: var(--cc-danger); border-color: color-mix(in srgb, var(--cc-danger) 40%, var(--cc-line)); background: var(--cc-danger-soft); }
      .cc-third-tray-remove:disabled { opacity: .5; cursor: not-allowed; }
      .cc-third-toolbar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
      .cc-third-search { flex: 1 1 260px; max-width: 460px; height: 32px; }
      .cc-third-pickall { display: inline-flex; align-items: center; gap: 6px; color: var(--cc-muted); font-size: 11.5px; cursor: pointer; user-select: none; }
      .cc-third-pickall input { width: 14px; height: 14px; margin: 0; accent-color: var(--cc-accent); cursor: pointer; }
      .cc-third-note { margin: 0; align-items: center; }
      .cc-third-warn { margin: 0; background: var(--cc-warn-soft); }
      .cc-third-list { border: 1px solid var(--cc-line); border-radius: 11px; background: var(--cc-raised); overflow: hidden; }
      .cc-third-listhead, .cc-third-row { display: grid; grid-template-columns: 18px 26px minmax(0, 1fr) 215px 64px 134px; align-items: center; gap: 8px; padding: 0 12px; }
      .cc-third-listhead { min-height: 30px; background: var(--cc-sunken); border-bottom: 1px solid var(--cc-line); color: var(--cc-faint); font-size: 10.5px; font-weight: 650; }
      .cc-third-row { min-height: 58px; padding-top: 7px; padding-bottom: 7px; border-bottom: 1px solid var(--cc-line); }
      .cc-third-row:last-child { border-bottom: 0; }
      .cc-third-row:hover { background: color-mix(in srgb, var(--cc-ink) 3%, transparent); }
      .cc-third-row.is-checked { background: color-mix(in srgb, var(--cc-accent) 5.5%, transparent); }
      .cc-third-check { display: inline-flex; align-items: center; justify-content: center; cursor: pointer; }
      .cc-third-check input { width: 14px; height: 14px; margin: 0; accent-color: var(--cc-accent); cursor: pointer; }
      .cc-third-icon { width: 26px; height: 26px; border-radius: 7px; background: var(--cc-accent-soft); color: var(--cc-accent); display: inline-flex; align-items: center; justify-content: center; }
      .cc-third-main { min-width: 0; display: flex; flex-direction: column; gap: 3px; }
      .cc-third-title { display: flex; align-items: center; gap: 6px; min-width: 0; }
      .cc-third-title strong { font-size: 12.5px; font-weight: 650; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
      .cc-third-reqbtn { margin-left: auto; flex: none; border: 1px solid var(--cc-line); background: transparent; color: var(--cc-faint); border-radius: 5px; padding: 1px 5px; font-size: 9.5px; line-height: 1.45; cursor: pointer; white-space: nowrap; }
      .cc-third-reqbtn:hover:not(:disabled) { color: var(--cc-accent); border-color: color-mix(in srgb, var(--cc-accent) 40%, var(--cc-line)); }
      .cc-third-reqbtn.is-set { color: var(--cc-accent); border-color: color-mix(in srgb, var(--cc-accent) 35%, var(--cc-line)); background: var(--cc-accent-soft); }
      .cc-third-reqbtn.is-bad { color: var(--cc-danger); border-color: color-mix(in srgb, var(--cc-danger) 40%, var(--cc-line)); background: var(--cc-danger-soft); }
      .cc-third-reqbtn:disabled { opacity: .5; cursor: not-allowed; }
      .cc-third-tag { flex: none; font-size: 9.5px; font-weight: 700; color: var(--cc-warn); background: var(--cc-warn-soft); border-radius: 4px; padding: 1px 5px; }
      .cc-third-coords { color: var(--cc-muted); font: 10.5px/1.35 Consolas, monospace; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-third-repos { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; min-width: 0; }
      .cc-third-repo, .cc-third-more { font-size: 10px; color: var(--cc-faint); background: var(--cc-sunken); border: 1px solid var(--cc-line); border-radius: 4px; padding: 1px 5px; white-space: nowrap; }
      .cc-third-declared { color: var(--cc-info); font-size: 10px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 220px; }
      .cc-third-declared.is-muted { color: var(--cc-faint); }
      .cc-third-reqline { display: flex; align-items: center; gap: 6px; min-width: 0; font-size: 10px; line-height: 1.45; }
      .cc-third-reqtext { color: var(--cc-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
      .cc-third-reqbadge { flex: none; font-size: 9.5px; font-weight: 700; border-radius: 999px; padding: 1px 6px; white-space: nowrap; }
      .cc-third-reqbadge.is-ok { color: var(--cc-ok); background: var(--cc-ok-soft); }
      .cc-third-reqbadge.is-bad { color: var(--cc-danger); background: var(--cc-danger-soft); }
      .cc-third-reqbadge.is-muted { color: var(--cc-faint); background: var(--cc-sunken); }
      .cc-third-reqwhy { font-size: 10px; line-height: 1.45; color: var(--cc-danger); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-third-row.is-unmet { background: color-mix(in srgb, var(--cc-danger) 4%, transparent); }
      .cc-third-row.is-unmet:hover { background: color-mix(in srgb, var(--cc-danger) 6%, transparent); }
      .cc-third-version { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
      .cc-third-build { display: flex; align-items: baseline; gap: 4px; min-width: 0; padding: 0 2px; font-size: 9.5px; line-height: 1.4; color: var(--cc-faint); white-space: nowrap; overflow: hidden; }
      .cc-third-build strong { font: 600 9.5px/1.4 Consolas, "Cascadia Code", monospace; color: var(--cc-muted); overflow: hidden; text-overflow: ellipsis; }
      .cc-third-build.is-unknown strong { color: var(--cc-faint); font-family: inherit; font-weight: 500; }
      .cc-third-select { width: 100%; height: 27px; border: 1px solid var(--cc-line); border-radius: 7px; background: var(--cc-surface); color: var(--cc-ink); font-size: 11.5px; padding: 0 6px; outline: none; color-scheme: light dark; }
      .cc-third-select:focus-visible { border-color: var(--cc-accent); box-shadow: 0 0 0 2px var(--cc-accent-soft); }
      .cc-third-status { display: flex; justify-content: flex-start; }
      .cc-third-actions { display: flex; align-items: center; justify-content: flex-end; gap: 5px; min-width: 0; }
      .cc-third-actions .cc-btn { padding-left: 8px; padding-right: 8px; white-space: nowrap; flex: none; }
      .cc-third-state { display: inline-flex; align-items: center; height: 20px; padding: 0 7px; border-radius: 999px; font-size: 10px; font-weight: 700; white-space: nowrap; }
      .cc-third-state.is-ok { color: var(--cc-ok); background: var(--cc-ok-soft); }
      .cc-third-state.is-missing { color: var(--cc-warn); background: var(--cc-warn-soft); }
      .cc-third-packbar { position: sticky; bottom: 10px; z-index: 4; display: flex; align-items: center; justify-content: space-between; gap: 14px; flex-wrap: wrap; padding: 10px 13px; border: 1px solid var(--cc-line); border-radius: 11px; background: var(--cc-raised); box-shadow: 0 8px 26px rgba(15,23,42,.10); }
      .cc-third-packinfo { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
      .cc-third-packinfo strong { font-size: 12.5px; }
      .cc-third-packinfo span { color: var(--cc-muted); font-size: 11px; line-height: 1.4; }
      .cc-third-packactions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
      .cc-third-empty { display: flex; flex-direction: column; gap: 10px; }
      .cc-third-remote { border: 1px solid var(--cc-line); border-radius: 11px; background: var(--cc-raised); padding: 10px; display: flex; flex-direction: column; gap: 8px; }
      .cc-third-remote-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
      .cc-third-remote-head > div { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
      .cc-third-remote-head strong { font-size: 12px; line-height: 1.4; }
      .cc-third-remote-head span { color: var(--cc-muted); font-size: 10.5px; line-height: 1.5; overflow-wrap: anywhere; }
      .cc-third-remote-empty { display: flex; flex-direction: column; gap: 3px; padding: 8px 4px; color: var(--cc-muted); font-size: 11px; line-height: 1.5; }
      .cc-third-remote-list { background: var(--cc-surface); }
      .cc-third-remote-list .cc-third-repo { max-width: 210px; overflow: hidden; text-overflow: ellipsis; }
      .cc-third-remote .cc-search-note { margin: 0; }
      .cc-req-card { width: min(560px, 94%); }
      .cc-req-body { padding: 13px 15px; display: flex; flex-direction: column; gap: 10px; overflow: auto; }
      .cc-req-field { display: flex; flex-direction: column; gap: 4px; font-size: 11px; color: var(--cc-muted); }
      .cc-req-field input { height: 30px; padding: 0 9px; border: 1px solid var(--cc-line); border-radius: 7px; background: var(--cc-surface); color: var(--cc-ink); font: 11.5px/1.4 Consolas, "Cascadia Code", monospace; outline: none; }
      .cc-req-field input:focus-visible { border-color: var(--cc-accent); box-shadow: 0 0 0 2px var(--cc-accent-soft); }
      .cc-req-hint { margin: 0; color: var(--cc-faint); font-size: 10.5px; line-height: 1.55; }
      .cc-req-error { margin: 0; padding: 7px 9px; border-radius: 7px; background: var(--cc-danger-soft); color: var(--cc-danger); font-size: 11px; line-height: 1.45; }
      .cc-pull-card { width: min(600px, 94%); }
      .cc-pull-quick { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
      .cc-pull-chip { appearance: none; border: 1px solid var(--cc-line); border-radius: 999px; background: var(--cc-surface); color: var(--cc-muted); font-size: 10.5px; line-height: 1.2; padding: 4px 9px; cursor: pointer; }
      .cc-pull-chip:hover:not(:disabled) { color: var(--cc-ink); border-color: color-mix(in srgb, var(--cc-accent) 35%, var(--cc-line)); }
      .cc-pull-chip.is-active { color: var(--cc-accent); border-color: color-mix(in srgb, var(--cc-accent) 45%, var(--cc-line)); background: var(--cc-accent-soft); font-weight: 600; }
      .cc-pull-chip:disabled { opacity: .55; cursor: default; }
      .cc-pull-check { display: flex; align-items: center; gap: 6px; font-size: 11px; color: var(--cc-muted); cursor: pointer; }
      .cc-pull-check input { margin: 0; }
      .cc-pull-status { font-size: 11px; line-height: 1.5; color: var(--cc-muted); overflow-wrap: anywhere; }
      .cc-pull-status.is-error { color: var(--cc-danger); }
      .cc-pull-versions { display: flex; flex-wrap: wrap; gap: 6px; max-height: 132px; overflow: auto; padding: 8px; border: 1px solid var(--cc-line); border-radius: 8px; background: var(--cc-surface); }
      .cc-pull-ver { display: inline-flex; align-items: center; gap: 5px; padding: 3px 8px; border: 1px solid var(--cc-line); border-radius: 999px; background: var(--cc-raised); color: var(--cc-ink); font: 10.5px/1.3 Consolas, "Cascadia Code", monospace; appearance: none; cursor: pointer; }
      .cc-pull-ver:hover:not(:disabled) { border-color: color-mix(in srgb, var(--cc-accent) 45%, var(--cc-line)); }
      .cc-pull-ver:disabled { opacity: .55; cursor: default; }
      .cc-pull-ver.is-latest { border-color: color-mix(in srgb, var(--cc-accent) 45%, var(--cc-line)); background: var(--cc-accent-soft); color: var(--cc-accent); font-weight: 600; }
      .cc-pull-ver.is-picked { border-color: var(--cc-accent); box-shadow: 0 0 0 2px var(--cc-accent-soft); font-weight: 600; }
      .cc-pull-tag { font-style: normal; font-size: 9.5px; padding: 1px 4px; border-radius: 4px; background: color-mix(in srgb, var(--cc-muted) 14%, transparent); color: var(--cc-muted); font-family: inherit; }
      .cc-pull-ver.is-latest .cc-pull-tag { background: color-mix(in srgb, var(--cc-accent) 16%, transparent); color: var(--cc-accent); }
      .cc-pull-tag-pick { background: var(--cc-accent) !important; color: #fff !important; }
      .cc-sim-page { width: 100%; max-width: 1640px; margin: 0 auto; padding: 18px 24px 34px; display: flex; flex-direction: column; gap: 12px; }
      .cc-sim-badge { display: inline-flex; align-items: center; gap: 6px; padding: 4px 9px; border: 1px solid var(--cc-line); border-radius: 999px; background: var(--cc-surface); color: var(--cc-muted); font-size: 11px; max-width: 320px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-sim-badge.is-on { color: var(--cc-ok); border-color: color-mix(in srgb, var(--cc-ok) 35%, var(--cc-line)); background: var(--cc-ok-soft); }
      .cc-sim-dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; flex: none; }
      .cc-sim-notice { display: flex; align-items: center; gap: 7px; padding: 8px 10px; border: 1px solid color-mix(in srgb, var(--cc-accent) 30%, var(--cc-line)); border-radius: 8px; background: var(--cc-accent-soft); color: var(--cc-accent); font-size: 11.5px; line-height: 1.5; overflow-wrap: anywhere; }
      .cc-sim-notice.is-error { border-color: color-mix(in srgb, var(--cc-danger) 35%, var(--cc-line)); background: var(--cc-danger-soft); color: var(--cc-danger); }
      .cc-sim-layout { display: grid; grid-template-columns: 370px minmax(0, 1fr); gap: 12px; align-items: start; }
      .cc-sim-side { border: 1px solid var(--cc-line); border-radius: 12px; background: var(--cc-raised); padding: 12px; display: flex; flex-direction: column; gap: 9px; min-width: 0; }
      .cc-sim-field { display: flex; flex-direction: column; gap: 4px; font-size: 11px; color: var(--cc-muted); min-width: 0; }
      .cc-sim-field input, .cc-sim-field textarea { width: 100%; box-sizing: border-box; border: 1px solid var(--cc-line); border-radius: 7px; background: var(--cc-surface); color: var(--cc-ink); font: 11.5px/1.45 Consolas, "Cascadia Code", monospace; outline: none; padding: 6px 8px; }
      .cc-sim-field input { height: 30px; padding: 0 8px; }
      .cc-sim-field textarea { min-height: 210px; resize: vertical; white-space: pre; overflow: auto; tab-size: 2; }
      .cc-sim-field input:focus-visible, .cc-sim-field textarea:focus-visible { border-color: var(--cc-accent); box-shadow: 0 0 0 2px var(--cc-accent-soft); }
      .cc-sim-row2 { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
      .cc-sim-hint { font-size: 10.5px; line-height: 1.5; color: var(--cc-faint); }
      .cc-sim-side-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding-top: 2px; }
      .cc-sim-stage { border: 1px solid var(--cc-line); border-radius: 12px; background: var(--cc-raised); display: flex; flex-direction: column; overflow: hidden; min-width: 0; }
      .cc-sim-toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 9px 10px; border-bottom: 1px solid var(--cc-line); }
      .cc-sim-pageselect { display: flex; align-items: center; gap: 6px; flex: 1 1 220px; min-width: 0; border: 1px solid var(--cc-line); border-radius: 7px; background: var(--cc-surface); padding: 0 7px; height: 30px; color: var(--cc-muted); }
      .cc-sim-pageselect select { flex: 1; min-width: 0; border: none; background: transparent; color: var(--cc-ink); font-size: 11.5px; outline: none; height: 28px; }
      .cc-sim-query { flex: 0 1 210px; min-width: 110px; height: 30px; border: 1px solid var(--cc-line); border-radius: 7px; background: var(--cc-surface); color: var(--cc-ink); padding: 0 8px; font: 11px/1.4 Consolas, "Cascadia Code", monospace; outline: none; }
      .cc-sim-query:focus { border-color: var(--cc-accent); box-shadow: 0 0 0 2px var(--cc-accent-soft); }
      .cc-sim-subbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 7px 10px; border-bottom: 1px solid var(--cc-line); background: var(--cc-surface); }
      .cc-sim-url { flex: 1 1 200px; min-width: 0; font: 10.5px/1.4 Consolas, "Cascadia Code", monospace; color: var(--cc-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-sim-viewports { display: inline-flex; align-items: center; gap: 4px; flex-wrap: wrap; }
      .cc-sim-chip { appearance: none; border: 1px solid var(--cc-line); border-radius: 999px; background: var(--cc-surface); color: var(--cc-muted); font-size: 10px; line-height: 1.2; padding: 3px 8px; cursor: pointer; }
      .cc-sim-chip.is-active { color: var(--cc-accent); border-color: color-mix(in srgb, var(--cc-accent) 45%, var(--cc-line)); background: var(--cc-accent-soft); font-weight: 600; }
      .cc-sim-stagebody { background: var(--cc-surface); min-height: 320px; }
      .cc-sim-viewportwrap { padding: 10px; overflow: auto; display: flex; justify-content: center; background: color-mix(in srgb, var(--cc-surface) 70%, var(--cc-line)); }
      .cc-sim-frame { border: 1px solid var(--cc-line); border-radius: 6px; background: #fff; box-shadow: 0 6px 22px rgba(15, 23, 42, .08); display: block; }
      .cc-sim-placeholder { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; padding: 48px 20px; text-align: center; color: var(--cc-muted); font-size: 12px; line-height: 1.6; min-height: 320px; }
      .cc-sim-placeholder strong { color: var(--cc-ink); font-size: 13px; }
      .cc-sim-placeholder p { margin: 0; max-width: 440px; }
      .cc-sim-logbar { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding: 7px 10px; border-top: 1px solid var(--cc-line); background: var(--cc-surface); font-size: 11px; color: var(--cc-muted); }
      .cc-sim-searchcard { border: 1px solid var(--cc-line); border-radius: 14px; background: var(--cc-raised); padding: 12px; display: flex; flex-direction: column; gap: 9px; }
      .cc-sim-searchrow { display: flex; align-items: center; gap: 8px; }
      .cc-sim-searchicon { display: inline-flex; align-items: center; justify-content: center; color: var(--cc-muted); flex: none; margin-left: 2px; }
      .cc-sim-searchinput { flex: 1; min-width: 0; height: 38px; border: 1px solid var(--cc-line); border-radius: 9px; background: var(--cc-surface); color: var(--cc-ink); padding: 0 12px; font-size: 13px; outline: none; }
      .cc-sim-searchinput:focus { border-color: var(--cc-accent); box-shadow: 0 0 0 3px var(--cc-accent-soft); }
      .cc-sim-searchhint { font-size: 11px; line-height: 1.5; color: var(--cc-muted); }
      .cc-sim-routeinfo { display: flex; align-items: center; gap: 6px; font-size: 11px; line-height: 1.5; color: var(--cc-muted); padding: 5px 8px; border: 1px dashed var(--cc-line); border-radius: 7px; background: var(--cc-surface); }
      .cc-sim-routeinfo .cc-icon { flex: none; color: var(--cc-accent); }
      .cc-sim-results { display: flex; flex-direction: column; gap: 5px; max-height: 250px; overflow: auto; padding-right: 2px; }
      .cc-sim-result { appearance: none; width: 100%; text-align: left; display: flex; align-items: center; justify-content: space-between; gap: 10px; border: 1px solid var(--cc-line); border-radius: 9px; background: var(--cc-surface); color: var(--cc-ink); padding: 7px 10px; cursor: pointer; font: inherit; }
      .cc-sim-result:hover { border-color: color-mix(in srgb, var(--cc-accent) 40%, var(--cc-line)); background: var(--cc-accent-soft); }
      .cc-sim-result.is-active { border-color: var(--cc-accent); background: var(--cc-accent-soft); box-shadow: 0 0 0 2px color-mix(in srgb, var(--cc-accent) 18%, transparent); }
      .cc-sim-result-main { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
      .cc-sim-result-main strong { font-size: 12.5px; font-weight: 650; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-sim-result-file { font-size: 11px; color: var(--cc-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-sim-result-path { font-size: 10px; color: var(--cc-faint); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-sim-result-tags { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; justify-content: flex-end; flex: none; max-width: 45%; }
      .cc-sim-tag { display: inline-flex; align-items: center; padding: 2px 7px; border-radius: 999px; border: 1px solid var(--cc-line); background: var(--cc-raised); color: var(--cc-muted); font-size: 10px; line-height: 1.4; white-space: nowrap; }
      .cc-sim-tag.is-ok { color: var(--cc-ok); border-color: color-mix(in srgb, var(--cc-ok) 35%, var(--cc-line)); background: var(--cc-ok-soft); }
      .cc-sim-tag.is-warn { color: var(--cc-danger); border-color: color-mix(in srgb, var(--cc-danger) 35%, var(--cc-line)); background: var(--cc-danger-soft); }
      .cc-sim-plan { display: flex; align-items: center; justify-content: space-between; gap: 14px; flex-wrap: wrap; border: 1px solid color-mix(in srgb, var(--cc-accent) 35%, var(--cc-line)); border-radius: 14px; background: linear-gradient(135deg, var(--cc-accent-soft), var(--cc-raised) 70%); padding: 12px 14px; }
      .cc-sim-planactions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .cc-sim-planinfo { display: flex; flex-direction: column; gap: 5px; min-width: 0; flex: 1 1 340px; }
      .cc-sim-plankicker { display: inline-flex; align-items: center; gap: 5px; font-size: 10.5px; font-weight: 650; color: var(--cc-accent); text-transform: uppercase; letter-spacing: .02em; }
      .cc-sim-plantitle { font-size: 14px; font-weight: 700; color: var(--cc-ink); overflow-wrap: anywhere; }
      .cc-sim-planmeta { display: flex; align-items: center; gap: 6px 14px; flex-wrap: wrap; font-size: 11px; color: var(--cc-muted); }
      .cc-sim-planmeta code { font: 10.5px/1.4 Consolas, "Cascadia Code", monospace; padding: 1px 5px; border-radius: 5px; background: color-mix(in srgb, var(--cc-surface) 80%, var(--cc-line)); color: var(--cc-ink); overflow-wrap: anywhere; }
      .cc-sim-advbar { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
      .cc-sim-advtoggle { appearance: none; display: inline-flex; align-items: center; gap: 5px; border: 1px solid var(--cc-line); border-radius: 999px; background: var(--cc-raised); color: var(--cc-muted); font-size: 11px; padding: 4px 10px; cursor: pointer; }
      .cc-sim-advtoggle:hover { color: var(--cc-ink); border-color: var(--cc-accent); }
      .cc-sim-advanced { border: 1px dashed var(--cc-line); border-radius: 12px; background: var(--cc-raised); padding: 12px; display: flex; flex-direction: column; gap: 10px; }
      .cc-sim-advgrid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 9px; }
      .cc-sim-advgrid > *:nth-child(2), .cc-sim-advgrid > *:nth-child(3), .cc-sim-advgrid > *:nth-child(4), .cc-sim-advgrid > *:nth-child(7), .cc-sim-advgrid > *:nth-child(n+8) { grid-column: 1 / -1; }
      .cc-sim-logs { border-top: 1px solid var(--cc-line); background: var(--cc-surface); max-height: 190px; overflow: auto; padding: 8px 10px; font: 10.5px/1.55 Consolas, "Cascadia Code", monospace; white-space: pre-wrap; color: var(--cc-muted); overflow-wrap: anywhere; }
      @media (max-width: 960px) {
        .cc-sim-layout { grid-template-columns: minmax(0, 1fr); }
        .cc-sim-page { padding: 14px 12px 24px; }
        .cc-sim-advgrid { grid-template-columns: minmax(0, 1fr); }
      }
      .cc-pull-more { font-size: 10.5px; color: var(--cc-faint); align-self: center; }
      @media (max-width: 1080px) {
        .cc-third-body.has-pick { grid-template-columns: minmax(0, 1fr); }
        .cc-third-tray { position: static; order: -1; max-height: 210px; }
      }
      @media (max-width: 760px) {
        .cc-third-listhead { display: none; }
        .cc-third-row { grid-template-columns: 18px 26px minmax(0, 1fr) 64px; row-gap: 7px; }
        .cc-third-version { grid-column: 3 / 5; }
        .cc-third-status { grid-column: 4; }
        .cc-third-actions { grid-column: 3 / 5; justify-content: flex-start; }
      }
      .cc-branch-card { width: min(560px, 94%); }
      .cc-batch-branch-card { width: min(680px, 94%); }
      .cc-batch-branch-list { display: flex; flex-direction: column; gap: 1px; max-height: 40vh; overflow: auto; border: 1px solid var(--cc-line); border-radius: 8px; }
      .cc-batch-branch-row { display: flex; align-items: baseline; gap: 8px; padding: 6px 9px; font-size: 11.5px; }
      .cc-batch-branch-row + .cc-batch-branch-row { border-top: 1px solid color-mix(in srgb, var(--cc-line) 55%, transparent); }
      .cc-batch-branch-row strong { flex: 0 0 34%; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
      .cc-batch-branch-row .cc-batch-branch-state { flex: none; font-size: 10.5px; font-weight: 700; color: var(--cc-muted); }
      .cc-batch-branch-row .cc-batch-branch-msg { min-width: 0; color: var(--cc-muted); font-size: 10.5px; }
      .cc-batch-branch-row.is-ok .cc-batch-branch-state { color: var(--cc-ok); }
      .cc-batch-branch-row.is-skip .cc-batch-branch-state { color: var(--cc-faint); }
      .cc-batch-branch-row.is-failed .cc-batch-branch-state, .cc-batch-branch-row.is-failed .cc-batch-branch-msg { color: var(--cc-danger); }
      .cc-job-progress { display: flex; flex-direction: column; gap: 6px; }
      .cc-job-steps { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; max-height: 168px; overflow: auto; }
      .cc-job-steps li { display: flex; align-items: flex-start; gap: 6px; font-size: 11px; line-height: 1.45; color: var(--cc-muted); }
      .cc-job-step-mark { flex: none; width: 13px; text-align: center; font-weight: 700; color: var(--cc-muted); }
      .cc-job-step-body { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
      .cc-job-step-body small { color: var(--cc-faint); font-size: 10.5px; overflow-wrap: anywhere; }
      .cc-job-steps li.is-running .cc-job-step-mark, .cc-job-steps li.is-running .cc-job-step-body > span:first-child { color: var(--cc-accent); }
      .cc-job-steps li.is-done .cc-job-step-mark { color: var(--cc-ok); }
      .cc-job-steps li.is-warn .cc-job-step-mark { color: var(--cc-warn); }
      .cc-job-steps li.is-failed .cc-job-step-mark, .cc-job-steps li.is-failed .cc-job-step-body > span:first-child { color: var(--cc-danger); }
      .cc-branch-body { padding: 12px 14px; overflow: auto; display: flex; flex-direction: column; gap: 10px; }
      .cc-branch-stash { display: flex; align-items: flex-start; gap: 7px; font-size: 11.5px; color: var(--cc-muted); cursor: pointer; }
      .cc-branch-stash input { margin-top: 2px; flex: none; }
      .cc-branch-search { width: 100%; }
      .cc-branch-list { display: flex; flex-direction: column; gap: 2px; max-height: 48vh; overflow: auto; }
      .cc-branch-row { width: 100%; border: 1px solid transparent; border-radius: 7px; background: transparent; color: var(--cc-ink); display: flex; align-items: center; gap: 8px; padding: 8px 9px; cursor: pointer; text-align: left; font-size: 12px; }
      .cc-branch-row:hover { background: color-mix(in srgb, var(--cc-ink) 5%, transparent); }
      .cc-branch-row.is-current { background: var(--cc-accent-soft); color: var(--cc-accent); font-weight: 650; }
      .cc-branch-row.is-remote { color: var(--cc-faint); }
      .cc-branch-row:disabled { cursor: default; opacity: .75; }
      .cc-branch-row span { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-branch-row em { color: var(--cc-muted); font-size: 10px; font-style: normal; }
      .cc-branch-row .cc-branch-track { color: var(--cc-warn); font-size: 10px; flex: none; white-space: nowrap; }
      .cc-branch-row .cc-branch-track.is-quiet { color: var(--cc-muted); }
      .cc-branch-footer { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding: 0 14px 14px; }
      .cc-compare-card { width: min(760px, 95%); max-height: 100%; }
      .cc-compare-body { padding: 13px 15px; overflow: auto; display: flex; flex-direction: column; gap: 10px; flex: 1 1 auto; min-height: 0; }
      .cc-compare-select-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; font-size: 11.5px; color: var(--cc-faint); }
      .cc-compare-select { width: 280px; max-width: 55vw; }
      .cc-compare-select .cc-select-trigger { width: 100%; max-width: none; }
      .cc-compare-select .cc-select-pop { left: 0; right: auto; }
      .cc-compare-summary { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 8px 9px; background: var(--cc-sunken); border-radius: 7px; color: var(--cc-faint); font-size: 11px; }
      .cc-compare-count { margin-left: auto; color: var(--cc-accent); }
      .cc-compare-filters { display: flex; flex-direction: column; gap: 7px; padding: 8px 9px; border: 1px solid var(--cc-line); border-radius: 8px; background: var(--cc-sunken); }
      .cc-filter-row { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
      .cc-range-presets { display: flex; align-items: center; gap: 2px; padding: 2px; border: 1px solid var(--cc-line); border-radius: 8px; background: var(--cc-sunken); }
      .cc-range-chip { border: 0; background: transparent; color: var(--cc-muted); font: inherit; font-size: 11px; line-height: 1; padding: 5px 8px; border-radius: 6px; cursor: pointer; white-space: nowrap; }
      .cc-range-chip:hover { color: var(--cc-ink); background: color-mix(in srgb, var(--cc-ink) 6%, transparent); }
      .cc-range-chip.is-active { background: var(--cc-raised); color: var(--cc-ink); font-weight: 600; box-shadow: 0 1px 2px rgba(15,23,42,.12); }
      .cc-filter-select { min-width: 0; }
      .cc-filter-select .cc-select-trigger { width: 100%; max-width: none; height: 30px; }
      .cc-filter-select .cc-select-pop { left: 0; right: auto; width: min(300px, 86vw); }
      .cc-filter-status { flex: 0 1 142px; }
      .cc-filter-author { flex: 1 1 150px; }
      .cc-filter-dates { display: flex; align-items: center; gap: 5px; flex: 1 1 230px; min-width: 200px; }
      .cc-filter-date { flex: 1 1 0; min-width: 0; height: 30px; padding: 0 6px; border: 1px solid var(--cc-line); border-radius: 8px; background: var(--cc-surface); color: var(--cc-ink); font-size: 11.5px; font-family: inherit; color-scheme: light dark; }
      .cc-filter-date:focus-visible { outline: 2px solid var(--cc-accent); outline-offset: 1px; border-color: var(--cc-accent); }
      .cc-filter-date::-webkit-calendar-picker-indicator { opacity: .55; cursor: pointer; }
      .cc-filter-tilde { flex: none; color: var(--cc-faint); font-size: 11px; }
      .cc-filter-search { display: flex; align-items: center; gap: 7px; height: 30px; padding: 0 8px; border: 1px solid var(--cc-line); border-radius: 8px; background: var(--cc-surface); color: var(--cc-muted); }
      .cc-filter-search:focus-within { border-color: var(--cc-accent); box-shadow: 0 0 0 2px var(--cc-accent-soft); }
      .cc-filter-search input { flex: 1; min-width: 0; border: 0; outline: none; background: transparent; color: var(--cc-ink); font-size: 12px; }
      .cc-filter-search input::placeholder { color: var(--cc-faint); }
      .cc-filter-clear-input { display: inline-flex; align-items: center; justify-content: center; flex: none; width: 18px; height: 18px; padding: 0; border: 0; border-radius: 50%; background: transparent; color: var(--cc-faint); cursor: pointer; }
      .cc-filter-clear-input:hover { background: color-mix(in srgb, var(--cc-ink) 8%, transparent); color: var(--cc-muted); }
      .cc-filter-reset { align-self: flex-start; font-size: 11px; }
      .cc-footer-note { display: block; margin-top: 2px; color: var(--cc-accent); font-style: normal; }
      .cc-compare-commits { border: 1px solid var(--cc-line); border-radius: 8px; display: flex; flex-direction: column; flex: 0 1 auto; min-height: 0; overflow-y: auto; overflow-x: hidden; overscroll-behavior: contain; }
      .cc-compare-commits-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 7px 9px; background: var(--cc-sunken); font-size: 11.5px; position: sticky; top: 0; z-index: 1; flex: none; }
      .cc-compare-commit { display: flex; align-items: flex-start; gap: 8px; padding: 7px 9px; border-top: 1px solid var(--cc-line); cursor: pointer; }
      .cc-compare-commit.is-selected { background: color-mix(in srgb, var(--cc-accent) 5%, transparent); }
      .cc-compare-commit.is-picked { opacity: .5; }
      .cc-history-filter { padding: 0 11px 7px; }
      .cc-history-branch { width: 100%; max-width: none; }
      .cc-history-branch .cc-select-trigger { width: 100%; height: 28px; font-size: 11px; }
      .cc-history-more { display: block; width: calc(100% - 16px); margin: 6px 8px 8px; padding: 6px 8px; border: 1px dashed var(--cc-line-strong); border-radius: 7px; background: transparent; color: var(--cc-muted); font-size: 11px; cursor: pointer; }
      .cc-history-more:hover:not(:disabled) { color: var(--cc-ink); border-color: var(--cc-accent); background: var(--cc-accent-soft); }
      .cc-history-more:disabled { opacity: .6; cursor: default; }
      .cc-word-del { background: color-mix(in srgb, var(--cc-danger) 32%, transparent); border-radius: 2px; }
      .cc-word-add { background: color-mix(in srgb, var(--cc-ok) 34%, transparent); border-radius: 2px; }
      .cc-commit-meta { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
      .cc-commit-tools { display: inline-flex; align-items: center; gap: 10px; }
      .cc-link-btn { border: 0; background: transparent; padding: 0; color: var(--cc-muted); font: inherit; font-size: 11px; cursor: pointer; text-decoration: underline dotted transparent; text-underline-offset: 2px; }
      .cc-link-btn:hover:not(:disabled) { color: var(--cc-accent); text-decoration-color: currentColor; }
      .cc-link-btn.is-active { color: var(--cc-accent); font-weight: 600; }
      .cc-link-btn:disabled { opacity: .45; cursor: default; }
      .cc-amend-banner { display: flex; align-items: flex-start; gap: 7px; margin-bottom: 8px; padding: 7px 9px; border: 1px solid color-mix(in srgb, var(--cc-warn) 40%, var(--cc-line)); border-radius: 8px; background: var(--cc-warn-soft); color: var(--cc-ink); font-size: 11px; line-height: 1.45; }
      .cc-amend-banner > span { flex: 1; min-width: 0; }
      .cc-amend-banner .cc-link-btn { flex: none; }
      .cc-precheck-card { width: min(680px, 94vw); max-height: 86vh; }
      .cc-precheck-list { display: flex; flex-direction: column; gap: 6px; padding: 4px 0 2px; overflow-y: auto; }
      .cc-precheck-row { padding: 7px 9px; border: 1px solid var(--cc-line); border-left: 3px solid var(--cc-warn); border-radius: 7px; background: var(--cc-surface); }
      .cc-precheck-row[data-severity="danger"] { border-left-color: var(--cc-danger); background: color-mix(in srgb, var(--cc-danger) 4%, var(--cc-surface)); }
      .cc-precheck-path { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; font-size: 12px; color: var(--cc-ink); }
      .cc-precheck-file { font-family: "Cascadia Code", Consolas, monospace; font-size: 11.5px; overflow-wrap: anywhere; }
      .cc-precheck-title { padding: 1px 6px; border-radius: 5px; background: var(--cc-warn-soft); color: var(--cc-warn); font-size: 10.5px; font-weight: 600; }
      .cc-precheck-row[data-severity="danger"] .cc-precheck-title { background: var(--cc-danger-soft); color: var(--cc-danger); }
      .cc-precheck-detail { margin-top: 3px; color: var(--cc-faint); font-size: 11px; line-height: 1.45; }
      .cc-compare-commit.is-picked.is-selected { opacity: .78; }
      .cc-compare-commit.is-picked strong { color: var(--cc-muted); font-weight: 500; }
      .cc-picked-tag { margin-left: 6px; padding: 0 5px; border-radius: 4px; border: 1px solid var(--cc-line); color: var(--cc-muted); font-style: normal; font-size: 9.5px; }
      .cc-compare-commit.is-skipped { opacity: .45; }
      .cc-compare-commit.is-skipped.is-selected { opacity: .8; }
      .cc-compare-commit.is-skipped strong { color: var(--cc-muted); font-weight: 500; text-decoration: line-through; }
      .cc-skip-tag { border-style: dashed; }
      .cc-likely-tag { border-style: dotted; }
      .cc-compare-commit.is-likely { opacity: .62; }
      .cc-compare-commit.is-likely.is-selected { opacity: .85; }
      .cc-compare-commit.is-likely strong { color: var(--cc-muted); font-weight: 500; }
      .cc-compare-commit.is-merge { opacity: .58; }
      .cc-compare-commit.is-merge.is-selected { opacity: .85; }
      .cc-compare-commit.is-merge strong { color: var(--cc-muted); font-weight: 500; }
      .cc-merge-tag { border-style: dashed; letter-spacing: .2px; }
      .cc-context-menu { position: fixed; z-index: 200; min-width: 198px; padding: 5px; background: var(--cc-raised); border: 1px solid var(--cc-line); border-radius: 9px; box-shadow: 0 12px 32px rgba(15,23,42,.18); display: flex; flex-direction: column; gap: 2px; }
      .cc-context-item { display: block; width: 100%; padding: 6px 9px; border: 0; border-radius: 6px; background: transparent; color: var(--cc-ink); font-family: inherit; font-size: 11.5px; text-align: left; cursor: pointer; }
      .cc-context-item:hover:not(:disabled) { background: var(--cc-sunken); }
      .cc-context-item:disabled { opacity: .5; cursor: default; }
      .cc-context-title { padding: 3px 9px 4px; color: var(--cc-muted); font-size: 10px; font-weight: 700; letter-spacing: .3px; text-transform: uppercase; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-context-sep { height: 1px; margin: 3px 4px; background: var(--cc-line); }
      .cc-context-hint { padding: 2px 9px 5px; color: var(--cc-muted); font-size: 10px; line-height: 1.45; }
      .cc-context-path { max-width: 300px; white-space: normal; overflow-wrap: anywhere; }
      .cc-compare-commit input { margin-top: 2px; accent-color: var(--cc-accent); }
      .cc-compare-commit-main { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
      .cc-compare-commit-main strong { font-size: 11.5px; font-weight: 550; }
      .cc-compare-commit-main small { color: var(--cc-muted); font-size: 10px; }
      .cc-file-eye { margin-left: auto; flex: none; align-self: center; width: 22px; height: 22px; padding: 0; border: 0; border-radius: 5px; background: transparent; color: var(--cc-muted); opacity: .45; display: inline-flex; align-items: center; justify-content: center; cursor: help; transition: opacity .12s ease, background .12s ease; }
      .cc-compare-commit:hover .cc-file-eye, .cc-file-eye:focus-visible { opacity: 1; }
      .cc-file-eye:hover { background: color-mix(in srgb, var(--cc-ink) 8%, transparent); color: var(--cc-ink); }
      .cc-file-tip { position: fixed; z-index: 210; width: 400px; max-width: 92vw; padding: 7px 9px; overflow: auto; background: var(--cc-raised); border: 1px solid var(--cc-line); border-radius: 9px; box-shadow: 0 12px 32px rgba(15,23,42,.18); pointer-events: none; }
      .cc-file-tip-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; padding-bottom: 5px; margin-bottom: 4px; border-bottom: 1px solid var(--cc-line); color: var(--cc-muted); font-size: 10px; }
      .cc-file-tip-head b { color: var(--cc-ink); font-size: 10.5px; font-weight: 600; }
      .cc-file-tip-row { display: flex; align-items: baseline; gap: 6px; padding: 1.5px 0; font-size: 10.5px; line-height: 1.5; }
      .cc-file-tip-status { flex: none; width: 9px; text-align: center; font-weight: 700; }
      .cc-file-tip-status.is-add { color: #22a06b; }
      .cc-file-tip-status.is-del { color: #d14343; }
      .cc-file-tip-status.is-mod { color: var(--cc-accent); }
      .cc-file-tip-path { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 1px; color: var(--cc-ink); }
      .cc-file-tip-base { font-weight: 600; overflow-wrap: anywhere; word-break: break-word; }
      .cc-file-tip-dir { color: var(--cc-muted); font-size: 10px; overflow-wrap: anywhere; word-break: break-all; }
      .cc-file-tip-count { flex: none; color: var(--cc-muted); font-variant-numeric: tabular-nums; }
      .cc-file-tip-empty { color: var(--cc-muted); font-size: 10.5px; padding: 2px 0; }
      .cc-compare-footer { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding: 0 15px 14px; flex: none; }
      .cc-history { display: grid; grid-template-columns: 330px minmax(0, 1fr); min-height: 540px; border-top: 1px solid var(--cc-line); }
      .cc-history-list { border-right: 1px solid var(--cc-line); min-width: 0; display: flex; flex-direction: column; max-height: 70vh; }
      .cc-history-list-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 10px 11px 7px; }
      .cc-history-list-head > div { display: flex; flex-direction: column; gap: 2px; }
      .cc-history-list-head strong { font-size: 12.5px; }
      .cc-history-list-head .cc-muted { font-size: 10px; }
      .cc-history-search { margin: 0 10px 7px; }
      .cc-commit-list { overflow: auto; }
      .cc-commit-row { width: 100%; border: 0; border-top: 1px solid var(--cc-line); background: transparent; color: var(--cc-ink); text-align: left; padding: 9px 11px; display: flex; flex-direction: column; gap: 4px; cursor: pointer; }
      .cc-commit-row:hover { background: color-mix(in srgb, var(--cc-ink) 4%, transparent); }
      .cc-commit-row.is-active { background: var(--cc-accent-soft); border-left: 2px solid var(--cc-accent); }
      .cc-commit-subject { font-size: 11.5px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-commit-meta { display: flex; align-items: center; gap: 6px; color: var(--cc-muted); font-size: 10px; }
      .cc-commit-meta code { color: var(--cc-accent); font: 10px Consolas, monospace; }
      .cc-history-detail { min-width: 0; overflow: auto; max-height: 70vh; }
      .cc-commit-detail-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; padding: 13px 15px 10px; border-bottom: 1px solid var(--cc-line); }
      .cc-commit-detail-head h3 { margin: 0; font-size: 14px; }
      .cc-commit-detail-head p { margin: 3px 0 0; color: var(--cc-muted); font-size: 10.5px; }
      .cc-commit-refs { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; margin-top: 5px; }
      .cc-commit-refs code, .cc-commit-refs span { font: 10px Consolas, monospace; color: var(--cc-accent); background: var(--cc-accent-soft); border-radius: 4px; padding: 1px 5px; }
      .cc-commit-files { padding: 8px 15px; border-bottom: 1px solid var(--cc-line); display: flex; flex-direction: column; gap: 3px; max-height: 140px; overflow: auto; }
      .cc-commit-file { display: flex; align-items: center; gap: 7px; font: 11px Consolas, monospace; color: var(--cc-faint); }
      .cc-commit-file-status { width: 18px; height: 18px; border-radius: 4px; background: var(--cc-warn-soft); color: var(--cc-warn); display: inline-flex; align-items: center; justify-content: center; font: 700 9px Consolas, monospace; }
      .cc-commit-diff { padding: 10px 12px 14px; }
      .cc-commit-detail-tools { display: flex; align-items: center; gap: 8px; flex: none; }
      .cc-maven-card { width: min(960px, 96%); height: min(88vh, 840px); }
      .cc-maven-head-actions { display: flex; align-items: center; gap: 6px; }
      .cc-maven-status { height: 21px; padding: 0 7px; border-radius: 5px; background: var(--cc-sunken); color: var(--cc-muted); display: inline-flex; align-items: center; font-size: 10.5px; font-weight: 650; }
      .cc-maven-status[data-status=running] { background: var(--cc-accent-soft); color: var(--cc-accent); }
      .cc-maven-status[data-status=success] { background: var(--cc-ok-soft); color: var(--cc-ok); }
      .cc-maven-status[data-status=failed] { background: var(--cc-danger-soft); color: var(--cc-danger); }
      .cc-maven-body { padding: 13px 15px; overflow: auto; display: flex; flex-direction: column; gap: 10px; min-height: 0; flex: 1 1 auto; }
      .cc-maven-body > * { flex: 0 0 auto; }
      .cc-maven-command { display: flex; flex-direction: column; gap: 4px; }
      .cc-maven-command code { display: block; padding: 8px 10px; border-radius: 7px; background: var(--cc-sunken); border: 1px solid var(--cc-line); font: 11px/1.5 Consolas, "Cascadia Code", monospace; color: var(--cc-ink); overflow-wrap: anywhere; }
      .cc-maven-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 7px 14px; }
      .cc-maven-grid > div { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
      .cc-maven-grid span { color: var(--cc-muted); font-size: 10.5px; }
      .cc-maven-grid strong { font-size: 11.5px; font-weight: 550; overflow-wrap: anywhere; }
      .cc-maven-note { margin: 0; font-size: 10.8px; line-height: 1.5; }
      .cc-maven-log { margin: 0; padding: 10px 11px; border-radius: 8px; background: #0b1220; color: #cbd5e1; min-height: 240px; max-height: 42vh; overflow: auto; font: 11px/1.6 Consolas, "Cascadia Code", monospace; white-space: pre-wrap; overflow-wrap: anywhere; }
      .cc-log-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
      .cc-log-row { font-size: 11px; color: var(--cc-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 60%; }
      .cc-log-row.is-failed { color: var(--cc-danger); font-weight: 600; }
      .cc-pack-failednote { color: var(--cc-danger) !important; }
      .cc-log-filter { display: inline-flex; align-items: center; gap: 5px; font-size: 11.5px; color: var(--cc-muted); cursor: pointer; }
      .cc-log-filter input { margin: 0; cursor: pointer; }
      .cc-diagnose { display: flex; flex-direction: column; gap: 8px; padding: 11px 12px; border: 1px solid var(--cc-line); border-radius: 9px; background: var(--cc-sunken); }
      .cc-diagnose-head { display: flex; align-items: center; gap: 7px; font-size: 12.5px; color: var(--cc-danger); }
      .cc-diagnose-head strong { flex: 1; min-width: 0; }
      .cc-diagnose > p { margin: 0; font-size: 12px; color: var(--cc-ink); line-height: 1.55; }
      .cc-diagnose-fixes { display: flex; flex-direction: column; gap: 6px; }
      .cc-diagnose-fix { display: flex; flex-direction: column; gap: 2px; text-align: left; padding: 8px 10px; border: 1px solid var(--cc-line); border-radius: 8px; background: var(--cc-surface); cursor: pointer; font: inherit; }
      .cc-diagnose-fix b { font-size: 12px; color: var(--cc-ink); }
      .cc-diagnose-fix small { font-size: 11px; color: var(--cc-muted); line-height: 1.45; }
      .cc-diagnose-fix:hover:not(:disabled) { border-color: var(--cc-accent); }
      .cc-diagnose-fix:disabled { opacity: .55; cursor: default; }
      .cc-diagnose-fix.is-primary { border-color: color-mix(in srgb, var(--cc-accent) 45%, var(--cc-line)); background: var(--cc-accent-soft); }
      .cc-diagnose-note { font-size: 11px; }
      .cc-diag-block { display: flex; flex-direction: column; gap: 5px; }
      .cc-diag-label { font-size: 11.5px; color: var(--cc-muted); }
      .cc-diag-list { display: flex; flex-direction: column; gap: 4px; }
      .cc-diag-file { display: flex; align-items: center; gap: 8px; padding: 6px 9px; border: 1px dashed var(--cc-line); border-radius: 7px; background: var(--cc-surface); text-align: left; font: inherit; cursor: pointer; min-width: 0; }
      .cc-diag-file:hover:not(:disabled) { border-color: var(--cc-accent); }
      .cc-diag-file:disabled { cursor: default; }
      .cc-diag-file.is-outside { border-style: solid; opacity: .7; }
      .cc-diag-file-msg { flex: 1 1 auto; min-width: 0; font-size: 11.5px; line-height: 1.45; color: var(--cc-ink); overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow-wrap: anywhere; }
      .cc-diag-file code { flex: 0 1 auto; max-width: 55%; font: 10.5px/1.4 Consolas, "Cascadia Code", monospace; color: var(--cc-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .cc-diag-file-sym { flex: none; padding: 1px 5px; border-radius: 5px; font: 10.5px/1.4 Consolas, "Cascadia Code", monospace; color: var(--cc-danger); background: var(--cc-accent-soft); }
      .cc-diag-handoff { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding-top: 9px; border-top: 1px dashed var(--cc-line); }
      .cc-diag-handoff-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 240px; }
      .cc-diag-handoff-main small { font-size: 11px; line-height: 1.5; }
      .cc-diagnose.is-loading .cc-diagnose-head { color: var(--cc-ink); }
      .cc-diag-progress { position: relative; height: 4px; border-radius: 999px; background: var(--cc-line); overflow: hidden; }
      .cc-diag-progress i { position: absolute; top: 0; bottom: 0; width: 34%; border-radius: 999px; background: var(--cc-accent); animation: cc-diag-progress 1.15s ease-in-out infinite; }
      @keyframes cc-diag-progress { from { left: -34%; } to { left: 100%; } }
      .cc-maven-footer { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding: 0 15px 14px; flex: none; }
      .cc-pick-list { display: flex; flex-direction: column; gap: 6px; max-height: 34vh; overflow: auto; }
      .cc-maven-plan { margin: 0 0 9px; padding: 9px 10px; border: 1px solid var(--cc-line); border-radius: 9px; background: var(--cc-sunken); }
      .cc-maven-plan.is-loading { display: flex; align-items: center; gap: 7px; color: var(--cc-muted); font-size: 11.5px; }
      .cc-maven-plan-head { display: flex; align-items: baseline; gap: 7px; flex-wrap: wrap; font-size: 11.5px; }
      .cc-maven-plan-head strong { font-size: 12px; }
      .cc-maven-plan-list { margin-top: 5px; display: flex; flex-direction: column; }
      .cc-maven-plan-row { display: flex; align-items: center; gap: 7px; min-width: 0; font-size: 11.5px; padding: 2px 0; }
      .cc-maven-step { flex: none; color: var(--cc-accent); font: 700 10.5px/1 Consolas, monospace; background: var(--cc-accent-soft); border-radius: 4px; padding: 2px 5px; }
      .cc-maven-plan-name { font-weight: 600; color: var(--cc-ink); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-maven-plan-rel { color: var(--cc-muted); font-size: 10.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-maven-plan-mods { flex: none; color: var(--cc-faint); font-size: 10px; }
      .cc-maven-plan-rel.is-plain { color: var(--cc-faint); }
      .cc-maven-plan-note { margin: 7px 0 0; color: var(--cc-muted); font-size: 10.5px; line-height: 1.55; }
      .cc-pick-name b .cc-maven-step { margin-right: 6px; vertical-align: 1px; }
      .cc-pick-row { display: flex; align-items: center; gap: 9px; padding: 7px 10px; border: 1px solid var(--cc-line); border-radius: 8px; background: var(--cc-surface); }
      .cc-pick-name { min-width: 0; flex: 1; display: flex; flex-direction: column; gap: 1px; }
      .cc-pick-name b { font-size: 12.5px; }
      .cc-pick-name small { color: var(--cc-muted); font-size: 10.2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-pick-source { height: 27px; max-width: 200px; border: 1px solid var(--cc-line); border-radius: 6px; background: var(--cc-raised); color: var(--cc-ink); font-size: 11.5px; padding: 0 6px; flex: none; }
      .cc-pick-result { flex: none; max-width: 34%; text-align: right; font-size: 10.5px; color: var(--cc-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-pick-result[data-status=done] { color: var(--cc-ok); }
      .cc-pick-result[data-status=failed] { color: var(--cc-danger); }
      .cc-pick-result[data-status=running] { color: var(--cc-accent); }
      .cc-pick-row.is-running { border-color: color-mix(in srgb, var(--cc-accent) 45%, var(--cc-line)); background: color-mix(in srgb, var(--cc-accent) 5%, var(--cc-surface)); }
      .cc-pick-row.is-running .cc-pick-result { max-width: 44%; }
      .cc-pick-spinner { flex: none; width: 11px; height: 11px; border-radius: 50%; border: 1.5px solid color-mix(in srgb, var(--cc-accent) 28%, transparent); border-top-color: var(--cc-accent); animation: cc-pick-spin .8s linear infinite; }
      @keyframes cc-pick-spin { to { transform: rotate(360deg); } }
      .cc-batch-progress { display: flex; flex-direction: column; gap: 5px; padding: 8px 10px; border: 1px solid var(--cc-line); border-radius: 8px; background: var(--cc-raised); }
      .cc-batch-progress-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; font-size: 11.5px; font-weight: 650; color: var(--cc-ink); }
      .cc-batch-progress-head > span:first-child { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-batch-progress-pct { flex: none; font-variant-numeric: tabular-nums; color: var(--cc-accent); }
      .cc-batch-progress-track { position: relative; height: 5px; border-radius: 999px; background: var(--cc-line); overflow: hidden; }
      .cc-batch-progress-track i { display: block; height: 100%; border-radius: 999px; background: var(--cc-accent); transition: width .2s ease; }
      .cc-batch-progress-track i.is-waiting { animation: cc-batch-pulse 1.1s ease-in-out infinite; }
      @keyframes cc-batch-pulse { 0%, 100% { opacity: .35; } 50% { opacity: 1; } }
      .cc-batch-progress-note { color: var(--cc-muted); font-size: 10.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-batch-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; padding: 0 2px; font-size: 11px; }
      .cc-batch-toolbar > span { min-width: 0; }
      .cc-pick-item { display: flex; flex-direction: column; }
      .cc-pick-item.is-expanded > .cc-pick-row { border-radius: 8px 8px 0 0; }
      .cc-pick-toggle { flex: none; white-space: nowrap; }
      .cc-pick-commits { border: 1px solid var(--cc-line); border-top: 0; border-radius: 0 0 8px 8px; background: var(--cc-surface); max-height: 190px; overflow: auto; }
      .cc-pick-commits-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 9px; background: var(--cc-sunken); font-size: 11px; position: sticky; top: 0; z-index: 1; }
      .cc-pick-commits .cc-compare-commit { padding: 6px 9px; }
      .cc-pick-list.cc-batch-pick-list { max-height: none; flex: 1 1 auto; min-height: 0; }
      .cc-pick-toolbar { flex-wrap: wrap; row-gap: 6px; }
      .cc-pick-filters { display: flex; align-items: center; gap: 6px; flex: 1 1 360px; min-width: 0; flex-wrap: wrap; }
      .cc-pick-filters .cc-pick-search { flex: 1 1 200px; }
      .cc-pick-time { flex: none; height: 28px; border: 1px solid var(--cc-line); border-radius: 7px; background: var(--cc-surface); color: var(--cc-ink); font-size: 11.5px; padding: 0 6px; outline: none; }
      .cc-pick-time:focus { border-color: var(--cc-accent); }
      .cc-pick-dates { display: inline-flex; align-items: center; gap: 4px; flex: none; }
      .cc-pick-dates input { width: 122px; height: 28px; border: 1px solid var(--cc-line); border-radius: 7px; background: var(--cc-surface); color: var(--cc-ink); font-size: 11px; padding: 0 5px; outline: none; }
      .cc-pick-dates input:focus { border-color: var(--cc-accent); }
      .cc-pick-count { flex: 1 1 200px; min-width: 0; font-size: 11px; }
      .cc-pick-toolbar > .cc-link-button { flex: none; }
      .cc-pick-search { display: flex; align-items: center; gap: 6px; flex: 1 1 240px; min-width: 0; height: 28px; border: 1px solid var(--cc-line); border-radius: 7px; background: var(--cc-surface); padding: 0 8px; color: var(--cc-muted); }
      .cc-pick-search:focus-within { border-color: var(--cc-accent); }
      .cc-pick-search input { flex: 1; min-width: 0; border: 0; outline: none; background: transparent; color: var(--cc-ink); font-size: 11.5px; height: 26px; }
      .cc-pick-search button { flex: none; border: 0; background: transparent; color: var(--cc-muted); cursor: pointer; font-size: 14px; line-height: 1; padding: 2px 3px; border-radius: 4px; }
      .cc-pick-search button:hover { background: color-mix(in srgb, var(--cc-ink) 8%, transparent); color: var(--cc-ink); }
      .cc-pick-unified { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; overflow: auto; border: 1px solid var(--cc-line); border-radius: 8px; background: var(--cc-surface); overscroll-behavior: contain; }
      .cc-pick-group { flex: none; display: flex; flex-direction: column; }
      .cc-pick-group + .cc-pick-group { border-top: 1px solid var(--cc-line); }
      .cc-pick-group-head { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; padding: 6px 9px; background: var(--cc-sunken); font-size: 11.5px; color: var(--cc-muted); }
      .cc-pick-group-head.is-running { background: color-mix(in srgb, var(--cc-accent) 8%, var(--cc-sunken)); }
      .cc-pick-group-head > svg { flex: none; color: var(--cc-faint); }
      .cc-pick-group-name { flex: 0 1 auto; min-width: 0; max-width: 240px; margin-right: -1px; color: var(--cc-ink); font-size: 11.5px; font-weight: 650; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-pick-group-branch { flex: none; color: var(--cc-muted); font-size: 10px; font-weight: 500; max-width: 110px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-pick-group-head .cc-pick-source { height: 25px; max-width: 160px; font-size: 11px; margin-left: 2px; }
      .cc-pick-group-note { flex: 1 1 120px; min-width: 0; display: flex; align-items: center; justify-content: flex-end; gap: 5px; margin-left: auto; color: var(--cc-muted); font-size: 10.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-pick-group-note[data-status=ready] { color: var(--cc-info); }
      .cc-pick-group-note[data-status=done] { color: var(--cc-ok); }
      .cc-pick-group-note[data-status=failed] { color: var(--cc-danger); }
      .cc-pick-group-note[data-status=running], .cc-pick-group-note[data-status=reading] { color: var(--cc-accent); }
      .cc-pick-group-head .cc-pick-toggle { flex: none; }
      .cc-pick-group .cc-compare-commit { padding: 6px 9px; border-top: 1px solid var(--cc-line); }
      .cc-pick-empty { padding: 12px 10px; color: var(--cc-muted); font-size: 11px; text-align: center; }
      .cc-pack-options { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px 14px; }
      .cc-pack-options label { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
      .cc-pack-options span { color: var(--cc-muted); font-size: 10.5px; }
      .cc-pack-options input { height: 30px; border: 1px solid var(--cc-line); border-radius: 7px; background: var(--cc-surface); color: var(--cc-ink); font-size: 11.5px; padding: 0 8px; outline: none; }
      .cc-pack-options input:focus { border-color: var(--cc-accent); box-shadow: 0 0 0 2px var(--cc-accent-soft); }
      .cc-pack-result { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 9px 10px; border: 1px solid color-mix(in srgb, var(--cc-ok) 30%, var(--cc-line)); border-radius: 8px; background: var(--cc-ok-soft); }
      .cc-pack-result b { font-size: 12px; color: var(--cc-ink); }
      .cc-pack-result small { color: var(--cc-muted); font-size: 10.5px; }
      .cc-pack-note { display: block; margin-top: -3px; }
      .cc-pack-result code { flex: 1 1 260px; min-width: 0; font: 10.5px Consolas, monospace; color: var(--cc-ink); overflow-wrap: anywhere; }
      .cc-conflict-wrap { display: flex; flex-direction: column; min-height: 0; flex: 1; }
      .cc-conflict-focus { position: fixed; inset: 0; z-index: 70; background: var(--cc-surface); }
      .cc-conflict-focus .cc-conflicts { grid-template-columns: minmax(0, 1fr); }
      .cc-conflict-focus .cc-block-columns { grid-template-columns: minmax(0, 1fr); }\n      .cc-conflict-focus .cc-merge-code, .cc-conflict-focus .cc-merge-editor { max-height: 50vh; }
      .cc-conflict-focus .cc-side-code { max-height: 48vh; }
      .cc-conflict-focus .cc-conflict-body { padding: 0; }
      .cc-conflict-focus .cc-conflict-inner { padding: 18px 26px 18px; max-width: none; }
      .cc-conflict-focus .cc-conflict-footer { margin: 0 26px 14px; }
      .cc-manual-overlay { position: fixed; inset: 0; z-index: 85; background: rgba(15,23,42,.45); display: flex; align-items: stretch; justify-content: center; padding: 16px; }
      .cc-manual-card { width: 100%; max-width: none; min-height: 0; display: flex; flex-direction: column; background: var(--cc-raised); border: 1px solid var(--cc-line); border-radius: 12px; overflow: hidden; box-shadow: var(--cc-shadow); }
      .cc-manual-head { flex: none; display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 14px; border-bottom: 1px solid var(--cc-line); }
      .cc-manual-title { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
      .cc-manual-title strong { font-size: 13px; }
      .cc-manual-path { color: var(--cc-muted); font: 10.5px/1.4 "Cascadia Code", Consolas, monospace; overflow-wrap: anywhere; }
      .cc-manual-bar { flex: none; display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding: 7px 14px; font-size: 11px; border-bottom: 1px solid var(--cc-line); }
      .cc-manual-bar.is-warn { color: var(--cc-warn); background: var(--cc-warn-soft); }
      .cc-manual-bar.is-ok { color: var(--cc-ok); background: var(--cc-ok-soft); }
      .cc-manual-hint { color: var(--cc-muted); font-size: 10.5px; }
      .cc-manual-input { flex: 1 1 auto; min-height: 0; width: 100%; border: 0; outline: none; resize: none; padding: 12px 14px; background: var(--cc-surface); color: var(--cc-ink); font: 12.5px/1.55 "Cascadia Code", Consolas, "Microsoft YaHei", monospace; tab-size: 4; white-space: pre; overflow: auto; }
      .cc-rebase-banner { display: flex; align-items: center; gap: 9px; margin: 10px 12px 0; padding: 9px 11px; border-radius: 9px; border: 1px solid color-mix(in srgb, var(--cc-warn) 34%, var(--cc-line)); background: var(--cc-warn-soft); color: var(--cc-warn); flex: none; }
      .cc-rebase-copy { display: flex; flex-direction: column; gap: 1px; min-width: 0; flex: 1; }
      .cc-rebase-copy b { font-size: 12px; color: var(--cc-ink); }
      .cc-rebase-copy span { font-size: 10.8px; color: var(--cc-muted); line-height: 1.5; }
      .cc-rebase-queue { color: var(--cc-faint); }
      .cc-conflicts { display: grid; grid-template-columns: 258px minmax(0, 1fr); min-height: 0; flex: 1; }
      .cc-conflict-list { border-right: 1px solid var(--cc-line); background: var(--cc-sunken); min-height: 0; overflow: auto; padding: 8px; }
      .cc-conflict-list-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 2px 4px 8px; color: var(--cc-faint); font-size: 11.5px; }
      .cc-conflict-file { width: 100%; border: 1px solid transparent; border-radius: 8px; background: transparent; text-align: left; padding: 8px; display: grid; grid-template-columns: 18px minmax(0,1fr); gap: 3px 6px; align-items: start; cursor: pointer; color: var(--cc-ink); }
      .cc-conflict-file:hover { background: color-mix(in srgb, var(--cc-ink) 5%, transparent); }
      .cc-conflict-file.is-active { background: var(--cc-raised); border-color: var(--cc-line); }
      .cc-conflict-file-icon { color: var(--cc-danger); display: inline-flex; padding-top: 1px; }
      .cc-conflict-file-name { min-width: 0; font-size: 12px; font-weight: 600; line-height: 1.35; overflow-wrap: anywhere; word-break: break-word; }
      .cc-conflict-file-dir { grid-column: 2; color: var(--cc-muted); font-size: 10px; font-weight: 400; line-height: 1.4; overflow-wrap: anywhere; word-break: break-all; }
      .cc-conflict-body { min-height: 0; overflow: hidden; display: flex; flex-direction: column; }
      .cc-conflict-inner { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 16px 18px 18px; }
      .cc-conflict-head { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: start; gap: 12px; margin-bottom: 12px; }
      .cc-conflict-title { min-width: 0; }
      .cc-conflict-head h3 { margin: 0; font-size: 15px; line-height: 1.35; overflow-wrap: anywhere; word-break: break-word; }
      .cc-conflict-head p { margin: 3px 0 0; color: var(--cc-muted); font-size: 11.5px; }
      .cc-conflict-head .cc-conflict-path { color: var(--cc-faint); font: 10.5px/1.5 "Cascadia Code", Consolas, "Microsoft YaHei", monospace; overflow-wrap: anywhere; word-break: break-all; }
      .cc-conflict-head-actions { flex: none; display: flex; align-items: flex-start; }
      .cc-conflict-tools { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding: 7px 0 12px; }
      .cc-conflict-tools-hint { min-width: 0; flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-conflict-tools-actions { flex: none; flex-wrap: nowrap; }
      .cc-inline-actions { display: flex; gap: 7px; flex-wrap: wrap; align-items: center; }
      .cc-block { border: 1px solid var(--cc-line); border-radius: 11px; background: var(--cc-raised); margin-bottom: 12px; overflow: hidden; }
      .cc-block.is-chosen { border-color: color-mix(in srgb, var(--cc-accent) 35%, var(--cc-line)); box-shadow: 0 0 0 1px color-mix(in srgb, var(--cc-accent) 8%, transparent); }
      .cc-block-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 8px 10px; border-bottom: 1px solid var(--cc-line); background: color-mix(in srgb, var(--cc-ink) 2.5%, var(--cc-raised)); }
      .cc-block-head .cc-muted { min-width: 0; overflow-wrap: anywhere; }
      .cc-block-index { font-weight: 700; font-size: 11.5px; }
      .cc-block-choice { margin-left: auto; font-size: 10.5px; padding: 1px 6px; border-radius: 4px; background: var(--cc-accent-soft); color: var(--cc-accent); }
      .cc-block-choice-empty { background: color-mix(in srgb, var(--cc-ink) 6%, transparent); color: var(--cc-muted); }
      .cc-block-actions { display: flex; gap: 5px; padding: 8px 10px; flex-wrap: wrap; }
      .cc-side-btn { border: 1px solid var(--cc-line); background: var(--cc-surface); color: var(--cc-faint); border-radius: 6px; height: 27px; padding: 0 8px; cursor: pointer; font-size: 11px; display: inline-flex; align-items: center; gap: 4px; }
      .cc-side-btn:hover { color: var(--cc-ink); background: color-mix(in srgb, var(--cc-ink) 5%, transparent); }
      .cc-side-btn.is-active { color: var(--cc-ink); border-color: var(--cc-line-strong); font-weight: 600; }
      .cc-side-btn-ours.is-active { color: var(--cc-ok); border-color: color-mix(in srgb, var(--cc-ok) 40%, transparent); background: var(--cc-ok-soft); }
      .cc-side-btn-theirs.is-active { color: var(--cc-accent); border-color: color-mix(in srgb, var(--cc-accent) 40%, transparent); background: var(--cc-accent-soft); }
      .cc-block-columns { display: grid; grid-template-columns: minmax(0,1fr) minmax(0,1fr); gap: 1px; background: var(--cc-line); border-top: 1px solid var(--cc-line); }
      .cc-merge { display: grid; grid-template-columns: minmax(0,1fr) minmax(0,1.1fr) minmax(0,1fr); gap: 1px; background: var(--cc-line); border-top: 1px solid var(--cc-line); }
      .cc-merge-pane { min-width: 0; display: flex; flex-direction: column; background: var(--cc-surface); }
      .cc-merge-label { display: flex; align-items: center; gap: 6px; flex-wrap: nowrap; padding: 5px 8px; min-height: 34px; font-size: 10.5px; font-weight: 650; line-height: 1.45; color: var(--cc-muted); border-bottom: 1px solid var(--cc-line); white-space: nowrap; overflow: hidden; }
      .cc-merge-pane[data-tone=ours] .cc-merge-label { color: var(--cc-ok); background: var(--cc-ok-soft); }
      .cc-merge-pane[data-tone=theirs] .cc-merge-label { color: var(--cc-accent); background: var(--cc-accent-soft); }
      .cc-merge-pane[data-tone=result] .cc-merge-label { color: var(--cc-ink); background: color-mix(in srgb, var(--cc-ink) 4%, var(--cc-raised)); }
      .cc-merge-name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-merge-tip { flex: 0 1 auto; min-width: 0; font-weight: 500; color: var(--cc-muted); font-size: 10px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .cc-merge-apply { flex: none; border: 1px solid var(--cc-line); background: var(--cc-surface); color: var(--cc-faint); border-radius: 5px; height: 22px; padding: 0 6px; cursor: pointer; font-size: 10.5px; display: inline-flex; align-items: center; white-space: nowrap; }
      .cc-merge-apply:hover { color: var(--cc-ink); background: color-mix(in srgb, var(--cc-ink) 5%, transparent); }
      .cc-merge-pane[data-tone=ours] .cc-merge-apply.is-active { color: var(--cc-ok); border-color: color-mix(in srgb, var(--cc-ok) 40%, transparent); background: var(--cc-ok-soft); font-weight: 650; }
      .cc-merge-pane[data-tone=theirs] .cc-merge-apply.is-active { color: var(--cc-accent); border-color: color-mix(in srgb, var(--cc-accent) 40%, transparent); background: var(--cc-accent-soft); font-weight: 650; }
      .cc-merge-pane[data-tone=result] .cc-merge-apply.is-active { color: var(--cc-ink); border-color: var(--cc-line-strong); background: color-mix(in srgb, var(--cc-ink) 8%, transparent); font-weight: 650; }
      .cc-merge-code { margin: 0; padding: 5px 0; max-height: 280px; overflow: auto; flex: 1 1 auto; font: 11.5px/1.6 "Cascadia Code", Consolas, "Microsoft YaHei", monospace; background: var(--cc-surface); }
      .cc-merge-editor { display: block; width: 100%; border: 0; outline: none; resize: vertical; flex: 1 1 auto; padding: 5px 8px; min-height: 72px; max-height: 46vh; font: 11.5px/1.6 "Cascadia Code", Consolas, "Microsoft YaHei", monospace; tab-size: 4; white-space: pre; overflow: auto; background: var(--cc-surface); color: var(--cc-ink); }
      .cc-merge-editor:focus { box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--cc-accent) 55%, transparent); }
      .cc-side { min-width: 0; background: var(--cc-surface); }
      .cc-side-label { display: flex; align-items: flex-start; gap: 6px; padding: 6px 9px; font-size: 10.5px; font-weight: 650; line-height: 1.45; color: var(--cc-muted); border-bottom: 1px solid var(--cc-line); overflow-wrap: anywhere; word-break: break-word; }
      .cc-side[data-tone=ours] .cc-side-label { color: var(--cc-ok); background: var(--cc-ok-soft); }
      .cc-side[data-tone=theirs] .cc-side-label { color: var(--cc-accent); background: var(--cc-accent-soft); }
      .cc-side-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; flex: none; margin-top: 4px; }
      .cc-side-code { margin: 0; padding: 5px 0; max-height: 260px; overflow: auto; font: 11.5px/1.6 "Cascadia Code", Consolas, "Microsoft YaHei", monospace; background: var(--cc-surface); }
      .cc-code-line { display: flex; min-width: max-content; }
      .cc-line-no { width: 34px; flex: none; text-align: right; padding-right: 9px; color: var(--cc-muted); user-select: none; font-size: 10px; opacity: .8; }
      .cc-line-text { padding-right: 10px; white-space: pre; }
      .cc-mf-wrap { display: flex; flex-direction: column; gap: 7px; min-height: 0; }
      .cc-mf-nav { flex: none; display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding: 6px 9px; border: 1px solid var(--cc-line); border-radius: 8px; background: var(--cc-raised); font-size: 10.5px; color: var(--cc-muted); }
      .cc-mf-legend { display: inline-flex; align-items: center; gap: 12px; flex-wrap: wrap; }
      .cc-mf-legend-item { display: inline-flex; align-items: center; gap: 5px; white-space: nowrap; }
      .cc-mf-legend-item i { width: 11px; height: 11px; border-radius: 3px; display: inline-block; border: 1px solid transparent; }
      .cc-mf-legend-item i.is-changed-ours { background: color-mix(in srgb, var(--cc-ok) 22%, transparent); border-color: color-mix(in srgb, var(--cc-ok) 36%, transparent); }
      .cc-mf-legend-item i.is-changed-theirs { background: color-mix(in srgb, var(--cc-accent) 22%, transparent); border-color: color-mix(in srgb, var(--cc-accent) 36%, transparent); }
      .cc-mf-legend-item i.is-conflict-mark { background: color-mix(in srgb, var(--cc-warn) 30%, transparent); border-color: color-mix(in srgb, var(--cc-warn) 55%, transparent); }
      .cc-mf-legend-note { color: var(--cc-faint); }
      .cc-mf-nav-actions { display: inline-flex; align-items: center; gap: 6px; margin-left: auto; }
      .cc-mf-nav-count { color: var(--cc-faint); margin-right: 2px; white-space: nowrap; }
      .cc-mf-nav-btn { border: 1px solid var(--cc-line); background: var(--cc-surface); color: var(--cc-ink); border-radius: 5px; height: 23px; padding: 0 8px; cursor: pointer; font-size: 10.5px; white-space: nowrap; }
      .cc-mf-nav-btn:hover:not(:disabled) { background: color-mix(in srgb, var(--cc-ink) 6%, transparent); }
      .cc-mf-nav-btn:disabled { opacity: .45; cursor: default; }
      .cc-mf { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.15fr) minmax(0, 1fr); gap: 1px; background: var(--cc-line); border: 1px solid var(--cc-line); border-radius: 9px; overflow: hidden; height: min(70vh, 780px); }
      .cc-conflict-focus .cc-mf { height: calc(100vh - 276px); min-height: 400px; }
      .cc-mf-col { min-width: 0; min-height: 0; display: flex; flex-direction: column; background: var(--cc-surface); }
      .cc-mf-head { flex: none; display: flex; align-items: center; gap: 6px; height: 34px; padding: 0 10px; border-bottom: 1px solid var(--cc-line); font-size: 11px; color: var(--cc-muted); background: color-mix(in srgb, var(--cc-ink) 2.5%, var(--cc-raised)); white-space: nowrap; overflow: hidden; }
      .cc-mf-head strong { flex: none; font-size: 11.5px; font-weight: 650; }
      .cc-mf-col[data-tone=ours] .cc-mf-head strong { color: var(--cc-ok); }
      .cc-mf-col[data-tone=theirs] .cc-mf-head strong { color: var(--cc-accent); }
      .cc-mf-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--cc-ok); flex: none; }
      .cc-mf-col[data-tone=theirs] .cc-mf-dot { background: var(--cc-accent); }
      .cc-mf-meta { min-width: 0; overflow: hidden; text-overflow: ellipsis; color: var(--cc-faint); font-size: 10px; }
      .cc-mf-meta-right { margin-left: auto; flex: none; }
      .cc-mf-scroll { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 4px 0 10px; background: var(--cc-surface); }
      .cc-mf-line { display: flex; min-width: max-content; font: 11.5px/1.55 "Cascadia Code", Consolas, "Microsoft YaHei", monospace; }
      .cc-mf-no { width: 38px; flex: none; padding-right: 9px; text-align: right; color: var(--cc-faint); font-size: 10px; user-select: none; line-height: 1.78; }
      .cc-mf-text { white-space: pre; padding-right: 12px; color: var(--cc-ink); }
      .cc-mf-line.is-changed { background: color-mix(in srgb, var(--cc-ok) 9%, transparent); }
      .cc-mf-col[data-tone=theirs] .cc-mf-line.is-changed { background: color-mix(in srgb, var(--cc-accent) 9%, transparent); }
      .cc-mf-col .cc-mf-line.is-conflict { background: color-mix(in srgb, var(--cc-warn) 17%, transparent); box-shadow: inset 3px 0 0 color-mix(in srgb, var(--cc-warn) 80%, transparent); }
      .cc-mf-use { width: 15px; flex: none; text-align: center; font-size: 10.5px; line-height: 1.78; color: transparent; user-select: none; }
      .cc-mf-col[data-tone=ours] .cc-mf-line.is-used .cc-mf-use { color: var(--cc-ok); font-weight: 700; }
      .cc-mf-col[data-tone=theirs] .cc-mf-line.is-used .cc-mf-use { color: var(--cc-accent); font-weight: 700; }
      .cc-mf-col[data-tone=ours] .cc-mf-line.is-used:not(.is-conflict) { background: color-mix(in srgb, var(--cc-ok) 15%, transparent); }
      .cc-mf-col[data-tone=theirs] .cc-mf-line.is-used:not(.is-conflict) { background: color-mix(in srgb, var(--cc-accent) 14%, transparent); }
      .cc-mf-col[data-tone=ours] .cc-mf-line.is-conflict.is-used { background: color-mix(in srgb, var(--cc-ok) 17%, transparent); box-shadow: inset 3px 0 0 var(--cc-ok); }
      .cc-mf-col[data-tone=theirs] .cc-mf-line.is-conflict.is-used { background: color-mix(in srgb, var(--cc-accent) 16%, transparent); box-shadow: inset 3px 0 0 var(--cc-accent); }
      .cc-mf-line.is-from-ours { background: color-mix(in srgb, var(--cc-ok) 9%, transparent); box-shadow: inset 3px 0 0 color-mix(in srgb, var(--cc-ok) 45%, transparent); }
      .cc-mf-line.is-from-theirs { background: color-mix(in srgb, var(--cc-accent) 9%, transparent); box-shadow: inset 3px 0 0 color-mix(in srgb, var(--cc-accent) 45%, transparent); }
      .cc-mf-line.is-from-both { background: color-mix(in srgb, var(--cc-ok) 6%, transparent); box-shadow: inset 3px 0 0 var(--cc-line-strong); }
      .cc-mf-legend-arrow { color: var(--cc-muted); font-weight: 650; gap: 3px; }
      .cc-mf-empty { padding: 14px 12px; color: var(--cc-muted); font-size: 11px; line-height: 1.6; }
      .cc-mf-bar { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; padding: 5px 8px; margin: 4px 0; background: color-mix(in srgb, var(--cc-warn) 10%, var(--cc-raised)); border-top: 1px solid color-mix(in srgb, var(--cc-warn) 30%, var(--cc-line)); border-bottom: 1px solid color-mix(in srgb, var(--cc-warn) 30%, var(--cc-line)); }
      .cc-mf-bar.is-current { background: color-mix(in srgb, var(--cc-warn) 17%, var(--cc-raised)); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--cc-warn) 55%, transparent); }
      .cc-mf-bar-label { font-size: 10.5px; font-weight: 700; color: var(--cc-warn); white-space: nowrap; }
      .cc-mf-bar-choice { min-width: 0; font-size: 10px; color: var(--cc-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-mf-bar-choice.is-empty { color: var(--cc-warn); }
      .cc-mf-btns { display: inline-flex; align-items: center; gap: 4px; margin-left: auto; flex: none; }
      .cc-mf-btn { border: 1px solid var(--cc-line); background: var(--cc-surface); color: var(--cc-muted); border-radius: 5px; height: 22px; padding: 0 7px; cursor: pointer; font-size: 10.5px; white-space: nowrap; }
      .cc-mf-btn:hover { color: var(--cc-ink); background: color-mix(in srgb, var(--cc-ink) 5%, transparent); }
      .cc-mf-btn.is-active { color: var(--cc-ink); border-color: var(--cc-line-strong); background: color-mix(in srgb, var(--cc-ink) 9%, transparent); font-weight: 650; }
      .cc-mf-placeholder { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin: 2px 8px 6px; padding: 7px 9px; border: 1px dashed color-mix(in srgb, var(--cc-warn) 45%, var(--cc-line)); border-radius: 7px; background: var(--cc-warn-soft); color: var(--cc-warn); font-size: 10.5px; line-height: 1.5; }
      .cc-mf-placeholder .cc-mf-btns { margin-left: auto; }
      .cc-mf-removed { margin: 2px 8px 6px; padding: 5px 8px; border: 1px solid var(--cc-line); border-radius: 6px; background: color-mix(in srgb, var(--cc-ink) 3%, transparent); color: var(--cc-muted); font-size: 10.5px; }
      .cc-mf-block-line { background: color-mix(in srgb, var(--cc-ok) 14%, transparent); box-shadow: inset 3px 0 0 color-mix(in srgb, var(--cc-ok) 60%, transparent); }
      .cc-mf-block-line.is-theirs { background: color-mix(in srgb, var(--cc-accent) 13%, transparent); box-shadow: inset 3px 0 0 color-mix(in srgb, var(--cc-accent) 60%, transparent); }
      .cc-mf-block-line.is-both { background: color-mix(in srgb, var(--cc-ok) 10%, transparent); }
      .cc-mf-block-line.is-custom { background: color-mix(in srgb, var(--cc-ink) 6%, transparent); box-shadow: inset 3px 0 0 var(--cc-line-strong); }
      .cc-mf-editor-wrap { margin: 4px 8px 8px; border: 1px solid var(--cc-line); border-radius: 7px; overflow: hidden; background: var(--cc-surface); }
      .cc-mf-editor { display: block; width: 100%; border: 0; outline: none; resize: vertical; padding: 6px 8px; font: 11.5px/1.55 "Cascadia Code", Consolas, "Microsoft YaHei", monospace; tab-size: 4; white-space: pre; overflow: auto; background: var(--cc-surface); color: var(--cc-ink); }
      .cc-mf-editor-actions { display: flex; justify-content: flex-end; gap: 6px; padding: 5px 7px; border-top: 1px solid var(--cc-line); background: var(--cc-sunken); }
      .cc-block-full-toggle { flex: none; border: 1px solid var(--cc-line); background: var(--cc-surface); color: var(--cc-muted); border-radius: 5px; height: 22px; padding: 0 7px; cursor: pointer; font-size: 10.5px; white-space: nowrap; }
      .cc-block-full-toggle:hover { color: var(--cc-ink); background: color-mix(in srgb, var(--cc-ink) 5%, transparent); }
      .cc-block-full-toggle.is-active { color: var(--cc-accent); border-color: color-mix(in srgb, var(--cc-accent) 40%, transparent); background: var(--cc-accent-soft); font-weight: 650; }
      .cc-block-full .cc-merge-code, .cc-conflict-focus .cc-block-full .cc-merge-code { max-height: none; overflow-y: visible; }
      .cc-block-full .cc-merge-editor, .cc-conflict-focus .cc-block-full .cc-merge-editor { max-height: none; }
      .cc-base { border-top: 1px solid var(--cc-line); }
      .cc-base summary { padding: 6px 10px; cursor: pointer; color: var(--cc-muted); font-size: 10.8px; }
      .cc-base .cc-side-label { display: none; }
      .cc-custom { display: block; width: calc(100% - 20px); margin: 0 10px 10px; border: 1px solid var(--cc-accent); border-radius: 7px; padding: 8px; font: 11.5px/1.55 "Cascadia Code", Consolas, monospace; background: var(--cc-surface); color: var(--cc-ink); outline: none; }
      .cc-conflict-footer { flex: none; position: relative; z-index: 6; display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin: 6px 18px 12px; padding: 9px 12px; background: var(--cc-raised); border: 1px solid var(--cc-line); border-radius: 10px; box-shadow: 0 6px 20px rgba(15, 23, 42, .16), 0 1px 3px rgba(15, 23, 42, .08); }
      .cc-overlay { position: absolute; inset: 0; z-index: 50; background: rgba(15,23,42,.32); display: flex; align-items: center; justify-content: center; padding: 22px; }
      .cc-root { position: relative; }
      .cc-overlay-card { background: var(--cc-raised); border: 1px solid var(--cc-line); border-radius: 13px; box-shadow: var(--cc-shadow); width: min(900px, 94%); max-height: 88%; display: flex; flex-direction: column; overflow: hidden; }
      .cc-diff-card { width: min(1280px, 97%); }
      .cc-overlay-tools { display: flex; align-items: center; gap: 9px; flex: none; }
      .cc-view-switch { display: inline-flex; padding: 2px; gap: 1px; border: 1px solid var(--cc-line); border-radius: 7px; background: var(--cc-sunken); }
      .cc-view-switch button { border: 0; background: transparent; color: var(--cc-muted); font: inherit; font-size: 11px; line-height: 1; padding: 4px 10px; border-radius: 5px; cursor: pointer; }
      .cc-view-switch button:hover { color: var(--cc-ink); }
      .cc-view-switch button.is-active { background: var(--cc-raised); color: var(--cc-ink); box-shadow: 0 1px 2px rgba(15, 23, 42, .14); }

      /* One file card: status, path, counters, and the two columns. */
      .cc-patch { display: flex; flex-direction: column; gap: 14px; }
      .cc-fd { border: 1px solid var(--cc-line); border-radius: 9px; overflow: hidden; background: var(--cc-raised); }
      .cc-fd-head { display: flex; align-items: center; gap: 8px; padding: 7px 10px; border-bottom: 1px solid var(--cc-line); background: color-mix(in srgb, var(--cc-ink) 2.5%, var(--cc-raised)); }
      .cc-fd-status { flex: none; font-size: 10px; font-weight: 650; padding: 1px 6px; border-radius: 4px; background: var(--cc-accent-soft); color: var(--cc-accent); }
      .cc-fd-status.is-added { background: var(--cc-ok-soft); color: var(--cc-ok); }
      .cc-fd-status.is-deleted { background: var(--cc-danger-soft); color: var(--cc-danger); }
      .cc-fd-path { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font: 11.5px/1.4 "Cascadia Code", Consolas, monospace; }
      .cc-fd-rename { flex: none; color: var(--cc-muted); font-size: 10.5px; }
      .cc-fd-note { padding: 10px 12px; color: var(--cc-muted); font-size: 11.5px; }
      .cc-fd-tools { display: flex; align-items: center; gap: 6px; flex: none; }
      .cc-fd-stat { display: inline-flex; gap: 7px; margin-right: 2px; }
      .cc-fd-stat b { font: 700 10.5px/1 "Cascadia Code", Consolas, monospace; }
      .cc-fd-stat .is-add { color: var(--cc-ok); }
      .cc-fd-stat .is-del { color: var(--cc-danger); }
      .cc-mini-btn { width: 20px; height: 20px; border: 1px solid var(--cc-line); border-radius: 5px; background: var(--cc-raised); color: var(--cc-muted); font: 11px/1 "Cascadia Code", monospace; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }
      .cc-mini-btn:hover:not(:disabled) { color: var(--cc-ink); border-color: var(--cc-accent); }
      .cc-mini-btn:disabled { opacity: .45; cursor: default; }

      /* In-view find: Ctrl+F inside a viewer, IDEA-style hit marking. */
      .cc-find { display: flex; align-items: center; gap: 6px; flex: none; margin: 0 14px 8px; padding: 4px 6px 4px 9px; border: 1px solid var(--cc-line-strong); border-radius: 8px; background: var(--cc-raised); color: var(--cc-muted); box-shadow: 0 2px 10px rgba(15,23,42,.06); }
      .cc-find:focus-within { border-color: var(--cc-accent); box-shadow: 0 0 0 2px var(--cc-accent-soft); }
      .cc-find.is-empty { border-color: var(--cc-danger); }
      .cc-find input { flex: 1 1 auto; min-width: 0; height: 22px; border: 0; outline: none; background: transparent; color: var(--cc-ink); font-size: 12.5px; }
      .cc-find input::placeholder { color: var(--cc-faint); }
      .cc-find-count { flex: none; min-width: 46px; text-align: right; font-size: 11px; font-variant-numeric: tabular-nums; color: var(--cc-muted); }
      .cc-find.is-empty .cc-find-count { color: var(--cc-danger); font-weight: 600; }
      .cc-find-btn { width: 22px; height: 22px; flex: none; display: inline-flex; align-items: center; justify-content: center; border: 0; border-radius: 5px; background: transparent; color: var(--cc-muted); font-size: 12px; line-height: 1; cursor: pointer; }
      .cc-find-btn:hover:not(:disabled) { background: var(--cc-sunken); color: var(--cc-ink); }
      .cc-find-btn:disabled { opacity: .4; cursor: default; }
      .cc-icon-btn.is-active { background: var(--cc-accent-soft); color: var(--cc-accent); }
      .cc-hit { background: var(--cc-hit-soft); border-radius: 2px; color: inherit; box-shadow: inset 0 -1px 0 var(--cc-hit-edge); }
      .cc-hit.is-current { background: var(--cc-hit); color: var(--cc-hit-ink); box-shadow: inset 0 0 0 1px var(--cc-hit-edge); }
      .cc-mark.is-current { background: var(--cc-hit); color: var(--cc-hit-ink); }

      /* Side-by-side: fixed row height keeps the two panes on the same line. */
      .cc-sbs-wrap { display: flex; flex-direction: column; min-height: 0; }
      .cc-sbs-bar { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 5px 10px; border-bottom: 1px solid var(--cc-line); background: var(--cc-sunken); }
      .cc-sbs-heads { display: flex; align-items: center; flex: 1 1 auto; min-width: 0; }
      .cc-sbs-tag { flex: 1 1 0; min-width: 0; display: inline-flex; align-items: center; gap: 5px; font-size: 10.5px; color: var(--cc-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-sbs-tag.is-old::before, .cc-sbs-tag.is-new::before { content: ''; width: 6px; height: 6px; border-radius: 50%; flex: none; }
      .cc-sbs-tag.is-old::before { background: var(--cc-danger); }
      .cc-sbs-tag.is-new::before { background: var(--cc-ok); }
      .cc-sbs-gap { flex: none; width: 20px; }
      .cc-sbs { display: flex; align-items: stretch; background: var(--cc-raised); }
      .cc-sbs-col { flex: 1 1 0; min-width: 0; overflow: auto; padding: 4px 0 0; tab-size: 2; }
      .cc-sbs-line { display: flex; align-items: stretch; height: 18px; min-width: max-content; font: 11.5px/18px "Cascadia Code", Consolas, "Microsoft YaHei", monospace; background: var(--cc-row-bg, transparent); }
      .cc-sbs-col.is-left .cc-sbs-line.is-change { --cc-row-bg: color-mix(in srgb, var(--cc-danger) 13%, var(--cc-raised)); }
      .cc-sbs-col.is-left .cc-sbs-line.is-del { --cc-row-bg: color-mix(in srgb, var(--cc-danger) 16%, var(--cc-raised)); }
      .cc-sbs-col.is-right .cc-sbs-line.is-change { --cc-row-bg: color-mix(in srgb, var(--cc-ok) 15%, var(--cc-raised)); }
      .cc-sbs-col.is-right .cc-sbs-line.is-add { --cc-row-bg: color-mix(in srgb, var(--cc-ok) 18%, var(--cc-raised)); }
      .cc-sbs-line.is-void { --cc-row-bg: color-mix(in srgb, var(--cc-ink) 8%, var(--cc-raised)); }
      .cc-sbs-line.is-skip { --cc-row-bg: color-mix(in srgb, var(--cc-ink) 3.5%, var(--cc-raised)); color: var(--cc-faint); font-size: 10.5px; }
      .cc-sbs-no { position: sticky; left: 0; z-index: 1; flex: none; width: 46px; padding-right: 8px; text-align: right; color: var(--cc-muted); opacity: .65; font-size: 10px; user-select: none; background: var(--cc-row-bg, var(--cc-raised)); }
      .cc-sbs-line.is-void .cc-sbs-no { opacity: .3; }
      .cc-sbs-text { white-space: pre; padding-right: 16px; }
      .cc-sbs-line.is-change .cc-sbs-text, .cc-sbs-line.is-del .cc-sbs-text, .cc-sbs-line.is-add .cc-sbs-text { color: var(--cc-ink); }
      .cc-sbs-gutter { flex: none; width: 20px; overflow: hidden; background: var(--cc-sunken); border-left: 1px solid var(--cc-line); border-right: 1px solid var(--cc-line); }
      .cc-sbs-marks { position: relative; top: 4px; will-change: transform; }
      .cc-sbs-mark { display: block; height: 18px; position: relative; }
      .cc-sbs-mark.is-change::before, .cc-sbs-mark.is-del::before, .cc-sbs-mark.is-add::before {
        content: ''; position: absolute; top: 6px; left: 3px; right: 3px; height: 6px; border-radius: 3px;
      }
      .cc-sbs-mark.is-change::before { background: color-mix(in srgb, var(--cc-accent) 70%, transparent); }
      .cc-sbs-mark.is-del::before { background: color-mix(in srgb, var(--cc-danger) 70%, transparent); }
      .cc-sbs-mark.is-add::before { background: color-mix(in srgb, var(--cc-ok) 70%, transparent); }
      .cc-sbs-mark.is-skip::before { content: ''; position: absolute; top: 8px; left: 4px; right: 4px; height: 1px; background: var(--cc-line); }

      /* Unified fallback: one column, same row rhythm. */
      .cc-uni { max-height: 62vh; overflow: auto; padding: 4px 0; tab-size: 2; }
      .cc-uni-line { display: flex; align-items: stretch; height: 18px; min-width: max-content; font: 11.5px/18px "Cascadia Code", Consolas, "Microsoft YaHei", monospace; }
      .cc-uni-no { flex: none; width: 46px; padding-right: 8px; text-align: right; color: var(--cc-muted); opacity: .65; font-size: 10px; user-select: none; }
      .cc-uni-sign { flex: none; width: 14px; text-align: center; color: var(--cc-muted); }
      .cc-uni-text { white-space: pre; padding-right: 16px; }
      .cc-uni-line.is-add { background: color-mix(in srgb, var(--cc-ok) 18%, var(--cc-raised)); color: var(--cc-ink); }
      .cc-uni-line.is-add .cc-uni-sign { color: var(--cc-ok); }
      .cc-uni-line.is-del { background: color-mix(in srgb, var(--cc-danger) 16%, var(--cc-raised)); color: var(--cc-ink); }
      .cc-uni-line.is-del .cc-uni-sign { color: var(--cc-danger); }
      .cc-uni-line.is-skip { background: color-mix(in srgb, var(--cc-ink) 3.5%, var(--cc-raised)); color: var(--cc-faint); font-size: 10.5px; }
      .cc-viewer-card { width: min(1120px, 96%); height: min(84vh, 780px); }
      .cc-viewer-title { min-width: 0; }
      .cc-viewer-title strong { display: block; font-size: 13.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-viewer-title p { margin: 2px 0 0; color: var(--cc-muted); font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .cc-viewer-actions { display: flex; align-items: center; gap: 6px; flex: none; }
      .cc-viewer-body { flex: 1 1 auto; min-height: 0; overflow: auto; font: 11.5px/1.65 "Cascadia Code", Consolas, "Microsoft YaHei", monospace; padding: 6px 0 16px; }
      .cc-viewer-line { display: flex; min-width: max-content; padding-right: 16px; }
      .cc-viewer-line.is-target { background: var(--cc-accent-soft); }
      .cc-viewer-no { width: 50px; flex: none; text-align: right; padding-right: 12px; color: var(--cc-muted); opacity: .65; user-select: none; font-size: 10px; }
      .cc-viewer-blame { flex: none; align-self: center; width: 200px; margin-right: 10px; padding: 0 10px 0 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: right; color: var(--cc-muted); opacity: .8; font-size: 10px; border-right: 1px solid var(--cc-line); user-select: none; }
      .cc-viewer-blame.is-dirty { color: var(--cc-warn); opacity: 1; }
      .cc-viewer-text { white-space: pre; cursor: text; }
      .cc-definition-panel { flex: none; max-height: 230px; overflow: auto; border-bottom: 1px solid var(--cc-line); background: var(--cc-sunken); }
      .cc-definition-head { display: flex; align-items: center; gap: 8px; padding: 8px 12px; font-size: 11.5px; color: var(--cc-faint); position: sticky; top: 0; background: var(--cc-sunken); z-index: 1; }
      .cc-definition-head > span:first-child { font-weight: 650; color: var(--cc-ink); flex: 1; }
      .cc-definition-list { display: flex; flex-direction: column; }
      .cc-definition-item { width: 100%; border: 0; border-top: 1px solid var(--cc-line); background: transparent; color: var(--cc-ink); display: grid; grid-template-columns: 54px minmax(0, 1fr) auto; align-items: center; gap: 8px; padding: 7px 12px; text-align: left; cursor: pointer; }
      .cc-definition-item:hover { background: color-mix(in srgb, var(--cc-accent) 6%, transparent); }
      .cc-definition-kind { font-size: 9px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase; color: var(--cc-accent); background: var(--cc-accent-soft); border-radius: 4px; padding: 2px 4px; text-align: center; }
      .cc-definition-main { min-width: 0; display: flex; flex-direction: column; gap: 1px; }
      .cc-definition-main strong { font-size: 11.5px; }
      .cc-definition-main span { color: var(--cc-muted); font: 10.5px/1.4 Consolas, monospace; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-definition-repo { color: var(--cc-muted); font-size: 10px; max-width: 120px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-definition-empty { padding: 8px 12px 12px; color: var(--cc-muted); font-size: 11.5px; }
      .cc-viewer-more { padding: 7px 14px; border-top: 1px solid var(--cc-line); color: var(--cc-muted); font-size: 10.5px; flex: none; }
      .cc-viewer-saved { font-size: 10.5px; font-weight: 700; color: var(--cc-ok); }
      .cc-viewer-edit { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; gap: 8px; padding: 2px 14px 10px; }
      .cc-viewer-save-error { flex: none; display: flex; align-items: center; gap: 6px; padding: 7px 9px; border: 1px solid color-mix(in srgb, var(--cc-danger) 35%, var(--cc-line)); border-radius: 8px; background: var(--cc-danger-soft); color: var(--cc-danger); font-size: 11.5px; }
      .cc-viewer-save-error > span { flex: 1; min-width: 0; }
      .cc-editor { flex: 1 1 auto; min-height: 0; display: flex; overflow: hidden; border: 1px solid var(--cc-line); border-radius: 10px; background: var(--cc-sunken); transition: border-color .15s ease, box-shadow .15s ease; }
      .cc-editor.is-dirty { border-color: color-mix(in srgb, var(--cc-accent) 30%, var(--cc-line)); }
      .cc-editor:focus-within { border-color: color-mix(in srgb, var(--cc-accent) 52%, var(--cc-line)); box-shadow: 0 0 0 3px color-mix(in srgb, var(--cc-accent) 12%, transparent); }
      /* 18px rows on both sides: the gutter must not drift out of sync with the
         textarea's own line height, which is why neither uses a fixed font box. */
      .cc-editor-gutter { flex: none; width: 52px; overflow: hidden; padding: 10px 0 12px; background: color-mix(in srgb, var(--cc-ink) 3%, transparent); border-right: 1px solid var(--cc-line); user-select: none; }
      .cc-editor-gutter-inner { display: flex; flex-direction: column; will-change: transform; }
      .cc-editor-gutter span { display: block; font: 10.5px/1 "Cascadia Code", Consolas, monospace; font-variant-numeric: tabular-nums; height: var(--cc-editor-row, 18px); line-height: var(--cc-editor-row, 18px); padding-right: 10px; text-align: right; color: var(--cc-faint); }
      .cc-editor-code { position: relative; flex: 1 1 auto; min-width: 0; min-height: 0; }
      .cc-editor-highlight { position: absolute; inset: 0; overflow: hidden; pointer-events: none; }
      /* Same box as the textarea: both start at the same padding and use an
         18px row, otherwise the coloured layer drifts under the caret layer. */
      .cc-editor-highlight-inner { position: absolute; top: 0; left: 0; padding: 10px 12px 12px; font: 11.5px/18px "Cascadia Code", Consolas, "Microsoft YaHei", monospace; tab-size: 4; font-variant-ligatures: none; }
      .cc-editor-hline { height: var(--cc-editor-row, 18px); line-height: var(--cc-editor-row, 18px); white-space: pre; }
      .cc-editor-input { position: relative; z-index: 1; width: 100%; height: 100%; padding: 10px 12px 12px; border: 0; outline: none; resize: none; overflow: auto; background: transparent; color: transparent; font: 11.5px/18px "Cascadia Code", Consolas, "Microsoft YaHei", monospace; tab-size: 4; font-variant-ligatures: none; caret-color: var(--cc-accent); }
      .cc-editor-input::selection { background: color-mix(in srgb, var(--cc-accent) 24%, transparent); }
      /* While an IME composes, Chrome paints the candidate text in the textarea
         itself; transparent text would hide it, so show the raw text and drop
         the coloured layer for that moment. */
      .cc-editor.is-composing .cc-editor-input { color: var(--cc-ink); }
      .cc-editor.is-composing .cc-editor-highlight { opacity: 0; }
      .cc-editor-status { flex: none; display: flex; align-items: center; gap: 6px; padding: 0 2px; font-size: 10.5px; color: var(--cc-faint); }
      .cc-editor-sep { opacity: .5; }
      .cc-editor-dirty { color: var(--cc-accent); font-weight: 650; }
      .cc-editor-clean { color: var(--cc-muted); }
      .cc-editor-hint { margin-left: auto; color: var(--cc-faint); }
      .cc-ignore-card { width: min(580px, 94%); }
      .cc-ignore-body { padding: 14px 15px; display: flex; flex-direction: column; gap: 10px; flex: 1 1 auto; min-height: 0; overflow: auto; }
      .cc-ignore-paths { display: flex; flex-direction: column; gap: 3px; max-height: 140px; overflow: auto; }
      .cc-ignore-paths code { display: block; background: var(--cc-sunken); border: 1px solid var(--cc-line); border-radius: 5px; padding: 3px 6px; font: 11px/1.4 Consolas, monospace; color: var(--cc-faint); }
      .cc-ignore-options { display: flex; flex-direction: column; gap: 6px; }
      .cc-ignore-option { display: flex; align-items: flex-start; gap: 8px; padding: 8px 9px; border: 1px solid var(--cc-line); border-radius: 8px; cursor: pointer; }
      .cc-ignore-option:hover { background: color-mix(in srgb, var(--cc-ink) 3.5%, transparent); }
      .cc-ignore-option.is-checked { border-color: color-mix(in srgb, var(--cc-accent) 55%, var(--cc-line)); background: color-mix(in srgb, var(--cc-accent) 5%, transparent); }
      .cc-ignore-option input { margin-top: 2px; accent-color: var(--cc-accent); }
      .cc-ignore-option span { display: flex; flex-direction: column; gap: 2px; }
      .cc-ignore-option strong { font-size: 12px; }
      .cc-ignore-option small { color: var(--cc-muted); font-size: 10.8px; }
      .cc-ext-list { display: flex; flex-wrap: wrap; gap: 6px; max-height: 168px; overflow: auto; padding: 1px; }
      .cc-ext-option { display: inline-flex; align-items: center; gap: 6px; padding: 4px 8px; border: 1px solid var(--cc-line); border-radius: 999px; cursor: pointer; font-size: 11.5px; }
      .cc-ext-option:hover { background: color-mix(in srgb, var(--cc-ink) 4%, transparent); }
      .cc-ext-option.is-checked { border-color: color-mix(in srgb, var(--cc-accent) 55%, var(--cc-line)); background: color-mix(in srgb, var(--cc-accent) 8%, transparent); }
      .cc-ext-option input { accent-color: var(--cc-accent); }
      .cc-ext-option code { font: 11px/1 Consolas, monospace; }
      .cc-ext-count { color: var(--cc-muted); font-size: 10.5px; }
      .cc-ignore-preview { display: flex; flex-direction: column; gap: 5px; }
      .cc-ignore-presets { display: flex; flex-direction: column; gap: 6px; padding-top: 8px; border-top: 1px dashed var(--cc-line); }
      .cc-preset-list { display: flex; flex-direction: column; gap: 5px; }
      .cc-preset-list .cc-ext-option { align-items: flex-start; }
      .cc-preset-list .cc-ext-option span { display: flex; flex-direction: column; gap: 1px; text-align: left; }
      .cc-preset-list .cc-ext-option small { color: var(--cc-muted); font-size: 10px; font-weight: 400; }
      .cc-ignore-label { color: var(--cc-muted); font-size: 11px; }
      .cc-path-toggle { border: 1px solid var(--cc-line); background: var(--cc-raised); color: var(--cc-muted); border-radius: 6px; padding: 3px 7px; font-size: 11px; cursor: pointer; flex: none; }
      .cc-path-toggle:hover { color: var(--cc-ink); }
      .cc-path-toggle.is-active { border-color: color-mix(in srgb, var(--cc-accent) 50%, var(--cc-line)); color: var(--cc-accent); background: color-mix(in srgb, var(--cc-accent) 8%, transparent); }
      .cc-ignore-mode { display: flex; flex-direction: column; gap: 6px; padding-top: 9px; border-top: 1px dashed var(--cc-line); }
      .cc-ignore-hint { color: var(--cc-warn); font-size: 11px; line-height: 1.5; }
      .cc-ignore-footer { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding: 0 15px 15px; }
      .cc-overlay-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 13px 15px; border-bottom: 1px solid var(--cc-line); flex: none; }
      .cc-overlay-head strong { font-size: 13.5px; }
      .cc-overlay-head p { margin: 2px 0 0; color: var(--cc-muted); font-size: 11px; word-break: break-all; }
      .cc-diff-body { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 12px 14px 14px; }
      .cc-ai-card { width: min(880px, 94%); }
      .cc-ai-title { display: flex; align-items: center; gap: 9px; }
      .cc-ai-mark { width: 30px; height: 30px; border-radius: 9px; background: var(--cc-accent-soft); color: var(--cc-accent); display: inline-flex; align-items: center; justify-content: center; flex: none; }
      .cc-ai-loading { min-height: 180px; }
      .cc-ai-body { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 13px 15px 15px; }
      .cc-ai-summary { display: flex; align-items: center; gap: 7px; color: var(--cc-ink); background: var(--cc-accent-soft); border-radius: 8px; padding: 8px 10px; }
      .cc-ai-summary p { margin: 0; flex: 1; font-size: 12px; }
      .cc-ai-preview { margin: 10px 0 0; border: 1px solid var(--cc-line); border-radius: 8px; background: var(--cc-sunken); padding: 10px; max-height: 46vh; overflow: auto; font: 11.5px/1.6 "Cascadia Code", Consolas, "Microsoft YaHei", monospace; white-space: pre; }
      .cc-ai-diffhead { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding: 9px 2px 0; }
      .cc-ai-stat { display: flex; align-items: center; gap: 8px; font-size: 11.5px; color: var(--cc-muted); }
      .cc-ai-stat b { font: 700 11.5px/1 "Cascadia Code", Consolas, monospace; padding: 3px 6px; border-radius: 5px; }
      .cc-ai-stat b.is-add { color: var(--cc-ok); background: var(--cc-ok-soft); }
      .cc-ai-stat b.is-del { color: var(--cc-danger); background: var(--cc-danger-soft); }
      .cc-ai-diff { margin-top: 9px; border: 1px solid var(--cc-line); border-radius: 8px; overflow: hidden; background: var(--cc-raised); }
      .cc-ai-footer { flex: none; display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding: 11px 15px; border-top: 1px solid var(--cc-line); background: var(--cc-raised); }
      .cc-confirm-card { width: min(420px, 94%); }
      .cc-confirm-body { margin: 0; padding: 15px; font-size: 12.5px; line-height: 1.6; color: var(--cc-faint); }
      .cc-confirm-actions { display: flex; justify-content: flex-end; gap: 7px; padding: 0 15px 15px; }
      .cc-rollback-card { width: min(620px, 94%); }
      .cc-rollback-body { padding: 0 15px 13px; display: flex; flex-direction: column; gap: 10px; overflow: auto; }
      .cc-rollback-body > .cc-confirm-actions { padding: 0; }
      .cc-rollback-summary { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 11.5px; }
      .cc-rollback-tag { font-size: 10px; font-weight: 700; border-radius: 999px; padding: 2px 7px; }
      .cc-rollback-tag.is-clean { color: var(--cc-ok); background: var(--cc-ok-soft); }
      .cc-rollback-tag.is-dirty { color: var(--cc-warn); background: var(--cc-warn-soft); }
      .cc-rollback-options { display: flex; flex-direction: column; gap: 6px; }
      .cc-rollback-option { display: flex; align-items: flex-start; gap: 8px; padding: 9px 10px; border: 1px solid var(--cc-line); border-radius: 9px; background: var(--cc-surface); cursor: pointer; }
      .cc-rollback-option:hover:not(.is-disabled) { border-color: color-mix(in srgb, var(--cc-accent) 40%, var(--cc-line)); }
      .cc-rollback-option.is-active { border-color: var(--cc-accent); background: var(--cc-accent-soft); }
      .cc-rollback-option.is-active.is-danger { border-color: color-mix(in srgb, var(--cc-danger) 55%, var(--cc-line)); background: var(--cc-danger-soft); }
      .cc-rollback-option.is-disabled { opacity: .58; cursor: not-allowed; background: var(--cc-sunken); }
      .cc-rollback-option input { margin: 2px 0 0; accent-color: var(--cc-accent); flex: none; }
      .cc-rollback-option-main { min-width: 0; display: flex; flex-direction: column; gap: 3px; }
      .cc-rollback-option-main strong { font-size: 12px; display: flex; align-items: center; gap: 6px; }
      .cc-rollback-option.is-danger .cc-rollback-option-main strong { color: var(--cc-danger); }
      .cc-rollback-option-main p { margin: 0; color: var(--cc-muted); font-size: 11px; line-height: 1.5; }
      .cc-rollback-recommend { font-size: 9.5px; font-weight: 700; color: var(--cc-accent); background: var(--cc-accent-soft); border-radius: 4px; padding: 1px 5px; }
      .cc-rollback-warning { display: flex; align-items: flex-start; gap: 7px; padding: 9px 10px; border: 1px solid color-mix(in srgb, var(--cc-danger) 35%, var(--cc-line)); border-radius: 8px; background: var(--cc-danger-soft); color: var(--cc-danger); font-size: 11px; line-height: 1.55; }
      .cc-rollback-warning > div { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
      .cc-rollback-warning strong { font-size: 11.5px; }
      .cc-rollback-note { padding: 8px 10px; border-radius: 8px; background: var(--cc-sunken); color: var(--cc-muted); font-size: 11px; line-height: 1.55; }
      .cc-diverged-card { width: min(580px, 94%); }
      .cc-diverged-body { padding: 13px 15px; display: flex; flex-direction: column; gap: 11px; overflow: auto; flex: 1 1 auto; min-height: 0; }
      .cc-diverged-counts { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 9px; }
      .cc-diverged-counts > div { display: flex; flex-direction: column; gap: 1px; padding: 9px 11px; border: 1px solid var(--cc-line); border-radius: 9px; background: var(--cc-sunken); }
      .cc-diverged-counts b { font-size: 19px; font-weight: 650; line-height: 1.1; }
      .cc-diverged-counts span { font-size: 10.8px; color: var(--cc-muted); }
      .cc-diverged-lead { margin: 0; font-size: 11.5px; line-height: 1.55; }
      .cc-diverged-options { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 9px; }
      .cc-diverged-option { display: flex; flex-direction: column; gap: 3px; padding: 10px 11px; border: 1px solid var(--cc-line); border-radius: 9px; background: var(--cc-surface); color: var(--cc-ink); text-align: left; cursor: pointer; }
      .cc-diverged-option:hover { border-color: var(--cc-line-strong); background: color-mix(in srgb, var(--cc-ink) 3%, var(--cc-surface)); }
      .cc-diverged-option.is-primary { border-color: color-mix(in srgb, var(--cc-accent) 45%, var(--cc-line)); background: var(--cc-accent-soft); }
      .cc-diverged-option:disabled { opacity: .55; cursor: default; }
      .cc-diverged-option b { font-size: 12px; font-weight: 600; }
      .cc-diverged-option small { color: var(--cc-muted); font-size: 10.5px; line-height: 1.5; }
      .cc-diverged-raw { margin: 0; padding: 8px 10px; border-radius: 7px; background: var(--cc-sunken); border: 1px solid var(--cc-line); font: 10.5px/1.55 Consolas, "Cascadia Code", monospace; color: var(--cc-muted); overflow-wrap: anywhere; max-height: 96px; overflow: auto; }
      .cc-taskbar { position: absolute; right: 18px; bottom: 16px; z-index: 75; max-width: min(420px, calc(100% - 36px)); }
      .cc-taskbar-card { display: flex; align-items: center; gap: 9px; padding: 8px 9px 8px 11px; border: 1px solid var(--cc-line); border-radius: 10px; background: var(--cc-raised); box-shadow: 0 10px 26px rgba(15,23,42,.16); }
      .cc-taskbar-card[data-tone=running] { border-color: color-mix(in srgb, var(--cc-accent) 32%, var(--cc-line)); }
      .cc-taskbar-card[data-tone=ok] { border-color: color-mix(in srgb, var(--cc-ok) 34%, var(--cc-line)); }
      .cc-taskbar-card[data-tone=warn] { border-color: color-mix(in srgb, var(--cc-warn) 34%, var(--cc-line)); }
      .cc-taskbar-dot { width: 8px; height: 8px; border-radius: 50%; flex: none; background: var(--cc-muted); }
      .cc-taskbar-card[data-tone=running] .cc-taskbar-dot { background: var(--cc-accent); animation: cc-task-pulse 1.4s ease-in-out infinite; }
      .cc-taskbar-card[data-tone=ok] .cc-taskbar-dot { background: var(--cc-ok); }
      .cc-taskbar-card[data-tone=warn] .cc-taskbar-dot { background: var(--cc-warn); }
      @keyframes cc-task-pulse { 0%, 100% { opacity: 1; transform: scale(1); } 50% { opacity: .35; transform: scale(.72); } }
      .cc-taskbar-copy { min-width: 0; display: flex; flex-direction: column; gap: 1px; }
      .cc-taskbar-copy b { font-size: 12px; font-weight: 600; white-space: nowrap; }
      .cc-taskbar-copy small { font-size: 10.5px; color: var(--cc-muted); max-width: 200px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; direction: rtl; text-align: left; }
      .cc-taskbar-track { width: 74px; height: 4px; border-radius: 999px; background: var(--cc-sunken); overflow: hidden; flex: none; }
      .cc-taskbar-fill { display: block; height: 100%; border-radius: 999px; background: var(--cc-accent); transition: width .3s ease; }
      .cc-taskbar-actions { display: flex; align-items: center; gap: 4px; flex: none; }
      .cc-task-track { height: 5px; border-radius: 999px; background: var(--cc-sunken); overflow: hidden; }
      .cc-task-bar { display: block; height: 100%; border-radius: 999px; background: var(--cc-accent); transition: width .3s ease; }
      .cc-toast { position: absolute; left: 50%; bottom: 16px; transform: translateX(-50%); z-index: 80; display: flex; align-items: center; gap: 8px; max-width: min(620px, 88%); padding: 9px 11px; border-radius: 9px; border: 1px solid var(--cc-line); background: var(--cc-raised); color: var(--cc-ink); box-shadow: 0 10px 28px rgba(15,23,42,.18); font-size: 12px; }
      .cc-toast[data-tone=error] { border-color: color-mix(in srgb, var(--cc-danger) 35%, var(--cc-line)); color: var(--cc-danger); background: color-mix(in srgb, var(--cc-danger) 6%, var(--cc-raised)); }
      .cc-toast[data-tone=success] { border-color: color-mix(in srgb, var(--cc-ok) 35%, var(--cc-line)); color: var(--cc-ok); background: color-mix(in srgb, var(--cc-ok) 6%, var(--cc-raised)); }
      .cc-toast > span { flex: 1; }
      .cc-toast > button { border: 0; background: transparent; color: inherit; padding: 0; cursor: pointer; }
      .cc-ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-side-icon { display: inline-flex; align-items: center; justify-content: center; color: currentColor; }
      @media (max-width: 980px) {
        .cc-layout { grid-template-columns: 238px minmax(0, 1fr); }
        .cc-conflicts { grid-template-columns: 180px minmax(0, 1fr); }
        .cc-block-columns { grid-template-columns: minmax(0,1fr); }\n        .cc-merge { grid-template-columns: minmax(0, 1fr); }
        .cc-mf { grid-template-columns: minmax(0, 1fr); height: auto; }
        .cc-mf-scroll { max-height: 42vh; }
        .cc-header { flex-wrap: wrap; }
        .cc-view-tabs { order: 3; flex: 1 1 100%; justify-content: center; }
        .cc-search-hints { grid-template-columns: repeat(2, minmax(0, 1fr)); }
        .cc-config-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
        .cc-ai-model-picker { grid-template-columns: repeat(2, minmax(0, 1fr)); }
        .cc-ai-model-picker > button { grid-column: 1 / -1; justify-self: start; }
      }
      @media (max-width: 760px) {
        .cc-layout { grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(128px, 30%) minmax(0, 1fr); }
        .cc-repos { border-right: 0; border-bottom: 1px solid var(--cc-line); max-height: 30vh; }
        .cc-conflicts { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr); }
        .cc-conflict-list { display: flex; flex-direction: row; gap: 5px; overflow-x: auto; border-right: 0; border-bottom: 1px solid var(--cc-line); padding: 7px; }
        .cc-conflict-list-head { display: none; }
        .cc-conflict-file { min-width: 172px; width: auto; }
        .cc-repo-title p { max-width: 90vw; }
        .cc-file-dir { display: none; }
        .cc-header { padding: 10px 12px; }
        .cc-title p { max-width: 48vw; }
        .cc-summary { gap: 14px; padding: 8px 12px; }
        .cc-pane, .cc-conflict-inner { padding-left: 12px; padding-right: 12px; }
        .cc-search-hero { padding: 24px 14px 16px; }
        .cc-search-hero h2 { font-size: 22px; }
        .cc-search-box { height: auto; min-height: 46px; flex-wrap: wrap; padding: 8px; }
        .cc-search-box input { flex: 1 1 180px; font-size: 13px; }
        .cc-search-modes { width: 100%; justify-content: center; }
        .cc-search-body { padding: 14px 12px 34px; }
        .cc-search-hints { grid-template-columns: minmax(0, 1fr); }
        .cc-search-result { grid-template-columns: 22px minmax(0, 1fr); }
        .cc-result-repo { display: none; }
        .cc-ignore-footer { flex-direction: column; align-items: stretch; }
        .cc-ignore-footer .cc-inline-actions { justify-content: flex-end; }
        .cc-batch-view { padding: 12px 12px 28px; }
        .cc-batch-head h2 { font-size: 18px; }
        .cc-batch-repo-title p { max-width: 90vw; }
        .cc-batch-file .cc-file-dir { display: none; }
        .cc-batch-commit { position: static; }
        .cc-config { padding: 12px 12px 28px; }
        .cc-config-grid { grid-template-columns: minmax(0, 1fr); }
        .cc-ai-model-picker { grid-template-columns: minmax(0, 1fr); }
        .cc-ai-model-picker > button { grid-column: auto; }
        .cc-config-span2 { grid-column: auto; }
        .cc-maven-grid { grid-template-columns: minmax(0, 1fr); }
        .cc-maven-card { width: 96%; height: 88vh; }
        .cc-history { grid-template-columns: minmax(0, 1fr); }
        .cc-history-list { border-right: 0; border-bottom: 1px solid var(--cc-line); max-height: 240px; }
        .cc-history-detail { max-height: none; }
        .cc-compare-select { width: 100%; max-width: none; }
        .cc-filter-status, .cc-filter-author, .cc-filter-dates { flex: 1 1 100%; }
        .cc-range-presets { flex: 1 1 100%; justify-content: space-between; }
      }
    `

    return {
      inject: ['slots'],
      apply(ctx) {
        hostCtx = ctx
        const style = document.createElement('style')
        style.textContent = css
        document.head.appendChild(style)
        ctx.effect(() => () => style.remove())
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: 'codecommit',
          order: 40,
          label: () => '代码提交',
        }, props => h(SidebarIcon, props)))
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: 'codecommit',
        }, () => h(Panel)))
      },
    }
  },
})
