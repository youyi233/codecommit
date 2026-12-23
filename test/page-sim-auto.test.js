import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  buildAutoPageConfig,
  createPageSimServer,
  deriveAssetsDir,
  deriveBasePathForDir,
  detectPageMeta,
  findFrameworkDir,
  findWorkspaceRoutes,
  parseRoutePrefixes,
  planPageLocation,
  readPageSimConfig,
  savePageSimConfig,
  searchPageSimPages,
} from '../lib/page-sim.js'

const listHtml = `<!doctype html>
<html><head><title>评价列表</title></head>
<body>
<div id="datagrid" class="mini-datagrid" action="getDataGridModel"></div>
<div class="mini-button" onclick="saveReply">提交回复</div>
<script>epoint.initPage('qdappraisereplylistaction');</script>
</body></html>`

const editHtml = `<!doctype html>
<html><head><title>回复评价</title></head>
<body><form><input name="content"></form>
<script>epoint.initPage('qdappraisereplyaction');</script>
</body></html>`

async function makeProject(root) {
  const appraise = join(root, 'module', 'META-INF', 'resources', 'qdcqjysdscpt', 'appraise')
  await mkdir(appraise, { recursive: true })
  await writeFile(join(appraise, 'gys_appraise_list.html'), listHtml, 'utf8')
  await writeFile(join(appraise, 'appraise_reply_edit.html'), editHtml, 'utf8')
  const other = join(root, 'another', 'META-INF', 'resources', 'demo', 'orders')
  await mkdir(other, { recursive: true })
  await writeFile(join(other, 'order_list.html'), '<html><head><title>订单管理</title></head><body><div id="grid" class="mini-datagrid"></div><script>epoint.initPage("orderListAction");</script></body></html>', 'utf8')
  return { appraise, other }
}

test('derives URL prefix, title, actions and grid id from a page path and HTML', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-pagesim-auto-meta-'))
  try {
    const { appraise } = await makeProject(root)
    assert.equal(
      deriveBasePathForDir(appraise),
      '/qytpframe_cs/qdcqjysdscpt/appraise',
    )
    const meta = detectPageMeta(listHtml)
    assert.equal(meta.title, '评价列表')
    assert.deepEqual(meta.actions, ['qdappraisereplylistaction'])
    assert.equal(meta.gridId, 'datagrid')
    assert.equal(meta.hasGrid, true)

    const editMeta = detectPageMeta(editHtml)
    assert.equal(editMeta.title, '回复评价')
    assert.deepEqual(editMeta.actions, ['qdappraisereplyaction'])
    assert.equal(editMeta.hasGrid, false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('searches workspace pages by keyword and carries auto-derived fields', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-pagesim-auto-search-'))
  try {
    const { appraise } = await makeProject(root)
    const all = await searchPageSimPages({ workspace: root, query: '' })
    assert.equal(all.total, 3)
    const files = all.pages.map(page => page.fileName).sort()
    assert.deepEqual(files, ['appraise_reply_edit.html', 'gys_appraise_list.html', 'order_list.html'])
    const list = all.pages.find(page => page.fileName === 'gys_appraise_list.html')
    assert.equal(list.basePath, '/qytpframe_cs/qdcqjysdscpt/appraise')
    assert.equal(list.pagesDir.replace(/\\/g, '/').endsWith('/qdcqjysdscpt/appraise'), true)
    assert.deepEqual(list.actions, ['qdappraisereplylistaction'])
    assert.equal(list.ready, true)

    const byTitle = await searchPageSimPages({ workspace: root, query: '评价列表' })
    assert.equal(byTitle.total, 1)
    assert.equal(byTitle.pages[0].fileName, 'gys_appraise_list.html')
    assert.equal(byTitle.pages[0].title, '评价列表')

    const byPath = await searchPageSimPages({ workspace: root, query: 'orders' })
    assert.equal(byPath.total, 1)
    assert.equal(byPath.pages[0].fileName, 'order_list.html')
    assert.equal(byPath.pages[0].basePath, '/qytpframe_cs/demo/orders')

    const scoped = await searchPageSimPages({ pagesDir: appraise, query: '' })
    assert.equal(scoped.total, 2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('skips backup folders and ranks deployable META-INF/resources pages first', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-pagesim-auto-backup-'))
  try {
    await makeProject(root)
    const backup = join(root, 'cherry_backup_20261021', 'resources-orderstat')
    await mkdir(backup, { recursive: true })
    await writeFile(join(backup, 'order_stat_cgr_account.html'), '<html><head><title>查看账号统计明细</title></head><body></body></html>', 'utf8')
    const loose = join(root, 'docs')
    await mkdir(loose, { recursive: true })
    await writeFile(join(loose, 'guide.html'), '<html><head><title>手册</title></head><body></body></html>', 'utf8')

    const all = await searchPageSimPages({ workspace: root, query: '' })
    assert.equal(all.pages.some(page => /cherry_backup/i.test(page.relativePath)), false)
    assert.equal(all.total, 4)
    const firstUnready = all.pages.findIndex(page => !page.ready)
    assert.ok(firstUnready > 0)
    assert.equal(all.pages.slice(firstUnready).every(page => !page.ready), true)
    assert.equal(all.pages[0].ready, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('searches beyond 1600 HTML files in a large workspace instead of truncating early', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-pagesim-auto-many-'))
  try {
    const names = Array.from({ length: 1700 }, (_, index) => `a${String(index).padStart(4, '0')}.html`)
    await Promise.all(names.map(name => writeFile(join(root, name), '<html><head><title>占位</title></head><body></body></html>', 'utf8')))
    const target = join(root, 'zz_orderreview_list.html')
    await writeFile(target, '<html><head><title>订单审核</title></head><body><div id="datagrid" class="mini-datagrid"></div><script>epoint.initPage("orderreviewListAction");</script></body></html>', 'utf8')
    const result = await searchPageSimPages({ workspace: root, query: 'orderreview_list' })
    assert.equal(result.total, 1)
    assert.equal(result.pages[0].fileName, 'zz_orderreview_list.html')
    assert.equal(result.pages[0].title, '订单审核')
    assert.equal(result.scanTruncated, false)
    assert.equal(result.scannedFiles, 1701)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('derives local framework / module asset dirs and serves styled assets without upstream', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-pagesim-auto-assets-'))
  try {
    const { other } = await makeProject(root)
    const resourcesRoot = join(root, 'another', 'META-INF', 'resources')
    await mkdir(join(resourcesRoot, 'demo', 'common'), { recursive: true })
    await writeFile(join(resourcesRoot, 'demo', 'common', 'a.css'), 'body{color:red}', 'utf8')
    const fw = join(root, 'Html', 'frame', 'fui', 'js')
    await mkdir(fw, { recursive: true })
    await writeFile(join(fw, 'cssboot.js'), 'var malltheme = "${THEME}";function SrcBoot(){}', 'utf8')
    await writeFile(join(fw, 'jsboot.js'), 'var svc = "${EPOINTMALLSERVICENAME}";SrcBoot.ok=1;', 'utf8')

    assert.equal(deriveAssetsDir(join(other, 'orders')).replace(/\\/g, '/'), resourcesRoot.replace(/\\/g, '/'))
    assert.equal((await findFrameworkDir({ workspace: root })).replace(/\\/g, '/'), join(root, 'Html').replace(/\\/g, '/'))

    const plan = await buildAutoPageConfig({
      absPath: join(other, 'order_list.html'),
      workspace: root,
      existing: {
        port: 9300,
        basePath: '/qytpframe_cs/qdcqjysdscpt/appraise',
        pagesDir: join(root, 'module', 'META-INF', 'resources', 'qdcqjysdscpt', 'appraise'),
        upstream: 'http://218.4.136.118:7088',
        mock: { datasets: {}, actions: {} },
      },
    })
    assert.equal(plan.config.assetsDir.replace(/\\/g, '/'), resourcesRoot.replace(/\\/g, '/'))
    assert.equal(plan.config.frameworkDir.replace(/\\/g, '/'), join(root, 'Html').replace(/\\/g, '/'))
    assert.equal(plan.config.upstream, '')

    const runtime = createPageSimServer({ ...plan.config, port: 0 })
    try {
      const status = await runtime.start()
      const origin = status.origin
      const page = await fetch(`${origin}/qytpframe_cs/demo/orders/order_list.html`)
      assert.equal(page.status, 200)
      assert.match(await page.text(), /orderListAction/)

      const boot = await fetch(`${origin}/qytpframe_cs/demo/rest/resource/jsboot`)
      assert.equal(boot.status, 200)
      const bootText = await boot.text()
      assert.match(bootText, /EpFrameSysParams/)
      assert.match(bootText, /SrcBoot\.ok=1/)
      assert.doesNotMatch(bootText, /\$\{EPOINTMALLSERVICENAME\}/)

      const theme = await fetch(`${origin}/qytpframe_cs/frame/fui/js/cssboot.js`)
      assert.equal(theme.status, 200)
      const themeText = await theme.text()
      assert.match(themeText, /malltheme = "blue"/)
      assert.equal((await fetch(`${origin}/qytpframe_cs/demo/frame/fui/js/cssboot.js`)).status, 200)
      assert.equal((await fetch(`${origin}/qytpframe_cs/demo/common/a.css`)).status, 200)
    } finally {
      await runtime.stop()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('HTML pages route to the last matching product layer while JS stays on the original layer', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-pagesim-auto-routes-'))
  try {
    const shResources = join(root, 'sh-mall', 'META-INF', 'resources')
    const shPageDir = join(shResources, 'sh', 'materialmanage')
    await mkdir(shPageDir, { recursive: true })
    await writeFile(join(shPageDir, 'materialcode_list.html'), '<html><head><title>物料编码库</title></head><body><script>epoint.initPage("shmaterialcodeListAction");</script></body></html>', 'utf8')
    await writeFile(join(shPageDir, 'order.html'), '<html><head><title>sh 同名页</title></head><body>sh</body></html>', 'utf8')
    await mkdir(join(shResources, 'sh', 'image'), { recursive: true })
    await writeFile(join(shResources, 'sh', 'image', 'a.png'), 'png-from-sh', 'utf8')
    await mkdir(join(shPageDir, 'js'), { recursive: true })
    await writeFile(join(shPageDir, 'js', 'reorder.js'), 'window.reorderJs = "sh";', 'utf8')

    const mallResources = join(root, 'mall-comp', 'META-INF', 'resources')
    const mallPageDir = join(mallResources, 'mall', 'materialmanage')
    await mkdir(mallPageDir, { recursive: true })
    await writeFile(join(mallPageDir, 'order.html'), '<html><head><title>mall 同名页</title></head><body>mall</body></html>', 'utf8')
    await mkdir(join(mallPageDir, 'js'), { recursive: true })
    await writeFile(join(mallPageDir, 'js', 'order.js'), 'window.orderJs = "mall";', 'utf8')

    // Same path in a middle product module must not be picked for JS assets.
    const ecmallResources = join(root, 'ztb-ecmall', 'META-INF', 'resources')
    const ecmallPageDir = join(ecmallResources, 'ecmall', 'materialmanage')
    await mkdir(join(ecmallPageDir, 'js'), { recursive: true })
    await writeFile(join(ecmallPageDir, 'js', 'order.js'), 'window.orderJs = "ecmall";', 'utf8')

    const frameRes = join(root, 'webapp', 'src', 'main', 'resources')
    await mkdir(frameRes, { recursive: true })
    const props = join(frameRes, 'epointframe.properties')
    await writeFile(props, 'projectPagePath=\nproductPagePath=ztb,mall,sh\n', 'utf8')

    // A stale module copy under a routed prefix must not shadow Html/frame/fui.
    const staleBoot = join(mallResources, 'mall', 'frame', 'fui', 'js')
    await mkdir(staleBoot, { recursive: true })
    await writeFile(join(staleBoot, 'cssboot.js'), 'window.SrcBoot = null;', 'utf8')
    const htmlFw = join(root, 'Html', 'frame', 'fui', 'js')
    await mkdir(htmlFw, { recursive: true })
    await writeFile(join(htmlFw, 'cssboot.js'), 'window.SrcBoot = { ok: 1 };', 'utf8')

    assert.deepEqual(parseRoutePrefixes('projectPagePath=proj\nproductPagePath=ztb,mall,sh').ordered, ['proj', 'ztb', 'mall', 'sh'])
    const routes = await findWorkspaceRoutes({ workspace: root })
    assert.deepEqual(routes.routePrefixes, ['ztb', 'mall', 'sh'])
    assert.equal(routes.resourcesDirs.length, 3)

    const plan = await buildAutoPageConfig({
      absPath: join(shPageDir, 'materialcode_list.html'),
      workspace: root,
      existing: { port: 9301, basePath: '/qytpframe_cs/sh/materialmanage', pagesDir: shPageDir, mock: { datasets: {}, actions: {} } },
    })
    assert.equal(plan.config.basePath, '/qytpframe_cs/materialmanage')
    assert.equal(plan.config.pagesDir.replace(/\\/g, '/'), shPageDir.replace(/\\/g, '/'))
    assert.deepEqual(plan.config.routePrefixes, ['ztb', 'mall', 'sh'])

    const runtime = createPageSimServer({ ...plan.config, port: 0, logFile: join(root, 'sim.log') })
    try {
      const status = await runtime.start()
      const origin = status.origin
      const page = await fetch(`${origin}/qytpframe_cs/materialmanage/materialcode_list.html`)
      assert.equal(page.status, 200)
      assert.match(await page.text(), /shmaterialcodeListAction/)

      // HTML route replacement ends at the last configured layer (sh).
      const ordered = await fetch(`${origin}/qytpframe_cs/materialmanage/order.html`)
      assert.equal(ordered.status, 200)
      assert.match(await ordered.text(), /sh 同名页/)

      // JS does not follow the route chain: the project layer's own scripts
      // load, and missing ones fall back to the original product layer (mall),
      // never to a middle module (ecmall).
      const ownJs = await fetch(`${origin}/qytpframe_cs/materialmanage/js/reorder.js`)
      assert.equal(ownJs.status, 200)
      assert.equal(await ownJs.text(), 'window.reorderJs = "sh";')
      const originalJs = await fetch(`${origin}/qytpframe_cs/materialmanage/js/order.js`)
      assert.equal(originalJs.status, 200)
      assert.equal(await originalJs.text(), 'window.orderJs = "mall";')

      // Resource under the stripped product prefix is found through routing.
      const image = await fetch(`${origin}/qytpframe_cs/image/a.png`)
      assert.equal(image.status, 200)
      assert.equal(await image.text(), 'png-from-sh')

      const boot = await fetch(`${origin}/qytpframe_cs/frame/fui/js/cssboot.js`)
      assert.equal(boot.status, 200)
      assert.match(await boot.text(), /SrcBoot = \{ ok: 1 \}/)
    } finally {
      await runtime.stop()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('builds auto config reusing existing mock for known pages and generating rules for new ones', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-pagesim-auto-build-'))
  try {
    const { appraise, other } = await makeProject(root)
    const existing = {
      port: 9300,
      basePath: '/qytpframe_cs/qdcqjysdscpt/appraise',
      pagesDir: appraise,
      upstream: 'http://127.0.0.1:7000',
      gridId: 'datagrid',
      mock: {
        datasets: { rows: [{ rowguid: 'R1' }] },
        actions: { qdappraisereplylistaction: { list: 'rows' } },
      },
    }
    const reuse = await buildAutoPageConfig({
      absPath: join(appraise, 'gys_appraise_list.html'),
      existing,
    })
    assert.equal(reuse.reusedMock, true)
    assert.equal(reuse.config.basePath, existing.basePath)
    assert.equal(reuse.config.pagesDir.replace(/\\/g, '/'), appraise.replace(/\\/g, '/'))
    assert.equal(reuse.config.upstream, existing.upstream)
    assert.equal(reuse.config.port, 9300)
    assert.deepEqual(reuse.config.mock.datasets.rows, [{ rowguid: 'R1' }])
    assert.equal(reuse.page.file, 'gys_appraise_list.html')
    assert.deepEqual(reuse.page.actions, ['qdappraisereplylistaction'])

    const fresh = await buildAutoPageConfig({
      absPath: join(other, 'order_list.html'),
      existing,
    })
    assert.equal(fresh.reusedMock, false)
    assert.equal(fresh.config.basePath, '/qytpframe_cs/demo/orders')
    assert.equal(fresh.config.gridId, 'grid')
    assert.deepEqual(fresh.config.mock.actions.orderListAction.list, { dataset: 'autoRows1' })
    assert.deepEqual(fresh.config.mock.datasets.autoRows1, [])
    assert.equal(fresh.page.file, 'order_list.html')
    assert.equal(fresh.page.actions[0], 'orderListAction')

    const edit = await buildAutoPageConfig({
      absPath: join(appraise, 'appraise_reply_edit.html'),
      existing,
    })
    assert.equal(edit.reusedMock, true)
    assert.equal(edit.page.actions[0], 'qdappraisereplyaction')

    const plan = planPageLocation(join(appraise, 'gys_appraise_list.html'), existing)
    assert.equal(plan.insideExisting, true)
    assert.equal(plan.basePath, existing.basePath)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('quick start finds a free port and serves the selected page with auto mock', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-pagesim-auto-quick-'))
  const blocker = createServer((req, res) => { res.statusCode = 200; res.end('busy') })
  await new Promise(resolve => blocker.listen(0, '127.0.0.1', resolve))
  const occupied = blocker.address().port
  const prev = process.env.DSH_CODECOMMIT_PAGE_SIM_CONFIG
  const configFile = join(root, 'page-sim.json')
  process.env.DSH_CODECOMMIT_PAGE_SIM_CONFIG = configFile
  try {
    const { appraise } = await makeProject(root)
    await savePageSimConfig({
      name: '旧配置',
      port: occupied,
      basePath: '/qytpframe_cs/qdcqjysdscpt/appraise',
      pagesDir: appraise,
      upstream: '',
      gridId: 'datagrid',
      mock: { datasets: {}, actions: {} },
    }, configFile)
    const { createCodeCommitService } = await import('../lib/service.js')
    const service = createCodeCommitService({ ctx: {}, options: {} })
    try {
      const started = await service.quickStartPageSim({ absPath: join(appraise, 'gys_appraise_list.html') })
      assert.equal(started.running, true)
      assert.notEqual(started.state.port, occupied)
      assert.equal(started.selected.file, 'gys_appraise_list.html')
      assert.equal(started.config.port, started.state.port)
      assert.equal(started.selected.actions[0], 'qdappraisereplylistaction')
      const pageResponse = await fetch(started.pageUrl)
      assert.equal(pageResponse.status, 200)
      const html = await pageResponse.text()
      assert.match(html, /评价列表/)

      const restUrl = `${started.state.origin}${started.config.basePath.replace(/\/$/, '')}/rest/qdappraisereplylistaction/getDataGridModel`
      const actionResponse = await fetch(restUrl, { method: 'POST', body: 'pageIndex=0&pageSize=20' })
      assert.equal(actionResponse.status, 200)
      assert.deepEqual(await actionResponse.json(), { total: 0, data: [] })

      const saved = await readPageSimConfig(configFile)
      assert.equal(saved.port, started.state.port)
    } finally {
      await service.stopPageSim()
    }
  } finally {
    if (prev === undefined) delete process.env.DSH_CODECOMMIT_PAGE_SIM_CONFIG
    else process.env.DSH_CODECOMMIT_PAGE_SIM_CONFIG = prev
    await new Promise(resolve => blocker.close(resolve))
    await rm(root, { recursive: true, force: true })
  }
})

test('serves root-relative framework requests and peeled module paths after prefix stripping', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-pagesim-auto-root-'))
  try {
    const resources = join(root, 'module', 'META-INF', 'resources')
    const pageDir = join(resources, 'ncmall')
    await mkdir(join(pageDir, 'pages', 'ecapitest'), { recursive: true })
    await writeFile(join(pageDir, 'ec_api_call_log_list.html'), '<html><head><title>接口日志</title></head><body><script src="../../../frame/fui/js/cssboot.js"></script></body></html>', 'utf8')
    const fw = join(root, 'Html')
    await mkdir(join(fw, 'frame', 'fui', 'js'), { recursive: true })
    await mkdir(join(fw, 'pages', 'js'), { recursive: true })
    await mkdir(join(fw, 'pages', 'css'), { recursive: true })
    await writeFile(join(fw, 'frame', 'fui', 'js', 'cssboot.js'), 'window.cssboot = 1;', 'utf8')
    await writeFile(join(fw, 'pages', 'js', 'common_util.js'), 'window.commonUtil = 1;', 'utf8')
    await writeFile(join(fw, 'pages', 'css', 'common_blue.css'), 'body{color:blue}', 'utf8')

    const runtime = createPageSimServer({
      name: 'root-relative',
      port: 0,
      basePath: '/qytpframe_cs/ncmall',
      pagesDir: pageDir,
      assetsDir: resources,
      frameworkDir: fw,
      routePrefixes: ['ztb', 'sh'],
      resourcesDirs: [resources],
      proxyPrefixes: ['/qytpframe_cs/'],
      mock: { datasets: {}, actions: {} },
    })
    try {
      const status = await runtime.start()
      const origin = status.origin

      // `../../../frame/fui/js/cssboot.js` from a 3-level module page: the
      // stripped product prefix leaves the relative path at the server root.
      const rootBoot = await fetch(`${origin}/frame/fui/js/cssboot.js`)
      assert.equal(rootBoot.status, 200)
      assert.match(await rootBoot.text(), /window\.cssboot = 1/)

      // jsboot builds `baseUrl + 'js/common_util.js'`; without `/pages/` in the
      // URL it lands on `/js/common_util.js`.
      const rootUtil = await fetch(`${origin}/js/common_util.js?_=9.5.3_20261222`)
      assert.equal(rootUtil.status, 200)
      assert.match(await rootUtil.text(), /window\.commonUtil = 1/)

      // `/qytpframe_cs/css/common_blue.css` maps to `Html/pages/css/common_blue.css`.
      const prefixedCss = await fetch(`${origin}/qytpframe_cs/css/common_blue.css`)
      assert.equal(prefixedCss.status, 200)
      assert.equal(await prefixedCss.text(), 'body{color:blue}')

      // A deeper page keeps an extra module segment: `ncmall/pages/js/...` peels
      // down to `Html/pages/js/common_util.js`.
      const peeled = await fetch(`${origin}/qytpframe_cs/ncmall/pages/js/common_util.js`)
      assert.equal(peeled.status, 200)
      assert.match(await peeled.text(), /window\.commonUtil = 1/)

      // A genuinely missing asset under the page prefix still 404s.
      const missing = await fetch(`${origin}/qytpframe_cs/ncmall/css/not_exists_blue.css`)
      assert.equal(missing.status, 404)
    } finally {
      await runtime.stop()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('mock tabs count dataset rows and image fields resolve to pixel placeholder SVGs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-pagesim-mock-tabs-'))
  try {
    await writeFile(join(root, 'order.html'), '<html><head><title>订单管理</title></head><body>order</body></html>', 'utf8')
    const rows = [
      { guid: 'G1', orderNum: 'CG001', status: '待确认', list: [{ materialName: '螺纹钢', img: '', piclist: [{ picname: '规格', picvalue: 'HRB400' }] }] },
      { guid: 'G2', orderNum: 'CG002', status: '发货中', list: [{ materialName: '水泥', img: 'https://example.com/a.jpg', piclist: [{ picname: '规格', picvalue: 'P.O42.5' }] }] },
      { guid: 'G3', orderNum: 'CG003', status: '待确认', list: [{ materialName: '河沙', img: '/upload/b.png', piclist: [] }] },
    ]
    const runtime = createPageSimServer({
      port: 0,
      basePath: '/qytpframe_cs/purchasecontractordernew/order',
      pagesDir: root,
      logFile: join(root, 'sim.log'),
      mock: {
        datasets: { templateRows1: rows },
        actions: {
          orderlistaction: {
            list: { dataset: 'templateRows1', method: 'getOrder', root: 'goods' },
            tabs: { method: 'getTabNum', dataset: 'templateRows1', field: 'status', totalKey: 'all', titles: { tobeconfirm: '待确认', ondelivery: '发货中', done: '已完成' } },
          },
        },
      },
    })
    try {
      const status = await runtime.start()
      const origin = status.origin

      const tabRes = await fetch(`${origin}/rest/orderlistaction/getTabNum`, { method: 'POST', body: '{}' })
      const tabJson = await tabRes.json()
      assert.deepEqual(tabJson.custom, { all: 3, tobeconfirm: 2, ondelivery: 1, done: 0 })

      const orderRes = await fetch(`${origin}/rest/orderlistaction/getOrder`, { method: 'POST', body: '{}' })
      const orderJson = await orderRes.json()
      const goods = orderJson.custom.goods
      assert.equal(goods.length, 3)
      for (const row of goods) {
        for (const item of row.list) {
          assert.match(item.img, /^\/__mock\/placeholder\.svg\?seed=\d+$/)
        }
      }
      // Two different products must get distinct placeholder seeds.
      assert.notEqual(goods[0].list[0].img, goods[1].list[0].img)
      // Non-image fields (pic name/value) stay untouched.
      assert.equal(goods[0].list[0].piclist[0].picname, '规格')
      assert.equal(goods[0].list[0].piclist[0].picvalue, 'HRB400')

      const imageRes = await fetch(`${origin}${goods[0].list[0].img}`)
      assert.equal(imageRes.status, 200)
      assert.match(imageRes.headers.get('content-type'), /image\/svg\+xml/)
      const svg = await imageRes.text()
      assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'))
      assert.match(svg, /<rect/)
    } finally {
      await runtime.stop()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
