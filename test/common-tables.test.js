import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createConfigStore } from '../lib/config.js'
import { createCodeCommitService } from '../lib/service.js'
import { createDatabaseConfigStore, normalizeDbConfig, publicDbConfig } from '../lib/database.js'
import { normalizeStorageSettings, resolveCommonTablesPath } from '../lib/config-sync.js'
import {
  mergeIncomingTables,
  parseEntitySource,
  parseTableAnalysisResponse,
  scanWorkspaceEntities,
  tableKey,
} from '../lib/common-tables.js'

async function removeDir(path) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      await rm(path, { recursive: true, force: true })
      return
    } catch (error) {
      if (error?.code !== 'EBUSY' && error?.code !== 'EPERM') throw error
      await new Promise(resolve => setTimeout(resolve, 150))
    }
  }
  await rm(path, { recursive: true, force: true })
}

function serviceContext(workspace) {
  const workspaceRegistry = { list: () => [{ id: 'ws', title: 'Workspace', path: workspace }] }
  return {
    workspaceRegistry,
    get(key) {
      return key === 'workspaceRegistry' ? workspaceRegistry : undefined
    },
  }
}

test('parseEntitySource handles Epoint @Entity getters and Javadoc', () => {
  const source = `package com.example.entity;

import com.epoint.basic.BaseEntity;

/**
 * 采购合同协议
 */
@Entity(table = "mall_contractagreement", id = "RowGuid")
public class MallContractAgreement extends BaseEntity {
    private static final long serialVersionUID = 1L;

    /** 合同编号 */
    public String getContractNo() {
        return super.getStr("ContractNo");
    }

    public String getOrgGuid() {
        return super.getStr("OrgGuid");
    }

    public Integer getAmount() {
        return super.getInt("Amount");
    }

    /** 创建时间 */
    public Date getCreateTime() {
        return super.getDate("CreateTime");
    }

    public void setContractNo(String value) {
        super.setStr("ContractNo", value);
    }
}
`
  const entry = parseEntitySource(source, 'src/main/java/com/example/entity/MallContractAgreement.java')
  assert.equal(entry.name, 'mall_contractagreement')
  assert.equal(entry.className, 'MallContractAgreement')
  assert.equal(entry.source, 'code')
  assert.match(entry.comment, /采购合同协议/)
  assert.deepEqual(entry.columns.map(column => column.name), ['ContractNo', 'OrgGuid', 'Amount', 'CreateTime'])
  const amount = entry.columns.find(column => column.name === 'Amount')
  assert.equal(amount.type, 'integer')
  const contractNo = entry.columns.find(column => column.name === 'ContractNo')
  assert.equal(contractNo.comment, '合同编号')
  assert.equal(contractNo.nullable, true)
  assert.equal(entry.file, 'src/main/java/com/example/entity/MallContractAgreement.java')
})

test('parseEntitySource handles MyBatis-Plus @TableName and skips transient fields', () => {
  const source = `/**
 * 商品分类
 */
@TableName("mall_category")
public class MallCategory {
    @TableField("cat_id")
    private Long id;
    /** 分类名称 */
    private String name;
    @TableField(exist = false)
    private String displayName;
    @JsonIgnore
    private Integer cached;
    private String remark;
}
`
  const entry = parseEntitySource(source)
  assert.equal(entry.name, 'mall_category')
  assert.equal(entry.source, 'code')
  const names = entry.columns.map(column => column.name)
  assert.deepEqual(names, ['cat_id', 'name', 'remark'])
  assert.equal(entry.columns.find(column => column.name === 'name').type, 'varchar(255)')
  assert.equal(entry.columns.find(column => column.name === 'name').comment, '分类名称')
})

test('mergeIncomingTables: database replaces same-name entries, code never overwrites database', () => {
  const existing = [
    { name: 'mall_order', source: 'code', columns: [{ name: 'old_col', type: 'varchar(10)' }] },
    { name: 'manual_table', source: 'manual', comment: 'hand written' },
  ]
  const fromDb = mergeIncomingTables(existing, [
    { name: 'mall_order', source: 'database', columns: [{ name: 'order_no', type: 'varchar(64)' }] },
    { name: 'mall_new', source: 'database', columns: [] },
  ], 'database')
  assert.equal(fromDb.summary.added, 1)
  assert.equal(fromDb.summary.replaced, 1)
  assert.equal(fromDb.summary.total, 3)
  assert.equal(fromDb.tables.find(table => table.name === 'mall_order').source, 'database')
  assert.equal(fromDb.tables.find(table => table.name === 'mall_order').columns[0].name, 'order_no')
  assert.ok(fromDb.tables.find(table => table.name === 'manual_table'))

  const fromCode = mergeIncomingTables(fromDb.tables, [
    { name: 'mall_order', source: 'code', columns: [{ name: 'fake_col', type: 'integer' }] },
    { name: 'mall_code_only', source: 'code', columns: [{ name: 'id', type: 'bigint' }] },
  ], 'code')
  assert.equal(fromCode.summary.keptDatabase, 1)
  assert.equal(fromCode.summary.added, 1)
  const order = fromCode.tables.find(table => table.name === 'mall_order')
  assert.equal(order.source, 'database')
  assert.equal(order.columns[0].name, 'order_no')
  assert.equal(fromCode.tables.find(table => table.name === 'mall_code_only').source, 'code')
})

test('tableKey omits only the default schemas', () => {
  assert.equal(tableKey({ name: 'Mall_Order', schema: 'public' }), 'mall_order')
  assert.equal(tableKey({ name: 'Mall_Order', schema: 'dbo' }), 'mall_order')
  assert.equal(tableKey({ name: 'Mall_Order', schema: 'sales' }), 'sales.mall_order')
})

test('parseTableAnalysisResponse tolerates fenced and truncated responses', () => {
  const fenced = '分析结果如下：\n```json\n{"tables":[{"name":"mall_order","description":"订单主表"},{"name":"MALL_ORDERLOG","description":"订单日志"}]}\n```'
  const map = parseTableAnalysisResponse(fenced)
  assert.equal(map.get('mall_order'), '订单主表')
  assert.equal(map.get('mall_orderlog'), '订单日志')

  const truncated = '{"tables":[{"name":"mall_order","description":"订单主表"},{"name":"mall_goods","description":"商品表"},{"name":"mall_cut'
  const partial = parseTableAnalysisResponse(truncated)
  assert.equal(partial.get('mall_order'), '订单主表')
  assert.equal(partial.get('mall_goods'), '商品表')
})

test('scanWorkspaceEntities finds entity classes and skips build dirs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-scan-'))
  try {
    const entityDir = join(root, 'src', 'main', 'java', 'demo')
    await mkdir(entityDir, { recursive: true })
    await writeFile(join(entityDir, 'Order.java'), '@Entity(table = "mall_order", id = "RowGuid")\npublic class Order extends BaseEntity {\n  public String getOrderNo() { return super.getStr("OrderNo"); }\n}\n', 'utf8')
    await mkdir(join(root, 'target', 'classes'), { recursive: true })
    await writeFile(join(root, 'target', 'classes', 'Ignored.java'), '@Entity(table = "ignored_table")\nclass Ignored {}\n', 'utf8')
    await writeFile(join(entityDir, 'Helper.java'), 'public class Helper {}\n', 'utf8')

    const result = await scanWorkspaceEntities(root)
    assert.equal(result.tables.length, 1)
    assert.equal(result.tables[0].name, 'mall_order')
    assert.equal(result.stats.javaFiles, 2)
    assert.equal(result.tables[0].file, 'src/main/java/demo/Order.java')
  } finally {
    await removeDir(root)
  }
})

test('database config keeps secrets local and validates values', async () => {
  const normalized = normalizeDbConfig({ type: 'postgres', host: '10.0.0.5', database: 'mall', user: 'readonly', password: 'secret' })
  assert.equal(normalized.port, 5432)
  const pub = publicDbConfig(normalized)
  assert.equal(pub.hasPassword, true)
  assert.equal(pub.configured, true)
  assert.equal(JSON.stringify(pub).includes('secret'), false)
  assert.throws(() => normalizeDbConfig({ type: 'mysql', port: 70000 }), /端口/)

  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-dbcfg-'))
  try {
    const store = createDatabaseConfigStore({ filePath: join(root, 'databases.json') })
    const saved = await store.save('D:\\proj', { type: 'kingbase', host: '127.0.0.1', port: '', database: 'mall', user: 'sa', password: 'pw' })
    assert.equal(saved.port, 54321)
    assert.equal(saved.password, 'pw')
    // Saving again without a password keeps the stored one.
    const updated = await store.save('D:\\proj', { type: 'kingbase', host: '127.0.0.2', database: 'mall', user: 'sa' })
    assert.equal(updated.password, 'pw')
    assert.equal(updated.host, '127.0.0.2')
  } finally {
    await removeDir(root)
  }
})

test('storage settings add a separate common tables file name', () => {
  const defaults = normalizeStorageSettings({})
  assert.equal(defaults.git.commonTablesFile, 'common-tables.json')
  assert.equal(resolveCommonTablesPath({ mode: 'git', git: { dir: 'C:\\repo', commonTablesFile: 'tables.json' } }, 'C:\\local\\config.json'), join('C:\\repo', 'tables.json'))
  assert.throws(() => normalizeStorageSettings({ git: { fileName: 'same.json', commonTablesFile: 'same.json' } }), /不能和插件配置文件名相同/)
})

test('config store keeps common tables in their own file and lists synced files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-ct-'))
  try {
    const configPath = join(root, 'config.json')
    const repoDir = join(root, 'repo')
    const store = createConfigStore({ filePath: configPath, storagePath: join(root, 'storage.json') })
    const storage = normalizeStorageSettings({
      mode: 'git',
      git: { dir: repoDir, fileName: 'config.json', commonTablesFile: 'common-tables.json' },
    })

    const saved = await store.save({ global: { mavenCommand: 'mvn-x' }, workspaces: {}, workspace: 'D:\\proj' }, storage)
    const synced = saved.syncFiles.synced
    assert.equal(synced.length, 2)
    assert.equal(synced[0].path, join(repoDir, 'config.json'))
    assert.equal(synced[1].path, join(repoDir, 'common-tables.json'))
    assert.ok(saved.syncFiles.localOnly.some(item => item.key === 'databases' && !item.path.includes('config.json')))

    const merged = await store.mergeCommonTables('D:\\proj', [
      { name: 'mall_order', source: 'database', columns: [{ name: 'id', type: 'bigint' }] },
    ], 'database', storage)
    assert.equal(merged.summary.added, 1)
    const tablesRaw = JSON.parse(await readFile(join(repoDir, 'common-tables.json'), 'utf8'))
    assert.equal(tablesRaw.workspaces['D:\\proj'].tables[0].name, 'mall_order')
    const configRaw = JSON.parse(await readFile(join(repoDir, 'config.json'), 'utf8'))
    assert.equal(configRaw.workspaces?.['D:\\proj'], undefined, 'common tables must not land in config.json')

    // Saving Maven config again must not wipe the common tables file.
    await store.save({ global: { mavenCommand: 'mvn-y' }, workspaces: {}, workspace: 'D:\\proj' }, storage)
    const listed = await store.readCommonTables('D:\\proj', storage)
    assert.equal(listed.tables.length, 1)

    const codeMerge = await store.mergeCommonTables('D:\\proj', [
      { name: 'mall_order', source: 'code', columns: [{ name: 'wrong', type: 'text' }] },
    ], 'code', storage)
    assert.equal(codeMerge.summary.keptDatabase, 1)
    assert.equal(codeMerge.tables[0].columns[0].name, 'id')
  } finally {
    await removeDir(root)
  }
})

test('service common tables: manual save, database precedence, git sync in separate commit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codecommit-ctsvc-'))
  try {
    const workspace = join(root, 'workspace')
    await mkdir(join(workspace, 'src', 'demo'), { recursive: true })
    await writeFile(
      join(workspace, 'src', 'demo', 'Order.java'),
      '@Entity(table = "mall_order", id = "RowGuid")\npublic class Order extends BaseEntity {\n  public String getOrderNo() { return super.getStr("OrderNo"); }\n}\n',
      'utf8',
    )
    const service = createCodeCommitService({
      ctx: serviceContext(workspace),
      options: { configPath: join(root, 'local', 'config.json'), preferenceSyncDelayMs: 60_000 },
    })

    const manual = await service.saveCommonTable({
      workspace,
      table: { name: 'cg_tuihuoinfo', comment: '退货申请', columns: [{ name: 'RowGuid', type: 'varchar(36)', comment: '主键' }] },
    })
    assert.equal(manual.tables.length, 1)
    assert.equal(manual.tables[0].source, 'manual')

    const scanned = await service.scanCodeTables({ workspace })
    assert.equal(scanned.summary.added, 1)
    assert.equal(scanned.tables.find(table => table.name === 'mall_order').source, 'code')

    // Simulate a database-sourced row already present, then rescan: it wins.
    const store = createConfigStore({ filePath: join(root, 'local', 'config.json'), storagePath: join(root, 'local', 'storage.json') })
    await store.mergeCommonTables(workspace, [
      { name: 'mall_order', source: 'database', comment: '订单主表', columns: [{ name: 'OrderNo', type: 'varchar(64)' }] },
    ], 'database')
    const rescanned = await service.scanCodeTables({ workspace })
    assert.equal(rescanned.summary.keptDatabase, 1)
    assert.equal(rescanned.tables.find(table => table.name === 'mall_order').source, 'database')

    const deleted = await service.deleteCommonTable({ workspace, name: 'cg_tuihuoinfo' })
    assert.equal(deleted.tables.some(table => table.name === 'cg_tuihuoinfo'), false)
    await assert.rejects(service.linkDatabaseTables({ workspace }), error => error.code === 'DB_NOT_CONFIGURED')
    await assert.rejects(service.saveCommonTable({ workspace, table: { name: '' } }), error => error.code === 'INVALID_TABLE_NAME')
  } finally {
    await removeDir(root)
  }
})
