import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  createPageSimServer,
  defaultPageSimConfig,
  listMockPages,
  normalizePageSimConfig,
  parsePageSimMock,
  readPageSimConfig,
  savePageSimConfig,
} from '../lib/page-sim.js'

async function makePages(root) {
  const pages = join(root, 'pages')
  await mkdir(join(pages, 'sub'), { recursive: true })
  await writeFile(join(pages, 'list.html'), '<html><head><title>评价列表</title></head><body>list</body></html>', 'utf8')
  await writeFile(join(pages, 'sub', 'detail.html'), '<html><head><title>回复 &amp; 详情</title></head><body>detail</body></html>', 'utf8')
  await writeFile(join(pages, 'notes.txt'), 'not a page', 'utf8')
  return pages
}

function mockRules() {
  return {
    datasets: {
      rows: [
        { rowguid: 'R1', name: 'one', replycontent: '', replystatus: '待回复', replyusername: '', replytimestr: '' },
        { rowguid: 'R2', name: 'two', replycontent: '', replystatus: '待回复', replyusername: '', replytimestr: '' },
      ],
      details: {
        R1: { rowguid: 'R1', name: 'one', replycontent: '' },
        R2: { rowguid: 'R2', name: 'two', replycontent: '' },
      },
    },
    actions: {
      demoListAction: { list: 'rows' },
      demoDetailAction: {
        detail: { dataset: 'details', param: 'RowGuid', fallback: 'R2' },
        commands: {
          saveReply: {
            args: ['rowguid', 'content'],
            require: { content: '回复内容不能为空' },
            targets: [
              {
                dataset: 'rows',
                key: 'rowguid',
                arg: 'rowguid',
                set: {
                  replycontent: '$content',
                  replystatus: '已回复',
                  replytimestr: '$now',
                  replyusername: '测试用户',
                },
              },
              {
                dataset: 'details',
                key: 'rowguid',
                arg: 'rowguid',
                set: { replycontent: '$content', replytime: '$now' },
              },
            ],
          },
        },
      },
    },
  }
}

async function postAction(origin, path, body = '') {
  const response = await fetch(`${origin}/qytpframe_cs/rest/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  })
  assert.equal(response.status, 200)
  return response.json()
}

test('saves, validates and reads the page simulator config', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-pagesim-config-'))
  const file = join(root, 'page-sim.json')
  try {
    const empty = await readPageSimConfig(file)
    assert.equal(empty.port, 9099)
    assert.equal(empty.basePath, '/qytpframe_cs/qdcqjysdscpt/appraise')
    assert.deepEqual(empty.mock, { datasets: {}, actions: {} })
    assert.equal(defaultPageSimConfig().gridId, 'datagrid')

    const saved = await savePageSimConfig({
      name: '评价回复',
      port: 9199,
      basePath: 'qytpframe_cs/demo/app/',
      pagesDir: 'D:/tmp/pages',
      upstream: 'http://127.0.0.1:8080/',
      mock: JSON.stringify(mockRules()),
    }, file)
    assert.equal(saved.basePath, '/qytpframe_cs/demo/app')
    assert.equal(saved.port, 9199)
    assert.equal(saved.upstream, 'http://127.0.0.1:8080')
    assert.equal(saved.mock.actions.demoListAction.list.dataset, 'rows')
    assert.equal(saved.mock.actions.demoDetailAction.detail.param, 'RowGuid')
    const reread = await readPageSimConfig(file)
    assert.deepEqual(reread, saved)

    assert.throws(
      () => parsePageSimMock('{ not json'),
      error => error.code === 'PAGESIM_MOCK_INVALID',
    )
    assert.throws(
      () => parsePageSimMock({ actions: { broken: { list: 'missing' } } }),
      error => error.code === 'PAGESIM_MOCK_INVALID' && /missing/.test(error.message),
    )
    assert.throws(
      () => parsePageSimMock({
        datasets: { rows: [] },
        actions: { broken: { commands: { act: { targets: [{ dataset: 'nope' }] } } } },
      }),
      error => error.code === 'PAGESIM_MOCK_INVALID',
    )
    assert.throws(
      () => normalizePageSimConfig({ port: 'abc' }),
      error => error.code === 'PAGESIM_CONFIG_INVALID',
    )
    assert.throws(
      () => normalizePageSimConfig({ upstream: 'ftp://example.com' }),
      error => error.code === 'PAGESIM_CONFIG_INVALID',
    )
    assert.equal(normalizePageSimConfig({ port: 0 }).port, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('lists html pages in the pages directory with titles', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-pagesim-pages-'))
  try {
    const pagesDir = await makePages(root)
    const listing = await listMockPages(pagesDir)
    assert.equal(listing.dir, pagesDir)
    assert.deepEqual(listing.pages.map(page => page.file), ['list.html', 'sub/detail.html'])
    assert.equal(listing.pages[0].title, '评价列表')
    assert.equal(listing.pages[1].title, '回复 & 详情')
    await assert.rejects(
      listMockPages(join(root, 'missing')),
      error => error.code === 'PAGESIM_PAGES_DIR_INVALID',
    )
    await assert.rejects(
      listMockPages(''),
      error => error.code === 'PAGESIM_PAGES_DIR_MISSING',
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('serves local pages, mocks list/detail/commands and resets state on restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-pagesim-run-'))
  try {
    const pagesDir = await makePages(root)
    const runtime = createPageSimServer({
      port: 0,
      basePath: '/qytpframe_cs/demo/app',
      pagesDir,
      cacheDir: join(root, 'cache'),
      mock: mockRules(),
    }, { logFile: join(root, 'requests.log') })
    try {
      const started = await runtime.start()
      assert.equal(started.running, true)
      const origin = started.origin
      assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/)
      assert.deepEqual(started.pages.map(page => page.file), ['list.html', 'sub/detail.html'])

      // Local page + nested page with query ignored.
      const pageRes = await fetch(`${origin}/qytpframe_cs/demo/app/list.html`)
      assert.equal(pageRes.status, 200)
      assert.match(pageRes.headers.get('content-type'), /text\/html/)
      assert.match(await pageRes.text(), /评价列表/)
      const nestedRes = await fetch(`${origin}/qytpframe_cs/demo/app/sub/detail.html?RowGuid=R1`)
      assert.equal(nestedRes.status, 200)
      assert.match(await nestedRes.text(), /detail/)

      // Missing local page is a local 404; traversal is rejected.
      assert.equal((await fetch(`${origin}/qytpframe_cs/demo/app/missing.html`)).status, 404)
      const traversal = await fetch(`${origin}/qytpframe_cs/demo/app/..%2F..%2Fsecret.html`)
      assert.equal(traversal.status, 403)

      // List action: page_load fills the datagrid, getDataGridModel pages rows.
      const loaded = await postAction(origin, 'demoListAction/page_load')
      assert.equal(loaded.status.code, 1)
      assert.equal(loaded.controls.length, 1)
      assert.equal(loaded.controls[0].id, 'datagrid')
      assert.equal(loaded.controls[0].type, 'datagrid')
      assert.equal(loaded.controls[0].total, 2)
      assert.deepEqual(loaded.controls[0].data.map(row => row.rowguid), ['R1', 'R2'])

      const paged = await postAction(origin, 'demoListAction/getDataGridModel', 'pageIndex=1&pageSize=1')
      assert.equal(paged.total, 2)
      assert.deepEqual(paged.data.map(row => row.rowguid), ['R2'])
      const allRows = await postAction(origin, 'demoListAction/getDataGridModel')
      assert.equal(allRows.data.length, 2)

      // Detail page_load reads RowGuid from query string, body params or fallback.
      const detailQuery = await postAction(origin, 'demoDetailAction/page_load?RowGuid=R1')
      assert.equal(detailQuery.custom.rowguid, 'R1')
      const detailBody = await postAction(
        origin,
        'demoDetailAction/page_load',
        `params=${encodeURIComponent('RowGuid=R1')}`,
      )
      assert.equal(detailBody.custom.rowguid, 'R1')
      const detailFallback = await postAction(origin, 'demoDetailAction/page_load')
      assert.equal(detailFallback.custom.rowguid, 'R2')

      // Command validation: empty content is rejected, nothing updated.
      const cmdParams = value => `cmdParams=${encodeURIComponent(JSON.stringify(['R1', value]))}`
      const rejected = await postAction(origin, 'demoDetailAction/saveReply', cmdParams(''))
      assert.equal(rejected.custom, '回复内容不能为空')
      assert.equal((await postAction(origin, 'demoListAction/getDataGridModel')).data[0].replycontent, '')

      // Valid command updates both datasets with $arg and $now placeholders.
      const saved = await postAction(origin, 'demoDetailAction/saveReply', cmdParams('感谢支持'))
      assert.equal(saved.custom, '')
      const afterCommand = await postAction(origin, 'demoListAction/getDataGridModel')
      const first = afterCommand.data.find(row => row.rowguid === 'R1')
      assert.equal(first.replycontent, '感谢支持')
      assert.equal(first.replystatus, '已回复')
      assert.equal(first.replyusername, '测试用户')
      assert.match(first.replytimestr, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
      const updatedDetail = await postAction(origin, 'demoDetailAction/page_load?RowGuid=R1')
      assert.equal(updatedDetail.custom.replycontent, '感谢支持')
      assert.match(updatedDetail.custom.replytime, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)

      // Unknown action returns an empty successful wrapper instead of a 404.
      const unknown = await postAction(origin, 'noSuchAction/page_load')
      assert.equal(unknown.status.code, 1)
      assert.deepEqual(unknown.custom, {})

      const logs = runtime.status().logs.join('\n')
      assert.match(logs, /ACTION \/qytpframe_cs\/rest\/demoListAction\/page_load/)
      assert.match(logs, /SAVED demoDetailAction\.saveReply/)
      assert.match(logs, /PAGE 200 \/qytpframe_cs\/demo\/app\/list\.html/)
      assert.ok(existsSync(join(root, 'requests.log')))

      // Restart resets in-memory datasets to the configured seed.
      await runtime.stop()
      assert.equal(runtime.status().running, false)
      assert.equal((await fetch(`${origin}/qytpframe_cs/demo/app/list.html`).catch(() => null))?.ok ?? false, false)
      const restarted = await runtime.start()
      const reset = await postAction(restarted.origin, 'demoListAction/getDataGridModel')
      assert.equal(reset.data[0].replycontent, '')
      assert.equal(reset.data[0].replystatus, '待回复')
    } finally {
      await runtime.stop()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('proxies upstream static assets with a disk cache and reports failures clearly', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-pagesim-proxy-'))
  const hits = new Map()
  const upstream = createServer((request, response) => {
    const count = (hits.get(request.url) || 0) + 1
    hits.set(request.url, count)
    if (request.url === '/qytpframe_cs/frame/fui/css/app.css') {
      response.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' })
      response.end('body{color:red}')
      return
    }
    if (request.url === '/qytpframe_cs/frame/boom.js') {
      request.socket.destroy()
      return
    }
    response.writeHead(404, { 'Content-Type': 'text/plain' })
    response.end('missing')
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`
  try {
    const pagesDir = await makePages(root)
    const cacheDir = join(root, 'cache')
    const runtime = createPageSimServer({
      port: 0,
      basePath: '/qytpframe_cs/demo/app',
      pagesDir,
      upstream: upstreamUrl,
      cacheDir,
    }, { logFile: join(root, 'requests.log') })
    try {
      const { origin } = await runtime.start()
      const first = await fetch(`${origin}/qytpframe_cs/frame/fui/css/app.css`)
      assert.equal(first.status, 200)
      assert.match(first.headers.get('content-type'), /text\/css/)
      assert.equal(await first.text(), 'body{color:red}')
      const second = await fetch(`${origin}/qytpframe_cs/frame/fui/css/app.css`)
      assert.equal(await second.text(), 'body{color:red}')
      assert.equal(hits.get('/qytpframe_cs/frame/fui/css/app.css'), 1, 'second hit comes from cache')
      const metaFiles = await readdir(cacheDir)
      assert.equal(metaFiles.filter(name => name.endsWith('.meta')).length, 1)
      assert.equal(metaFiles.filter(name => !name.endsWith('.meta')).length, 1)
      assert.equal(runtime.status().cacheHits, 1)

      // Upstream 404 is passed through; upstream failure becomes 502.
      const missing = await fetch(`${origin}/qytpframe_cs/frame/missing.js`)
      assert.equal(missing.status, 404)
      const boom = await fetch(`${origin}/qytpframe_cs/frame/boom.js`)
      assert.equal(boom.status, 502)

      // Non-prefixed paths are not proxied.
      const other = await fetch(`${origin}/other/asset.js`)
      assert.equal(other.status, 404)

      const logs = runtime.status().logs.join('\n')
      assert.match(logs, /PROXY 200 \/qytpframe_cs\/frame\/fui\/css\/app\.css/)
      assert.match(logs, /CACHE GET \/qytpframe_cs\/frame\/fui\/css\/app\.css/)
      assert.match(logs, /PROXY ERR \/qytpframe_cs\/frame\/boom\.js/)
    } finally {
      await runtime.stop()
    }

    // Without an upstream address, proxied paths answer 502 with a clear message.
    const noUpstream = createPageSimServer({
      port: 0,
      basePath: '/qytpframe_cs/demo/app',
      pagesDir,
      cacheDir,
    }, { logFile: join(root, 'requests.log') })
    try {
      const { origin } = await noUpstream.start()
      const res = await fetch(`${origin}/qytpframe_cs/frame/fui/js/boot.js`)
      assert.equal(res.status, 502)
      assert.match(await res.text(), /未配置上游地址/)
    } finally {
      await noUpstream.stop()
    }
  } finally {
    upstream.close()
    await rm(root, { recursive: true, force: true })
  }
})
