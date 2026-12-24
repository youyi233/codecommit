import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { readZipEntry, readZipIndex } from '../lib/jar-source.js'
import { packThirdPartyJars, resolveThirdPartyPackDirectory, scanThirdPartyJars, searchLocalRepositoryArtifacts, searchRemoteThirdPartyDependencies } from '../lib/third-party-jars.js'

const PARENT = `<project>
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.acme</groupId>
  <artifactId>acme-parent</artifactId>
  <version>2.0.0</version>
  <packaging>pom</packaging>
  <modules><module>module-a</module><module>module-b</module></modules>
  <properties>
    <commons.version>1.5.0</commons.version>
    <utils.version>3.1.0</utils.version>
  </properties>
  <dependencyManagement>
    <dependencies>
      <dependency>
        <groupId>org.example</groupId>
        <artifactId>commons</artifactId>
        <version>\${commons.version}</version>
      </dependency>
      <dependency>
        <groupId>org.example</groupId>
        <artifactId>managed-only</artifactId>
        <version>9.9.9</version>
      </dependency>
    </dependencies>
  </dependencyManagement>
</project>`

const MODULE_A = `<project>
  <modelVersion>4.0.0</modelVersion>
  <parent>
    <groupId>com.acme</groupId>
    <artifactId>acme-parent</artifactId>
    <version>2.0.0</version>
  </parent>
  <artifactId>module-a</artifactId>
  <dependencies>
    <dependency>
      <groupId>org.example</groupId>
      <artifactId>commons</artifactId>
    </dependency>
    <dependency>
      <groupId>org.example</groupId>
      <artifactId>utils</artifactId>
      <version>\${utils.version}</version>
    </dependency>
    <dependency>
      <groupId>org.example</groupId>
      <artifactId>missing</artifactId>
      <version>1.0.0</version>
    </dependency>
    <dependency>
      <groupId>com.acme</groupId>
      <artifactId>module-b</artifactId>
      <version>1.0.0</version>
    </dependency>
    <dependency>
      <groupId>junit</groupId>
      <artifactId>junit</artifactId>
      <version>4.13.2</version>
      <scope>test</scope>
    </dependency>
  </dependencies>
</project>`

const MODULE_B = `<project>
  <modelVersion>4.0.0</modelVersion>
  <parent>
    <groupId>com.acme</groupId>
    <artifactId>acme-parent</artifactId>
    <version>2.0.0</version>
  </parent>
  <artifactId>module-b</artifactId>
  <dependencies>
    <dependency>
      <groupId>org.example</groupId>
      <artifactId>utils</artifactId>
      <version>3.1.0</version>
    </dependency>
  </dependencies>
</project>`

const REPO_TWO = `<project>
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.acme</groupId>
  <artifactId>repo-two</artifactId>
  <version>1.0.0</version>
  <dependencies>
    <dependency>
      <groupId>org.example</groupId>
      <artifactId>commons</artifactId>
      <version>1.4.0</version>
    </dependency>
  </dependencies>
</project>`

async function putJar(root, groupId, artifactId, version, content) {
  const dir = join(root, ...groupId.split('.'), artifactId, version)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, `${artifactId}-${version}.jar`), content, 'utf8')
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-thirdparty-'))
  const workspace = join(root, 'workspace')
  const m2 = join(root, 'm2')
  await mkdir(join(workspace, 'module-a'), { recursive: true })
  await mkdir(join(workspace, 'module-b'), { recursive: true })
  await mkdir(join(workspace, 'repo-two'), { recursive: true })
  await writeFile(join(workspace, 'pom.xml'), PARENT, 'utf8')
  await writeFile(join(workspace, 'module-a', 'pom.xml'), MODULE_A, 'utf8')
  await writeFile(join(workspace, 'module-b', 'pom.xml'), MODULE_B, 'utf8')
  await writeFile(join(workspace, 'repo-two', 'pom.xml'), REPO_TWO, 'utf8')
  await putJar(m2, 'org.example', 'commons', '1.5.0', 'commons-150')
  await putJar(m2, 'org.example', 'commons', '1.4.0', 'commons-140')
  await putJar(m2, 'org.example', 'commons', '1.6.0', 'commons-160')
  await putJar(m2, 'org.example', 'utils', '3.1.0', 'utils-310')
  await putJar(m2, 'com.acme', 'module-b', '1.0.0', 'internal')
  const repos = [
    { path: join(workspace, 'module-a'), name: 'module-a' },
    { path: join(workspace, 'module-b'), name: 'module-b' },
    { path: join(workspace, 'repo-two'), name: 'repo-two' },
  ]
  return { root, workspace, m2, repos }
}

test('scans POM dependencies, resolves managed/property versions and local repo versions', async () => {
  const { root, workspace, m2, repos } = await fixture()
  try {
    const result = await scanThirdPartyJars({ workspace, repos, roots: [m2], requirements: [] })
    assert.equal(result.pomCount, 4)
    assert.equal(result.dependencyCount, 3)
    const byId = new Map(result.dependencies.map(item => [item.id, item]))
    assert.equal(byId.has('com.acme:module-b'), false, 'workspace modules are not third-party jars')
    assert.equal(byId.has('junit:junit'), false, 'test dependencies are skipped')
    assert.equal(byId.has('org.example:managed-only'), false, 'dependencyManagement alone is not a dependency')

    const commons = byId.get('org.example:commons')
    assert.deepEqual(commons.declaredVersions.sort(), ['1.4.0', '1.5.0'])
    assert.deepEqual(commons.repos, ['module-a', 'repo-two'])
    const versions = commons.versions.map(item => item.version)
    assert.deepEqual(versions, ['1.6.0', '1.5.0', '1.4.0'])
    assert.equal(commons.versions.find(item => item.version === '1.6.0').declared, false)
    assert.equal(commons.versions.find(item => item.version === '1.6.0').installed, true)
    assert.equal(commons.defaultVersion, '1.5.0')
    assert.equal(commons.hasLocal, true)

    const utils = byId.get('org.example:utils')
    assert.equal(utils.defaultVersion, '3.1.0')
    assert.equal(utils.repos.length, 2)
    assert.equal(utils.hasLocal, true)

    const missing = byId.get('org.example:missing')
    assert.equal(missing.versions[0].installed, false)
    assert.equal(missing.hasLocal, false)
    assert.equal(result.installedCount, 2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('defaults the pack output directory to Desktop/更新包 instead of Desktop', () => {
  const updateDir = join(homedir(), 'Desktop', '更新包')
  assert.equal(resolveThirdPartyPackDirectory(), updateDir)
  assert.equal(resolveThirdPartyPackDirectory('   '), updateDir)
  assert.equal(resolveThirdPartyPackDirectory(''), updateDir)
  assert.equal(resolveThirdPartyPackDirectory('更新包'), join(homedir(), '更新包'))
  const absolute = join(homedir(), 'other')
  assert.equal(resolveThirdPartyPackDirectory(absolute), absolute)
})

test('packs chosen jar versions into a desktop zip and reports missing ones', async () => {
  const { root, m2 } = await fixture()
  try {
    const desktop = join(root, 'desktop')
    const result = await packThirdPartyJars({
      items: [
        { groupId: 'org.example', artifactId: 'commons', version: '1.5.0' },
        'org.example:utils:3.1.0',
        { groupId: 'org.example', artifactId: 'missing', version: '1.0.0' },
      ],
      roots: [m2],
      directory: desktop,
    })
    assert.equal(result.count, 2)
    assert.equal(result.missingCount, 1)
    assert.match(result.fileName, /^三方jar包_\d{8}-\d{4}\.zip$/)
    assert.equal(result.directory, desktop)
    const entries = await readZipIndex(result.path, ['.jar'])
    assert.deepEqual([...entries.keys()].sort(), ['commons-1.5.0.jar', 'utils-3.1.0.jar'])
    const data = await readZipEntry(result.path, entries.get('utils-3.1.0.jar'))
    assert.equal(data.toString('utf8'), 'utils-310')

    const second = await packThirdPartyJars({
      items: [{ groupId: 'org.example', artifactId: 'commons', version: '1.4.0' }],
      roots: [m2],
      directory: desktop,
    })
    assert.notEqual(second.fileName, result.fileName)
    assert.match(second.fileName, /-2\.zip$/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('rejects invalid coordinates and packages with no local jars', async () => {
  const { root, m2 } = await fixture()
  try {
    await assert.rejects(
      packThirdPartyJars({
        items: [{ groupId: 'org.example', artifactId: '../escape', version: '1.0.0' }],
        roots: [m2],
        directory: join(root, 'desktop'),
      }),
      error => error.code === 'THIRDPARTY_COORD_INVALID',
    )
    await assert.rejects(
      packThirdPartyJars({
        items: [{ groupId: 'org.example', artifactId: 'missing', version: '1.0.0' }],
        roots: [m2],
        directory: join(root, 'desktop'),
      }),
      error => error.code === 'THIRDPARTY_JAR_NONE',
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('local repository fallback search finds cached jars missing from every pom', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-thirdparty-local-'))
  try {
    const m2 = join(root, 'm2')
    await putJar(m2, 'com.epoint.frame', 'epoint-designengine-action', '1.1.1-beta1', 'a')
    await putJar(m2, 'com.epoint.frame', 'epoint-designengine-action', '10.1.1-jakarta-beta', 'b')
    await putJar(m2, 'com.epoint.frame', 'epoint-designengine-service', '1.1.1-beta1', 'c')
    await putJar(m2, 'org.other', 'unrelated', '1.0.0', 'd')

    const found = await searchLocalRepositoryArtifacts({ query: 'epoint-designengine', roots: [m2] })
    assert.equal(found.total, 2)
    const action = found.matches.find(item => item.artifactId === 'epoint-designengine-action')
    assert.ok(action)
    assert.equal(action.groupId, 'com.epoint.frame')
    assert.equal(action.source, 'local-repository')
    assert.equal(action.versions.length, 2)
    assert.ok(action.versions.some(item => item.version === '1.1.1-beta1'))
    assert.ok(action.versions.some(item => item.version === '10.1.1-jakarta-beta'))
    assert.ok(action.versions.every(item => item.installed === true && item.builtAtText === ''))
    assert.ok(action.versions.some(item => item.version === action.defaultVersion))

    const byCoordinate = await searchLocalRepositoryArtifacts({
      query: 'com.epoint.frame:epoint-designengine-service',
      roots: [m2],
    })
    assert.deepEqual(byCoordinate.matches.map(item => item.artifactId), ['epoint-designengine-service'])

    const excluded = await searchLocalRepositoryArtifacts({
      query: 'epoint-designengine',
      roots: [m2],
      exclude: ['com.epoint.frame:epoint-designengine-service'],
    })
    assert.deepEqual(excluded.matches.map(item => item.artifactId), ['epoint-designengine-action'])

    const none = await searchLocalRepositoryArtifacts({ query: 'no-such-artifact', roots: [m2] })
    assert.equal(none.total, 0)
    const missingRoot = await searchLocalRepositoryArtifacts({ query: 'x', roots: [join(root, 'nope')] })
    assert.equal(missingRoot.total, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('remote search merges maven-metadata versions that the Nexus search page missed', async () => {
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/nexus/service/rest/v1/search') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        items: [{
          format: 'maven2',
          group: 'com.epoint.frame',
          name: 'epoint-designengine-action',
          version: '1.3.0',
          assets: [{ path: 'com/epoint/frame/epoint-designengine-action/1.3.0/epoint-designengine-action-1.3.0.jar' }],
        }],
      }))
      return
    }
    if (url.pathname === '/nexus/content/groups/public/com/epoint/frame/epoint-designengine-action/maven-metadata.xml') {
      res.writeHead(200, { 'Content-Type': 'application/xml' })
      res.end('<metadata><versioning><versions>'
        + '<version>1.1.0</version><version>1.1.1-beta1</version><version>1.3.0</version><version>2.0.0-SNAPSHOT</version>'
        + '</versions></versioning></metadata>')
      return
    }
    res.writeHead(404)
    res.end('not found')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const { port } = server.address()
    const repositories = [{ url: `http://127.0.0.1:${port}/nexus/content/groups/public/` }]
    const found = await searchRemoteThirdPartyDependencies({ query: 'epoint-designengine', repositories, roots: [] })
    assert.equal(found.total, 1)
    const versions = found.matches[0].versions.map(item => item.version)
    assert.deepEqual(versions, ['1.3.0', '1.1.1-beta1', '1.1.0'])
    assert.equal(found.matches[0].defaultVersion, '1.3.0')
    assert.equal(found.matches[0].versions.find(item => item.version === '1.1.1-beta1').installed, false)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})
