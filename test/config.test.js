import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createConfigStore, DEFAULT_CONFIG } from '../lib/config.js'

test('stores global defaults and per-workspace Maven overrides', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-config-'))
  try {
    const store = createConfigStore({ filePath: join(root, 'config.json') })
    await store.save({
      global: {
        mavenCommand: 'custom-mvn',
        remoteRepository: 'https://nexus.example.com/repository/maven-public/',
      },
      workspaces: {
        'D:\\project-a': {
          localRepository: 'D:\\m2-project-a',
          skipTests: true,
          timeoutSeconds: 600,
        },
      },
    })
    const view = await store.view('D:\\project-a')
    assert.equal(view.global.mavenCommand, 'custom-mvn')
    assert.equal(view.workspace.localRepository, 'D:\\m2-project-a')
    assert.equal(view.effective.mavenCommand, 'custom-mvn')
    assert.equal(view.effective.remoteRepository, 'https://nexus.example.com/repository/maven-public/')
    assert.equal(view.effective.localRepository, 'D:\\m2-project-a')
    assert.equal(view.effective.skipTests, true)
    assert.equal(view.effective.timeoutSeconds, 600)
    assert.equal(view.defaults.remoteRepository, DEFAULT_CONFIG.remoteRepository)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
