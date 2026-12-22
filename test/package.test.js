import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { findArtifacts, locateRar, openFilePath, packageArtifacts, revealPath } from '../lib/package.js'

async function makeModuleTree(root) {
  await mkdir(join(root, 'mall-web/target'), { recursive: true })
  await mkdir(join(root, 'mall-api/target'), { recursive: true })
  await mkdir(join(root, 'mall-web/src'), { recursive: true })
  await writeFile(join(root, 'mall-web/target/shop.war'), 'war-bytes')
  await writeFile(join(root, 'mall-web/target/shop-sources.jar'), 'sources')
  await writeFile(join(root, 'mall-web/target/shop.war.original'), 'backup')
  await writeFile(join(root, 'mall-api/target/api.jar'), 'jar-bytes')
  await writeFile(join(root, 'mall-api/target/api.pom'), 'pom')
  await writeFile(join(root, 'mall-web/src/App.java'), 'class App {}')
}

test('collects target artifacts and skips Maven sidecars', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-package-scan-'))
  try {
    await makeModuleTree(root)
    const files = await findArtifacts(root)
    assert.deepEqual(files.map(file => file.relative), [
      'mall-api/target/api.jar',
      'mall-web/target/shop.war',
    ])
    assert.ok(files.every(file => file.size > 0))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('packs the artifacts into one .rar update package', async t => {
  if (!locateRar()) {
    t.skip('没有安装 WinRAR，跳过真实打包')
    return
  }
  const root = await mkdtemp(join(tmpdir(), 'dsh-package-repo-'))
  const output = await mkdtemp(join(tmpdir(), 'dsh-package-out-'))
  try {
    await makeModuleTree(root)
    const result = await packageArtifacts({
      repos: [{ path: root, name: 'shop' }],
      directory: output,
      name: 'update',
    })
    assert.equal(result.archive, join(output, 'update.rar'))
    assert.equal(result.files.length, 2)
    assert.equal(result.files[0].repo, 'shop')
    const info = await stat(result.archive)
    assert.ok(info.size > 100)
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(output, { recursive: true, force: true })
  }
})

test('refuses to pack when no target produced an artifact', async t => {
  if (!locateRar()) {
    t.skip('没有安装 WinRAR，跳过真实打包')
    return
  }
  const root = await mkdtemp(join(tmpdir(), 'dsh-package-empty-'))
  const output = await mkdtemp(join(tmpdir(), 'dsh-package-empty-out-'))
  try {
    await mkdir(join(root, 'module/target'), { recursive: true })
    await writeFile(join(root, 'module/target/readme.txt'), 'nothing here')
    await assert.rejects(
      () => packageArtifacts({ repos: [{ path: root, name: 'empty' }], directory: output }),
      error => error.code === 'PACKAGE_EMPTY',
    )
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(output, { recursive: true, force: true })
  }
})

test('drops jars at the archive root and keeps the tree for war output', async t => {
  if (!locateRar()) {
    t.skip('没有安装 WinRAR，跳过真实打包')
    return
  }
  const root = await mkdtemp(join(tmpdir(), 'dsh-package-layout-'))
  const output = await mkdtemp(join(tmpdir(), 'dsh-package-layout-out-'))
  try {
    await makeModuleTree(root)
    const result = await packageArtifacts({ repos: [{ path: root, name: 'shop' }], directory: output, name: 'pkg-1' })
    assert.equal(result.name, 'pkg-1.rar')
    // The jar lands in the lib directory of the deployment, so its module/target
    // path is noise; the war is unpacked as a front-end tree, so it keeps one.
    assert.deepEqual(result.files.map(file => file.path), [
      'api.jar',
      'shop/mall-web/target/shop.war',
    ])
    assert.ok(await readFile(result.archive).then(buffer => buffer.length > 100))
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(output, { recursive: true, force: true })
  }
})

test('a jar whose name is already taken keeps its path instead of overwriting', async t => {
  if (!locateRar()) {
    t.skip('没有安装 WinRAR，跳过真实打包')
    return
  }
  const root = await mkdtemp(join(tmpdir(), 'dsh-package-collide-'))
  const output = await mkdtemp(join(tmpdir(), 'dsh-package-collide-out-'))
  try {
    // Two repos shipping a jar with the same name but different bytes: flattening
    // both would lose one without a word.
    for (const [repo, bytes] of [['first', 'aaa'], ['second', 'bbb']]) {
      await mkdir(join(root, repo, 'target'), { recursive: true })
      await writeFile(join(root, repo, 'target/common.jar'), bytes)
    }
    const result = await packageArtifacts({
      repos: [
        { path: join(root, 'first'), name: 'first' },
        { path: join(root, 'second'), name: 'second' },
      ],
      directory: output,
      name: 'collide',
    })
    assert.deepEqual(result.files.map(file => file.path), [
      'common.jar',
      'second/target/common.jar',
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(output, { recursive: true, force: true })
  }
})

test('revealing a missing path reports the reason instead of claiming success', async () => {
  // The old implementation returned `{ opened: true }` right after spawning,
  // so a refused explorer left the button looking dead with no message at all.
  const missing = join(tmpdir(), `dsh-codecommit-reveal-${Date.now()}`, 'nope.rar')
  const result = await revealPath(missing)
  assert.equal(result.opened, false)
  assert.equal(result.reason, '路径不存在')
})

test('opening a missing file reports the reason instead of claiming success', async () => {
  const missing = join(tmpdir(), `dsh-codecommit-open-${Date.now()}`, 'nope.html')
  const result = await openFilePath(missing)
  assert.equal(result.opened, false)
  assert.equal(result.reason, '文件不存在')
})
