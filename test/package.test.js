import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { findArtifacts, locateRar, packageArtifacts } from '../lib/package.js'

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

test('writes the archive next to the requested directory and keeps module layout', async t => {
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
    assert.deepEqual(result.files.map(file => file.path), [
      'mall-api/target/api.jar',
      'mall-web/target/shop.war',
    ])
    assert.ok(await readFile(result.archive).then(buffer => buffer.length > 100))
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(output, { recursive: true, force: true })
  }
})
