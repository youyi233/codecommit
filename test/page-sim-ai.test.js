import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildMockPrompt,
  collectMockTargets,
  detectTableBinding,
  extractPageSchema,
  generatePageSimMock,
  parseAiMockResponse,
} from '../lib/page-sim-ai.js'

const SAMPLE_PAGE = `<!DOCTYPE html>
<html><head><title>物料类别</title></head>
<body>
<div class="fui-search"><div role="control" label="物料类别编码"><input bind="categorycode" id="categorycode"/></div>
<div role="control" label="69码必填"><input bind="barcodeRequiredFilter"/></div></div>
<div id="datagrid" action="defaultModel" class="mini-datagrid" idField="rowguid">
  <div property="columns">
    <div type="checkcolumn"></div>
    <div type="indexcolumn">序</div>
    <div field="categorycode" width="150">物料类别编码</div>
    <div field="categoryname">物料类别名称</div>
    <div field="barcode_required">69码必填</div>
    <div type="checkboxcolumn" field="categorystatus" falseValue="0" trueValue="1">启用</div>
    <div field="importdate" data-options="{format:'yyyy-MM-dd HH:mm:ss'}">创建时间</div>
    <div type="actioncolumn">操作<div type="action" icon="icon-edit">修改</div></div>
  </div>
</div>
<script>epoint.initPage("shmallcategorylistaction", null, function () {});</script>
</body></html>`

function fakeLlm(reply, captures = []) {
  return {
    stream(options) {
      captures.push(options)
      return (async function* () {
        yield { type: 'text-delta', text: reply }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
}

test('extracts datagrid columns, idField and search controls from an FUI page', () => {
  const schema = extractPageSchema(SAMPLE_PAGE)
  assert.equal(schema.grids.length, 1)
  const grid = schema.grids[0]
  assert.equal(grid.id, 'datagrid')
  assert.equal(grid.idField, 'rowguid')
  assert.deepEqual(grid.columns.map(column => column.field), [
    'categorycode', 'categoryname', 'barcode_required', 'categorystatus', 'importdate',
  ])
  const status = grid.columns.find(column => column.field === 'categorystatus')
  assert.equal(status.type, 'checkboxcolumn')
  assert.equal(status.label, '启用')
  assert.equal(status.trueValue, '1')
  assert.equal(status.falseValue, '0')
  const dateCol = grid.columns.find(column => column.field === 'importdate')
  assert.equal(dateCol.format, 'yyyy-MM-dd HH:mm:ss')
  assert.deepEqual(schema.searchFields.map(item => item.field), ['categorycode', 'barcodeRequiredFilter'])
  assert.match(schema.bodyText, /物料类别名称/)
})

test('prompt lists column fields, type hints and datasets', () => {
  const schema = extractPageSchema(SAMPLE_PAGE)
  const mock = { datasets: { autoRows1: [] }, actions: { shmallcategorylistaction: { list: { dataset: 'autoRows1' } } } }
  const targets = collectMockTargets(mock, schema)
  assert.equal(targets.length, 1)
  assert.equal(targets[0].dataset, 'autoRows1')
  const prompt = buildMockPrompt({ title: '物料类别', fileName: 'sh_category_list.html', schema, targets, bodyText: schema.bodyText })
  assert.match(prompt, /categorycode：物料类别编码/)
  assert.match(prompt, /开关\/勾选列，只能填 1 或 0/)
  assert.match(prompt, /autoRows1/)
  assert.match(prompt, /shmallcategorylistaction/)
})

test('parses fenced JSON and fills missing grid keys', () => {
  const raw = '好的：\n```json\n{"datasets":{"autoRows1":[{"categorycode":"FL001","categoryname":"钢材"},{"rowguid":"X1","categorycode":"FL002"}]}}\n```'
  const out = parseAiMockResponse(raw, { datasetNames: ['autoRows1'], idField: 'rowguid' })
  assert.equal(out.autoRows1.length, 2)
  assert.equal(out.autoRows1[0].rowguid, 'SIM-0001')
  assert.equal(out.autoRows1[1].rowguid, 'X1')
})

test('accepts bare array for a single dataset and rejects invalid JSON', () => {
  const single = parseAiMockResponse('[{"categorycode":"A"}]', { datasetNames: ['autoRows1'] })
  assert.equal(single.autoRows1.length, 1)
  assert.throws(
    () => parseAiMockResponse('抱歉，我无法生成', { datasetNames: ['autoRows1'] }),
    error => error.code === 'PAGESIM_AI_INVALID',
  )
})

test('generatePageSimMock asks the model and merges rows into existing actions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pagesim-ai-'))
  try {
    const page = join(dir, 'sh_category_list.html')
    await writeFile(page, SAMPLE_PAGE, 'utf8')
    const config = {
      mock: { datasets: { autoRows1: [] }, actions: { shmallcategorylistaction: { list: { dataset: 'autoRows1' } } } },
    }
    const captures = []
    const rows = [
      { rowguid: 'R1', categorycode: 'FL001', categoryname: '钢材', barcode_required: '1', categorystatus: 1, importdate: '2026-11-01 09:00:00' },
      { rowguid: 'R2', categorycode: 'FL002', categoryname: '水泥', barcode_required: '0', categorystatus: 0, importdate: '2026-11-02 10:30:00' },
    ]
    const llm = fakeLlm(JSON.stringify({ datasets: { autoRows1: rows } }), captures)
    const result = await generatePageSimMock({
      getLlm: () => llm,
      getModel: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
      config,
      absPath: page,
    })
    assert.equal(captures.length, 1)
    assert.match(captures[0].messages[0].content[0].text, /categoryname/)
    assert.equal(result.rowCount, 2)
    assert.equal(result.columns.length, 5)
    assert.deepEqual(result.mock.actions, config.mock.actions)
    assert.equal(result.mock.datasets.autoRows1.length, 2)
    assert.equal(result.mock.datasets.autoRows1[0].categoryname, '钢材')
    assert.equal(result.label, 'deepseek/deepseek-chat')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('generatePageSimMock reports missing model and empty answers clearly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pagesim-ai-'))
  try {
    const page = join(dir, 'sh_category_list.html')
    await writeFile(page, SAMPLE_PAGE, 'utf8')
    const config = {
      mock: { datasets: { autoRows1: [] }, actions: { shmallcategorylistaction: { list: { dataset: 'autoRows1' } } } },
    }
    await assert.rejects(
      () => generatePageSimMock({ getLlm: () => null, getModel: () => null, config, absPath: page }),
      error => error.code === 'AI_UNAVAILABLE' && error.status === 503,
    )
    const emptyLlm = fakeLlm('{"datasets":{"autoRows1":[]}}')
    await assert.rejects(
      () => generatePageSimMock({
        getLlm: () => emptyLlm,
        getModel: () => ({ provider: 'p', model: 'm' }),
        config,
        absPath: page,
      }),
      error => error.code === 'PAGESIM_AI_EMPTY',
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

const TEMPLATE_PAGE = `<!DOCTYPE html>
<html><head><title>订单管理</title></head>
<body>
<ul class="public-types" id="public-types">
  <li data-type="0">全部（<span id="public-types-all"></span>）</li>
  <li data-type="3">待确认（<span id="public-types-tobeconfirm"></span>）</li>
  <li data-type="4">发货中（<span id="public-types-ondelivery"></span>）</li>
</ul>
<div class="fui-search"><div role="control" label="订单编号"><input bind="orderNumber"/></div></div>
<div id="order-bd"></div>
<script type="text/template" id="order-temp">
{{#.}}
<div class="order-item" data-guid="{{guid}}">
  <div>订单编号：{{orderNum}}</div>
  <div>订单状态：{{status}}</div>
  <p>合计：<span>{{orderprice}}</span></p>
  {{#list}}
  <p>商品名称：<a href="{{productdetailurl}}">{{materialName}}</a></p>
  <p>单价：<span>{{price}}</span> 订单数量：{{caigouquantity}}</p>
  {{#piclist}}<p>{{picname}}：{{picvalue}}</p>{{/piclist}}
  {{/list}}
</div>
{{/.}}
</script>
<script src="../../frame/fui/js/jsboot.js"></script>
<script>
window.pageConfig = {
  getTabNum: epoint.dealRestfulUrl('orderlistaction/getTabNum'),
  getOrder: epoint.dealRestfulUrl('orderlistaction/getOrder')
};
epoint.initPage('orderlistaction', null, function () {});
</script>
<script>SrcBoot.output(['frame/fui/js/libs/util.f9x.js', './js/order.js']);</script>
</body></html>`

const TEMPLATE_JS = `
Util.ajax({ url: window.pageConfig.getTabNum, success: function (data) { Util.renderNum('public-types', data); } });
Util.ajax({ url: window.pageConfig.getOrder, success: function (data) {
  Util.render('#order-temp', data.goods, '#order-bd');
  $('#order-amount').text((data.orderamount || 0).toFixed(2));
} });
`

test('extracts Mustache template fields and links them to the list action/method', async () => {
  const { detectTemplateBinding, extractTemplateSchemas } = await import('../lib/page-sim-ai.js')
  const templates = extractTemplateSchemas(TEMPLATE_PAGE)
  const orderTpl = templates.find(item => item.id === 'order-temp')
  assert.ok(orderTpl)
  assert.deepEqual(orderTpl.fields.map(item => item.field), ['guid', 'orderNum', 'status', 'orderprice'])
  assert.equal(orderTpl.fields.find(item => item.field === 'orderNum').label, '订单编号')
  assert.equal(orderTpl.lists[0].field, 'list')
  assert.deepEqual(orderTpl.lists[0].fields.map(item => item.field), ['productdetailurl', 'materialName', 'price', 'caigouquantity'])
  assert.equal(orderTpl.lists[0].lists[0].field, 'piclist')
  const binding = detectTemplateBinding(TEMPLATE_PAGE, TEMPLATE_JS, ['orderlistaction'])
  assert.equal(binding.action, 'orderlistaction')
  assert.equal(binding.method, 'getOrder')
  assert.equal(binding.root, 'goods')
  assert.equal(binding.id, 'order-temp')

  // Top tabs: key from span id suffix, title from the li text, endpoint from dealRestfulUrl.
  const schema = extractPageSchema(TEMPLATE_PAGE)
  assert.deepEqual(schema.tabs, [
    { key: 'all', type: '0', title: '全部' },
    { key: 'tobeconfirm', type: '3', title: '待确认' },
    { key: 'ondelivery', type: '4', title: '发货中' },
  ])
  assert.equal(schema.tabAction, 'orderlistaction')
  assert.equal(schema.tabMethod, 'getTabNum')
})

test('generatePageSimMock handles Mustache template pages with nested arrays', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pagesim-tpl-'))
  try {
    await mkdir(join(dir, 'js'), { recursive: true })
    const page = join(dir, 'order.html')
    await writeFile(page, TEMPLATE_PAGE, 'utf8')
    await writeFile(join(dir, 'js', 'order.js'), TEMPLATE_JS, 'utf8')
    const config = { mock: { datasets: {}, actions: { orderlistaction: {} } } }
    const rows = [{
      guid: 'G1',
      orderNum: 'DD001',
      status: '待确认',
      orderprice: '1010.00',
      list: [{ materialName: '钢材', price: '1000.00', caigouquantity: '1', piclist: [{ picname: '规格', picvalue: 'Q235' }] }],
    }]
    const captures = []
    const llm = fakeLlm(JSON.stringify({ datasets: { templateRows1: rows } }), captures)
    const result = await generatePageSimMock({
      getLlm: () => llm,
      getModel: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
      config,
      absPath: page,
    })
    const prompt = captures[0].messages[0].content[0].text
    assert.match(prompt, /orderNum（订单编号）/)
    assert.match(prompt, /list：数组/)
    assert.match(prompt, /piclist：数组/)
    assert.equal(result.rowCount, 1)
    const list = result.mock.actions.orderlistaction.list
    assert.equal(list.dataset, 'templateRows1')
    assert.equal(list.method, 'getOrder')
    assert.equal(list.root, 'goods')
    assert.deepEqual(list.sum, { orderamount: 'orderprice' })
    assert.equal(Array.isArray(result.mock.datasets.templateRows1[0].list), true)
    assert.equal(result.mock.datasets.templateRows1[0].list[0].piclist[0].picvalue, 'Q235')
    // The tab counters are derived from the generated status field.
    const tabs = result.mock.actions.orderlistaction.tabs
    assert.equal(tabs.method, 'getTabNum')
    assert.equal(tabs.dataset, 'templateRows1')
    assert.equal(tabs.field, 'status')
    assert.equal(tabs.totalKey, 'all')
    assert.deepEqual(tabs.titles, { tobeconfirm: '待确认', ondelivery: '发货中' })
    assert.match(prompt, /分类标签/)
    assert.match(prompt, /待确认、发货中/)
    assert.match(prompt, /像素占位图/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('template page JS falls back to the original product layer, not a middle product module', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pagesim-shared-'))
  try {
    // Project layer `sh` (module sh-mall) overrides the mall page HTML, while
    // its JS stays in the mall module; ecmall is an unrelated product module
    // sharing the same path and must not be picked.
    const shResources = join(dir, 'sh-mall', 'META-INF', 'resources')
    const mallResources = join(dir, 'ztb-mall-order', 'META-INF', 'resources')
    const ecmallResources = join(dir, 'ztb-ecmall', 'META-INF', 'resources')
    const pageDir = join(shResources, 'sh', 'purchasecontractordernew', 'order')
    const mallJsDir = join(mallResources, 'mall', 'purchasecontractordernew', 'order', 'js')
    const ecmallJsDir = join(ecmallResources, 'ecmall', 'purchasecontractordernew', 'order', 'js')
    await mkdir(pageDir, { recursive: true })
    await mkdir(mallJsDir, { recursive: true })
    await mkdir(ecmallJsDir, { recursive: true })
    const page = join(pageDir, 'order.html')
    await writeFile(page, TEMPLATE_PAGE, 'utf8')
    await writeFile(join(mallJsDir, 'order.js'), TEMPLATE_JS, 'utf8')
    await writeFile(join(ecmallJsDir, 'order.js'), 'window.unrelated = "ecmall";', 'utf8')
    const config = {
      pagesDir: pageDir,
      assetsDir: shResources,
      resourcesDirs: [shResources, mallResources, ecmallResources],
      routePrefixes: ['ztb', 'ecmall', 'mall', 'sh'],
      mock: { datasets: {}, actions: { orderlistaction: {} } },
    }
    const rows = [{ guid: 'G1', orderNum: 'DD001', status: '待确认', orderprice: '1010.00', list: [{ materialName: '钢材' }] }]
    const llm = fakeLlm(JSON.stringify({ datasets: { templateRows1: rows } }))
    const result = await generatePageSimMock({
      getLlm: () => llm,
      getModel: () => ({ provider: 'p', model: 'm' }),
      config,
      absPath: page,
    })
    assert.equal(result.mock.actions.orderlistaction.list.method, 'getOrder')
    assert.equal(result.mock.datasets.templateRows1[0].list[0].materialName, '钢材')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('salvages complete rows when the model reply is cut off by the token limit', async () => {
  const { repairTruncatedJson } = await import('../lib/page-sim-ai.js')
  const raw = '{"datasets":{"templateRows1":[{"guid":"G1","status":"待确认","list":[{"materialName":"钢材"}]},{"guid":"G2","status":"发货中","list":[{"materialName":"水'
  const repaired = repairTruncatedJson(raw)
  assert.match(repaired, /\]\}\}$/)
  const out = parseAiMockResponse(raw, { datasetNames: ['templateRows1'], idField: 'guid', nested: true })
  assert.equal(out.templateRows1.length, 1)
  assert.equal(out.templateRows1[0].guid, 'G1')
  assert.equal(out.templateRows1[0].list[0].materialName, '钢材')
})

const REPORT_TABLE_PAGE = `<!DOCTYPE html>
<html><head><title>商品统计查询</title></head>
<body>
<table class="ps-table"><thead><tr><th>序号</th><th>商品名称</th><th>物料编码</th><th>上架状态</th><th>已销售单数</th></tr></thead>
<tbody id="statBody"></tbody></table>
<ul class="ps-tabs">
  <li data-tab="all">全部商品（<span class="cnt" id="cnt_all">0</span>）</li>
  <li data-tab="onsale">上架商品（<span class="cnt" id="cnt_onsale">0</span>）</li>
  <li data-tab="off">下架商品（<span class="cnt" id="cnt_off">0</span>）</li>
</ul>
<script>
epoint.initPage('shproductstataction', null, function () { loadPage(1); });
function loadPage() {
  epoint.execute('loadStat', null, JSON.stringify({ pageIndex: 1 }), function (ret) {
    if (!ret || !ret.success) return;
    state.pageIndex = ret.pageIndex || 1;
    state.pageSize = ret.pageSize || 10;
    var rows = safeParse(ret.rows, []);
    var summary = safeParse(ret.summary, {});
    var tabs = safeParse(ret.tabs, {});
    renderTabs(tabs);
    renderSummary(summary);
  });
}
function renderSummary(s) {
  document.getElementById('sumTotal').innerText = s.total || 0;
  document.getElementById('sumOnsale').innerText = s.onsaleCount || 0;
  document.getElementById('sumGys').innerText = s.gysCount || 0;
  document.getElementById('sumOver').innerText = s.overThreeCount || 0;
}
function renderTable() {
  var rows = state.rows || [];
  var html = [];
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    var onSale = r.salestatuskey === 'onsale';
    var tag = String(r.overthree) === '1' ? '超3家' : '';
    html.push('<tr><td>' + r.productname + '</td><td>' + r.materialcode + '</td><td>' + r.gysname + '</td><td>' + Number(r.shelfgyscount) + '</td></tr>');
  }
  document.getElementById('statBody').innerHTML = html.join('');
}
</script>
</body></html>`

test('detects hand-rendered HTML report table fields from inline script', () => {
  const binding = detectTableBinding(REPORT_TABLE_PAGE, '', ['shproductstataction'])
  assert.ok(binding)
  assert.equal(binding.method, 'loadStat')
  assert.equal(binding.action, 'shproductstataction')
  assert.equal(binding.root, 'rows')
  assert.equal(binding.idField, 'rowguid')
  const fields = binding.fields.map(item => item.field)
  for (const name of ['productname', 'materialcode', 'salestatuskey', 'shelfgyscount', 'overthree', 'rowguid']) {
    assert.ok(fields.includes(name), name)
  }
  assert.deepEqual(binding.enums.salestatuskey, ['onsale'])
  assert.deepEqual(binding.summaryKeys, ['total', 'onsaleCount', 'gysCount', 'overThreeCount'])
})

test('generatePageSimMock fills plain report tables and computes tab/summary extras', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pagesim-ai-table-'))
  try {
    const page = join(dir, 'productstat_list.html')
    await writeFile(page, REPORT_TABLE_PAGE, 'utf8')
    const captures = []
    const rows = [
      { rowguid: 'SIM-0001', productname: '钢丝绳', materialcode: 'WL001', gysname: '甲供应商', price: 12.5, salestatuskey: 'onsale', salecount: 3, overthree: '1', shelfgyscount: 4 },
      { rowguid: 'SIM-0002', productname: '轴承', materialcode: 'WL002', gysname: '乙供应商', price: 8.8, salestatuskey: 'off', salecount: 0, overthree: '0', shelfgyscount: 1 },
      { rowguid: 'SIM-0003', productname: '焊条', materialcode: 'WL003', gysname: '甲供应商', price: 25, salestatuskey: 'onsale', salecount: 5, overthree: '1', shelfgyscount: 4 },
    ]
    const llm = fakeLlm(JSON.stringify({ datasets: { tableRows1: rows } }), captures)
    const result = await generatePageSimMock({
      getLlm: () => llm,
      getModel: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
      config: { mock: { datasets: {}, actions: { shproductstataction: {} } } },
      absPath: page,
    })
    assert.equal(captures.length, 1)
    const prompt = captures[0].messages[0].content[0].text
    assert.match(prompt, /普通 HTML 表格/)
    assert.match(prompt, /productname/)
    assert.match(prompt, /loadStat/)
    assert.match(prompt, /salestatuskey（取值只能是：onsale \/ off）/)
    const action = result.mock.actions.shproductstataction
    assert.equal(action.list.method, 'loadStat')
    assert.equal(action.list.root, 'rows')
    assert.equal(action.list.dataset, 'tableRows1')
    assert.equal(result.mock.datasets.tableRows1.length, 3)
    const extra = action.list.extra
    assert.equal(extra.success, true)
    assert.deepEqual(extra.tabs, { all: 3, onsale: 2, off: 1 })
    assert.deepEqual(extra.summary, { total: 3, onsaleCount: 2, gysCount: 2, overThreeCount: 2 })
    assert.equal(extra.pageIndex, 1)
    assert.equal(extra.pageSize, 3)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

const STAT_DATAGRID_PAGE = `<!DOCTYPE html>
<html><head><title>商品统计查询</title></head>
<body>
<ul class="public-types" id="statTabs">
  <li class="active" data-tab="">全部商品（<span class="cnt" id="cnt_all">0</span>）</li>
  <li data-tab="onsale">上架商品（<span class="cnt" id="cnt_onsale">0</span>）</li>
  <li data-tab="off">下架商品（<span class="cnt" id="cnt_off">0</span>）</li>
</ul>
<div id="datagrid" class="mini-datagrid" action="getDataGridModel" idField="rowguid">
  <div property="columns">
    <div type="indexcolumn">序号</div>
    <div field="productname" renderer="onProductRenderer">商品名称</div>
    <div field="gysname">供应商名称</div>
    <div field="salestatus" renderer="onStatusRenderer">上架状态</div>
    <div field="salecount" renderer="onSaleCountRenderer">已销售单数</div>
  </div>
</div>
<script>
epoint.initPage('shproductstataction', null, function () { loadMeta(); });
function loadMeta() {
  epoint.execute('getStatMeta', null, JSON.stringify({ tab: 'all' }), function (ret) {
    var r = normalizeRet(ret);
    var tabs = safeParse(r.tabs, {});
    var summary = safeParse(r.summary, {});
    document.getElementById('cnt_all').innerText = tabs.all || 0;
    document.getElementById('sumTotal').innerText = summary.total || 0;
    document.getElementById('sumOnsale').innerText = summary.onsaleCount || 0;
    document.getElementById('sumOff').innerText = summary.offCount || 0;
    document.getElementById('sumGys').innerText = summary.gysCount || 0;
    document.getElementById('sumOver').innerText = summary.overThreeCount || 0;
  });
}
function onProductRenderer(e) {
  var row = e.record;
  if (String(row.overthree) === '1' && Number(row.shelfgyscount) > 0) return row.productname + '（' + row.shelfgyscount + '家供应商在架）';
  return row.productname;
}
function onStatusRenderer(e) {
  var row = e.record;
  var onSale = row.salestatuskey === 'onsale';
  return onSale ? '上架中' : '已下架';
}
function onSaleCountRenderer(e) { return e.record.salecount == null ? '0' : String(e.record.salecount); }
</script>
</body></html>`

test('parses datagrid renderer fields, getStatMeta endpoint and report tab keys', () => {
  const schema = extractPageSchema(STAT_DATAGRID_PAGE)
  assert.deepEqual(schema.tabs.map(tab => tab.key), ['all', 'onsale', 'off'])
  assert.equal(schema.metaMethod, 'getStatMeta')
  assert.deepEqual(schema.metaSummaryKeys, ['total', 'onsaleCount', 'offCount', 'gysCount', 'overThreeCount'])
  const columns = schema.grids[0].columns
  const statusKey = columns.find(column => column.field === 'salestatuskey')
  assert.ok(statusKey && statusKey.hidden)
  assert.deepEqual(statusKey.enum, ['onsale', 'off'])
  const overthree = columns.find(column => column.field === 'overthree')
  assert.ok(overthree && overthree.hidden)
  assert.deepEqual(overthree.enum, ['1'])
  const shelf = columns.find(column => column.field === 'shelfgyscount')
  assert.ok(shelf && shelf.hidden && shelf.numeric)
})

test('generatePageSimMock resets stale report rules and fills getDataGridModel + getStatMeta', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pagesim-ai-stat-'))
  try {
    const page = join(dir, 'productstat_list.html')
    await writeFile(page, STAT_DATAGRID_PAGE, 'utf8')
    const rows = [
      { rowguid: 'SIM-0001', productname: '钢丝绳 6mm', gysname: '河南甲供应商', salestatus: '上架中', salestatuskey: 'onsale', salecount: 3, overthree: '1', shelfgyscount: 4 },
      { rowguid: 'SIM-0002', productname: '轴承 6204', gysname: '洛阳乙供应商', salestatus: '已下架', salestatuskey: 'off', salecount: 0, overthree: '0', shelfgyscount: 1 },
      { rowguid: 'SIM-0003', productname: '焊条 J422', gysname: '河南甲供应商', salestatus: '上架中', salestatuskey: 'onsale', salecount: 5, overthree: '1', shelfgyscount: 4 },
    ]
    const captures = []
    // Old hand-rendered-table rules: list.method/root/extra never answer a datagrid.
    const config = {
      basePath: '/qytpframe_cs/productmanage/productstat',
      pagesDir: dir,
      mock: {
        datasets: { oldRows: [{ rowguid: 'OLD-1', salestatus: '上架商品' }] },
        actions: {
          shproductstataction: {
            list: { dataset: 'oldRows', method: 'loadStat', root: 'rows', extra: { tabs: { all: 1 } } },
          },
        },
      },
    }
    const llm = fakeLlm(JSON.stringify({ datasets: { oldRows: rows } }), captures)
    const result = await generatePageSimMock({
      getLlm: () => llm,
      getModel: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
      config,
      absPath: page,
    })
    const prompt = captures[0].messages[0].content[0].text
    assert.match(prompt, /salestatuskey（渲染器用字段）（只能取这些值：onsale \/ off）/)
    assert.match(prompt, /overthree（渲染器用字段）（取值 1 或 0）/)
    const rule = result.mock.actions.shproductstataction
    assert.deepEqual(rule.list, { dataset: 'oldRows' })
    assert.equal(rule.meta.method, 'getStatMeta')
    assert.equal(rule.meta.dataset, 'oldRows')
    assert.deepEqual(rule.meta.tabs.onsale, { field: 'salestatuskey', equals: 'onsale' })
    assert.deepEqual(rule.meta.summary.gysCount, { distinct: 'gysname' })
    assert.deepEqual(rule.meta.summary.overThreeCount, { field: 'overthree', equals: '1' })

    const { createPageSimServer, parsePageSimMock } = await import('../lib/page-sim.js')
    const srv = createPageSimServer({
      basePath: config.basePath,
      pagesDir: dir,
      port: 0,
      mock: parsePageSimMock(result.mock),
    })
    const started = await srv.start()
    try {
      const post = async method => {
        const res = await fetch(`${started.origin}${config.basePath}/rest/shproductstataction/${method}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: method === 'getDataGridModel' ? 'pageIndex=0&pageSize=20' : JSON.stringify({ tab: 'all' }),
        })
        assert.equal(res.status, 200)
        return res.json()
      }
      const grid = await post('getDataGridModel')
      assert.equal(grid.total, 3)
      assert.deepEqual(grid.data.map(row => row.rowguid), ['SIM-0001', 'SIM-0002', 'SIM-0003'])
      const meta = await post('getStatMeta')
      assert.deepEqual(meta.custom, {
        success: true,
        tabs: { all: 3, onsale: 2, off: 1 },
        summary: { total: 3, onsaleCount: 2, offCount: 1, gysCount: 2, overThreeCount: 2 },
      })
    } finally {
      await srv.stop()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

const SHELF_POOL_PAGE = `<!DOCTYPE html>
<html><head><title>商品上架池管理</title></head><body>
<div class="fui-search">
  <div role="control" label="商品名称"><input bind="productname" id="productname" class="mini-textbox"/></div>
  <div role="control" label="控制方式"><input bind="manualmode" id="manualmode" class="mini-combobox"
       data='[{"id":"","text":"全部"},{"id":"0","text":"自动"},{"id":"1","text":"强制入池"},{"id":"2","text":"强制出池"}]'/></div>
</div>
<div class="pool-stats">
  <span class="pool-stat"><span class="pool-stat-label">在池数量</span><span class="pool-stat-num" id="statPool">0</span></span>
  <span class="pool-stat"><span class="pool-stat-label">在售数量</span><span class="pool-stat-num" id="statOnSale">0</span></span>
  <span class="pool-stat"><span class="pool-stat-label">供应商数量</span><span class="pool-stat-num" id="statSupplier">0</span></span>
</div>
<div id="datagrid" action="getDataGridModel" class="mini-datagrid" idField="spuguid">
  <div property="columns">
    <div field="productname">商品名称</div>
    <div field="gysname">供应商</div>
    <div field="suppliercount">有效供应商数</div>
    <div field="autopoolstatus" renderer="onAutoRenderer">自动判定</div>
    <div field="manualmode" renderer="onManualRenderer">控制方式</div>
    <div field="manualreason" renderer="onManualInfoRenderer">手动操作记录</div>
  </div>
</div>
<script>
epoint.initPage('shproductshelfpollaction', '@all', function () {});
function loadPoolStats() {
  epoint.execute('getPoolStats', null, null, function (res) {
    var map = {};
    if (res) {
      var pairs = String(res).split('|');
      for (var i = 0; i < pairs.length; i++) {
        var kv = pairs[i].split('=');
        if (kv.length === 2) { map[kv[0]] = kv[1]; }
      }
    }
    setStatText('statPool', map.inpool);
    setStatText('statOnSale', map.onsale);
    setStatText('statSupplier', map.supplier);
  });
}
function onProductRenderer(e) {
  var row = e.record;
  var inPool = row.poolstatus === '1' || row.poolstatus === 1;
  var stRaw = row.salestatusraw || row.salestatus;
  if (String(row.haspic) === '1' && row.picurl) { return (inPool ? '在池 ' : '不在池 ') + row.productname + stRaw; }
  return '';
}
function onAutoRenderer(e) {
  var v = e.value;
  if (v === '1') return '满足';
  if (v === '0') return '供应商不足三家';
  return '';
}
function onManualRenderer(e) {
  var v = e.value;
  if (v === '1') return '强制入池';
  if (v === '2') return '强制出池';
  return '自动';
}
function onManualInfoRenderer(e) {
  var r = e.record;
  if (r.manualmode !== '1' && r.manualmode !== '2') return '';
  var who = (r.manualoperatorname || '') + (r.manualdatetxt ? ' ' + r.manualdatetxt : '');
  return (r.manualreason || '') + who;
}
</script>
</body></html>`

test('parses e.value renderer enums, combobox options and getPoolStats computed endpoint', () => {
  const schema = extractPageSchema(SHELF_POOL_PAGE)
  const columns = schema.grids[0].columns
  const auto = columns.find(column => column.field === 'autopoolstatus')
  assert.deepEqual(auto.enum, ['1', '0'])
  const mode = columns.find(column => column.field === 'manualmode')
  assert.deepEqual(mode.enum, ['0', '1', '2'])
  assert.deepEqual(schema.computedEndpoints.map(item => item.method), ['getPoolStats'])
  assert.equal(schema.computedEndpoints[0].template, 'inpool=$inpool|onsale=$onsale|supplier=$supplier')
  assert.deepEqual(schema.computedEndpoints[0].labels, {
    inpool: '在池数量', onsale: '在售数量', supplier: '供应商数量',
  })
})

test('generatePageSimMock normalizes enum strings, computes getPoolStats and filters searches', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pagesim-ai-shelf-'))
  try {
    const page = join(dir, 'shelfpoll_list.html')
    await writeFile(page, SHELF_POOL_PAGE, 'utf8')
    const rows = [
      { spuguid: 'SIM-0001', productname: '钢丝绳 6mm', gysname: '河南甲供应商', suppliercount: 4, autopoolstatus: 1, manualmode: 0, manualreason: '', poolstatus: 1, salestatusraw: '1', haspic: 1, picurl: '' },
      { spuguid: 'SIM-0002', productname: '轴承 6204', gysname: '洛阳乙供应商', suppliercount: 2, autopoolstatus: 0, manualmode: 1, manualreason: '仅2家，审批强制入池', manualoperatorname: '张三', manualdatetxt: '2026-12-01 10:00:00', poolstatus: 1, salestatusraw: '0', haspic: 1, picurl: '' },
      { spuguid: 'SIM-0003', productname: '焊条 J422', gysname: '河南甲供应商', suppliercount: 2, autopoolstatus: 0, manualmode: 2, manualreason: '暂停对外展示', manualoperatorname: '李四', manualdatetxt: '2026-12-02 10:00:00', poolstatus: 0, salestatusraw: '1', haspic: 1, picurl: '' },
    ]
    const config = {
      basePath: '/qytpframe_cs/productmanage/shelfpoll',
      pagesDir: dir,
      mock: {
        datasets: { autoRows1: [] },
        actions: { shproductshelfpollaction: { list: { dataset: 'autoRows1' } } },
      },
    }
    const captures = []
    const llm = fakeLlm(JSON.stringify({ datasets: { autoRows1: rows } }), captures)
    const result = await generatePageSimMock({
      getLlm: () => llm,
      getModel: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
      config,
      absPath: page,
    })
    const prompt = captures[0].messages[0].content[0].text
    assert.match(prompt, /autopoolstatus：自动判定（只能取这些值：1 \/ 0）/)
    assert.match(prompt, /manualmode：控制方式（只能取这些值：0 \/ 1 \/ 2）/)
    assert.match(prompt, /manualoperatorname（渲染器用字段，操作人姓名）/)
    assert.match(prompt, /混合分布/)
    assert.match(prompt, /请输出字符串/)

    const stored = result.mock.datasets.autoRows1
    assert.equal(stored[0].autopoolstatus, '1')
    assert.equal(stored[0].manualmode, '0')
    assert.equal(stored[0].poolstatus, '1')
    const action = result.mock.actions.shproductshelfpollaction
    assert.equal(action.computed[0].method, 'getPoolStats')
    assert.deepEqual(action.computed[0].metrics, {
      inpool: { field: 'poolstatus', equals: '1' },
      onsale: { field: 'salestatusraw', equals: '1' },
      supplier: { distinct: 'gysname' },
    })

    const { createPageSimServer, parsePageSimMock } = await import('../lib/page-sim.js')
    const srv = createPageSimServer({
      basePath: config.basePath,
      pagesDir: dir,
      port: 0,
      mock: parsePageSimMock(result.mock),
    })
    const started = await srv.start()
    try {
      const post = async (method, commonDto) => {
        const body = new URLSearchParams({ commonDto: JSON.stringify(commonDto || []) }).toString()
        const res = await fetch(`${started.origin}${config.basePath}/rest/shproductshelfpollaction/${method}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body,
        })
        assert.equal(res.status, 200)
        return res.json()
      }
      const stats = await post('getPoolStats')
      assert.equal(stats.custom, 'inpool=2|onsale=2|supplier=2')

      const all = await post('getDataGridModel', [])
      assert.equal(all.total, 3)

      const byName = await post('getDataGridModel', [{ type: 'textbox', bind: 'productname', value: '钢丝绳' }])
      assert.equal(byName.total, 1)
      assert.equal(byName.data[0].spuguid, 'SIM-0001')
      const filteredStats = await post('getPoolStats', [{ type: 'textbox', bind: 'productname', value: '钢丝绳' }])
      assert.equal(filteredStats.custom, 'inpool=1|onsale=1|supplier=1')

      const byMode = await post('getDataGridModel', [{ type: 'combobox', bind: 'manualmode', value: '2' }])
      assert.equal(byMode.total, 1)
      assert.equal(byMode.data[0].spuguid, 'SIM-0003')

      const before = await post('getDataGridModel', [{ type: 'textbox', bind: 'productname', value: '钢丝绳' }])
      assert.equal(before.total, 1)
    } finally {
      await srv.stop()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
