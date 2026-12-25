import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildAuthHeaderArgs,
  clearGitAuthCache,
  collectLocalCredentials,
  credentialCandidates,
  parseGitRemote,
  readCredentialsFile,
  resolveGitNetworkAuth,
} from '../lib/git-auth.js'

test('parseGitRemote understands http(s) and ignores ssh / local paths', () => {
  const http = parseGitRemote('http://192.168.0.200/dzjy/mall/mall-git-tool.git')
  assert.equal(http.protocol, 'http')
  assert.equal(http.host, '192.168.0.200')
  assert.equal(http.origin, 'http://192.168.0.200')
  assert.equal(http.path, '/dzjy/mall/mall-git-tool.git')

  const https = parseGitRemote('https://git.example.test:8443/group/app.git')
  assert.equal(https.protocol, 'https')
  assert.equal(https.host, 'git.example.test:8443')
  assert.equal(https.origin, 'https://git.example.test:8443')

  assert.equal(parseGitRemote('git@github.com:me/app.git'), null)
  assert.equal(parseGitRemote('ssh://git@host/app.git'), null)
  assert.equal(parseGitRemote('D:/repos/app'), null)
})

test('credentialCandidates tries the remote protocol first, then the same host on the other protocol', () => {
  const parsed = parseGitRemote('http://git.example.test/team/app.git')
  const list = credentialCandidates(parsed).map(item => `${item.protocol}://${item.host}${item.path}`)
  assert.deepEqual(list, [
    'http://git.example.test/team/app.git',
    'https://git.example.test/team/app.git',
  ])
})

test('readCredentialsFile parses percent-encoded store entries and skips other protocols', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-git-auth-file-'))
  try {
    const file = join(dir, '.git-credentials')
    await writeFile(file, [
      '# comment',
      'https://tester:p%40ss@git.example.test',
      'http://other@10.0.0.5:8080',
      'ssh://git@github.com/me/app.git',
      '',
    ].join('\n'), 'utf8')
    const creds = await readCredentialsFile(file)
    assert.equal(creds.length, 2)
    assert.deepEqual(
      { protocol: creds[0].protocol, host: creds[0].host, username: creds[0].username, password: creds[0].password, source: creds[0].source },
      { protocol: 'https', host: 'git.example.test', username: 'tester', password: 'p@ss', source: 'git-credentials-file' },
    )
    assert.equal(creds[1].host, '10.0.0.5:8080')
    assert.equal(creds[1].protocol, 'http')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/** Run `fn` with an isolated global git config + store file. */
async function withStoreCredential(dir, entries, fn) {
  const storePath = join(dir, 'git-credentials')
  const configPath = join(dir, 'gitconfig')
  await writeFile(storePath, entries.join('\n') + (entries.length ? '\n' : ''), 'utf8')
  await writeFile(configPath, `[credential]\n\thelper = store --file=${storePath.replace(/\\/g, '/')}\n`, 'utf8')
  const saved = {
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
    HOME: process.env.HOME,
  }
  process.env.GIT_CONFIG_GLOBAL = configPath
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  process.env.HOME = dir
  try {
    return await fn(storePath)
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

test('collectLocalCredentials finds an https credential stored for an http remote', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-git-auth-swap-'))
  try {
    await withStoreCredential(dir, ['https://tester:s3cr3t@swap.example.test'], async storePath => {
      const result = await collectLocalCredentials('http://swap.example.test/team/app.git', {
        credentialsFile: storePath,
      })
      assert.equal(result.parsed.protocol, 'http')
      const hit = result.credentials.find(cred => cred.protocol === 'https' && cred.username === 'tester')
      assert.ok(hit, 'expected the https credential to be collected for the http remote')
      assert.equal(hit.password, 's3cr3t')
      assert.equal(hit.origin, 'https://swap.example.test')
      // http was tried first and missed, https succeeded: both leave a trace.
      assert.ok(result.events.some(event => event.key.startsWith('auth-find:http:') && event.state === 'miss'))
      assert.ok(result.events.some(event => event.key.startsWith('auth-find:https:') && event.state === 'done'))
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('resolveGitNetworkAuth returns the header args and progress steps for an accepted credential', async () => {
  clearGitAuthCache()
  const dir = await mkdtemp(join(tmpdir(), 'dsh-git-auth-resolve-'))
  try {
    await withStoreCredential(dir, ['https://tester:s3cr3t@resolve.example.test'], async () => {
      const events = []
      const probed = []
      const result = await resolveGitNetworkAuth({
        urls: ['http://resolve.example.test/team/app.git'],
        onProgress: event => events.push(event),
        probe: async (url, cred) => {
          probed.push({ url, source: cred.source, username: cred.username })
          return { ok: true, authError: false, reason: '' }
        },
      })
      assert.equal(probed.length, 1)
      assert.equal(probed[0].source, 'git-credential')
      assert.equal(result.used.length, 1)
      assert.equal(result.used[0].protocol, 'https')
      const expected = 'http.http://resolve.example.test/.extraHeader=Authorization: Basic '
        + Buffer.from('tester:s3cr3t', 'utf8').toString('base64')
      assert.ok(result.args.includes(expected), 'header must be scoped to the remote origin, using the found https credential')
      assert.equal(result.hint, '')
      assert.ok(events.some(event => event.state === 'done' && /使用本机凭据/.test(event.label)))
      assert.ok(events.some(event => event.state === 'done' && /本机凭据可用/.test(event.label)))
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('resolveGitNetworkAuth explains rejected credentials and never includes passwords', async () => {
  clearGitAuthCache()
  const dir = await mkdtemp(join(tmpdir(), 'dsh-git-auth-reject-'))
  try {
    await withStoreCredential(dir, ['https://tester:s3cr3t@reject.example.test'], async () => {
      const events = []
      const result = await resolveGitNetworkAuth({
        urls: ['http://reject.example.test/team/app.git'],
        onProgress: event => events.push(event),
        probe: async () => ({ ok: false, authError: true, reason: 'HTTP Basic: Access denied' }),
      })
      assert.equal(result.args.length, 0)
      assert.equal(result.rejected.length, 1)
      assert.match(result.hint, /被远端拒绝/)
      assert.ok(events.some(event => event.state === 'failed'))
      assert.ok(!JSON.stringify(events).includes('s3cr3t'), 'progress events must not leak passwords')
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('resolveGitNetworkAuth reports a missing credential without probing', async () => {
  clearGitAuthCache()
  const dir = await mkdtemp(join(tmpdir(), 'dsh-git-auth-missing-'))
  try {
    await withStoreCredential(dir, [], async () => {
      const events = []
      let probed = 0
      const result = await resolveGitNetworkAuth({
        urls: ['http://nowhere.example.test/team/app.git'],
        onProgress: event => events.push(event),
        probe: async () => { probed += 1; return { ok: true } },
      })
      assert.equal(probed, 0)
      assert.equal(result.args.length, 0)
      assert.deepEqual(result.missing, ['nowhere.example.test'])
      assert.match(result.hint, /没有找到 nowhere\.example\.test/)
      assert.ok(events.some(event => event.state === 'warn'))
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('buildAuthHeaderArgs scopes the header to the credential origin', () => {
  const args = buildAuthHeaderArgs('https://git.example.test', 'me', 'pw')
  assert.equal(args[0], '-c')
  assert.equal(args[1], 'http.https://git.example.test/.extraHeader=Authorization: Basic ' + Buffer.from('me:pw').toString('base64'))
})

// ---------------------------------------------------------------------------
// End-to-end against a local Basic-auth smart-HTTP git remote
// ---------------------------------------------------------------------------

function pktLine(text) {
  const body = Buffer.from(text, 'utf8')
  return Buffer.concat([Buffer.from((body.length + 4).toString(16).padStart(4, '0')), body])
}

/** Minimal smart-HTTP server that only advertises refs (enough for ls-remote). */
async function startBasicGitServer(bareDir, credential) {
  const { createServer } = await import('node:http')
  const { spawnSync } = await import('node:child_process')
  const expected = 'Basic ' + Buffer.from(credential, 'utf8').toString('base64')
  let authorized = 0
  const server = createServer((req, res) => {
    if (req.headers.authorization !== expected) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="git"', 'Content-Type': 'text/plain' })
      res.end('Authentication required')
      return
    }
    authorized += 1
    const url = new URL(req.url, 'http://localhost')
    if (req.method === 'GET' && url.pathname.endsWith('/info/refs') && url.searchParams.get('service') === 'git-upload-pack') {
      const out = spawnSync('git', ['upload-pack', '--stateless-rpc', '--advertise-refs', bareDir], { maxBuffer: 1024 * 1024 })
      if (out.status !== 0) {
        res.writeHead(500)
        res.end(String(out.stderr || 'upload-pack failed'))
        return
      }
      const body = Buffer.concat([pktLine('# service=git-upload-pack\n'), Buffer.from('0000'), out.stdout])
      res.writeHead(200, {
        'Content-Type': 'application/x-git-upload-pack-advertisement',
        'Cache-Control': 'no-cache',
      })
      res.end(body)
      return
    }
    res.writeHead(404)
    res.end('not found')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { server, port: server.address().port, hits: () => authorized }
}

test('resolves a same-host https credential for an http remote and the header actually authenticates git', async () => {
  clearGitAuthCache()
  const { spawnSync } = await import('node:child_process')
  const git = (cwd, ...args) => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
    if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`)
    return result.stdout.trim()
  }
  const dir = await mkdtemp(join(tmpdir(), 'dsh-git-auth-e2e-'))
  let server
  try {
    const bare = join(dir, 'remote.git')
    git(dir, 'init', '--bare', bare)
    git(bare, 'symbolic-ref', 'HEAD', 'refs/heads/main')
    const seed = join(dir, 'seed')
    git(dir, 'init', '-b', 'main', seed)
    git(seed, 'config', 'user.name', 'T')
    git(seed, 'config', 'user.email', 't@example.invalid')
    await writeFile(join(seed, 'a.txt'), 'hi\n', 'utf8')
    git(seed, 'add', '.')
    git(seed, 'commit', '-m', 'first')
    git(seed, 'push', bare, 'main')

    const started = await startBasicGitServer(bare, 'tester:secret')
    server = started.server
    const remote = `http://127.0.0.1:${started.port}/remote.git`

    // Isolated git config: store helper with an https credential for this host,
    // no system helper, and no proxy env that would reroute loopback requests.
    const savedProxy = {}
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
      savedProxy[key] = process.env[key]
      delete process.env[key]
    }
    try {
      await withStoreCredential(dir, [`https://tester:secret@127.0.0.1:${started.port}`], async () => {
        const resolved = await resolveGitNetworkAuth({ urls: [remote] })
        assert.equal(resolved.used.length, 1, `expected one accepted credential, rejected=${JSON.stringify(resolved.rejected)}`)
        assert.equal(resolved.used[0].protocol, 'https')
        assert.equal(resolved.used[0].source, 'git-credential')
        assert.ok(resolved.args.length >= 2)
        assert.equal(resolved.hint, '')

        const { run } = await import('../lib/util.js')
        const listed = await run('git', [...resolved.args, 'ls-remote', '--heads', remote], { timeout: 20_000 })
        assert.equal(listed.ok, true, listed.stderr)
        assert.match(listed.stdout, /refs\/heads\/main/)
        assert.ok(started.hits() >= 1, 'server must have seen an authorized request')
      })

      // A stored password the server rejects must not be returned as usable.
      clearGitAuthCache()
      await withStoreCredential(dir, [`https://tester:wrong@127.0.0.1:${started.port}`], async () => {
        const rejected = await resolveGitNetworkAuth({ urls: [remote] })
        assert.equal(rejected.used.length, 0)
        assert.equal(rejected.rejected.length, 1)
        assert.match(rejected.hint, /被远端拒绝/)
      })
    } finally {
      for (const [key, value] of Object.entries(savedProxy)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  } finally {
    server?.close()
    await rm(dir, { recursive: true, force: true })
  }
})
