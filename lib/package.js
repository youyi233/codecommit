import { spawn, spawnSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { copyFile, mkdir, readdir, rm, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { ScmError } from './util.js'

const ARTIFACT = /\.(?:jar|war|zip)$/i
// Maven drops sidecars next to the real artifact; shipping them only makes the
// update package confusing.
const SIDECAR = /(?:-sources|-javadoc|-tests?|-test-sources|-shaded)\.(?:jar|war|zip)$|\.original$/i
const MAX_MODULE_DEPTH = 6
const MAX_TARGET_DEPTH = 6

function expandHome(value) {
  const path = String(value || '').trim()
  if (!path) return ''
  if (path === '~') return homedir()
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2))
  return resolve(path)
}

async function listDir(path) {
  return readdir(path, { withFileTypes: true }).catch(() => null)
}

async function collectTargets(root, dir, depth, found) {
  if (depth > MAX_MODULE_DEPTH) return
  const entries = await listDir(dir)
  if (!entries) return
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    const absolute = join(dir, entry.name)
    if (entry.name === 'target') {
      found.push(absolute)
      continue
    }
    await collectTargets(root, absolute, depth + 1, found)
  }
}

async function collectArtifacts(root, dir, depth, found) {
  if (depth > MAX_TARGET_DEPTH) return
  const entries = await listDir(dir)
  if (!entries) return
  for (const entry of entries) {
    const absolute = join(dir, entry.name)
    if (entry.isDirectory()) {
      await collectArtifacts(root, absolute, depth + 1, found)
      continue
    }
    if (!entry.isFile()) continue
    if (!ARTIFACT.test(entry.name) || SIDECAR.test(entry.name)) continue
    const info = await stat(absolute).catch(() => null)
    if (!info) continue
    found.push({
      absolute,
      // Always report forward slashes: the path ends up in a log and in the
      // archive listing the user reads from the toast.
      relative: relative(root, absolute).split('\\').join('/'),
      size: info.size,
    })
  }
}

/**
 * Every `target` folder under a repository, minus Maven's sidecar artifacts.
 * Maven modules nest their own target folders, so the walk starts at the repo
 * root and stops as soon as it sees one.
 */
export async function findArtifacts(root) {
  const targets = []
  await collectTargets(root, root, 0, targets)
  const found = []
  for (const target of targets) {
    await collectArtifacts(root, target, 0, found)
  }
  found.sort((left, right) => left.relative.localeCompare(right.relative))
  return found
}

function driveRoots() {
  if (process.platform !== 'win32') return []
  const roots = []
  for (let code = 65; code <= 90; code += 1) roots.push(`${String.fromCharCode(code)}:\\`)
  return roots
}

function probeCandidates() {
  const candidates = []
  if (process.env.DSH_CODE_COMMIT_RAR) candidates.push(process.env.DSH_CODE_COMMIT_RAR)
  const bases = [process.env.ProgramW6432, process.env.ProgramFiles, process.env['ProgramFiles(x86)']]
    .filter(Boolean)
  for (const base of bases) candidates.push(join(base, 'WinRAR', 'Rar.exe'))
  // WinRAR is routinely installed outside Program Files (a tools drive, a
  // portable folder). Checking the usual folder names on every drive beats
  // relying on the registry, which may be unreadable from the sandbox.
  for (const drive of driveRoots()) {
    for (const folder of ['Program Files', 'Program Files (x86)', 'WinRAR', 'UtilSoft', 'Tools', 'Soft', 'Software']) {
      candidates.push(join(drive, folder, 'WinRAR', 'Rar.exe'))
      candidates.push(join(drive, folder, 'Rar', 'Rar.exe'))
    }
  }
  return candidates
}

/**
 * WinRAR is the only tool that can write a real `.rar`; 7-Zip reads the format
 * but cannot create it. Look for the bundled Rar.exe before giving up, so the
 * user does not have to put it on PATH.
 */
export function locateRar() {
  for (const candidate of probeCandidates()) {
    if (candidate && existsSync(candidate)) return candidate
  }
  const onPath = spawnSync('rar', ['-?'], { encoding: 'utf8', windowsHide: true })
  if (onPath.status === 0) return 'rar'
  return ''
}

function stamp(date) {
  const pad = value => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`
}

function safeName(value) {
  const cleaned = String(value || '').replace(/[\\/:*?"<>|]+/g, '-').trim()
  return cleaned || 'update-package'
}

function run(command, args, options = {}) {
  return new Promise(resolvePromise => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      windowsHide: true,
      shell: process.platform === 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    const append = chunk => { output += chunk.toString('utf8') }
    child.stdout?.on('data', append)
    child.stderr?.on('data', append)
    child.on('error', error => resolvePromise({ code: -1, output: `${output}${error.message}` }))
    child.on('close', code => resolvePromise({ code, output }))
  })
}

/**
 * Copy every artifact into a staging tree (`<repo>/<module>/target/x.war`) and
 * let WinRAR archive the tree, so the archive mirrors the module layout instead
 * of a flat pile of similar-looking jars.
 */
export async function packageArtifacts({ repos, directory, name }) {
  const rar = locateRar()
  if (!rar) {
    throw new ScmError(
      '没找到 WinRAR 的 Rar.exe，无法生成 .rar 更新包。安装 WinRAR 后重试，'
      + '或用环境变量 DSH_CODE_COMMIT_RAR 指向 Rar.exe。',
      'RAR_NOT_FOUND',
      409,
    )
  }
  const targetDirectory = expandHome(directory) || join(homedir(), 'Desktop', '更新包')
  await mkdir(targetDirectory, { recursive: true })

  const archiveName = `${safeName(name || `更新包-${stamp(new Date())}`)}.rar`
  const staging = join(tmpdir(), `dsh-codecommit-package-${randomUUID()}`)
  const files = []
  const empty = []
  const flatNames = new Set()

  try {
    for (const repo of repos) {
      const artifacts = await findArtifacts(repo.path)
      if (artifacts.length === 0) {
        empty.push({ name: repo.name, path: repo.path })
        continue
      }
      const slot = repo.name || basename(repo.path)
      for (const artifact of artifacts) {
        // Jars are dropped into the build's own lib directory, so the module and
        // target folders they were built in mean nothing to whoever installs the
        // update. Front-end output rides inside war/zip archives, which are
        // deployed as a tree, so those keep their path. A jar whose name is
        // already used keeps its path too - flattening two different jars with
        // one name would silently drop one of them.
        const name = basename(artifact.absolute)
        const flatten = /\.jar$/i.test(name) && !flatNames.has(name)
        const display = flatten ? name : `${slot}/${artifact.relative}`
        const destination = join(staging, ...display.split('/'))
        flatNames.add(name)
        await mkdir(dirname(destination), { recursive: true })
        await copyFile(artifact.absolute, destination)
        files.push({ repo: repo.name, path: display, size: artifact.size })
      }
    }

    if (files.length === 0) {
      throw new ScmError(
        '这些仓库的 target 目录里没有 jar / war / zip 产物，先执行 Maven install。',
        'PACKAGE_EMPTY',
        409,
      )
    }

    const archive = join(targetDirectory, archiveName)
    const packed = await run(rar, ['a', '-r', '-m3', '-idq', archive, '.'], { cwd: staging })
    if (packed.code !== 0) {
      throw new ScmError(`生成 .rar 失败：${packed.output.trim() || `Rar 退出码 ${packed.code}`}`, 'PACKAGE_FAILED', 409)
    }
    return {
      archive,
      directory: targetDirectory,
      name: archiveName,
      files,
      empty,
      rar,
    }
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * Reveal a finished archive in the file manager. Only a path that came from
 * `packageArtifacts` is ever passed in.
 *
 * Start explorer and wait long enough to know whether the process came up.
 * explorer exits with 1 even when it worked (it just hands the request to the
 * running shell), so only a spawn error counts as failure. Returning
 * `{ opened: true }` before knowing was the reason a dead button left no trace:
 * the panel reported success and the user saw nothing.
 */
function revealWithExplorer(args) {
  return new Promise(resolve => {
    let child
    try {
      // No windowsHide: explorer honours STARTF_USESHOWWINDOW, and with that
      // flag the folder window is created hidden. detached so the host is not
      // waiting on the shell hand-off.
      child = spawn('explorer.exe', args, { stdio: 'ignore', detached: true, windowsHide: false })
    } catch (error) {
      resolve({ opened: false, reason: `explorer 启动失败：${error.message}` })
      return
    }
    let settled = false
    const finish = value => {
      if (settled) return
      settled = true
      resolve(value)
    }
    child.once('error', error => finish({ opened: false, reason: `explorer 启动失败：${error.message}` }))
    child.once('exit', code => finish(
      code === 0 || code === 1
        ? { opened: true, via: 'explorer' }
        : { opened: false, reason: `explorer 退出码 ${code}` },
    ))
    child.unref()
    // A shell that never reports back still counts as attempted; the caller
    // shows the reason only when we positively know it failed.
    setTimeout(() => finish({ opened: true, via: 'explorer', assumed: true }), 1500)
  })
}

/**
 * Last resort: ask cmd's `start` to open the folder. It reaches the shell by a
 * different route than spawning explorer directly, which covers the case where
 * explorer starts but never shows a window.
 */
function openWithCmd(directory) {
  const result = spawnSync('cmd.exe', ['/c', 'start', '', directory], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 8000,
  })
  if (result.error) return { opened: false, reason: `cmd start 失败：${result.error.message}` }
  return result.status === 0
    ? { opened: true, via: 'cmd' }
    : { opened: false, reason: `cmd start 退出码 ${result.status}` }
}

export async function revealPath(path) {
  const target = expandHome(path)
  if (!target || !existsSync(target)) return { opened: false, reason: '路径不存在' }
  if (process.platform === 'win32') {
    // Opening the folder is the request; selecting the file inside it is a
    // nicety. Plain folder opening is the far more robust of the two, so it
    // goes first and `/select,` is the second attempt.
    const directory = statSync(target).isDirectory() ? target : dirname(target)
    const folder = await revealWithExplorer([directory])
    if (folder.opened) return folder
    const selected = await revealWithExplorer([`/select,${target}`])
    if (selected.opened) return selected
    const viaCmd = openWithCmd(directory)
    return viaCmd.opened
      ? viaCmd
      : { opened: false, reason: folder.reason || selected.reason || viaCmd.reason }
  }
  const command = process.platform === 'darwin' ? 'open' : 'xdg-open'
  const result = spawnSync(command, [target], { windowsHide: true })
  if (result.error) return { opened: false, reason: result.error.message }
  if (result.status !== 0) return { opened: false, reason: `${command} 退出码 ${result.status}` }
  return { opened: true }
}

/**
 * Open one file with whatever program the OS associates with it (the same
 * thing double-clicking it in Explorer does). Used by the change list's
 * "打开文件" menu item so checking a modified file does not require going
 * through the diff viewer.
 */
export async function openFilePath(path) {
  const target = expandHome(path)
  if (!target || !existsSync(target)) return { opened: false, reason: '文件不存在' }
  if (process.platform === 'win32') {
    return new Promise(resolve => {
      let settled = false
      const finish = value => {
        if (settled) return
        settled = true
        resolve(value)
      }
      let child
      try {
        child = spawn('cmd.exe', ['/d', '/c', 'start', '', target], {
          stdio: 'ignore',
          windowsHide: true,
        })
      } catch (error) {
        finish({ opened: false, reason: `打开失败：${error.message}` })
        return
      }
      child.once('error', error => finish({ opened: false, reason: `打开失败：${error.message}` }))
      child.once('exit', code => finish(code === 0
        ? { opened: true, via: 'cmd-start' }
        : { opened: false, reason: `系统打开命令退出码 ${code}` }))
      setTimeout(() => finish({ opened: true, via: 'cmd-start', assumed: true }), 1500)
    })
  }
  const command = process.platform === 'darwin' ? 'open' : 'xdg-open'
  const result = spawnSync(command, [target], { windowsHide: true })
  if (result.error) return { opened: false, reason: result.error.message }
  if (result.status !== 0) return { opened: false, reason: `${command} 退出码 ${result.status}` }
  return { opened: true, via: command }
}
