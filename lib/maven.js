import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { ScmError } from './util.js'

const MAX_LOG = 220_000
// Maven on Windows writes in the console codepage (GBK on a Chinese install),
// so decoding every chunk as UTF-8 turned each Chinese word into a row of
// replacement characters — including the compiler's "找不到符号" lines that
// explain the failure. Keep the raw bytes and pick the encoding at read time.
const MAX_LOG_BYTES = MAX_LOG * 2

export function decodeLog(chunks) {
  if (!chunks || chunks.length === 0) return ''
  const buffer = Buffer.concat(chunks)
  const asUtf8 = buffer.toString('utf8')
  if (!asUtf8.includes('\uFFFD')) return asUtf8
  try {
    // gbk is available in Node's full-icu builds (the default since 14).
    const asGbk = new TextDecoder('gbk').decode(buffer)
    return asGbk.includes('\uFFFD') ? asUtf8 : asGbk
  } catch {
    return asUtf8
  }
}

function expandHome(value) {
  const path = String(value || '').trim()
  if (!path) return ''
  if (path === '~') return homedir()
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2))
  return resolve(path)
}

function isPlaceholderRepository(value) {
  const path = String(value || '').trim()
  return /^(?:[a-z]:)?[\\/]path[\\/]to[\\/](?:local[\\/])?repo$/i.test(path)
    || /^[a-z]:[\\/]path[\\/]to[\\/]/i.test(path)
}

function localRepositoryFromSettings(settingsFile) {
  if (!settingsFile) return ''
  try {
    const xml = readFileSync(settingsFile, 'utf8').replace(/<!--[\s\S]*?-->/g, '')
    const match = /<localRepository>\s*([^<]+?)\s*<\/localRepository>/.exec(xml)
    return match ? match[1].trim() : ''
  } catch {
    return ''
  }
}

export function splitArgs(value) {
  const input = String(value || '')
  const args = []
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g
  let match
  while ((match = pattern.exec(input))) {
    args.push(match[1] ?? match[2] ?? match[3])
  }
  return args
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function addBeforeClosing(xml, closingTag, fragment) {
  const index = xml.lastIndexOf(closingTag)
  if (index === -1) {
    throw new ScmError(`settings.xml 缺少 ${closingTag}，无法注入 Maven 仓库配置。`, 'MAVEN_SETTINGS_INVALID')
  }
  return `${xml.slice(0, index)}${fragment}${xml.slice(index)}`
}

function repositoryProfile(profileId, repositoryId, remoteRepository) {
  return [
    '<profile>',
    `<id>${escapeXml(profileId)}</id>`,
    '<repositories>',
    '<repository>',
    `<id>${escapeXml(repositoryId)}</id>`,
    `<url>${escapeXml(remoteRepository)}</url>`,
    '<releases><enabled>true</enabled></releases>',
    '<snapshots><enabled>true</enabled></snapshots>',
    '</repository>',
    '</repositories>',
    '</profile>',
  ].join('\n')
}

function mirrorXml(repositoryId, remoteRepository) {
  return [
    '<mirror>',
    `<id>${escapeXml(repositoryId)}-mirror</id>`,
    '<mirrorOf>*</mirrorOf>',
    `<url>${escapeXml(remoteRepository)}</url>`,
    '</mirror>',
  ].join('\n')
}

async function prepareSettings(config, directory) {
  const settingsFile = expandHome(config.mavenSettings)
  const remote = String(config.remoteRepository || '').trim()
  const mirrorAll = config.mirrorAll === true
  if (!settingsFile && !remote) return null

  let xml = settingsFile
    ? await readFile(settingsFile, 'utf8').catch(error => {
      throw new ScmError(`无法读取 Maven settings.xml：${error.message}`, 'MAVEN_SETTINGS_READ_FAILED')
    })
    : '<?xml version="1.0" encoding="UTF-8"?>\n<settings xmlns="http://maven.apache.org/SETTINGS/1.0.0">\n</settings>\n'

  if (remote) {
    if (!/^https?:\/\//i.test(remote)) {
      throw new ScmError('Maven 仓库地址必须以 http:// 或 https:// 开头。', 'MAVEN_REPOSITORY_INVALID')
    }
    const profileId = `dsh-codecommit-${Math.abs(hash(remote)).toString(36)}`
    const profile = repositoryProfile(profileId, config.repositoryId || 'dsh-codecommit', remote)
    if (/<profiles\b[^>]*>/.test(xml)) {
      xml = addBeforeClosing(xml, '</profiles>', `${profile}\n`)
    } else {
      xml = addBeforeClosing(xml, '</settings>', `<profiles>\n${profile}\n</profiles>\n`)
    }
    if (/<activeProfiles\b[^>]*>/.test(xml)) {
      xml = addBeforeClosing(xml, '</activeProfiles>', `<activeProfile>${escapeXml(profileId)}</activeProfile>\n`)
    } else {
      xml = addBeforeClosing(xml, '</settings>', `<activeProfiles><activeProfile>${escapeXml(profileId)}</activeProfile></activeProfiles>\n`)
    }
    if (mirrorAll) {
      const mirror = mirrorXml(config.repositoryId || 'dsh-codecommit', remote)
      if (/<mirrors\b[^>]*>/.test(xml)) {
        xml = addBeforeClosing(xml, '</mirrors>', `${mirror}\n`)
      } else {
        xml = addBeforeClosing(xml, '</settings>', `<mirrors>\n${mirror}\n</mirrors>\n`)
      }
    }
  }

  const settingsPath = join(directory, 'settings.xml')
  await writeFile(settingsPath, xml, 'utf8')
  return settingsPath
}

function hash(value) {
  let result = 0
  for (const character of String(value)) result = ((result << 5) - result + character.charCodeAt(0)) | 0
  return result
}

export function buildPlan({ repo, config }) {
  const command = String(config.mavenCommand || 'mvn').trim()
  const goals = splitArgs(config.mavenGoals || 'install')
  if (goals.length === 0) throw new ScmError('Maven 目标不能为空。', 'MAVEN_GOALS_EMPTY')
  const args = ['-B']
  const settingsFile = expandHome(config.mavenSettings)
  const configuredLocalRepository = expandHome(config.localRepository)
  const localRepository = isPlaceholderRepository(configuredLocalRepository)
    ? localRepositoryFromSettings(settingsFile)
    : configuredLocalRepository
  const profiles = String(config.profiles || '').trim()
  const moduleName = String(config.mavenModule || '').trim()
  const extra = splitArgs(config.mavenArgs || '')

  if (settingsFile) args.push('-s', settingsFile)
  if (localRepository) args.push(`-Dmaven.repo.local=${localRepository}`)
  if (profiles) args.push(`-P${profiles}`)
  // -pl limits the reactor to one module; -am builds the modules it depends on
  // first, otherwise a single-module compile fails on every sibling class.
  if (moduleName) args.push('-pl', moduleName, '-am')
  if (config.skipTests === true) args.push('-DskipTests')
  if (config.offline === true) args.push('-o')
  args.push(...extra, ...goals)

  return {
    command,
    args,
    cwd: repo.path,
    repo: repo.path,
    goals,
    localRepository,
    remoteRepository: config.remoteRepository || '',
    mirrorAll: config.mirrorAll === true,
    settingsFile,
    timeoutSeconds: Number(config.timeoutSeconds) || 1800,
  }
}

function snapshot(job) {
  return {
    id: job.id,
    repo: job.repo,
    status: job.status,
    command: job.plan.command,
    args: job.actualArgs || job.plan.args,
    cwd: job.plan.cwd,
    startedAt: job.startedAt,
    endedAt: job.endedAt,
    exitCode: job.exitCode,
    error: job.error,
    log: decodeLog(job.chunks),
  }
}

export function createMavenRunner() {
  const jobs = new Map()

  async function execute(job, config) {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-codecommit-maven-'))
    job.directory = directory
    let settingsPath
    try {
      settingsPath = await prepareSettings(config, directory)
    } catch (error) {
      job.status = 'failed'
      job.error = error.message
      job.endedAt = Date.now()
      await cleanup(job)
      return
    }

    const args = [...job.plan.args]
    if (settingsPath) {
      const index = args.indexOf('-s')
      if (index !== -1 && args[index + 1]) args[index + 1] = settingsPath
      else args.unshift('-s', settingsPath)
    }
    job.actualArgs = args
    job.chunks = [Buffer.from(`$ ${job.plan.command} ${args.map(quoteArg).join(' ')}\n`, 'utf8')]

    let child
    try {
      child = spawn(quoteCommand(job.plan.command), args, {
        cwd: job.plan.cwd,
        env: {
          ...process.env,
          // Ask the Maven JVM for UTF-8 on stdout/stderr so logs arrive readable
          // on a GBK console. Only the stream encoding is touched — setting
          // file.encoding would change how javac reads sources and could break
          // projects that keep them in the platform encoding.
          MAVEN_OPTS: [
            process.env.MAVEN_OPTS,
            '-Dsun.stdout.encoding=UTF-8',
            '-Dsun.stderr.encoding=UTF-8',
          ].filter(Boolean).join(' '),
        },
        windowsHide: true,
        shell: process.platform === 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      job.status = 'failed'
      job.error = error.message
      job.endedAt = Date.now()
      await cleanup(job)
      return
    }
    job.child = child
    job.pid = child.pid

    const append = chunk => {
      job.chunks.push(chunk)
      job.bytes = (job.bytes || 0) + chunk.length
      // Trim whole chunks from the front once the raw buffer is too big; losing
      // the older half of a build log is fine, guessing an encoding mid-stream
      // would not be.
      while (job.bytes > MAX_LOG_BYTES && job.chunks.length > 1) {
        job.bytes -= job.chunks.shift().length
      }
    }
    child.stdout?.on('data', append)
    child.stderr?.on('data', append)

    const timeout = setTimeout(() => {
      if (job.status !== 'running') return
      job.timedOut = true
      job.error = `Maven 执行超过 ${job.plan.timeoutSeconds} 秒，已终止。`
      child.kill()
    }, job.plan.timeoutSeconds * 1000)
    job.timeout = timeout

    child.on('error', error => {
      if (job.status !== 'running') return
      job.status = 'failed'
      job.error = error.message
      job.endedAt = Date.now()
    })
    child.on('close', code => {
      clearTimeout(timeout)
      if (job.status === 'cancelled') return
      job.exitCode = code
      job.endedAt = Date.now()
      if (job.timedOut) {
        job.status = 'failed'
        job.error = job.error || 'Maven 执行超时。'
      } else if (code === 0) {
        job.status = 'success'
      } else {
        job.status = 'failed'
        job.error = job.error || `Maven 退出码 ${code}`
      }
      void cleanup(job)
    })
  }

  async function cleanup(job) {
    if (job.timeout) clearTimeout(job.timeout)
    if (job.directory) {
      await rm(job.directory, { recursive: true, force: true }).catch(() => {})
      job.directory = null
    }
  }

  function start({ repo, config }) {
    const plan = buildPlan({ repo, config })
    const job = {
      id: randomUUID(),
      repo: repo.path,
      plan,
      status: 'running',
      startedAt: Date.now(),
      endedAt: null,
      exitCode: null,
      error: null,
      log: '',
    }
    jobs.set(job.id, job)
    setTimeout(() => {
      for (const [id, item] of jobs) {
        if (jobs.size <= 20) break
        if (item.status !== 'running') jobs.delete(id)
      }
    }, 60_000).unref?.()
    void execute(job, config)
    return snapshot(job)
  }

  function status(id) {
    const job = jobs.get(id)
    return job ? snapshot(job) : null
  }

  function cancel(id) {
    const job = jobs.get(id)
    if (!job) return null
    if (job.status === 'running') {
      job.status = 'cancelled'
      job.error = '用户取消了 Maven 执行。'
      job.endedAt = Date.now()
      job.child?.kill()
      void cleanup(job)
    }
    return snapshot(job)
  }

  function list() {
    return [...jobs.values()].map(snapshot)
  }

  return { start, status, cancel, list, buildPlan }
}

function quoteCommand(command) {
  return /\s/.test(command) ? `"${command}"` : command
}

function quoteArg(value) {
  const text = String(value)
  return /\s/.test(text) ? `"${text}"` : text
}
