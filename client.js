window.__ModuleLoader__.load({
  id: 'dsh-codecommit',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React
    const API = '/api/codecommit'
    const PREFS_KEY = 'dsh-codecommit-workspace-v1'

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
        throw error
      }
      return data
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

    function formatCount(value) {
      return new Intl.NumberFormat('zh-CN').format(Number(value) || 0)
    }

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

    function Button({ children, icon, tone = 'default', size = 'md', ...props }) {
      return h('button', {
        type: 'button',
        className: `cc-btn cc-btn-${tone} cc-btn-${size}`,
        ...props,
      }, icon ? h(Icon, { name: icon, size: size === 'sm' ? 14 : 16 }) : null, children)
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

    function Panel() {
      const [workspaces, setWorkspaces] = useState([])
      const [workspace, setWorkspace] = useState(() => localStorage.getItem(PREFS_KEY) || '')
      const [scan, setScan] = useState(null)
      const [scanning, setScanning] = useState(false)
      const [error, setError] = useState('')
      const [selectedRepoPath, setSelectedRepoPath] = useState('')
      const [tab, setTab] = useState('changes')
      const [filter, setFilter] = useState('all')
      const [repoSearch, setRepoSearch] = useState('')
      const [selectedPaths, setSelectedPaths] = useState(() => new Set())
      const [message, setMessage] = useState('')
      const [busy, setBusy] = useState('')
      const [diffState, setDiffState] = useState(null)
      const [conflictState, setConflictState] = useState(null)
      const [choices, setChoices] = useState({})
      const [aiState, setAiState] = useState(null)
      const [confirmState, setConfirmState] = useState(null)
      const [toast, showToast, hideToast] = useToast()
      const selectionRepo = useRef('')
      const abortRef = useRef(null)
      const refreshTimer = useRef(null)

      const repos = scan?.repos || []
      const repo = repos.find(item => item.path === selectedRepoPath) || null
      const files = repo?.files || []
      const conflictFiles = files.filter(file => file.conflicted)
      const selectedCount = selectedPaths.size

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
        try {
          const data = await api('/scan', { workspace: target, refresh: options.refresh === true }, controller.signal)
          setScan(data)
          setSelectedRepoPath(current => {
            if (current && data.repos.some(item => item.path === current)) return current
            const preferred = data.repos.find(item => item.ok && (item.counts?.conflicted || 0) > 0)
              || data.repos.find(item => item.ok && (item.counts?.changed || 0) > 0)
              || data.repos[0]
            return preferred?.path || ''
          })
        } catch (scanError) {
          if (scanError.name !== 'AbortError') {
            setError(scanError.message)
            if (!options.silent) showToast(scanError.message, 'error')
          }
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
        setScan(null)
        setSelectedRepoPath('')
        void runScan(workspace, { refresh: true })
      }, [workspace, runScan])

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
          setSelectedPaths(new Set())
          return
        }
        if (selectionRepo.current !== repo.path) {
          selectionRepo.current = repo.path
          const candidates = files.filter(file => !file.conflicted)
          setSelectedPaths(new Set(candidates.length <= 30 ? candidates.map(file => file.path) : []))
          setTab(files.some(file => file.conflicted) ? 'conflicts' : 'changes')
          setMessage('')
          setConflictState(null)
          setChoices({})
        } else {
          setSelectedPaths(current => {
            const valid = new Set(files.filter(file => !file.conflicted).map(file => file.path))
            return new Set([...current].filter(path => valid.has(path)))
          })
        }
      }, [repo?.path, files.length])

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

      useEffect(() => {
        const handler = event => {
          if (event.key !== 'Escape') return
          if (confirmState) setConfirmState(null)
          else if (aiState) setAiState(null)
          else if (diffState) setDiffState(null)
        }
        window.addEventListener('keydown', handler)
        return () => window.removeEventListener('keydown', handler)
      }, [confirmState, aiState, diffState])

      const summary = scan?.summary || { repos: 0, changed: 0, conflicted: 0, unpushed: 0, git: 0, svn: 0 }
      const filteredRepos = repos.filter(item => {
        if (!repoSearch.trim()) return true
        const query = repoSearch.trim().toLowerCase()
        return item.name.toLowerCase().includes(query)
          || item.path.toLowerCase().includes(query)
          || String(item.branch || '').toLowerCase().includes(query)
      })

      async function openDiff(file) {
        if (!repo) return
        setDiffState({ path: file.path, loading: true, error: '', diff: '', binary: false })
        try {
          const data = await api('/diff', { repo: repo.path, path: file.path })
          setDiffState({ path: file.path, loading: false, error: '', diff: data.diff, binary: data.binary })
        } catch (diffError) {
          setDiffState({ path: file.path, loading: false, error: diffError.message, diff: '', binary: false })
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

      async function doCommit(push) {
        if (!repo || selectedCount === 0) return
        if (!message.trim()) {
          showToast('先写一句提交说明。', 'error')
          return
        }
        setBusy(push ? 'commit-push' : 'commit')
        try {
          const result = await api('/commit', {
            repo: repo.path,
            paths: [...selectedPaths],
            message,
            push: Boolean(push) && repo.kind === 'git',
          })
          if (result.pushError) {
            showToast(`已提交，但推送失败：${result.pushError}`, 'error')
          } else if (result.push) {
            showToast(result.mergeCommit
              ? `已创建合并提交并推送（包含全部已暂存内容）。`
              : `已提交并推送 ${result.files.length} 个文件。`, 'success')
          } else if (repo.kind === 'svn') {
            showToast(`已提交 ${result.files.length} 个文件到 SVN 服务器。`, 'success')
          } else {
            showToast(result.mergeCommit
              ? '已创建合并提交（包含全部已暂存内容）。'
              : `已提交 ${result.files.length} 个文件。`, 'success')
          }
          setMessage('')
          setSelectedPaths(new Set())
          await refreshAfterAction()
        } catch (commitError) {
          showToast(commitError.message, 'error')
        } finally {
          setBusy('')
        }
      }

      async function doPush() {
        if (!repo) return
        setBusy('push')
        try {
          const result = await api('/push', { repo: repo.path })
          if (result.unsupported) {
            showToast(result.message, 'info')
          } else {
            showToast(`已推送到 ${result.remote}。`, 'success')
          }
          await refreshAfterAction()
        } catch (pushError) {
          showToast(pushError.message, 'error')
        } finally {
          setBusy('')
        }
      }

      async function applyResolution(stage = true) {
        if (!repo || !conflictState?.data) return
        const blocks = conflictState.data.blocks || []
        const chosen = blocks.map(block => choices[block.index]).filter(Boolean)
        if (chosen.some(choice => !choice.choice)) {
          showToast('还有冲突没有选择处理方式。', 'error')
          return
        }
        setBusy('resolve')
        try {
          const result = await api('/resolve', {
            repo: repo.path,
            path: conflictState.path,
            choices: blocks.map(block => ({
              index: block.index,
              choice: choices[block.index].choice,
              text: choices[block.index].text,
            })),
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

      return h('div', { className: 'cc-root' },
        h('div', { className: 'cc-app' },
          h('header', { className: 'cc-header' },
            h('div', { className: 'cc-title' },
              h('span', { className: 'cc-title-mark' }, h(Icon, { name: 'commit', size: 19 })),
              h('div', null,
                h('h1', null, '代码提交'),
                h('p', null, workspace ? shortPath(workspace) : '选择一个工作区开始'))),
            h('div', { className: 'cc-header-actions' },
              h('label', { className: 'cc-workspace' },
                h(Icon, { name: 'folder', size: 15 }),
                h('select', {
                  value: workspace,
                  onChange: event => setWorkspace(event.target.value),
                  'aria-label': '选择工作区',
                },
                workspaces.length === 0 ? h('option', { value: '' }, '没有可用工作区') : null,
                workspaces.map(item => h('option', { key: item.path, value: item.path }, item.title))),
                h(Icon, { name: 'chevron', size: 13, className: 'cc-workspace-chevron' })),
              h(Button, {
                icon: 'refresh',
                size: 'sm',
                onClick: () => runScan(workspace, { refresh: true }),
                disabled: !workspace || scanning,
                title: '重新扫描工作区',
              }, scanning ? '扫描中' : '刷新'))),
          scan ? h('div', { className: 'cc-summary' },
            h('div', { className: 'cc-summary-item' }, h('strong', null, formatCount(summary.repos)), h('span', null, '仓库')),
            h('div', { className: 'cc-summary-item', 'data-tone': 'warn' }, h('strong', null, formatCount(summary.changed)), h('span', null, '个文件有修改')),
            h('div', { className: 'cc-summary-item', 'data-tone': 'danger' }, h('strong', null, formatCount(summary.conflicted)), h('span', null, '处冲突')),
            h('div', { className: 'cc-summary-item', 'data-tone': 'info' }, h('strong', null, formatCount(summary.unpushed)), h('span', null, '个仓库待推送')),
            scan.cached ? h('span', { className: 'cc-muted cc-summary-cache' }, '缓存结果') : null) : null,
          error ? h('div', { className: 'cc-banner cc-banner-error', role: 'alert' },
            h(Icon, { name: 'alert', size: 16 }),
            h('span', null, error),
            h('button', { type: 'button', onClick: () => setError(''), 'aria-label': '关闭' }, h(Icon, { name: 'close', size: 14 }))) : null,
          scan?.warnings?.length ? h('div', { className: 'cc-banner cc-banner-warn' },
            h(Icon, { name: 'alert', size: 16 }),
            h('span', null, scan.warnings.slice(0, 3).join(' '))) : null,

          h('div', { className: 'cc-layout' },
            h('aside', { className: 'cc-repos', 'aria-label': '仓库列表' },
              h('div', { className: 'cc-repos-head' },
                h('label', { className: 'cc-search' },
                  h(Icon, { name: 'search', size: 14 }),
                  h('input', {
                    value: repoSearch,
                    onChange: event => setRepoSearch(event.target.value),
                    placeholder: '搜索仓库或分支',
                    'aria-label': '搜索仓库或分支',
                  }))),
              h('div', { className: 'cc-repo-list' },
                filteredRepos.length === 0
                  ? h(Empty, { icon: 'search', title: '没有匹配的仓库' }, repoSearch ? '换个关键词试试。' : '当前工作区没有检测到 Git 或 SVN 仓库。')
                  : filteredRepos.map(item => h('button', {
                    type: 'button',
                    key: item.path,
                    className: 'cc-repo' + (item.path === selectedRepoPath ? ' is-active' : ''),
                    onClick: () => setSelectedRepoPath(item.path),
                  },
                  h('span', { className: 'cc-repo-top' },
                    h('span', {
                      className: 'cc-repo-dot',
                      'data-tone': !item.ok ? 'danger' : (item.counts?.conflicted || 0) > 0 ? 'danger'
                        : (item.counts?.changed || 0) > 0 ? 'warn' : 'ok',
                      title: !item.ok ? item.error : '状态',
                    }),
                    h('strong', { className: 'cc-repo-name' }, item.name),
                    h('span', { className: 'cc-kind', 'data-kind': item.kind }, item.kind === 'git' ? 'GIT' : 'SVN')),
                  h('span', { className: 'cc-repo-meta' },
                    h(Icon, { name: item.kind === 'git' ? 'branch' : 'svn', size: 12 }),
                    h('span', { className: 'cc-ellipsis' }, item.branch || (item.ok ? '未识别分支' : '不可用')),
                    item.kind === 'git' && ((item.ahead || 0) > 0 || (!item.upstream && item.hasCommits))
                      ? h('span', { className: 'cc-repo-push', title: '还有提交没有推送到远程' }, item.ahead > 0 ? `↑${item.ahead}` : '未推送')
                      : null,
                    (item.counts?.changed || 0) > 0 ? h('span', { className: 'cc-repo-count' }, item.counts.changed) : null),
                  !item.ok ? h('span', { className: 'cc-repo-error' }, item.error) : null)))),

            h('main', { className: 'cc-main' },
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
                    repo.kind === 'git' && repo.upstream ? h(Chip, { tone: 'neutral' }, `↑${repo.ahead} ↓${repo.behind}`) : null,
                    repo.kind === 'git' && !repo.upstream && repo.ok ? h(Chip, { tone: 'warn' }, '未设置上游') : null,
                    repo.kind === 'svn' ? h(Chip, { tone: 'neutral' }, '提交即推送') : null)),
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
                  }, '解决冲突', h('span', { className: 'cc-tab-count cc-tab-count-danger' }, conflictFiles.length))),
                tab === 'changes' ? h(ChangesPane, {
                  repo,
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
                  allCommittable: files.filter(file => !file.conflicted).length,
                  onToggleAll: () => {
                    if (selectedCount === files.filter(file => !file.conflicted).length) setSelectedPaths(new Set())
                    else setSelectedPaths(new Set(files.filter(file => !file.conflicted).map(file => file.path)))
                  },
                  onDiff: openDiff,
                  onCommit: () => doCommit(false),
                  onCommitPush: () => doCommit(true),
                  onPush: () => setConfirmState({
                    title: '推送这个仓库？',
                    body: `将把 ${repo.name} 当前分支的 ${repo.ahead || 0} 个提交推送到远程。`,
                    confirmLabel: '推送',
                    onConfirm: () => { setConfirmState(null); void doPush() },
                  }),
                }) : h(ConflictsPane, {
                  repo,
                  conflictFiles,
                  conflictState,
                  choices,
                  busy,
                  onSelect: openConflict,
                  onChoice: setBlockChoice,
                  onCustom: setCustomText,
                  onApply: stage => applyResolution(stage),
                  onAi: askAi,
                  onWhole: resolveWhole,
                  onSetAll: choice => {
                    const next = {}
                    for (const block of conflictState?.data?.blocks || []) next[block.index] = { choice, text: '' }
                    setChoices(next)
                  },
                })) : null)),

          diffState ? h(DiffOverlay, { state: diffState, onClose: () => setDiffState(null) }) : null,
          aiState ? h(AiOverlay, {
            state: aiState,
            onClose: () => setAiState(null),
            onApply: applyAi,
            busy: busy === 'ai-apply',
          }) : null,
          confirmState ? h(ConfirmOverlay, { state: confirmState, onClose: () => setConfirmState(null) }) : null,
          toast ? h('div', { className: 'cc-toast', 'data-tone': toast.tone, role: 'status' },
            h(Icon, { name: toast.tone === 'error' ? 'alert' : toast.tone === 'success' ? 'check' : 'clock', size: 15 }),
            h('span', null, toast.message),
            h('button', { type: 'button', onClick: hideToast, 'aria-label': '关闭提示' }, h(Icon, { name: 'close', size: 13 }))) : null))
    }

    function ChangesPane({
      repo, files, filter, setFilter, selectedPaths, selectedCount, allCommittable, message, setMessage,
      busy, canPush, onToggle, onToggleAll, onDiff, onCommit, onCommitPush, onPush,
    }) {
      const [query, setQuery] = useState('')
      const [visible, setVisible] = useState(240)
      useEffect(() => setVisible(240), [filter, query])
      useEffect(() => {
        setQuery('')
        setVisible(240)
      }, [repo.path])
      const sorted = useMemo(() => [...files].sort((left, right) => {
        if (left.conflicted !== right.conflicted) return left.conflicted ? -1 : 1
        return left.path.localeCompare(right.path)
      }), [files])
      const matched = sorted.filter(file => !query.trim() || file.path.toLowerCase().includes(query.trim().toLowerCase()))
      const visibleFiles = matched.slice(0, visible)
      return h('div', { className: 'cc-pane' },
        h('div', { className: 'cc-pane-toolbar' },
          h('div', { className: 'cc-filters' },
            [['all', '全部'], ['unstaged', '未暂存'], ['staged', '已暂存'], ['conflict', '冲突']].map(([key, label]) =>
              h('button', {
                type: 'button',
                key,
                className: 'cc-filter' + (filter === key ? ' is-active' : ''),
                onClick: () => setFilter(key),
              }, label))),
          h('div', { className: 'cc-toolbar-right' },
            h('label', { className: 'cc-file-search' },
              h(Icon, { name: 'search', size: 13 }),
              h('input', {
                value: query,
                onChange: event => setQuery(event.target.value),
                placeholder: '筛选文件',
                'aria-label': '筛选文件',
              })),
            h(Button, { size: 'sm', onClick: onToggleAll, disabled: allCommittable === 0 }, selectedCount === allCommittable ? '取消全选' : `全选 ${allCommittable}`))),
        sorted.length === 0
          ? h(Empty, { icon: 'check', title: repo.clean ? '工作区是干净的' : '这个筛选下没有文件', children: repo.clean ? '没有未提交的修改。' : '切换筛选条件看看。' })
          : matched.length === 0
            ? h(Empty, { icon: 'search', title: '没有匹配的文件', children: '换一个文件名片段试试。' })
          : h('div', { className: 'cc-files', role: 'list' },
            visibleFiles.map(file => h('div', {
              key: file.path,
              className: 'cc-file-row' + (selectedPaths.has(file.path) ? ' is-selected' : '') + (file.conflicted ? ' is-conflict' : ''),
              role: 'listitem',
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
              className: 'cc-file-name',
              onClick: () => (file.conflicted ? null : onDiff(file)),
              title: file.path,
            },
            h('span', { className: 'cc-file-base' }, shortPath(file.path)),
            h('span', { className: 'cc-file-dir' }, dirOf(file.path))),
            h('span', { className: 'cc-file-flags' },
              file.conflicted ? h('span', { className: 'cc-flag cc-flag-danger' }, '冲突')
                : file.untracked ? h('span', { className: 'cc-flag cc-flag-info' }, '未跟踪')
                  : file.staged ? h('span', { className: 'cc-flag cc-flag-ok' }, '已暂存') : null,
              file.unstaged && !file.untracked && !file.conflicted ? h('span', { className: 'cc-flag' }, '未暂存') : null),
            h('button', {
              type: 'button',
              className: 'cc-icon-btn',
              title: '查看差异',
              'aria-label': `查看 ${file.path} 的差异`,
              onClick: () => onDiff(file),
            }, h(Icon, { name: 'diff', size: 15 })))),
            matched.length > visibleFiles.length ? h('div', { className: 'cc-list-more' },
              h(Button, {
                size: 'sm',
                onClick: () => setVisible(current => current + 240),
              }, `再显示 240 个（还有 ${matched.length - visibleFiles.length} 个）`)) : null,
            matched.length !== files.length
              ? h('div', { className: 'cc-list-note' }, `筛选后 ${matched.length} 个，共 ${files.length} 个`) : null),
        h('div', { className: 'cc-commit-box' },
          h('textarea', {
            className: 'cc-message',
            value: message,
            onChange: event => setMessage(event.target.value),
            placeholder: '提交说明（必填），例如：修复登录页在窄屏下的布局',
            rows: 3,
            'aria-label': '提交说明',
          }),
          h('div', { className: 'cc-commit-actions' },
            h('span', { className: 'cc-muted' }, selectedCount > 0 ? `已选择 ${selectedCount} 个文件` : '还没有选择文件'),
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
              }, busy === 'commit' ? '提交中…' : repo.kind === 'svn' ? '提交' : '提交'),
              h(Button, {
                tone: 'primary',
                icon: 'commit',
                onClick: onCommitPush,
                disabled: repo.kind === 'svn' || selectedCount === 0 || !message.trim() || Boolean(busy),
              }, busy === 'commit-push' ? '提交并推送中…' : '提交并推送')))))
    }

    function ConflictsPane({
      repo, conflictFiles, conflictState, choices, busy,
      onSelect, onChoice, onCustom, onApply, onAi, onWhole, onSetAll,
    }) {
      if (conflictFiles.length === 0) {
        return h(Empty, { icon: 'check', title: '没有待解决的冲突', children: '这个仓库当前没有未合并的文件。' })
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
        },
        h('span', { className: 'cc-conflict-file-icon' }, h(Icon, { name: 'alert', size: 14 })),
        h('span', { className: 'cc-ellipsis' }, shortPath(file.path)),
        h('span', { className: 'cc-ellipsis cc-conflict-file-dir' }, dirOf(file.path)))))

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
          h('div', null,
            h('h3', null, shortPath(data.path)),
            h('p', null, `${blocks.length} 处冲突${data.binary ? ' · 二进制文件' : ''}${data.tooLarge ? ' · 内容较长，已截断' : ''}`)),
          h('div', { className: 'cc-conflict-head-actions' },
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
            h('span', { className: 'cc-muted' }, allChosen ? '所有冲突都已选择' : '逐段选择保留哪一侧'),
            h('div', { className: 'cc-inline-actions' },
              h(Button, { size: 'sm', onClick: () => onSetAll('ours') }, '全部采用当前'),
              h(Button, { size: 'sm', onClick: () => onSetAll('theirs') }, '全部采用传入')))

        const blockNodes = blocks.map(block => h(ConflictBlock, {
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
              onClick: () => onApply(false),
              disabled: !allChosen || Boolean(busy),
            }, busy === 'resolve' ? '应用中…' : '仅应用'),
            h(Button, {
              tone: 'primary', icon: 'check', onClick: () => onApply(true),
              disabled: !allChosen || Boolean(busy),
            }, busy === 'resolve' ? '应用中…' : '应用并标记已解决')))

        body = h('div', { className: 'cc-conflict-body' },
          h('div', { className: 'cc-conflict-inner' }, head, notice, blockNodes, footer))
      }

      return h('div', { className: 'cc-conflicts' }, list, body)
    }

    function ConflictBlock({ block, choice, onChoice, onCustom }) {
      const selected = choice?.choice || ''
      return h('section', { className: 'cc-block' + (selected ? ' is-chosen' : ''), 'aria-label': `第 ${block.index + 1} 处冲突` },
        h('div', { className: 'cc-block-head' },
          h('span', { className: 'cc-block-index' }, `冲突 ${block.index + 1}`),
          h('span', { className: 'cc-muted' }, `文件第 ${block.startLine}-${block.endLine} 行`),
          selected ? h('span', { className: 'cc-block-choice' }, selected === 'ours' ? '保留当前' : selected === 'theirs' ? '保留传入' : selected === 'both' ? '两者都保留' : '自定义') : h('span', { className: 'cc-block-choice cc-block-choice-empty' }, '未选择')),
        h('div', { className: 'cc-block-actions' },
          h('button', {
            type: 'button',
            className: 'cc-side-btn cc-side-btn-ours' + (selected === 'ours' ? ' is-active' : ''),
            onClick: () => onChoice('ours'),
          }, h(Icon, { name: 'check', size: 13 }), '采用当前'),
          h('button', {
            type: 'button',
            className: 'cc-side-btn cc-side-btn-theirs' + (selected === 'theirs' ? ' is-active' : ''),
            onClick: () => onChoice('theirs'),
          }, h(Icon, { name: 'check', size: 13 }), '采用传入'),
          h('button', {
            type: 'button',
            className: 'cc-side-btn' + (selected === 'both' ? ' is-active' : ''),
            onClick: () => onChoice('both'),
          }, '两者都保留'),
          h('button', {
            type: 'button',
            className: 'cc-side-btn' + (selected === 'custom' ? ' is-active' : ''),
            onClick: () => onChoice('custom'),
          }, '自定义'),
        ),
        h('div', { className: 'cc-block-columns' },
          h(SideCode, {
            tone: 'ours',
            label: `当前分支${block.labels?.ours ? ` · ${block.labels.ours}` : ''}`,
            lines: block.ours,
            startLine: block.oursStartLine,
          }),
          h(SideCode, {
            tone: 'theirs',
            label: `传入分支${block.labels?.theirs ? ` · ${block.labels.theirs}` : ''}`,
            lines: block.theirs,
            startLine: block.theirsStartLine,
          })),
        block.base?.length ? h('details', { className: 'cc-base' },
          h('summary', null, `共同祖先（${block.base.length} 行）`),
          h(SideCode, { tone: 'base', label: 'BASE', lines: block.base, startLine: block.baseStartLine || 1 })) : null,
        selected === 'custom' ? h('textarea', {
          className: 'cc-custom',
          value: choice.text || '',
          onChange: event => onCustom(event.target.value),
          rows: Math.min(16, Math.max(5, (choice.text || '').split('\n').length + 1)),
          placeholder: '写下手动合并后的内容',
          'aria-label': `第 ${block.index + 1} 处冲突的自定义内容`,
        }) : null)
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

    function DiffOverlay({ state, onClose }) {
      const lines = String(state.diff || '').split('\n')
      return h('div', { className: 'cc-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': '文件差异' },
        h('div', { className: 'cc-overlay-card cc-diff-card' },
          h('div', { className: 'cc-overlay-head' },
            h('div', null, h('strong', null, shortPath(state.path)), h('p', null, state.path)),
            h('button', { type: 'button', className: 'cc-icon-btn', onClick: onClose, 'aria-label': '关闭差异' }, h(Icon, { name: 'close', size: 17 }))),
          state.loading ? h('div', { className: 'cc-center' }, h(Spinner, { label: '读取差异…' }))
            : state.error ? h('div', { className: 'cc-banner cc-banner-error' }, h(Icon, { name: 'alert', size: 16 }), h('span', null, state.error))
              : state.binary ? h(Empty, { icon: 'file', title: '二进制文件', children: '这里不显示二进制内容。' })
                : h('div', { className: 'cc-diff-body' },
                  lines.map((line, index) => {
                    const kind = line.startsWith('+++') || line.startsWith('---') ? 'meta'
                      : line.startsWith('@@') ? 'hunk'
                        : line.startsWith('+') ? 'add'
                          : line.startsWith('-') ? 'del'
                            : 'ctx'
                    return h('div', { className: `cc-diff-line cc-diff-${kind}`, key: index },
                      h('span', { className: 'cc-diff-gutter' }, index + 1),
                      h('span', { className: 'cc-diff-text' }, line || ' '))
                  }))))
    }

    function AiOverlay({ state, onClose, onApply, busy }) {
      return h('div', { className: 'cc-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'AI 冲突解决' },
        h('div', { className: 'cc-overlay-card cc-ai-card' },
          h('div', { className: 'cc-overlay-head' },
            h('div', { className: 'cc-ai-title' },
              h('span', { className: 'cc-ai-mark' }, h(Icon, { name: 'sparkle', size: 16 })),
              h('div', null, h('strong', null, 'AI 冲突解决'), h('p', null, '结果会先展示，确认后才写入文件'))),
            h('button', { type: 'button', className: 'cc-icon-btn', onClick: onClose, 'aria-label': '关闭 AI 结果' }, h(Icon, { name: 'close', size: 17 }))),
          state.loading ? h('div', { className: 'cc-center cc-ai-loading' },
            h(Spinner, { label: '正在请求模型…' }),
            h('p', { className: 'cc-muted' }, '会把冲突文件和双方版本发送给当前选择的模型。')) : null,
          state.error ? h('div', { className: 'cc-banner cc-banner-error', style: { margin: '16px' } },
            h(Icon, { name: 'alert', size: 16 }), h('span', null, state.error)) : null,
          state.data ? h('div', { className: 'cc-ai-body' },
            h('div', { className: 'cc-ai-summary' },
              h(Icon, { name: 'sparkle', size: 15 }),
              h('p', null, state.data.summary),
              h('span', { className: 'cc-chip' }, state.data.model)),
            h('pre', { className: 'cc-ai-preview' }, state.data.content),
            h('div', { className: 'cc-ai-footer' },
              h('span', { className: 'cc-muted' }, '请检查合并逻辑，尤其是删除、重命名和配置项。'),
              h('div', { className: 'cc-inline-actions' },
                h(Button, { onClick: onClose }, '取消'),
                h(Button, { tone: 'ai', icon: 'check', onClick: onApply, disabled: busy }, busy ? '应用中…' : '应用 AI 方案')))) : null))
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
      .cc-app { display: flex; flex-direction: column; flex: 1 1 auto; min-width: 0; min-height: 0; }
      .cc-header { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 12px 18px; border-bottom: 1px solid var(--cc-line); background: var(--cc-raised); flex: 0 0 auto; }
      .cc-title { display: flex; align-items: center; gap: 10px; min-width: 0; }
      .cc-title-mark { width: 34px; height: 34px; border-radius: 10px; display: inline-flex; align-items: center; justify-content: center; color: #fff; background: linear-gradient(135deg, #2563eb, #0f766e); flex: none; }
      .cc-title h1 { font-size: 15px; line-height: 1.2; margin: 0; font-weight: 700; letter-spacing: .01em; }
      .cc-title p { margin: 2px 0 0; color: var(--cc-muted); font-size: 11.5px; max-width: 46vw; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-header-actions { display: flex; align-items: center; gap: 8px; flex: none; }
      .cc-workspace { position: relative; display: inline-flex; align-items: center; gap: 6px; height: 32px; padding: 0 9px; border: 1px solid var(--cc-line); border-radius: 8px; background: var(--cc-surface); color: var(--cc-faint); }
      .cc-workspace select { appearance: none; border: 0; background: transparent; color: var(--cc-ink); max-width: 220px; padding: 0 17px 0 0; outline: none; cursor: pointer; font-size: 12.5px; }
      .cc-workspace-chevron { position: absolute; right: 7px; pointer-events: none; transform: rotate(90deg); }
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
      .cc-banner > span { flex: 1; min-width: 0; }
      .cc-banner > button { border: 0; background: transparent; color: inherit; padding: 0; cursor: pointer; }
      .cc-layout { display: grid; grid-template-columns: 286px minmax(0, 1fr); flex: 1 1 auto; min-height: 0; overflow: hidden; }
      .cc-repos { display: flex; flex-direction: column; min-height: 0; border-right: 1px solid var(--cc-line); background: var(--cc-sunken); }
      .cc-repos-head { padding: 10px; border-bottom: 1px solid var(--cc-line); flex: none; }
      .cc-search { display: flex; align-items: center; gap: 7px; height: 32px; padding: 0 9px; border: 1px solid var(--cc-line); border-radius: 8px; background: var(--cc-raised); color: var(--cc-muted); }
      .cc-search input { flex: 1; min-width: 0; border: 0; outline: none; background: transparent; color: var(--cc-ink); font-size: 12.5px; }
      .cc-search input::placeholder { color: var(--cc-muted); }
      .cc-repo-list { overflow: auto; padding: 7px; display: flex; flex-direction: column; gap: 3px; }
      .cc-repo { border: 1px solid transparent; background: transparent; text-align: left; padding: 8px 9px; border-radius: 9px; cursor: pointer; color: var(--cc-ink); display: flex; flex-direction: column; gap: 4px; }
      .cc-repo:hover { background: color-mix(in srgb, var(--cc-ink) 5%, transparent); }
      .cc-repo.is-active { background: var(--cc-raised); border-color: var(--cc-line); box-shadow: 0 1px 2px rgba(15,23,42,.04); }
      .cc-repo-top { display: flex; align-items: center; gap: 7px; min-width: 0; }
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
      .cc-repo-error { color: var(--cc-danger); font-size: 10.5px; line-height: 1.3; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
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
      .cc-filter { border: 1px solid transparent; background: transparent; color: var(--cc-muted); padding: 4px 8px; border-radius: 6px; cursor: pointer; font-size: 11.5px; }
      .cc-filter:hover { color: var(--cc-ink); background: color-mix(in srgb, var(--cc-ink) 5%, transparent); }
      .cc-filter.is-active { color: var(--cc-ink); background: var(--cc-raised); border-color: var(--cc-line); font-weight: 600; }
      .cc-file-search { display: flex; align-items: center; gap: 5px; height: 27px; padding: 0 7px; border: 1px solid var(--cc-line); border-radius: 7px; background: var(--cc-surface); color: var(--cc-muted); }
      .cc-file-search input { width: 118px; border: 0; outline: none; background: transparent; color: var(--cc-ink); font-size: 11.5px; }
      .cc-file-search input::placeholder { color: var(--cc-muted); }
      .cc-list-more { display: flex; justify-content: center; padding: 9px; border-top: 1px solid var(--cc-line); background: var(--cc-raised); }
      .cc-list-note { padding: 6px 2px 0; color: var(--cc-muted); font-size: 10.5px; text-align: right; }
      .cc-files { border: 1px solid var(--cc-line); border-radius: 10px; overflow: hidden; background: var(--cc-raised); }
      .cc-file-row { display: flex; align-items: center; gap: 8px; min-height: 38px; padding: 5px 8px 5px 10px; border-bottom: 1px solid var(--cc-line); }
      .cc-file-row:last-child { border-bottom: 0; }
      .cc-file-row:hover { background: color-mix(in srgb, var(--cc-ink) 3.5%, transparent); }
      .cc-file-row.is-selected { background: color-mix(in srgb, var(--cc-accent) 5%, transparent); }
      .cc-file-row.is-conflict { background: color-mix(in srgb, var(--cc-danger) 4%, transparent); }
      .cc-check { width: 15px; height: 15px; flex: none; accent-color: var(--cc-accent); cursor: pointer; }
      .cc-check-lock { display: inline-flex; align-items: center; justify-content: center; color: var(--cc-danger); }
      .cc-file-status { width: 20px; height: 20px; flex: none; border-radius: 5px; display: inline-flex; align-items: center; justify-content: center; font: 700 10.5px/1 Consolas, monospace; background: var(--cc-warn-soft); color: var(--cc-warn); }
      .cc-file-status[data-tone=conflict], .cc-file-status[data-tone=danger] { background: var(--cc-danger-soft); color: var(--cc-danger); }
      .cc-file-status[data-tone=info] { background: var(--cc-info-soft); color: var(--cc-info); }
      .cc-file-name { border: 0; background: transparent; padding: 0; text-align: left; min-width: 0; flex: 1; cursor: pointer; color: var(--cc-ink); display: flex; align-items: baseline; gap: 7px; }
      .cc-file-name:hover .cc-file-base { text-decoration: underline; }
      .cc-file-base { font-weight: 600; font-size: 12.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cc-file-dir { color: var(--cc-muted); font-size: 10.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 44%; direction: rtl; text-align: left; }
      .cc-file-flags { display: flex; gap: 4px; flex: none; }
      .cc-flag { font-size: 9.5px; padding: 1px 5px; border-radius: 4px; background: color-mix(in srgb, var(--cc-ink) 6%, transparent); color: var(--cc-muted); white-space: nowrap; }
      .cc-flag-ok { background: var(--cc-ok-soft); color: var(--cc-ok); }
      .cc-flag-info { background: var(--cc-info-soft); color: var(--cc-info); }
      .cc-flag-danger { background: var(--cc-danger-soft); color: var(--cc-danger); }
      .cc-icon-btn { width: 26px; height: 26px; border-radius: 6px; border: 1px solid transparent; background: transparent; color: var(--cc-muted); display: inline-flex; align-items: center; justify-content: center; cursor: pointer; flex: none; }
      .cc-icon-btn:hover { background: color-mix(in srgb, var(--cc-ink) 7%, transparent); color: var(--cc-ink); }
      .cc-commit-box { margin-top: 14px; border: 1px solid var(--cc-line); border-radius: 10px; background: var(--cc-raised); padding: 10px; }
      .cc-message { width: 100%; resize: vertical; min-height: 62px; max-height: 180px; border: 1px solid var(--cc-line); border-radius: 8px; padding: 8px 9px; outline: none; background: var(--cc-surface); color: var(--cc-ink); font-size: 12.5px; line-height: 1.5; }
      .cc-message:focus { border-color: var(--cc-accent); box-shadow: 0 0 0 2px var(--cc-accent-soft); }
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
      .cc-conflicts { display: grid; grid-template-columns: 218px minmax(0, 1fr); min-height: 0; flex: 1; }
      .cc-conflict-list { border-right: 1px solid var(--cc-line); background: var(--cc-sunken); min-height: 0; overflow: auto; padding: 8px; }
      .cc-conflict-list-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 2px 4px 8px; color: var(--cc-faint); font-size: 11.5px; }
      .cc-conflict-file { width: 100%; border: 1px solid transparent; border-radius: 8px; background: transparent; text-align: left; padding: 8px; display: grid; grid-template-columns: 18px minmax(0,1fr); gap: 3px 6px; align-items: center; cursor: pointer; color: var(--cc-ink); }
      .cc-conflict-file:hover { background: color-mix(in srgb, var(--cc-ink) 5%, transparent); }
      .cc-conflict-file.is-active { background: var(--cc-raised); border-color: var(--cc-line); }
      .cc-conflict-file-icon { color: var(--cc-danger); display: inline-flex; }
      .cc-conflict-file .cc-ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; font-weight: 600; }
      .cc-conflict-file-dir { grid-column: 2; color: var(--cc-muted); font-size: 10.5px !important; font-weight: 400 !important; }
      .cc-conflict-body { min-height: 0; overflow: auto; }
      .cc-conflict-inner { padding: 16px 18px 26px; }
      .cc-conflict-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; margin-bottom: 12px; }
      .cc-conflict-head h3 { margin: 0; font-size: 15px; }
      .cc-conflict-head p { margin: 3px 0 0; color: var(--cc-muted); font-size: 11.5px; }
      .cc-conflict-tools { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding: 7px 0 12px; }
      .cc-inline-actions { display: flex; gap: 7px; flex-wrap: wrap; align-items: center; }
      .cc-block { border: 1px solid var(--cc-line); border-radius: 11px; background: var(--cc-raised); margin-bottom: 12px; overflow: hidden; }
      .cc-block.is-chosen { border-color: color-mix(in srgb, var(--cc-accent) 35%, var(--cc-line)); box-shadow: 0 0 0 1px color-mix(in srgb, var(--cc-accent) 8%, transparent); }
      .cc-block-head { display: flex; align-items: center; gap: 8px; padding: 8px 10px; border-bottom: 1px solid var(--cc-line); background: color-mix(in srgb, var(--cc-ink) 2.5%, var(--cc-raised)); }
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
      .cc-side { min-width: 0; background: var(--cc-surface); }
      .cc-side-label { display: flex; align-items: center; gap: 6px; padding: 6px 9px; font-size: 10.5px; font-weight: 650; color: var(--cc-muted); border-bottom: 1px solid var(--cc-line); }
      .cc-side[data-tone=ours] .cc-side-label { color: var(--cc-ok); background: var(--cc-ok-soft); }
      .cc-side[data-tone=theirs] .cc-side-label { color: var(--cc-accent); background: var(--cc-accent-soft); }
      .cc-side-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
      .cc-side-code { margin: 0; padding: 5px 0; max-height: 260px; overflow: auto; font: 11.5px/1.6 "Cascadia Code", Consolas, "Microsoft YaHei", monospace; background: var(--cc-surface); }
      .cc-code-line { display: flex; min-width: max-content; }
      .cc-line-no { width: 34px; flex: none; text-align: right; padding-right: 9px; color: var(--cc-muted); user-select: none; font-size: 10px; opacity: .8; }
      .cc-line-text { padding-right: 10px; white-space: pre; }
      .cc-base { border-top: 1px solid var(--cc-line); }
      .cc-base summary { padding: 6px 10px; cursor: pointer; color: var(--cc-muted); font-size: 10.8px; }
      .cc-base .cc-side-label { display: none; }
      .cc-custom { display: block; width: calc(100% - 20px); margin: 0 10px 10px; border: 1px solid var(--cc-accent); border-radius: 7px; padding: 8px; font: 11.5px/1.55 "Cascadia Code", Consolas, monospace; background: var(--cc-surface); color: var(--cc-ink); outline: none; }
      .cc-conflict-footer { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding-top: 4px; }
      .cc-overlay { position: absolute; inset: 0; z-index: 50; background: rgba(15,23,42,.32); display: flex; align-items: center; justify-content: center; padding: 22px; }
      .cc-root { position: relative; }
      .cc-overlay-card { background: var(--cc-raised); border: 1px solid var(--cc-line); border-radius: 13px; box-shadow: var(--cc-shadow); width: min(900px, 94%); max-height: 88%; display: flex; flex-direction: column; overflow: hidden; }
      .cc-diff-card { width: min(1000px, 96%); }
      .cc-overlay-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 13px 15px; border-bottom: 1px solid var(--cc-line); flex: none; }
      .cc-overlay-head strong { font-size: 13.5px; }
      .cc-overlay-head p { margin: 2px 0 0; color: var(--cc-muted); font-size: 11px; word-break: break-all; }
      .cc-diff-body { overflow: auto; padding: 8px 0 16px; font: 11.5px/1.65 "Cascadia Code", Consolas, monospace; }
      .cc-diff-line { display: flex; min-width: max-content; padding: 0 12px 0 0; }
      .cc-diff-gutter { width: 44px; flex: none; text-align: right; padding-right: 10px; color: var(--cc-muted); opacity: .65; user-select: none; font-size: 10px; }
      .cc-diff-text { white-space: pre; }
      .cc-diff-add { background: var(--cc-ok-soft); color: var(--cc-ok); }
      .cc-diff-del { background: var(--cc-danger-soft); color: var(--cc-danger); }
      .cc-diff-hunk { background: var(--cc-accent-soft); color: var(--cc-accent); }
      .cc-diff-meta { color: var(--cc-muted); }
      .cc-ai-card { width: min(820px, 94%); }
      .cc-ai-title { display: flex; align-items: center; gap: 9px; }
      .cc-ai-mark { width: 30px; height: 30px; border-radius: 9px; background: var(--cc-accent-soft); color: var(--cc-accent); display: inline-flex; align-items: center; justify-content: center; flex: none; }
      .cc-ai-loading { min-height: 180px; }
      .cc-ai-body { overflow: auto; padding: 13px 15px 15px; }
      .cc-ai-summary { display: flex; align-items: center; gap: 7px; color: var(--cc-ink); background: var(--cc-accent-soft); border-radius: 8px; padding: 8px 10px; }
      .cc-ai-summary p { margin: 0; flex: 1; font-size: 12px; }
      .cc-ai-preview { margin: 10px 0 0; border: 1px solid var(--cc-line); border-radius: 8px; background: var(--cc-sunken); padding: 10px; max-height: 46vh; overflow: auto; font: 11.5px/1.6 "Cascadia Code", Consolas, "Microsoft YaHei", monospace; white-space: pre; }
      .cc-ai-footer { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; margin-top: 10px; }
      .cc-confirm-card { width: min(420px, 94%); }
      .cc-confirm-body { margin: 0; padding: 15px; font-size: 12.5px; line-height: 1.6; color: var(--cc-faint); }
      .cc-confirm-actions { display: flex; justify-content: flex-end; gap: 7px; padding: 0 15px 15px; }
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
        .cc-block-columns { grid-template-columns: minmax(0,1fr); }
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
      }
    `

    return {
      inject: ['slots'],
      apply(ctx) {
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
