# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project
uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.91.1] - 2026-12-29

### Fixed

- **勾选已删除文件提交/暂存报 `pathspec ... did not match any files`，整批提交中止**：文件从索引和工作区都消失后（已暂存的删除），Git 的路径匹配器不再认识它，`git add -- <路径>` 和 `git commit -- <路径>` 都会直接失败，导致同一批里其它正常文件也提交不了（多仓库批量提交时整个仓库失败）。
  - 暂存：`gitStage` 先识别「索引里没有且磁盘上不存在」的路径，不再把它们交给 `git add`，重复暂存这类删除变成安静的空操作。
  - 提交：`gitCommit` 在暂存后按索引与工作区实际状态判定删除；当选中的文件覆盖全部已暂存内容时走整份索引提交；只选了其中一部分（删除 + 其它文件、同时还有未勾选的暂存内容）时，用临时索引（`GIT_INDEX_FILE`，从 HEAD 叠加本次勾选的条目/删除）执行真正的 `git commit`，hooks 照常运行，未勾选的暂存内容原样保留，`--amend` 同样适用。之前「已忽略的已缓存删除 + 有未勾选暂存内容」直接报错的情况现在也能正常部分提交。
  - 提交结果新增 `committedDeletions`（本次提交里的删除数），成功后提示会注明「含 N 个已删除文件」；已不存在于 HEAD 的过期路径会被安全忽略，不再连带整批失败。

## [1.91.0] - 2026-12-25

### Added

- **页面模拟支持搜索过滤与顶部汇总统计**：数据列表接口（`getDataGridModel` / `page_load` / 自定义列表方法）、`meta` / `tabs` 统计和新的 `computed` 汇总接口都会读取页面表单提交的 `commonDto`，按文本框（模糊包含）与下拉框（精确匹配）过滤内存里的 mock 数据集；页面点搜索/刷新时表格与统计数字会跟着变。mock 动作新增 `computed` 规则，用于 `getPoolStats` 这类返回 `key=value|key=value` 纯字符串的汇总接口（如商品上架池的在池数量/在售数量/供应商数量），计数复用 `all/field/equals/in/distinct/sum` 规则并随筛选后的行实时计算。纯本地计算，不调用模型、不增加额外内存占用。
- **AI 模拟数据补齐「自动判定 / 控制方式 / 手动操作记录」这类渲染器字段**：解析列 `renderer` 函数里对 `e.value` 的判断字面量（如 `'1'`/`'0'`）和搜索下拉的 `data` 选项，合并进列枚举提示（`autopoolstatus: 1/0`、`manualmode: 0/1/2`）；同时从 `!==`/`!=` 比较里收集隐藏字段枚举（`manualmode`），给 `manualoperatorname` / `manualdatetxt` 等隐藏字段补角色提示（操作人姓名/操作时间）。提示词要求枚举列混合分布、手动操作行填写原因/操作人/操作时间、枚举值输出字符串；生成后自动把模型输出的数字/布尔枚举值规范成字符串，避免页面严格比较 `=== '1'` 时显示空白。

### Fixed

- **商品上架池管理（`shelfpoll_list.html`）模拟页「自动判定 / 手动操作记录」空白、顶部统计全 0**：除上述渲染器枚举与提示词修复外，AI 生成会自动为该页创建 `getPoolStats` 的 `computed` 规则（在池数按 `poolstatus=1`、在售数按 `salestatusraw=1`、供应商数按 `gysname` 去重）；当前已保存的 mock 也同步修正了 `manualmode`（改为 `0/1/2`）、`autopoolstatus`、`poolstatus`、`haspic` 的类型和值，并补上 `computed` 规则。

## [1.90.2] - 2026-12-25

### Fixed

- **状态看起来卡住、右上角刷新只刷新仓库列表**：顶部 **刷新** 现在是一次「刷新全部状态」——强制重新扫描仓库（忽略缓存），同时通知变更面板重读待推送提交、提交记录面板重载当前历史列表与提交详情、冲突面板重读当前冲突块、文件面板重读文件树，完成后 toast 汇总提示。刷新失败时不再弹成功提示。
- **筛选为空时看不出文件在哪个状态**：变更筛选按钮（全部 / 未暂存 / 已暂存 / 冲突）旁显示各自文件数量；当前筛选下没有文件时，空状态会写明本次筛选以及仓库里未暂存 / 已暂存 / 冲突各有几个文件，不会再看起来像状态卡住。

## [1.90.1] - 2026-12-25

### Added

- **变更里的 HTML 文件支持右键「页面模拟查看」**：在单仓库变更列表、多仓库批量提交的文件列表里，右键 `.html` / `.htm` 文件（未删除、非冲突）会多出「页面模拟查看」菜单项；点击后自动切到「页面模拟」tab 并直接以该文件一键模拟启动（复用已有模拟规则、自动填好页面目录/URL 前缀/接口），不需要再到页面模拟里重新搜索；打开失败时在页面模拟顶部给出原因。批量提交文件行同时补了右键菜单（页面模拟查看 / 查看差异 / 忽略此文件）。

## [1.90.0] - 2026-12-25

### Added

- **HTTP(S) 远端自动查找并验证本机 Git 凭据**：新增 `lib/git-auth.js`。分支更新/同步、仓库更新、推送、配置同步等所有网络 git 操作前，自动从本机凭据中找可用的一组：Git 凭据助手（GCM 等，`git credential fill`）→ 同一主机另一协议（`http ↔ https` 互换复用，解决本机只存了 `https://host` 而 remote 是 `http://host` 的情况）→ `~/.git-credentials`；每个候选先带凭据做只读 `git ls-remote --heads` 验证，第一个被远端接受的才通过 `-c http.<远端域名>/.extraHeader` 交给 git（只作用于该远端 origin，不写回凭据文件或 git 配置），60 秒内复用已验证结果。凭据全部被拒或不存在时，错误信息会带上「被远端拒绝 / 没找到」的明确提示。
- **拉取/同步的进度条显示完整处理过程**：新增任务式接口 `/branch/update/start`、`/branch/sync/start`、`/branch/job`。切换分支弹窗点「拉取最新」/「同步落后分支」、以及批量同步时，弹窗内显示进度条与逐步状态（查找本机凭据 → 复用其他协议凭据 → 验证凭据 → 拉取 origin → 快进分支/逐分支结果），失败时保留步骤及原因；批量同步的行内备注同步显示当前步骤。密码不会出现在任何进度、日志或错误文本中。

## [1.89.1] - 2026-12-25

### Fixed

- **标准 mini-datagrid 报表页（如 `productstat_list.html`）AI 生成模拟数据后页面仍全 0**：该页是 mini-datagrid（`getDataGridModel`）+ 独立统计接口 `getStatMeta`，但保存的 mock 还是旧版手工表格规则（`list.method: "loadStat"` / `root: "rows"` / `extra.tabs/summary`）。`getDataGridModel` 与 `getStatMeta` 都不命中这些规则，统一返回空 `custom`，于是表格为空、页签与汇总全是 0；再次点 AI 生成也因 action 名重叠而沿用旧规则。现在生成时若识别为 datagrid 页面，会清掉不兼容的 `list.method` / `root` / `extra`（仅保留 `getDataGridModel` / `page_load`）；同时从单元格 `renderer` 脚本补齐隐藏行字段与枚举（`salestatuskey: onsale/off`、`overthree: 1/0`、`shelfgyscount` 数值），避免状态标签和「N 家供应商在架」读不到字段。

### Added

- **mock 规则新增 `meta` 统计接口**：按数据集实时计算页签计数和汇总条，支持 `{all:true}`、`{field, equals/nequals/gt/gte/lt/lte/in, and/or}`、`{distinct:"字段"}`、`{sum:"字段"}`；AI 生成会自动为 `getStatMeta` 创建该规则（总数/上架/下架/供应商去重数/超 3 家商品数随生成的模拟数据变化）。

## [1.89.0] - 2026-12-24

### Added

- **AI 模拟数据支持普通 HTML 报表表格**：`productstat_list.html` 这类页面既没有 mini-datagrid 也没有 Mustache 模板，而是用 `<table>` 表头 + 内联脚本 `epoint.execute('loadStat', …)` 手工拼行，之前点「AI 生成模拟数据」直接报「未检测到表格接口或模板列表绑定」。现在 `detectTableBinding` 会从内联脚本识别查询方法、回调字段、逐行渲染使用的行字段与字段枚举值（如 `salestatuskey` 的 `onsale`/`off`），结合表头列生成提示词；生成后把 `success`、`tabs` 分类计数、`summary` 汇总计数、`pageIndex/pageSize` 写入 list 规则的 `extra`，预览时表格、页签和汇总条都有数据；`extractPageTabs` 优先读取 `<li data-tab>` 作为分类 key。

## [1.88.1] - 2026-12-24

### Fixed

- **提交记录 tab 卡在「读取提交记录…」**：请求进行中切走 tab/面板时，加载标志留在跨卸载的 remembered 状态里且请求结果被丢弃，回来时 effect 误判为已加载而直接返回，spinner 永不结束。现在只有「已有数据且不在加载中」才跳过重载，中断的加载会自动重新拉取，同时清掉卡住的 detailLoading / loadingMore。

## [1.88.0] - 2026-12-24

### Added

- **本地仓库兜底行支持勾选打包**：POM 未声明的本地 Maven 仓库构件（如 `epoint-designengine-*`）原来没有复选框，无法和 POM 依赖一起打包。现在每行带复选框、选中行高亮，工具条「全选筛选结果」也会把筛出的兜底构件算进去；勾选结果进入已选清单和底部打包，换搜索词后已勾选的构件保留（切换工作区时清空），未缓存版本会和 POM 依赖一样计为「未缓存」并在打包时跳过。

## [1.87.0] - 2026-12-24

### Changed

- **本地 Maven 仓库兜底行可选远程版本**：本地兜底行的版本下拉原来只列本地已缓存版本（例如 `epoint-designengine-api` 本地只有 `10.1.0-jakarta-beta` 一个选项，拉不到其它版本）。现在合并远程同坐标的完整版本列表并标注「未缓存」，选中未缓存版本可直接点 **拉取**；未缓存版本禁用 **打包** 并提示先拉取。拉取本地行时一并传递远程 jar 文件名（classifier）。

## [1.86.0] - 2026-12-24

### Fixed

- **远程搜索缺少旧版本**：Nexus 3 搜索接口只返回一页命中（按最新版本排序），`1.1.1-beta1` 这类旧版本根本不在结果里。现在对每个搜索命中构件再读一次 `maven-metadata.xml` 合并完整版本列表（排除 `-SNAPSHOT`，搜索词本身含 snapshot 时除外），远程版本下拉不再缺版本，默认版本也不会落到 SNAPSHOT。

### Added

- **本地仓库结果也可「拉取」**：本地 Maven 仓库区域的每一行新增「拉取」按钮，按当前选中版本从远程仓库重新拉取并覆盖本地 jar（同版本重建包也会更新构建时间），完成后自动刷新列表。

## [1.85.0] - 2026-12-24

### Added

- **三方依赖搜索支持本地仓库兜底**：关键词在 POM 直接声明的依赖里没有匹配时，会遍历本地 Maven 仓库目录按 `artifactId` / `groupId` / `groupId:artifactId` 查找已经缓存的构件，结果列在「本地 Maven 仓库」区域（含版本下拉、构建时间、打包），可发现 POM 未直接声明的传递依赖（如 `epoint-designengine-*`）。`POST /thirdparty-jars/search` 响应新增 `localMatches` / `localTotal` / `localTruncated` / `localRepositories` 字段。

## [1.84.0] - 2026-12-24

### Fixed

- **AI 请求报 `session_id_required`（400）**：DSH 的 DeepSeek 适配器只在 `llm.stream()` 传入 `sessionId` 时发送 `x-deepseek-harness-session-id` 请求头，网关要求必须携带。插件的所有 AI 调用（AI 提交说明、批量提交说明、AI 解决冲突、常用表 AI 分析、页面模拟 AI 生成数据）现在统一传 `sessionId`：优先取服务端最新会话 id，没有可用会话时退回本进程固定的 `codecommit-*` id。

## [1.83.0] - 2026-12-23

### Added

- **常用表支持「查库更新」**：每张表右侧新增「查库更新」，并从数据库重新读取字段结构与表注释后保存，已有 AI 业务说明保留。
- **批量查库更新**：常用表列表每行带复选框，工具栏新增「全选当前 / 取消全选」「清除选择」「查库更新（N）」，可一次刷新多张选中的表；数据库里找不到的表会在提示里列出且不覆盖原记录。
- 新增路由 `POST /common-tables/refresh`，服务方法 `refreshCommonTables`，数据库模块 `introspectSelectedTables`（按表名 + Schema 精确读取列信息与表注释）。

### Fixed

- **MySQL 文本结果集列数解析错位**：`lib/db-proto.js` 的 `MysqlClient.runQuery` 把列数长度编码值从偏移 1 解析（应为偏移 0），导致 MySQL 连接查询全部报「无法解析的结果集」。新增的假 MySQL 服务器测试覆盖了这条路径。

## [1.82.1] - 2026-12-23

### Changed

- 「常用表维护」数据库配置里的**数据库类型**改用插件统一的自定义下拉（`SearchableSelect`，支持 `searchable: false` 关闭搜索框），替换原生 `<select>`；触发框宽度与高度和同排输入框一致，带数据库图标、选项副标题（默认端口）和选中高亮。

## [1.82.0] - 2026-12-23

### Added

- **新 tab「常用表维护」**：按工作区（项目）维护常用表。
  - 页面主体是一个大搜索框，可按表名、注释、AI 业务说明、字段名实时过滤；每条表可展开看字段结构，支持手动新增 / 编辑 / 删除。
  - **链接数据库**（手动触发）：按项目配置数据库连接（Kingbase / PostgreSQL / MySQL，原生协议实现，无第三方依赖），连接后按使用频率取前 100 张表及字段，再用当前 DSH 默认模型分析每张表的业务用途并保存。
  - **检索代码**（手动触发）：扫描工作区 Java 实体类（Epoint `@Entity` + `super.getStr(...)` getter、MyBatis-Plus `@TableName`/`@TableField`、JPA `@Table`/`@Column`），用 Javadoc 与字段类型模拟出表结构；同名表以数据库来源为准，代码检索不会覆盖数据库结构。
  - 常用表保存在独立文件 **`common-tables.json`**（默认在同步仓库根目录，本地模式在 `~/.dsh-codecommit/`），与 `config.json` 分开存放，避免两个文件的修改互相覆盖；Git 模式下沿用 30 秒防抖自动提交 / 推送。
  - 数据库连接参数与密码仅保存在本机 `~/.dsh-codecommit/databases.json`，不进入 Git。
- **设置页展示所有同步文件**：新增「同步到 Git 的文件」清单，列出会进 Git 的 `config.json`、`common-tables.json` 以及仅本机的 `storage.json`、`databases.json`，并提示不建议修改路径和文件名。
- 新增路由 `GET /common-tables`、`POST /common-tables/save-table`、`POST /common-tables/delete-table`、`POST /common-tables/link-db`、`POST /common-tables/scan-code`、`GET /common-tables/database`、`POST /common-tables/database/save`、`POST /common-tables/database/test`。

### Fixed

- 实体类解析支持 `@TableField("列名")` / `@Column("列名")` 这种位置参数写法。

## [1.81.0] - 2026-12-23

### Added

- **代码查看支持鼠标侧键返回**：文件查看器里按鼠标侧键（返回键 / X1）现在和标题栏「← 返回」一致，回到 Ctrl+点击跳转前的位置，并阻止浏览器/外壳把侧键当成页面后退直接退出去。

### Fixed

- **Ctrl+左键点击方法无法定位声明**：修复两个问题：
  - Windows 下 Java 等 CRLF 文件里，`git grep` 输出行尾带 `\r`，解析正则把整行都丢掉了，导致定义查找返回空；现在先去掉行尾 `\r` 再解析。
  - 同类里的方法声明被其他模块/测试里的同名方法（如测试覆写）拖累成「多个候选」，只显示候选列表而不跳转；现在点击的标识符若在当前打开的文件中有声明，直接跳到该类/方法声明处，同名重载再按调用处的实参个数区分。同文件没有声明时才回到原来的候选列表。
  - 顺带修复接口方法 / 包级私有方法（无 `public` 等修饰符、返回泛型或数组）的 grep 正则字符类写法在 POSIX 下匹配不到的问题。

## [1.80.0] - 2026-12-23

### Added

- **设置页支持查看和切换 AI 模型**：新增「AI 模型」卡片，展示 DSH 当前默认模型（提供方 / 模型 / 推理强度）以及所有可用提供方和模型列表，可直接下拉切换并保存。切换写入 DSH 的 `agentDefaultModel` 默认选择，插件里的 AI 写提交说明（单个 / 批量）、AI 合并冲突、页面模拟 AI 模拟数据立即跟随新模型；提供方模型列表读取失败会显示原因，无法持久化的部署会明确提示而不是假装成功。
- 新增路由 `GET /ai/models`、`POST /ai/model`，服务方法 `aiModelCatalog()` / `setAiModel()`。

## [1.79.3] - 2026-12-23

### Changed

- **仓库列表改为按最近修改时间排序**：按每条仓库的「最近改动」时间（提交时间或未提交文件的最新 mtime，即列表里 半小时内 / 1 小时内 / 4 小时内 / 12 小时内 / 一天内 的依据）从新到旧排，最新操作过的仓库永远在最上面，方便直接打包/提交；同时刻再按改动文件数降序，其余保持路径顺序。没有改动记录的老仓库排在后面。

## [1.79.2] - 2026-12-23

### Changed

- **仓库列表排序：有改动的仓库优先排前面**：左侧仓库列表和批量提交面板里的仓库现在按改动量排序——有本地改动（含冲突）的仓库置顶，按改动文件数从多到少排，没有改动的仓库保持原来的路径顺序。找要提交的仓库不用再往下翻。

## [1.79.1] - 2026-12-23

### Fixed

- **页面模拟 AI 生成报「返回的模拟数据不是有效 JSON」**：原因是模型输出被 token 上限截断（如 position 7045）。现在：
  - 解析失败时自动回退到最后一个完整对象并补齐未闭合的括号，保留截断前已生成的完整数据行，结果里给出「AI 输出被截断，已保留前面完整的模拟数据」提示；
  - 模板卡片页生成条数 8 → 5，限制 `list` 1~2 子项、`piclist` 2 个键值对并要求文字简短；
  - `maxTokens` 从 8000 提到 10000。

## [1.79.0] - 2026-12-23

### Added

- **页面模拟：AI 生成模拟数据时同步模拟顶部分类标签数量（getTabNum）**：自动解析页面 `<li data-type="...">标题（<span id="ns-key"></span>）</li>` 分类标签与 `pageConfig` 里的 `getTabNum` 接口，AI 提示词要求状态字段只取标签值并覆盖多种状态；生成后自动写入 `actions.<action>.tabs` 规则，`getTabNum` 按列表数据实时统计各分类数量（含“全部”），切换/重新生成后 tab 上的 (0) 变为真实数字。
- **页面模拟：图片字段自动替换为像素占位图**：mock 响应里凡字段名是图片类（`img`、`imageUrl`、`productPic` 等，排除 `picname/picvalue/piclist/iconCls` 等非图片字段）的值，都会统一替换为 `/__mock/placeholder.svg?seed=...`；模拟服务按 seed 返回确定性的 5×5 对称像素块 SVG 占位图（浅色底 + 同色系像素块，不同商品颜色/图案不同），不再出现破图。`piclist` 里的规格键值保持原样。

## [1.78.2] - 2026-12-23

### Fixed

- **页面模拟路由语义修正（HTML 走路由替换，JS 不走路由）**：
  - HTML 页面按 `productPagePath` 链替换，最后一个命中的产品层生效（如 `sh` 覆盖 `mall`/`ecmall` 的同名页面）；带显式层名前缀的 URL（`/qytpframe_cs/mall/...`）直接取该层文件。
  - 静态资源（js/css/图片）不再按路由链取"最近的同名文件"：优先页面当前层（`sh` 自己的 `reorder.js` 等），缺失时回退到该层对应的原始产品层（`sh-mall` → `mall`），不会落到同路径的 `ecmall`/`szcg` 模块。
  - AI 模拟数据读取页面关联 JS（`./js/order.js`）同样按"页面层 → 原始产品层"查找，订单页现在读到的是 `mall` 模块的 `order.js`，模板绑定与字段识别一致。

## [1.78.1] - 2026-12-23

### Fixed

- **AI 模拟数据在 sh 模块订单页仍报「未检测到表格接口或模板列表绑定」**：`sh/purchasecontractordernew/order/order.html` 目录下没有 `order.js`，页面引用的 `./js/order.js` 实际由运行时按路由前缀在 `ecmall` 模块里找到。现在读取页面脚本时会按 `routePrefixes` / `resourcesDirs` 跨模块查找同名相对路径，能正常识别 `Util.render('#order-temp', data.goods)` 与 `pageConfig.getOrder`，生成 `goods` 订单数据。

## [1.78.0] - 2026-12-23

### Added

- **页面模拟 AI 模拟数据支持 Mustache 模板页（非 mini-datagrid）**：像订单管理这类用 `<script type="text/template">` 渲染卡片/列表的页面，之前点「AI 生成模拟数据」会报「未检测到表格接口」。现在会解析模板里的全部字段（含 `{{#list}}`、`{{#piclist}}` 等嵌套数组）与页面 JS 的 `Util.render('#模板', data.xxx)` 绑定，自动追溯 `pageConfig` 到 `dealRestfulUrl('action/method')`，把 `getOrder` 之类的接口配置成返回 `{ goods: rows, total, ... }` 的列表响应，并按模板字段生成带嵌套明细的模拟数据。
- 列表型 mock 动作支持自定义方法/响应字段：`actions.<action>.list` 可写 `method`、`root`、`sum`、`extra`，用于非 datagrid 页面（如 `getOrder` 返回 `goods`，并自动汇总 `orderamount`）。

## [1.77.0] - 2026-12-22

### Added

- **批量提交的 AI 提交说明**：多仓库批量提交面板新增「AI 写提交说明」按钮，读取勾选仓库里已选文件的改动差异、文件清单和最近提交，交给当前 DSH 模型生成一条所有仓库共用的中文提交说明并自动填入输入框；失败时在按钮下方显示原因。后端新增 `POST /api/codecommit/ai/batch-commit-message`（`{ jobs: [{ repo, paths }] }`）：最多取 12 个仓库，每仓库差异 3500 字符、总差异 28000 字符，超出会截断并在提示词中标注。

### Fixed

- **页面模拟样式丢失（页面变成裸 HTML / 显示错乱）**：
  - 剥离 `productPagePath` 前缀后，模块页面里的 `../../../frame/fui/js/cssboot.js` 等相对引用会落到服务器根路径（如 `/frame/fui/js/cssboot.js`、`/js/common_util.js`），或保留多余模块前缀（如 `/qytpframe_cs/ncmall/pages/js/common_util.js`）。现在静态资源查找会同时尝试根路径；带前缀但目录多一层的路径会逐段剥离，再到 `Html/`、`Html/pages/` 等框架目录兜底查找。
  - 页面目录下找不到文件时不再立即返回 404，会继续尝试框架/模块静态资源，全部未命中才返回 404。

## [1.76.0] - 2026-12-22

### Added

- **变更列表右键「打开文件」**：右键文件菜单新增首项「打开文件」，用系统默认程序直接打开工作区里的这个文件（等同在资源管理器里双击），不用先进差异查看器；冲突文件置灰并提示先解决冲突；原来的「查看差异」保留在第二项。
- 后端新增 `POST /api/codecommit/open-file`（`{ repo, path }`）：校验仓库与相对路径在仓库内、文件存在后交给系统默认程序打开（Windows 用 `start`，macOS 用 `open`，Linux 用 `xdg-open`），失败时返回原因由界面提示。

## [1.75.1] - 2026-12-22

### Fixed

- **批量 Maven install 弹窗内容被压扁、看不到失败原因**：
  - 弹窗主体改为子项不收缩（`flex: 0 0 auto`），仓库状态列表、输出目录/文件名、失败诊断和日志不再被压成细条，内容超出时整体滚动。
  - 弹窗加高（960px 宽、88vh 高），日志区最小 240px、最大 42vh，字号提到 11px。
  - 日志优先显示失败仓库的输出，日志栏标题注明「失败仓库：xxx / 当前日志：xxx」；构建结束且有失败时自动勾选「只看错误」。
  - 失败提示和打包结果里直接列出失败仓库名称，不用再展开找哪一行标红。

## [1.75.0] - 2026-12-22

### Added

- **文件页：修改时间筛选**：
  - 「修改时间」图例（半小时内 / 4 小时内 / 12 小时内 / 一日内 / 一日外）改为可点击按钮，点击后只列出对应时间段内修改的文件，再点一次或点「修改时间」「显示全部」取消。
  - 时间段按上限累计（如「4 小时内」包含半小时内的文件）；每档显示符合条件的文件数量；筛选可与路径关键词搜索叠加，并同步影响「全选筛选结果」。
  - 「修改时间」标题在无筛选时高亮；筛选生效时顶部工具栏出现「修改时间：xx」标签（带 × 清除），目录自动展开以便查看命中文件，空结果给出明确提示。

## [1.74.0] - 2026-12-21

### Added

- **页面模拟：AI 生成模拟数据**：
  - 选中页面后点「AI 生成模拟数据」：后端读取页面 HTML，提取 datagrid 的列字段名、列标题、
    勾选列 `trueValue/falseValue`、日期格式和搜索条件，交给当前 DSH 模型生成符合业务语义的
    中文数据（默认 14 行/数据集），写回 `datasets` 并保留原 `actions` 映射，自动补齐唯一主键、
    去重，保存配置并直接启动预览。
  - 新增 `lib/page-sim-ai.js`（`extractPageSchema` / `collectMockTargets` / `buildMockPrompt` /
    `parseAiMockResponse` / `generatePageSimMock`）与 `/page-sim/ai-mock` 接口；模型未配置、
    返回非 JSON、输出截断、数据集为空都会给出明确中文提示，不会写坏已有配置。
  - 前端「一键模拟启动」旁新增「AI 生成模拟数据」按钮（生成中禁用并显示进度，完成后提示
    行数、模型与预览地址），`lib/service.js` 抽出 `startPageSimPlan` 复用启动/端口顺延逻辑。
  - 新增 `test/page-sim-ai.test.js`（6 项）：列/搜索条件提取、提示词、JSON 解析与主键补齐、
    模型调用合并、未配置模型/空结果报错；用真实 `sh_category_list.html` 实测 headless 渲染
    出「钢材 / 水泥」两行模拟数据。

## [1.73.1] - 2026-12-21

### Fixed

- **页面模拟：自动读取工作区 `epointframe.properties` 与所有模块 `META-INF/resources` 没生效/看不到**：
  - `/page-sim/quick-start` 路由漏传 `workspace`，导致一键启动只扫页面附近目录：拿不到
    `epointframe.properties`（`routePrefixes` 为空、页面前缀没剥离）也扫不到其他模块的资源目录。
    现已把工作区传给服务端，自动解析前缀顺序（`projectPagePath` / `productPagePath`，多份配置优先
    `malltpframe`）并扫描全部模块 `META-INF/resources`。
  - `/page-sim/search` 新增工作区级 `routes` 检测结果（`routePrefixes` / `routeSource` /
    `resourcesCount` / `resourcesDirs`），搜索结果下方直接显示「已自动读取 …：路由前缀顺序 … ·
    N 个模块资源目录」。
  - 一键启动提示里显示识别到的前缀顺序、模块资源目录数量和来源文件；配置新增 `routeSource` 字段。
  - 高级设置新增可查看/编辑的「路由前缀顺序」「模块资源目录（每行一个）」「本地页面资源目录
    （assetsDir）」「框架静态资源目录（frameworkDir）」；已保存的旧配置在打开时会自动补齐这些字段。

## [1.73.0] - 2026-12-21

### Added

- **三方 JAR 包：本地搜索不到时自动到远程仓库里找**：
  - 搜索关键词在当前 POM 依赖列表里没有匹配（≥ 2 个字符）时，自动在 `settings.xml` / `pom.xml`
    配置的远程仓库里按名称搜索（Nexus 3 `service/rest/v1/search?name=*关键词*`，兼容 Nexus 2
    `service/local/lucene/search` 与 Maven Central `search.maven.org`），防抖 350ms，也可点
    「重新搜索远程」强制刷新。
  - 远程结果直接列出 `groupId:artifactId`、可用版本、来源仓库和本地是否已缓存；每行可 **拉取**
    （下载到本地 Maven 仓库）和 **打包**（拉到桌面 `更新包`）。支持用 `groupId:artifactId` 坐标
    直接查远程 `maven-metadata.xml`，账号 401/403、仓库不支持搜索等情况会明确提示。
  - 远程只发布了带 classifier 的 jar（如 `scanner-service:1.1.1` 只有 `-all.jar`）时，搜索结果与
    拉取都会识别并保存为本地标准文件名 `scanner-service-1.1.1.jar`；未指定文件名时标准 jar 404
    也会自动回退尝试 `-all.jar`，并提示实际下载的文件名。
  - 新增 `/thirdparty-jars/search` 接口、`searchRemoteThirdPartyDependencies` 与
    `pullLatestThirdPartyJar` 的 `fileName` 参数；新增对应回归测试。实测 `scanner-service`
    在 Nexus 找到 `com.epoint:scanner-service`（1.0.0 / 1.1.0 / 1.1.1），拉取 1.1.1 `-all.jar`
    成功并按标准名落盘。

## [1.72.1] - 2026-12-21

### Fixed

- **三方 JAR 包：本地明明有 jar，拉取却报 HTTP 404**：
  - 根因：项目 POM 声明的 `com.epoint.shell:epoint-shell-smsverifycode` 在远程 Nexus 只发布到 `2.1.0`
    / `2.2.0-SNAPSHOT`，`2.1.0-sp1` 只发布在 `com.epoint.frame:epoint-shell-smsverifycode` 下；本地
    `com/epoint/shell/.../2.1.0-sp1` 是实际坐标为 `com.epoint.frame` 的包（其 POM 内 groupId 即为
    `com.epoint.frame`）。之前拉取只按项目声明的 groupId 请求，于是 404，而且报错只打印仓库根地址
    `.../public/ → HTTP 404`，看起来像仓库地址坏了。
  - 修复：目标版本在声明坐标的远程版本列表里不存在时，读取本地已安装 POM 声明的其他 groupId 并检查
    远程，命中目标版本就改从该坐标下载（jar 仍保存到原依赖坐标目录），返回 `sourceGroupId` 与提示；
    失败时报错写明远程版本数量/版本线最新、尝试过的完整 jar 地址与状态码，并说明「本地有 ≠ 远程有」。
  - 拉取弹窗在指定版本不在远程版本列表时直接给出提示，不再让人误以为远程一定有。
  - 实测：`com.epoint.shell:epoint-shell-smsverifycode:2.1.0-sp1` 自动改从 `com.epoint.frame` 拉取成功
    （4.45MB，构建时间 `2026-11-20 09:36:40.344`）；新增对应回归测试。

## [1.72.0] - 2026-12-21

### Added

- **页面模拟兼容 Epoint 路由：自动读取 `epointframe.properties` 的 `projectPagePath` / `productPagePath`**：
  - 页面 URL 不再带产品前缀：`META-INF/resources/sh/materialmanage/materialcode_list.html` 自动识别为
    `/qytpframe_cs/materialmanage/materialcode_list.html`（`sh` 属于 `productPagePath=ztb,qy,szcg,mall,gzmall,ecmall,sh`
    时会被剥离），修复了访问路径多出一段 `sh` 的问题。
  - 资源按路由顺序查找：`/qytpframe_cs/<path>` 依次尝试 `ztb/gzmall/mall/ecmall/sh` 等前缀下的
    `META-INF/resources`，命中第一个；已选页面所属模块优先；`frame/fui` 共享框架资源始终走 `Html/frame/fui`，
    避免被模块里的旧版 `szcg/frame/fui` 等副本覆盖导致页面裸样式。
  - 新增 `parseRoutePrefixes`、`findWorkspaceRoutes`；配置持久化 `routePrefixes` 与 `resourcesDirs`，
    高级设置保存/启动时原样带回；`deriveBasePathForDir` / `planPageLocation` 支持路由前缀剥离，
    旧配置里的带前缀 `basePath` 会按新规则自动重算。
  - headless Chrome 实测 `materialcode_list.html` 在 `/qytpframe_cs/materialmanage/...` 下正常带样式渲染，
    `page_load` mock 正常返回；新增路由剥离、前缀顺序与路由资源查找测试。

## [1.71.1] - 2026-12-21

### Fixed

- **页面模拟：搜索结果全是备份目录页面、选中后显示「URL 前缀 未识别」且按钮是灰的**：
  - 搜索会扫进 `cherry_backup_*`、`backup_old`、`*_bak` 等备份目录，且浅层备份页排在深度较深的真实模块页前面；
    现在遍历时直接跳过备份目录，并给 `META-INF/resources` 下的可部署页面加排序权重。
  - 结果列表只显示能一键启动的页面（`ready`），文档、静态页等无法推导访问路径的页面隐藏并提示数量；
    自动选中优先落到可启动页面。
  - 自动配置卡片把「URL 前缀 未识别」改成直接显示可访问的「访问路径」，不可启动时用一句人话说明原因。

## [1.71.0] - 2026-12-21

### Changed

- **页面模拟预览直接带样式：本地读取 FUI 框架资源 + 自动生成 jsboot，不再靠上游环境**：
  - `buildAutoPageConfig` 自动推导 `assetsDir`（页面所在 `META-INF/resources`，提供模块 `common/`、图片等）
    与 `frameworkDir`（工作区里的 `Html/frame/fui`，提供 miniui / frame / 主题 / 字体）；`/qytpframe_cs/frame/...`、
    模块内 `../frame/fui/...`、`/qytpframe_cs/pages/...` 都本地直出，`/rest/resource/jsboot` 由本地
    `jsboot.js` 生成（带 `EpFrameSysParams` 兜底与 `${THEME}` 等占位符替换），不再请求上游。
  - 跨项目不再沿用旧 `upstream`（按 URL 前缀前两段判断是否同一模块），避免把旧环境地址套到新项目导致资源 404/302。
  - 新增 `deriveAssetsDir`、`findFrameworkDir`、`substituteBootVars`；配置持久化 `assetsDir` /
    `frameworkDir`，高级设置保存/启动会原样带上；高级设置上游提示改为「一般留空」。
  - headless Chrome 实测：`hnshProject_Mock` 的 `orderreview_list.html` 一键启动后以正常 FUI/miniui
    样式渲染（表格、分页、查询按钮、主题 CSS 全部 200），mock 接口正常返回。
  - 新增测试覆盖资源目录推导、框架目录查找、跨项目 upstream 不继承、本地 cssboot/jsboot 与模块 CSS 200。

## [1.70.2] - 2026-12-21

### Fixed

- **页面模拟：大工作区搜不到真实页面（`orderreview_list` 返回 0 个）**：页面搜索的文件数上限 1600 太小，
  `hnshProject_Mock` 这类含 2500+ HTML（大量模块目录）的工作区会在扫到 `dzjy-mall` 之前就截断，且界面不提示。
  现在上限提升到 8000 个 HTML / 64MB 读取预算 / 9 秒，目录深度上限 20；返回 `scanTruncated` 区分「结果数量被截断」
  与「扫描提前中断」，0 结果或范围提示里会明确说明是否未扫完。新增 1700+ 文件工作区的回归测试。

## [1.70.1] - 2026-12-21

### Fixed

- **页面模拟：切换工作区后搜索结果仍是旧目录的页面**：`PageSimPane` 之前只在首次挂载时按已保存配置的
  `pagesDir` 搜索一次，且结果存在全局记忆里，切换工作区不会更新。现在搜索范围跟随当前工作区：工作区变化时
  清空旧结果、旧关键词与选中项，并自动重新搜索当前工作区页面；范围提示同步显示当前工作区路径。

## [1.70.0] - 2026-12-21

### Changed

- **页面模拟改成傻瓜式：搜索页面 → 一键模拟启动，自动填好全部参数**：
  - 新增页面搜索与自动识别：`searchPageSimPages` 在工作区（或指定页面目录）里按文件名 / `<title>` /
    路径关键词搜索 `.html`，跳过依赖与构建目录，返回页面标题、绝对路径、自动推导的 `pagesDir`、
    `basePath`、`gridId`、接口列表和是否可复用已有 mock。
  - 新增 `deriveBasePathForDir`（`META-INF/resources` → `/qytpframe_cs/...`、webapp/static 目录映射）、
    `detectPageMeta`（读取 `<title>`、`epoint.initPage` 与 `/rest/...` 接口、datagrid id）和
    `buildAutoPageConfig`（生成完整配置；页面位于已配置目录且已有 mock 数据时直接复用，否则自动生成空数据集规则）。
  - 新增服务层 `searchPageSim` 与 `quickStartPageSim`：一键保存自动配置并启动服务，默认 `9099` 端口被占用时
    自动顺延到下一个可用端口并回写；路由 `POST /page-sim/search`、`POST /page-sim/quick-start`。
  - 前端 `PageSimPane` 重写为搜索框 + 结果列表 + 自动配置摘要卡 +「一键模拟启动」；原手动表单收进
    「高级设置」折叠区默认隐藏；预览区保留页面切换、查询参数、刷新、新窗口打开、尺寸预设和请求日志。
  - 新增 `test/page-sim-auto.test.js` 4 项：路径/HTML 自动识别、关键词搜索、复用与自动生成 mock、服务层
    端口顺延一键启动并访问页面与 mock 接口。
  - README 更新页面模拟章节与该功能一览描述。

## [1.69.0] - 2026-12-21

### Added

- **第五个 tab「页面模拟」：本地模拟真实页面展示（不依赖 Java 后台）**：
  - 新增 `lib/page-sim.js`：`createPageSimServer` 启动本地 HTTP 服务，按 URL 前缀直接读页面目录里的
    `.html`/静态文件（防目录穿越）；把 `/rest/<action>/<method>` 交给声明式 mock 引擎（`datasets` +
    `actions`：`list` 支持 `page_load` 初始 datagrid 与 `getDataGridModel` 分页、`detail` 按
    `RowGuid` 等参数取详情、`commands` 按 `cmdParams` 校验与更新内存数据集，支持 `$参数名`/`$now`
    占位符）；其余 `/qytpframe_cs/` 请求反代到配置的上游并把 200 响应按 URL 缓存到
    `~/.dsh-codecommit/page-sim-cache/`，失败回 502 并记录日志。
  - `listMockPages` 扫描页面目录（最多两层、`.html/.htm`、读取 `<title>`）；`readPageSimConfig` /
    `savePageSimConfig` / `parsePageSimMock` 读写校验 `~/.dsh-codecommit/page-sim.json`；日志保留最近
    160 行并追加写入 `~/.dsh-codecommit/page-sim.log`；`openPageSimUrl` 仅允许打开当前运行服务下的地址。
  - 服务层新增 `pageSimStatus`、`savePageSim`、`startPageSim`、`stopPageSim`、`scanPageSimPages`、
    `openPageSim`，路由新增 `POST /page-sim/{status,save,start,stop,pages,open}`；运行时在插件后端进程内
    存活（刷新窗口不断开），重复启动先停旧实例，停止清空内存 mock 改动。
  - 前端新增顶部第 5 个 tab「页面模拟」与 `PageSimPane`：左侧配置（页面目录、URL 前缀、上游地址、端口、
    表格控件 ID、模拟规则 JSON、保存/扫描页面），右侧 iframe 预览（页面下拉、查询参数、刷新、新窗口
    打开、自适应/1440/1280/768/390 尺寸预设）、运行状态与请求数/缓存命中数、可展开请求日志；启动/停止
    按钮、错误与成功提示。
  - 新增 `test/page-sim.test.js` 4 项测试：配置读写与校验、页面目录扫描、页面直出/目录穿越拦截/列表与
    详情 mock/命令更新与校验/重启还原、上游代理缓存/404/502 与未配置上游提示。
  - README 新增「页面模拟」章节与功能一览条目。

## [1.68.0] - 2026-12-18

### Added

- **三方 JAR 包新增「已选清单」侧栏**：勾选依赖后，列表右侧会出现一份已选小清单，逐项显示
  `artifactId` 与所选版本，每项带 **去除** 按钮可单独移除；未缓存的版本以警示色标出，头部显示已选数量与体积。
- 搜索/过滤只影响下方依赖列表，已选清单不受影响：换个关键词继续勾选时，之前勾的依赖仍留在清单里；
  底部 **打包到更新包** 始终只打包这份已选清单的内容。
- 清空勾选、切换工作区或重新检测后已选清单自动同步；窄屏（≤1080px）下清单折到列表上方显示。
- 纯前端改动（`client.js`），刷新/重开窗口即可生效。

## [1.67.0] - 2026-12-18

### Changed

- **三方 jar 打包默认输出到桌面上的「更新包」文件夹**：不再直接把
  `三方jar包_年月日-时分.zip` 散落在桌面上，而是写到 `桌面/更新包/` 下（目录不存在会自动创建），
  同分钟重复打包的 `-2` 后缀与同名加 group 前缀规则不变。`lib/third-party-jars.js` 新增导出
  `resolveThirdPartyPackDirectory(directory)`（空值 → `~/Desktop/更新包`，相对路径仍相对用户目录），
  `packThirdPartyJars` 用它解析输出目录。
- 界面文案同步：底部按钮改为 **打包到更新包**，标题、悬停提示、介绍文字与 toast 均指向桌面「更新包」。
- `test/third-party-jars.test.js` 增加默认目录解析测试。

## [1.66.0] - 2026-12-18

### Added

- **三方 jar 包支持「重新拉取同版本重建包」**：
  - 拉取弹窗默认改为 **重拉当前版本**（例如 `3.3.2-sp1`）：不再因为远程同时存在 `3.3.2` /
    `3.3.2-sp2` 这类版本号更大的包就自动改拉别的版本；远程同版本重新构建（sha1 变化）时会覆盖本地
    jar 与 pom，内容一致则提示已是最新。
  - 弹窗里的远程版本标签改为可点击按钮：点任一版本（如红框里的 `3.3.2-sp1`）即把目标固定为该版本，
    标签显示「将拉取」并高亮；快捷按钮新增 **重拉当前版本**，仍保留 **当前系列**（取版本线最新）与
    **全局最新** 两种升级方式，修改版本线输入框或切换全局会清除指定版本。
  - 后端 `pullLatestThirdPartyJar` 在 `preferLatest: false` 且未传 `series` 时固定拉取请求的版本，
    返回值新增 `exact: true`；`POST /thirdparty-jars/pull` 继续透传 `preferLatest`。
  - `test/third-party-build-pull.test.js` 增加按指定版本重拉重建包的测试（远程还有 sp2/sp10/10.x 时仍
    拉 `3.3.2-sp1`，重建后覆盖、内容不变提示已是最新）。

## [1.65.0] - 2026-12-18

### Added

- **三方 jar 包支持按版本线拉取最新包**：
  - `lib/third-party-jars.js` 新增 `versionSeriesOf`、`normalizeVersionSeries`、`matchesVersionSeries`
    与 `fetchRemoteVersions`：版本线按数字系列匹配（`3.3.2` 匹配 `3.3.2-sp1 / 3.3.2-sp2`，不匹配
    `3.3.20`；`3.3.2-sp1` 不匹配 `3.3.2-sp10`；空版本线匹配全部），`fetchRemoteVersions` 返回远程版本
    总数、全局最新、匹配列表与匹配内最新版本。
  - `pullLatestThirdPartyJar` 新增 `series` / `global` 选项：带 `series` 时只在该版本线内取最新版本（无匹配
    报 `THIRDPARTY_REMOTE_SERIES_NOT_FOUND`）；只传 `version` 时默认留在该版本的系列内升级
    （`3.3.2-sp1 → 3.3.2-sp10`，不再跳到 `10.1.1-SNAPSHOT`）；`global: true` 才取全局最新。返回值补充
    `series`、`seriesLatest`、`global`。
  - `compareVersions` 的版本 token 拆分为字母/数字（`sp10 → sp, 10`），修正 `sp10` 被排到 `sp2` 之前的问题。
  - 前端 **拉取最新** 改为弹窗：可编辑版本线（默认当前版本的数字系列）、快捷切换当前系列 / 全局最新、
    勾选忽略版本线，弹窗先预览远程版本（总数、全局最新、版本线匹配数与匹配列表、最新标记），确认后拉取；
    路由新增 `POST /thirdparty-jars/versions`，`POST /thirdparty-jars/pull` 透传 `series` / `global`；服务层
    新增 `thirdPartyVersions`。
  - `test/third-party-build-pull.test.js` 新增 2 项测试：版本线匹配边界、远程版本列表与按版本线 / 指定
    系列 / `global` 拉取及无匹配报错。

## [1.64.0] - 2026-12-18

### Added

- **三方 jar 包支持识别构建时间、重新拉取最新 jar 与版本/构建时间要求检查**：
  - 新增 `readJarBuildInfo`（`lib/third-party-jars.js`）：读取 jar 内 `META-INF/MANIFEST.MF` 的
    `Build-Time` 等构建时间字段，依次回退 `build-info.properties`、`pom.properties` 生成时间注释、
    jar 条目时间；支持 `yyyy-MM-dd HH:mm:ss.SSS`、ISO 8601（带时区）、Java `Date.toString()`、
    时间戳与 `yyyyMMdd-HHmmss` 等格式，`jar-source.js` 的 zip 索引补充条目时间字段。
  - 扫描结果中每个已缓存版本附带构建时间、来源、Git 提交与分支；页面在版本下拉框下方显示构建时间。
  - 新增 `pullLatestThirdPartyJar`、`resolveRemoteRepositories`、`parseMavenSettings`、
    `parsePomRepositories`：从 settings.xml / pom.xml 收集远程仓库并应用镜像、读取明文账号密码或 URL
    凭据，无配置时回退 Maven Central；查询 `maven-metadata.xml` 自动升级到最新版本，同版本重新下载并
    校验 `.sha1`，远程重新构建过则覆盖本地 jar 与 pom，否则返回「已是最新」。
  - 新增依赖要求规则（`~/.dsh-codecommit/third-party-requirements.json`）：可为依赖设置最低版本和
    最早构建时间（如 `epoint-sso-authenticator` 版本 ≥ `3.3.2-sp1` 且构建时间不早于
    `2026-10-12 11:23:12`）；列出「满足 / 不满足 / 未缓存」徽标、不满足原因和顶部统计，「设置要求」
    弹窗可保存或删除规则。
  - 前端三方 jar 页面每行新增 **拉取最新**、**设置要求** 按钮和构建时间显示；路由新增
    `POST /thirdparty-jars/pull`、`POST /thirdparty-jars/requirements`；服务层新增 `pullThirdParty`、
    `thirdPartyRequirements`。
  - 新增 `test/third-party-build-pull.test.js` 6 项测试：时间格式解析、jar 构建时间识别与回退、要求
    合规检查、规则保存/删除/校验、远程仓库与镜像解析、同版本重新构建覆盖与升级到新版本。

## [1.63.0] - 2026-12-18

### Added

- **提交记录右键回滚**：在「提交记录」里右键任意提交，弹出「回滚提交」对话框，会先检查仓库状态，给出可用的回滚方式与不可用原因：
  - **撤销改动（新建反向提交）**：`git revert`，不改写历史，适合已推送的提交；冲突时进入冲突页继续处理。
  - **撤销此次提交（改动保留到工作区）**：仅未推送的最新提交可用，`git reset --mixed HEAD~1`，改动留在工作区。
  - **回滚到此提交（之后改动保留在工作区）**：`git reset --soft <hash>`，之后提交的改动变成暂存区改动；要求工作区无未提交的跟踪文件改动。
  - **回滚到此提交（丢弃之后的提交）**：`git reset --hard <hash>`，执行前自动创建 `codecommit-backup-<时间>` 备份分支，并先 `git stash --include-untracked` 保留未提交改动；只回滚本地不强推。
  - 安全限制：提交不在当前分支、存在进行中的变基/合并/优选/回滚、合并提交无法 revert、根提交无法撤销、最新提交已推送时不能改写历史，都会禁用对应选项并给出提示。
  - 新增 `lib/git.js` 的 `gitCommitRollbackPlan` / `gitRollbackCommit`，服务层 `rollbackPlan` / `rollbackCommit`，路由 `POST /commit-rollback/plan`、`POST /commit-rollback`。
  - 新增 `test/git-rollback.test.js` 6 项测试覆盖四种回滚方式、冲突处理、备份分支/自动暂存、跨分支与已推送限制及服务层调用。

## [1.62.0] - 2026-12-18

### Added

- **新增「三方jar包」tab**：顶部导航新增工作区依赖检测页签。
  - 后端 `lib/third-party-jars.js` 扫描工作区所有 `pom.xml`，解析 `properties`、父 POM 与
    `dependencyManagement` 版本，跳过 `test` 依赖和工作区内部模块，聚合每个三方依赖被哪些项目使用。
  - 从配置的本地 Maven 仓库 / 工作区各级 `settings.xml` / `~/.m2/repository` 枚举每个依赖已缓存
    的版本，区分声明版本与本地额外版本；不可用的版本标记为未缓存。
  - 前端支持搜索依赖 / groupId / 项目 / 版本，下拉选择版本，单行打包或勾选多个一键打包为
    `桌面/三方jar包_YYYYMMDD-HHmm.zip`（zip 内平铺 `artifactId-version.jar`，同名加 group 前缀，
    同分钟重复不覆盖）；缺失版本跳过并提示，结果可打开所在位置。
  - 新增路由 `POST /thirdparty-jars`、`POST /thirdparty-jars/pack`；新增
    `test/third-party-jars.test.js` 覆盖依赖解析、版本聚合、zip 打包、缺失与非法坐标校验。

## [1.61.1] - 2026-12-17

### Fixed

- **文件页看不到新增/刚修改的文件**：文件列表原先只在切换仓库时加载一次，之后再进「文件」页或自动扫描都不会重新读取。现在：
  - 每次工作区扫描完成（25 秒自动刷新、手动刷新、保存文件后）都会静默重读文件列表；
  - 重新打开「文件」页、窗口重新获得焦点时也会静默刷新；
  - 刷新时保留路径筛选、目录折叠和已勾选文件，只剔除已不存在的勾选项。

## [1.61.0] - 2026-12-17

### Changed

- **打包改为先选修改时间段**：点「打包到桌面」不再直接按修改时间分桶，而是弹出时间范围选择：
  **全部打包**，默认时间 **30 天 / 15 天 / 7 天 / 3 天 / 1 天 / 12 小时 / 6 小时 / 1 小时**，
  以及 **任意时间段**（自选开始/结束时间，可只填一端，按本机本地时间比较文件 mtime）。每个选项上
  实时显示当前已选文件中命中的数量，确认后只把满足修改时间范围的文件平铺复制到
  `桌面/前端_YYYYMMDD-HHmm/`（保留仓库相对路径与原修改时间）。
- 后端 `service.packFiles` 改为接收 `since` / `until` 时间戳边界（`[since, until]` 闭区间，
  都可省略表示全部），返回 `filteredOut` / `missingCount`；时间段内无文件时报
  `PACK_FILES_OUT_OF_RANGE` 且删除空目录；删除按修改时间分桶的 `groupMtime/buckets` 逻辑。
  `test/files-pack.test.js` 覆盖相对时间过滤、任意时间段、全部打包、重复不覆盖、时间范围校验与
  越界路径跳过。

## [1.60.0] - 2026-12-17

### Added

- **文件列表勾选并打包到桌面**：仓库「文件」tab 的文件树支持勾选文件和目录（目录三态勾选，勾目录即
  选中其下全部文件；顶部新增「全选」与「清空勾选」，有筛选词时全选只作用于筛选结果）。点击
  **打包到桌面** 后，把勾选的文件复制到 `桌面/前端_YYYYMMDD-HHmm/`：
  - 默认 **按修改时间分组**：分别放进 `半小时内` / `4小时内` / `12小时内` / `一日内` / `一日外`
    子文件夹，文件保留仓库相对路径与原修改时间，方便只更新前端最近改过的文件；可取消勾选直接按
    原目录结构打包。
  - 不存在的文件会跳过并提示数量；同分钟重复打包自动生成 `-2` 等后缀，不覆盖上一份；结果提示里
    可一键「打开文件夹」。
  - 后端新增 `POST /files/pack`、`service.packFiles`；`test/files-pack.test.js` 覆盖修改时间分桶、
    路径保持、mtime 保留、重复打包不覆盖与越界路径跳过。

## [1.59.0] - 2026-12-17

### Added

- **隐藏仓库**：左侧仓库列表右键新增「隐藏仓库 / 取消隐藏仓库」。隐藏的仓库从列表、全选与批量操作中
  移除；隐藏当前选中的仓库时自动切到下一个可见仓库。列表上方新增「展示隐藏仓库（N）」开关，打开后
  隐藏仓库以虚化 +「已隐藏」标签显示，可正常操作或右键取消隐藏。
- **隐藏仓库 / 无需优选随配置同步到 Git**：`hiddenRepos` 与 `skips` 并入配置文档（与 `global` /
  `workspaces` 同一个 JSON），本地 / Git 仓库模式切换时一起迁移，保存 Maven 配置不会覆盖它们。
  Git 模式下修改这两项后写入配置文件，但 commit / push 采用 **30 秒防抖**：30 秒内再次修改或撤销
  （例如误点隐藏马上取消）会重置计时，内容回到原样时不会产生任何提交；列表上方显示「待同步」提示，
  「立即同步」会取消等待并立即提交。旧的 `~/.dsh-codecommit/skips.json` 首次读取时自动导入并重命名为
  `.migrated`。
  - 后端新增 `GET/POST /hidden-repos`、`configStore.hiddenRepos/setHiddenRepo/skipsFor/toggleSkip/importSkips`、
    `service.hiddenRepos/setRepoHidden`，`/skip-commit` 返回同步状态；`test/config-prefs.test.js` 覆盖
    持久化保留、30 秒防抖合并提交、取消后不提交和旧标记迁移。

## [1.58.1] - 2026-12-17

### Fixed

- **切换插件后状态被重置回首页**：DSH 切到其他插件入口（如「工作台」）时会卸载本面板的组件，原来所有
  `useState` 都丢在组件里，切回来就回到「文件搜索」首页，正在进行的批量任务也被中断。
  - 新增模块级 remembered 状态存储（`useRemembered` / 外部 store）：跨卸载/重挂保持
    `view / tab / 选中仓库 / 仓库搜索 / 变更筛选 / 勾选文件 / 批量勾选`，以及所有打开中的弹窗
    （变更对比、冲突段选择、AI 建议、忽略、分支、优选、Maven、更新分叉、确认框等）和文件查看器
    （搜索、Maven 预览、仓库文件预览三条入口，含跳转历史与「← 返回」栈）。
  - 页面内组件同样保留：搜索页的搜索词/模式/结果、提交记录的列表与选中提交及筛选、仓库文件树的
    筛选与折叠、变更列表的筛选/树形展开状态、Maven 配置页未保存的表单编辑。
  - 重新挂载时不再把工作区扫描结果和仓库选择清空，只静默刷新一次扫描；只有切换工作区或切换仓库
    才真正重置对应选择。
  - 批量同步分支（`BatchSyncDialog`）和批量优选（`BatchPickDialog`）的任务循环移到模块级/脱离组件
    生命周期：切走期间继续执行并在后台写回进度，切回来看到实时进度条与结果；批量优选勾选、筛选结果
    与冲突停在哪个仓库也保留，只有点「关闭」才会停止正在跑的优选并在当前仓库完成后停下。
  - 查看器保留未保存的编辑草稿和阅读滚动位置；重新进入时不再跳到文件顶部/目标行覆盖已读位置。
  - 单仓库「优选」弹窗（`CompareDialog`）切走再回来保持分支、对比结果、筛选与已勾选提交；显式关闭
    或优选完成后才清空。
  - 显式关闭后清理对应弹窗记忆，下次打开仍是全新的流程（不会看到上次的完成态）。

## [1.58.0] - 2026-12-17

### Added

- **配置同步到 Git（设置页）**：Maven 配置不再只能存本机 `~/.dsh-codecommit/config.json`，
  可在「设置 → 配置同步到 Git」把存储方式切到 Git 仓库（与工作台数据 Git 同步类似的模式）：
  - 支持仓库地址、本地目录（默认 `~/.dsh-codecommit/repo`）、分支、配置文件名（仓库根目录 `.json`）、
    提交人姓名/邮箱、提交说明、同步时自动 push 开关；仓库目录不存在时自动创建（远端有提交 clone，空仓库 init）。
  - 保存配置即写入仓库 JSON → `git add -A` → commit → 按开关 push；没有变化跳过提交。
  - 首次切换时：仓库里没有配置文件就把当前本机配置搬进去；仓库里已有 `config.json`（第二台机器加入同一
    仓库）则沿用仓库现有配置，避免被本机默认值覆盖。
  - 提供「测试连接」（只读检查 git / 目录 / 远端，不落盘）与「立即同步」；设置页状态徽标
    `本地配置 / 待同步 / 已同步 / 已提交 / 已推送 / 同步失败`，并记录上次同步时间、commit、分支。
  - 同步设置单独存本机 `~/.dsh-codecommit/storage.json`；凭据走本机 git 配置，插件不保存密码；
    推送失败时配置仍保留在本地仓库文件，界面提示失败原因。
  - 新增 `lib/config-sync.js`（存储设置规范化 / 本地存储 + git clone/init/commit/push/ls-remote）、
    `POST /config/test`、`POST /config/sync`、`configStore` 支持按存储模式解析读写路径；
    `test/config-sync.test.js` 覆盖设置校验、路径切换、本地/远端 git 提交推送及第二台机器沿用现有配置。

## [1.57.1] - 2026-12-17

### Fixed

- **Ctrl+点击方法找不到 jar 里的定义**：`NcMallProductDetailFetcher` 里 `api.getToken(...)` 明明在
  `ztb-mall-service` 依赖 jar 中（`StandardApi.getToken`），却提示「工作区源码和本地 Maven 依赖 jar 里都没有」。
  - 根因一：工作区未单独配置时只用了全局 `~/.m2/repository`，而项目实际本地仓库是
    `settings.xml` 里的仓库（如 `D://.szcgm2//repository` / `D://.szcgm2_hs//repository`）。
    现在会收集当前仓库向上各级的 `settings.xml`（含 `mall-git-tool/settings.xml`、`.mvn/settings.xml`）、
    当前有效配置、其他工作区配置的 `localRepository`，前一个仓库没命中才尝试下一个。
  - 根因二：逐个 jar 串行读中央目录，数千个 jar 一次查找要 1 分钟以上。现在 32 路并发读取 +
    30 秒内索引复用，冷查找约 2~3 秒、热查找毫秒级。
  - 同一类在多个版本 jar（如 `-SNAPSHOT` 与 release）中重复命中时按 FQCN 去重，优先 release，
    只返回一个结果，Ctrl+点击可直接跳转到方法声明行。
  - jar 反编译源码内继续 Ctrl+点击 `this.foo()` / `foo()` 时按当前类（`jarEntry` 或源码的
    class/interface 声明）定位同类方法；`/definition` 新增 `jar` / `jarEntry` 透传，服务端回读当前反编译源码做接收者推断。
- **跳转后可以回来**：文件查看器维护导航栈，标题栏新增「← 返回」按钮，可按 `Alt+←` 回到上一处
  （主面板、Maven 文件预览、搜索页三个查看器入口统一生效）；关闭查看器清空导航栈。

## [1.57.0] - 2026-12-17

### Added

- **Ctrl+点击支持方法跳转与三方 jar 反编译**：
  - 工作区源码找不到定义时，自动到本地 Maven 仓库依赖 jar 中查类并反编译为 Java 源码，在查看器里只读预览（标题标明 jar 名），仍可继续 Ctrl+点击跳转。
  - 方法调用（`FrameLesseeContextManager.initSkipFlagWithoutWeb(...)`、`user.getDanWeiGuidFromCookie(...)`）会从调用行 + 文件 import / 局部变量声明推断接收者类，进入 jar 后直接定位到方法声明行。
  - 反编译器探测：IntelliJ IDEA 自带 Fernflower（常见安装目录 / Toolbox）、`DSH_CODECOMMIT_DECOMPILER_JAR` 环境变量覆盖；同目录 `-sources.jar` 优先读源码；没有反编译器时退回 `javap -p -c` 字节码反汇编。反编译结果缓存到 `~/.dsh-codecommit/decompile-cache/`。
  - 接口方法、包级私有方法（无修饰符）也会识别为方法定义。
  - 新增 `/jar/source` 接口与 `readJarSource` 服务方法；`/definition` 增加 `lineText` / `virtualPath` 参数。
  - 新增 `test/jar-source.test.js`（zip 读取、接收者类推断、方法/类型行定位、jar 兜底查找）与方法识别用例。

## [1.56.1] - 2026-12-17

### Fixed

- **批量优选倒序执行（严重）**：`gitBranchCompare` 返回的提交列表是新→旧（界面阅读顺序），对比页与批量优选直接按该顺序
  把哈希传给 `/cherry-pick`，`gitCherryPick` 又原样拼进 `git cherry-pick ...batch`，导致先套新提交、后套旧提交，
  旧提交覆盖新提交（2026-12-17 sh-mock 事故：7 个提交按 7→…→1 倒序，1 最后套用把 2~5 的修复覆盖回去，并产生重复选入）。
  - 服务端 `gitCherryPick` 现在先按提交时间升序排队（`git rev-list --no-walk=sorted --reverse`），
    再做父→子拓扑修正，保证父提交永远先于子提交套用；分批执行仅在排序之后切分 argv。
  - 返回的 `picked` 为实际应用顺序；对比页 / 批量优选 / 冲突恢复队列的调用方都自动受益。
  - 新增回归测试 `test/cherry-order.test.js`：新→旧输入 + 同秒时间戳场景，结果日志顺序与最终文件内容正确。
- 说明「已优选却仍在待优选列表」：倒序导致的已选入提交与源提交 patch 不一致（甚至被旧提交覆盖掉部分改动），
  `git cherry`、同标题内容相似度、最终 blob 比对三路检测都无法认定，因此仍被列为待优选；顺序修好后正常优选可被识别。

## [1.56.0] - 2026-12-17

### Added

- **中间合并结果按来源着色**：相对共同祖先只在当前分支改动的行标浅绿并带左色条，只在传入分支改动的行标浅蓝，
  两侧同样改动标中性色；冲突块沿用来源色；顶部图例新增「→ / ← 中间已引用此侧」。
- **左右栏引用箭头**：中间结果引用了哪一侧的行，该侧行号前显示 `→`（当前分支）/ `←`（传入分支）并加深本侧颜色；
  冲突块选择「采用当前 / 采用传入 / 两侧都保留」后相应侧整段切换成本侧色 + 箭头，未采用侧仍保持琥珀冲突色；
  侧栏头部显示该侧被引用的行数。

## [1.55.1] - 2026-12-17

### Fixed

- **冲突页底部操作栏真正固定可见**：此前依赖页面滚动容器的 `sticky`，但整文件三栏改成内部滚动后外层不滚动，操作栏仍会被顶出屏幕。
  现在把操作栏移出滚动区，`.cc-conflict-body` 改为纵向 flex（内部 `.cc-conflict-inner` 滚动），操作栏作为底部常驻浮动卡片固定在面板底部，
  放大模式下同样生效；三栏或冲突块怎么滚都能直接点到「全部采用传入并应用 / 仅应用 / 应用并标记已解决」。

## [1.55.0] - 2026-12-17

### Added

- **三栏同步滚动**：当前分支 / 合并结果 / 传入分支任一栏滚动（垂直 + 水平）时按可滚动比例联动另外两栏，对照代码不用手动跟。
- **冲突项导航条**：三栏上方新增「上一处 / 下一处」按钮与 `冲突 N / M` 计数，点击后中间栏平滑滚到对应冲突段并高亮当前操作条。
- **变化 vs 冲突分色**：
  - 变化（相对共同祖先 base 的行，LCS 行级 diff）：当前分支浅绿、传入分支浅蓝；
  - 冲突段：左右栏统一琥珀色 + 左侧色条，明显区别于普通改动；
  - 合并结果里采用的冲突行按来源着色（当前绿 / 传入蓝 / 两侧绿 / 手改灰）+ 左色条；顶部有图例。

## [1.54.1] - 2026-12-17

### Changed

- **冲突页底部操作栏改为悬浮吸底**：`.cc-conflict-footer` 在整文件三栏滚动时固定在视口底部悬浮显示（圆角卡片 + 阴影），不用滚到文件末尾才能点「应用并标记已解决」。

### Added

- **「全部采用传入并应用」按钮**：悬浮栏一步把当前文件所有冲突块都按传入分支（右侧）处理并直接标记已解决，不用逐段选；原「全部采用当前 / 全部采用传入」仅勾选的方式仍保留。

## [1.54.1] - 2026-12-17

### Changed

- **冲突页底部操作栏改为悬浮吸底**：`.cc-conflict-footer` 在整文件三栏滚动时固定在视口底部悬浮显示（圆角卡片 + 阴影），不用滚到文件末尾才能点「应用并标记已解决」。

### Added

- **「全部采用传入并应用」按钮**：悬浮栏一步把当前文件所有冲突块都按传入分支（右侧）处理并直接标记已解决，不用逐段选；原「全部采用当前 / 全部采用传入」仅勾选的方式仍保留。

## [1.54.0] - 2026-12-16

### Added

- **IDEA 风格整文件三栏合并视图**：冲突页不再只列冲突块，而是并排展示
  左=当前分支完整文件、中=整份合并结果、右=传入分支完整文件，三栏各自滚动看全文，
  冲突段落在三栏内高亮标出；中栏冲突位置直接带「采用当前 / 采用传入 / 两侧都保留 / 编辑这段」
  按钮，点一下就把那一侧内容放进结果，也支持就地编辑该段（Tab 缩进）、未选择时显示占位提示，
  全部选完可「仅应用 / 应用并标记已解决」。
- **手动编辑整文件**预填当前已合并的结果（未选块保留冲突标记），且冲突块两侧完整文件读取失败时回退到原冲突块视图。

## [1.53.1] - 2026-12-16

### Fixed

- **三栏合并编辑器中栏样式错乱**：栏头改为单行不换行（名称超长省略、两侧比例更合理），
  合并结果编辑区与左右代码栏头对齐，不再因为“可直接编辑 / 两侧都保留”换行把中栏挤变形。

### Added

- **冲突块「看全文」**：冲突块头部新增「看全文 / 收起」开关，展开后左右代码与中间编辑区取消高度限制，
  中间编辑区自动撑到全部行，整块内容可直接滚页面看完，不用拖内部滚动条。

## [1.53.0] - 2026-12-16

### Added

- **IDEA 风格三栏冲突合并**：每段冲突改为 左=当前分支 / 中=合并结果（可直接编辑）/ 右=传入分支；
  左右栏头各带「采用」按钮把整侧内容放进中间结果，中栏可随时手改、支持 Tab 缩进、「两侧都保留」。
- **批量优选队列提示**：`gitStatus` 解析 `.git/sequencer/todo` 返回 `sequenceQueue`；
  冲突页与主界面序列横幅显示队列剩余提交，说明为何同一文件会连续多次冲突。

### Fixed

- 排查并说明「同一冲突反复出现」：批量优选一次选多个提交时 Git 用 sequencer 队列逐个套用，
  下一个提交也会改同一文件时必然再次冲突，并非解决未生效。

## [1.52.4] - 2026-12-16

### Fixed

- **AI 冲突结果弹窗底部操作栏固定**：`应用 AI 方案` / `取消` 移出滚动区域、固定在弹窗底部，
  代码差异再长也不用往下翻找按钮。

## [1.52.3] - 2026-12-16

### Fixed

- **解决冲突后变成空提交被误报为「还有冲突没解决」**：`git cherry-pick --continue` 在改动已全部在当前分支时
  输出 “previous cherry-pick is now empty, possibly due to conflict resolution”，旧逻辑用正则命中 `conflict`
  就报 `SEQUENCE_UNRESOLVED`。现在先查 `git ls-files -u` 判断是否真有未合并文件，空提交单独归类为
  `SEQUENCE_EMPTY`；前端点「继续优选并推送」时自动 `--skip` 该空提交并继续（必要时继续推送）。

## [1.52.2] - 2026-12-16

### Added

- **手动编辑整文件**：冲突详情右上角「手动编辑」打开全屏编辑器（参考 IDEA 合并结果区），直接改整份冲突文件；
  顶部实时显示剩余冲突标记数量，清零后才能「应用并标记已解决」；Tab 缩进 4 空格，Esc 取消。
- **放大模式上下布局**：放大处理时当前分支 / 传入分支改为上下排列、各占整行宽度，长行不再被截断。

### Fixed

- 补充缺失闭合标签场景的端到端回归测试，覆盖旧版本「只解决了 1 / 2 处冲突」的根因。

## [1.52.1] - 2026-12-16

### Fixed

- **AI 冲突解决解析容错**：按 `<resolution>` 开标签切分，模型缺失闭合标签时不再把后续冲突块吞进前一块。
- **缺失块自动补问**：首次回答只覆盖部分冲突块时，仅对缺失块再请求一次；仍缺失时明确报出「缺少第 N 处」。
- **AI 错误条重试**：AI 冲突结果面板错误提示旁新增「重试生成」按钮。

### Added

- **手动冲突处理一键放大**：冲突详情右上角「放大处理」全宽铺满面板（隐藏侧栏与文件列表），
  再点「退出放大」或按 Esc 还原；自定义输入框内 Esc 不触发收起。

## [1.52.0] - 2026-12-16

### Added

- **批量优选冲突可继续**：冲突错误条新增「去解决冲突」按钮（跳转该仓库「解决冲突」标签页）；
  未执行的仓库与勾选哈希存入 `localStorage`，关掉弹窗/页面不丢。主界面顶部新增恢复提示条
  （「还有 N 个仓库待继续」+ 继续/放弃），继续时自动恢复源分支与勾选，仅保留仍待优选的提交。

## [1.51.0] - 2026-12-16

### Added

- **批量优选按提交时间筛选**：工具栏新增时间下拉（不限时间 / 今天 / 24 小时内 / 3 天内 /
  7 天内 / 30 天内 / 自定义起止日期），与文字筛选同时生效；筛选只影响显示和全选作用域，
  已勾选提交保留，计数显示「筛选出 X/Y」。

## [1.50.0] - 2026-12-16

### Changed

- **批量优选统一列表**：分支读完后自动读取待优选提交，所有仓库的提交汇总在同一张带仓库
  分组头的列表里直接勾选，不再逐个点「选择提交…」展开；新增提交筛选框（标题/哈希/作者/
  仓库名）与按当前筛选结果全选；逐仓库保留源分支下拉、状态与组内全选。默认仍不勾选任何提交。

## [1.49.0] - 2026-12-16

### Added

- **批量优选先选提交**：新增「读取提交记录」阶段，逐仓库展开未优选提交列表（标题、短哈希、
  作者、日期）勾选后再优选；默认不勾选，支持单仓库/全局全选；源分支变更只重置该行。
  进度条覆盖分支读取、提交读取、优选执行三段。
- **分支批量同步**：新增 `gitSyncBranches` 与 `POST /branch/sync`（工具 `branchsync`），
  每仓库只 fetch 一次并快进所有落后分支。切换分支弹窗新增 **同步落后分支（N）** 按钮；
  批量页头新增 **批量同步**，逐仓库执行并带进度条与结果汇总。

## [1.48.1] - 2026-12-16

### Fixed

- **批量优选弹窗卡住 / 空白**：分支读取改为最多 4 路并发且逐行渲染；读取阶段与优选阶段
  都新增顶部进度条（x/y、百分比、当前仓库与当前阶段），当前仓库行高亮并带旋转指示器，
  底部显示已处理/已优选数量。

## [1.48.0] - 2026-12-16

### Added

- **仓库列表最近改动时效标签**：分支名后面按最近改动时间显示「半小时内 / 1 小时内 /
  4 小时内 / 12 小时内 / 一天内」，超过一天不显示。时间取「最近一次提交时间」与
  「未提交改动文件的最新修改时间」中较新的一个（Git 查 `git log -1` + 状态文件 mtime，
  SVN 查 `svn info` 日期 + 状态文件 mtime），服务端 `scan` / `status` 返回新增字段
  `lastModifiedAt`。

## [1.47.0] - 2026-12-16

### Added

- **行级标注（Git blame）**：文件查看器新增 **标注** 按钮，逐行显示作者、日期与短哈希，
  悬停看提交说明，未提交的本地改动单独标出；SVN 工作副本明确提示不支持。
- **AI 写提交说明 + 提交前风险审查**：提交框新增 **AI 写提交说明**，当前模型读取勾选
  文件的差异、最近提交风格和未跟踪新文件预览，回填一句中文提交说明并给出最多 4 条风险
  提醒（只读，不自动提交）。
- **忽略模板**：忽略弹窗可勾选 Java/Maven 构建产物、IDE 与系统杂项、前端依赖与产物三套
  常用规则，与本次规则一起写入 `.gitignore`。
- **切换分支前暂存改动**：单仓库切换分支与多仓库批量分支都新增「先暂存未提交的改动」选项，
  切换后自动恢复；恢复冲突时保留 stash 并逐仓库报告。

## [1.46.0] - 2026-12-15

### Added

- **提交前检查**：提交/提交并推送（含批量提交）前扫描选中文件，可疑项先弹提醒卡片：
  构建产物/依赖目录、编译产物与临时文件、系统垃圾文件、>2 MB 大文件、配置文件中的
  疑似明文密码/密钥（只给行号与键名，不回显值，跳过 `${...}` 等占位符）。可「排除这些
  问题文件后提交」或「仍然全部提交」，检查失败不阻塞提交。
- **修改上次提交 / 撤销上次提交**：提交栏新增入口。修改走
  `git commit --amend -- <勾选文件>`，不产生新提交、不带上其他已暂存内容、说明为空时
  自动填上次说明；撤销走 `git reset --mixed HEAD~1`，改动全部留在工作区。两者都拒绝对
  已在远程分支里的 HEAD 动手，也拒绝在合并/变基/优选/回滚进行中执行；根提交不能撤销。
- **行内逐词差异高亮**：改写行两侧对真正变化的词再标一层深红/深绿（词级 LCS，先剥公共
  前后缀，中文按字；压缩后的超长单行跳过），与语法着色、查找命中叠加不变字宽。
- **提交记录支持分页、选分支和全历史搜索**：每次 80 条，底部「加载更多」按 `--skip`
  继续；Git 搜索改由服务端执行（`--grep` 说明 + `--author` 作者 + 哈希，`--fixed-strings`
  按字面匹配，合并去重后分页，最多 200 条），不再只过滤已加载的 80 条；新增分支下拉，
  可查看任意本地/远程分支的提交。

## [1.45.5] - 2026-12-14

### Fixed

- **「推送前需要先建一次上游」的死胡同。** 空的 GitLab 项目会拒绝一切分支
  （`A default branch (e.g. main) does not yet exist` + `pre-receive hook declined`），
  而 `[remote rejected]` 里含 `rejected`，被误判成「远端有你没有的提交 → 先更新」：
  更新只 fetch、远程又没有同名分支，于是提示「先建一次上游」，再推还是同一个拒绝。
  现在单独归类为 `PUSH_NO_DEFAULT_BRANCH`，先按提示里的分支名把本地分支推成默认分支
  再重推原分支；默认分支受保护（Developer 无权创建）时如实说明要 Owner/Maintainer
  在网页上建一次。
- **服务器自己拒绝的推送不再冒充同步问题。** 受保护分支、push rules、体积限制这类
  `[remote rejected]` 归为 `PUSH_REMOTE_REFUSED`，直接显示远端那句话，不弹「先更新并推送」。
- 推送被拒后触发的更新兜底提示改为带出原始推送错误，不再重复「先建一次上游」。

## [1.45.4] - 2026-12-14

### Fixed

- **切个分支就冒出上百条「未推送」提交。** 没有 upstream 时，待推送列表原来取的是整个
  `git log`：从 `origin/mock` 切出来的 `qdcq_main`、或者推过之后改名的分支，历史都在远程，
  却被当成首次推送的全部内容。现在没有 upstream 时按 `HEAD --not --remotes` 计算——任何远程
  跟踪分支已有的提交都不算，`git rev-list --count` 同口径出总数。
- 横条标题据此显示 **待推送 N 个提交（首次推送）**；一条都没有时展开会注明「历史提交都已在
  远程，推送只会创建同名远程分支并设置上游」，不再是假的「没有待推送的提交」。

## [1.45.3] - 2026-12-14

### Fixed

- **编辑器里光标和字仍然错位（点第 24 行，光标停在第 21 行）。** 字体只是两层排版参数的
  一项，行高 / 字距 / 内边距 / `tab-size` 任何一项被外部样式改掉都会逐行累积偏移；宿主给
  `textarea` 定 `line-height` / `font-size` 时，插件「两边各写一遍」的类规则并不一定赢。
  现在 textarea 是唯一真源：先用内联样式钉住插件参数（只有 `!important` 能压），再把
  `getComputedStyle` 的字体、字号、字距、词距、`tab-size`、内边距、连字开关抄给着色层；
  行高以 `--cc-editor-row` 变量分给行号栏与每一行。

### Changed

- 着色层的滚动偏移改成**每次渲染后重贴 + 编辑期间逐帧检查**，不再只依赖 `scroll` 事件：
  光标自动可见、输入法滚动、React 写值冲掉 `scrollTop` 都不会再让字和光标错开。

## [1.45.2] - 2026-12-14

### Fixed

- **编辑器里光标和字错位。** 着色层 `cc-editor-highlight-inner` 漏了 `font` 声明，回落到界面
  比例字体，而光标由 11.5px 等宽的 textarea 计算，点哪儿都不在你看到的字上。补上与 textarea
  一致的字体栈（并调整声明顺序，`font` 简写不能再把 `font-variant-ligatures: none` 重置掉）。

### Changed

- **Markdown 按文档结构着色。** 标题整行蓝色加粗、列表标记与任务框、引用（灰）、分隔线、
  表格竖线、`**加粗**` / `*斜体*` / `~~删除~~` / `` `代码` `` / 链接与裸 URL / 内联 HTML，
  各有颜色；`snake_case` 里的下划线不再被当成斜体。
- **围栏代码块按语言着色**：`` ```java `` 用 Java 配色、`` ```sql `` 用 SQL 配色，
  没写语言的围栏保持字面文本。
- **Markdown 回车续写列表**：`-` / `*` / `+` 原样续行，`1.` 自动加一，空条目回车结束列表。

## [1.45.1] - 2026-12-14

### Changed

- **编辑态从「大白框」改成编辑器。** 行号栏（跟随滚动同步）、语法着色（与预览同一套
  IntelliJ 配色，用透明文本层叠在着色层上，光标与选区仍由 textarea 负责）、底部状态栏
  （`N 行` · `CRLF` / `LF` · `有未保存的改动` · 快捷键提示）、聚焦时的高亮边框。
  - `Tab` 插入四个空格；中文输入法组合期间自动露出原始文本并让出着色层，候选字不会被
    透明文本吞掉。
  - 超过 1500 行时关闭着色（每次按键全文重新分词会卡），行号与状态栏照常。
- 查看器标题里的路径改成单行省略，不再把标题栏撑成两行。

## [1.45.0] - 2026-12-14

### Added

- **文件查看器可以直接编辑。** 预览弹窗右上角新增 **编辑**：改完点 **保存**（或 `Ctrl+S`）
  写回工作副本，随后自动重读文件并刷新仓库状态，刚改的文件立刻出现在变更列表里。
  - 保留原文件的换行约定与结尾换行：CRLF 文件保存后仍是 CRLF、原本没有结尾换行的也不会被加上，
    改一行就是一行差异。
  - **放弃修改**（未改动时显示「取消」）丢弃草稿；保存失败（权限、路径失效等）的错误留在弹窗里。
  - 二进制、超过 1.5MB、以及预览被截断（超过 5000 行）的文件**不提供**编辑，按钮置灰并给出原因 ——
    把截断内容写回去等于删掉文件后半截。
- `POST /file/save`：只传行数组，由服务端按原 `eol` / `finalNewline` 拼回文本；拒绝符号链接、
  二进制、超过 1.5MB、以及自带换行符的行。
- `readTextFile` 额外返回 `eol`（`\r\n` / `\n`）与 `finalNewline`，行文本统一去掉行尾 `\r`。

## [1.44.1] - 2026-12-14

### Fixed

- **「远端有更新，先同步吗？」会无限循环。** 推送被拒 → 点先更新 → 更新只说
  「当前分支没有 upstream，已执行 fetch」→ 再推送又被拒，同一个框反复弹。
  - `gitUpdate` 在没有 upstream 时会 `fetch` 后找**同名远程分支**（优先 `origin`）认作上游，
    直接快进并把配对写进分支配置；只有远程也没有同名分支、或处于分离 HEAD 时才保持
    「只 fetch」。
  - 「先同步」按钮改成 **先更新并推送**：更新成功后立刻自动重推一次；重推仍被拒则改为
    一条错误提示，不再重新弹窗。
- **推送目标是 upstream 本身**（`git push <remote> HEAD:refs/heads/<上游分支>`），
  不再依赖 `push.default`：本地分支名和上游分支名不一致时（`mock` → `origin/dev`），
  不会再推到同名但没人拉取的远程分支上。

## [1.44.0] - 2026-12-14

### Added

- **多仓库批量分支。** 左侧仓库列表搜索框旁新增 **全选**（勾选当前筛选出来的仓库），批量条与
  批量页头新增 **分支…** / **批量分支**：填一个分支名，一次把选中的仓库放到同一个分支上。
  - **统一切换到同名分支**：本地有就 `checkout`；远程有 `origin/<名字>` 就按它建出并跟踪；
    两处都没有就从**各仓库自己的当前分支**新建再切过去；已在目标分支的跳过。
  - **只在缺少时新建**：只补缺口，**不动 HEAD**。
  - 单个仓库失败（如工作区有未提交改动被 Git 拒绝）不影响其它仓库，结果按仓库列出
    `已切换 / 已新建 / 跳过 / 失败`；SVN 工作副本直接跳过并说明。
- `POST /branch/batch` 与工具动作 `branchbatch`（`repos`、`branch`、`branchMode`）。

### Changed

- 仓库全选作用在筛选结果上：先搜索再全选只动这批；对已全选的列表再点一次会清空选择，
  但保留当前打开的仓库，面板不会突然空掉。

## [1.43.0] - 2026-12-14

### Added

- **切换分支弹窗里右键新建分支。** 本地分支右键菜单新增「从这里新建分支…」：基于该分支当前
  提交建一个本地分支，**默认不切换**、不动它的分支指针；勾「创建后切换过去」才 `checkout`。
- **远程分支也能当起点。** `origin/xxx` 上右键建出的本地分支会自动跟踪它，省掉「先切过去
  再改名」那一步，也不会因为切换而换掉当前工作区。
- 服务端新增 `POST /branch/create`；工具新增 `branchcreate` 动作（`branch` 新名、
  `branchFrom` 起点、默认当前分支）。

### Changed

- 分支名走 `git check-ref-format` 校验，非法名/重名在创建前就被拒，错误留在表单里，
  不用重开弹窗；切换失败时分支照样保留，提示直说「没切过去」的原因。

## [1.42.3] - 2026-12-14

### Fixed

- **改了 jar 点开却写「和工作副本与版本库一致」。** svn 对二进制文件不输出 hunk，只给
  `Cannot display: file marked as a binary type.`；svn 的补丁也没有 `diff --git` 头，只有
  `Index:`。解析器两样都不认，于是二进制文件被当成「空补丁」丢掉，界面掉进空状态。
  现在 `Index:` 会被当成文件条目开头，`Cannot display…` 标记为二进制，卡片显示
  「二进制文件，内容有变化，但无法逐行比较」。
- **只改了属性（`svn:ignore` / `svn:mime-type` 等）的文件同样被误报为「一致」。**
  识别 `Property changes on:` 并记为属性变更，提示改成「只有属性变化，内容没有改动」。

## [1.42.2] - 2026-12-14

### Fixed

- **点开文件显示「这个文件和暂存区内容一致」，其实明明改了。** `parsePatch` 只按
  `\n` 切行，Windows 的补丁是 CRLF：svn 永远如此，git 对 CRLF 文件也一样。行尾多出的
  `\r` 是 JS 的行终止符，`.` 不匹配它，于是 `/^@@ -(\d+)… @@ ?(.*)$/` 的 `$` 锚点失效，
  **一个 hunk 都认不出来**，整个补丁被解析成「无差异」，`empty: true`，界面就落到了那句空状态。
  现在解析前先把 `\r\n`／`\r` 归一成 `\n`，行号、增删计数、并排配对全部恢复。
- SVN 仓库的差异弹窗不再借用 Git 的话术：左栏 `版本库`、右栏 `工作副本`，空状态改成
  「和工作副本与版本库一致」，避免 SVN 下出现并不存在的「暂存区」。

## [1.42.1] - 2026-12-14

### Fixed

- **向上层数扫出来的仓库不再是「无权操作」**：`upDepth > 0` 时仓库可能落在工作区外，点开文件会报「只能操作 DSH 已登记工作区内的仓库」。现在操作范围 = 已登记工作区 **或** 本次扫描实际走过的起点目录（`scanRoots`），扫描得到的仓库可以正常读取、对比、提交、跑 Maven。
- 「全部仓库」搜索同样跟随扫描层数，否则列表里有、搜不到。
- 跳转定义在仓库属于更高层根目录时不再报「不在已登记的工作区内」，改用最深的匹配根作为搜索起点。
- Maven 配置归属找不到对应工作区时回退到第一个已登记工作区，不再拒绝工作区外的仓库构建。

## [1.42.0] - 2026-12-14

### Added

- **搜索页可以选「向上几层」扫描**：搜索框下方新增层数选择（默认 `向上 0 层`，即只扫当前工作区）。选 1～5 层时，扫描起点先上移到对应父目录再往下扫，同级目录里的仓库也会被列出来。层数记在 localStorage，改动后立即重扫并保留原列表避免闪烁。
- 扫描结果新增 `upDepth` / `requestedUpDepth` / `scanRoot` 字段；`POST /scan` 与 `codecommit` 工具的 `scan` 动作都支持 `upDepth`（0–5）。

### Changed

- `discoverRepositories()` 支持 `upDepth`，并**把深度预算加上上移的层数**，向上 2 层 + `maxDepth: 8` 仍能扫到工作区下 8 层。上移在文件系统根停下，实际层数不足时给出一条警告。

## [1.41.2] - 2026-12-14

### Fixed

- **官方桌面版（DSH 0.3.0-rc.1）「在资源管理器中显示」失效。** 0.3 把原生打开动作从
  `session/openWorkspacePath` 挪到了 `desktopFiles/open`（`nativeOpen` 现在归
  `workspace-files` 插件所有，官方 API 清单里明确写了 `session/openWorkspacePath` 被
  `desktopFiles/open` 取代、参数与返回值不变）。插件以前只认旧名字，在官方桌面版上
  这个调用直接是 `undefined`，于是每次「打开文件夹」都退回到自己 spawn `explorer`；
  宿主这条路明明能走，却一直没走。
- 新增 `hostRevealPath()`：先试 `remote.desktopFiles.open({ path, action: 'reveal' })`，
  拿不到命名空间再试旧版 `remote.session.openWorkspacePath`，两条都没有才落到
  `/reveal`。`undefined` 表示「这个宿主没有这个接口」，不再被误读成「宿主拒绝了」。
  搜索结果右键、文件树文件夹按钮、更新包产物定位三处共用这一份。

### Changed

- 在官方桌面版上做了完整实测（不是只看组合）：装进 `~/.dsh/profiles/desktop`
  后，`/api/codecommit/health` 返回 git 2.55.0 / svn 1.9.0 与当前默认模型，
  `/api/codecommit/workspaces` 正确列出 `~/.dsh` 下的工作区，web 面板侧栏出现
  「代码提交」入口。README 的环境要求表已按实测结果改写。

## [1.41.1] - 2026-12-14

### Changed

- **在 DSH 0.3.0-rc.1 上实测通过安装**：`dsh plugin --profile compat add github:youyi233/codecommit`
  能装上、`.dsh.profile.bundles` 组合出 `codecommit` 条目、`--dump-config` 里有
  `- id: codecommit / name: dsh-codecommit`。同一台机器用旧 `engines.dsh`（`^0.2.3-alpha.3`）
  复现了原报错并自动回滚，说明 1.40.0 那行区间就是全部原因。
  核过 0.3 的实现：`connection.fetch.register` 签名未变（`requestBody: 'buffered'` 仍有效）、
  `@deepseek-ai/dsh-client-ui-slots` 的 `lib` 与 0.2.3-alpha.3 **逐字节相同**、
  `sidebar.panellist` 与 `main` 两个 slot 名仍在文档里、`tools.register` 入参没变
  （只多了可选的 `host`，缺省即「仅本机」，正是我们要的）。

### Fixed

- **`workspaceRegistry` 降为软依赖。** 以前写在 `inject` 里，宿主一旦改名或不再提供这个服务，
  整个插件会因为依赖永不满足而根本不 apply——面板直接消失，还没有任何报错。
  现在 `inject` 只留 `connection`，注册表继续用 `ctx.get('workspaceRegistry')` 现取
  （实测：不声明注入也能读到服务），取不到就是空工作区列表，面板照常显示。

## [1.41.0] - 2026-12-14

### Added

- **批量 Maven install 识别 Maven 包树，按依赖顺序构建。** 打开对话框时先读每个仓库的
  `pom.xml`（**含 `<modules>` 里的子模块**，本项目每个仓库都是聚合 pom，真正的 artifact
  和跨仓库依赖都在模块里），识别继承与依赖关系，再排出构建顺序：父包、被依赖包先 install，
  依赖方拿到的就是这次刚打的 jar。选中的包默认全部按「不是最新」处理，逐个 clean install。
  - 互相依赖成环的包用强连通分量合并成一组，按勾选顺序构建，并明确写出是哪几个包；
    圈外的依赖关系仍然保证先后（例如 `ztb-mall` 排在依赖它的三个包之前）。
  - 对话框顶部列出 `#序号`、层级缩进、模块数量与依赖来源（`依赖 ztb-mall-api、ztb-mall-service`）。
  - 新接口 `POST /batch/maven/plan` 只读不构建，供对话框预览；`start` 时服务端重新算一次并
    按顺序执行，不依赖前端传的顺序。

## [1.40.0] - 2026-12-14

### Fixed

- **DSH 0.3.x 装不上了。** 旧 `engines.dsh` 是 `^0.2.3-alpha.3`，对 0.x 展开就是
  `>=0.2.3-alpha.3 <0.3.0`，上界卡在 0.3 之前。于是运行 DSH 0.3.0-rc1 的机器在安装阶段就被拒
  （`installation rejected: Plugin dsh-codecommit@1.x is incompatible with DSH 0.3.0-rc1
  (requires engines.dsh ^0.2.3-alpha.3)`），还没走下载和执行，看着像插件坏了。
  而且这条检查在 profile 启动时还会再跑一次，所以光靠版本豁免躲不过去。
  改成 `^0.2.3-alpha.3 || ^0.3.0-0`：第二段明确覆盖 0.3.x 及其预发布（DSH 的判定按
  `includePrerelease` 语义比较，`||` 也支持，但直接写 `^0.3.0-0` 不依赖这些细则）。
  注意这只取消拦截，不代表在 0.3.0-rc1 上验证过——运行期问题以真机日志为准。

## [1.39.0] - 2026-12-14

### Changed

- **提交区浮在面板底部，不再沉底。** 以前「变更」tab 的文件列表一长，提交说明框和
  **推送 / 提交 / 提交并推送** 三个按钮就会被推到可视区外，看起来像这个面板根本没有提交入口。
  现在提交区用 `position: sticky; bottom: 0` 贴着滚动区底部，滚到哪儿都在，文件列表从它下面穿过。
  它下面就是关闭按钮和滚动条，遮住的比例很低，并且滚到最底部时它回到自然位置，不会永久压住最后几行。

## [1.38.0] - 2026-12-14

### Added

- **文件树按修改时间着色。** 每个文件前面有一个色点，五档：红=半小时内、橙=4 小时内、
  黄=12 小时内、蓝=一日内、灰=一日外；右侧灰色小字写着「3 分钟前」这类相对时间（一日外的文件不显示时间）。
  目录继承其下**最新**的那个文件，所以「脚本」里只要有一个半小时内改过的文件，整个目录就是红色的，
  不用一层层展开去找。后端 `POST /files` 新增 `modified` 字段（路径 → mtime 毫秒），
  按 24 并发 stat 工作副本，两万文件也能在秒级返回。

## [1.37.0] - 2026-12-14

### Added

- **「文件」tab：按目录树看这个仓库的全部文件。** 仓库详情页在「提交记录」右侧多了一个 tab，
  列出 Git / SVN 仓库里的所有文件，按目录层级折叠展开，每个目录标着文件数。没有 diff、没有
  勾选框，就是「这个文件在哪」的视图。
  - 顶部可按路径片段筛选（筛完自动展开匹配的路径），也能一键全部展开 / 全部收起。
  - 点文件名打开查看器，右键有**在资源管理器中显示**、**复制完整路径**、**打开预览**。
  - 目录行右侧有「在资源管理器中显示这个目录」按钮，文件行右键之外也有同样的按钮（悬停显现）。
  - 列表按需分页渲染（一次 300 行，「再显示 300 行」），大仓库不会一次性铺满 DOM。
- 服务端新增 `POST /files`：Git 走 `git ls-files --cached --others --exclude-standard`，SVN 走工作
  副本扫描（跳过 `node_modules`、`target` 这类目录），返回扁平路径列表，树由客户端拼。
  上限 20000 条，超出会标注。

### Changed

- 打开资源管理器的逻辑抽成 `revealInFileManager()`，搜索页和文件树共用，不再两处各写一遍。

## [1.36.0] - 2026-12-11

### Added

- **搜索结果右键打开所在文件夹。** 在文件搜索结果上右键弹出菜单：**在资源管理器中显示**、
  **复制完整路径**、**在此预览**，菜单底部给出拼好的绝对路径。走的是宿主原生
  `openWorkspacePath({ action: 'reveal' })`，失败再落 `/reveal`；文件已不存在时自动退到打开
  它所在的目录。成功和失败都会在结果区顶部给出一条提示（失败带具体原因），不再点了没反应。

### Changed

- 结果区加了「右键结果可在资源管理器里打开」的提示，行 `title` 也显示完整路径。

## [1.35.0] - 2026-12-11

### Fixed

- **「打开文件夹」点了没反应。** 两个问题叠在一起：①服务端 spawn `explorer.exe /select,...`
  之后**立刻就返回 `{opened:true}`**，而 `child.on('error')` 被一个空函数吃掉 —— 进程起不来、
  窗口不出现，面板一律报成功，连一句错误都没有；②客户端只走这一条路。
  现在分层处理：先在客户端调宿主原生的 `ctx.remote.session.openWorkspacePath({ path, action:
  'reveal' })`（在 Electron 主进程里执行，等同于 DSH 自己的「在文件夹显示」，不受插件进程能不能
  起 GUI 程序影响）；失败再落到 `/reveal`，那里改成**先开目录**（比 `/select,` 稳），不行再试
  `/select,`，最后用系统 `start`；每一步都等进程结果，失败把原因（含宿主的拒绝理由）显示在
  对话框的红色横幅上，不再假装成功。
- **成功也有反馈。** 打包结果下方会出现「已在资源管理器里选中这个文件」，点的动作不再无声无息。

### Changed

- `revealPath()` 返回值加 `via`（`explorer` / `start`）与 `assumed`，并在路径不存在时直接说明。

## [1.34.0] - 2026-12-11

### Fixed

- **明明有提交，却说「已是最新」。** 分支弹窗用列表里的 `behind === 0` 直接判定「已是最新」并
  禁用菜单项，于是 `main` 右键只能看到「已是最新」，一次网络请求都没发。两个原因都成立：
  ① `%(upstream:track)` 对**没有配置上游**的分支输出空，`upstream` 为空、`ahead/behind` 都是
  0，被当成了「同步」；② 就算配了上游，ahead/behind 也只反映**最后一次 fetch** 看到的东西，
  远端后来动了这里仍然是 0。现在菜单项永不按数字禁用，点下去一定先 `fetch`，由服务端按本次
  fetch 的结果回答；列表里的标记也改成「按上次 fetch 的结果」，并区分 `已同步` / `无上游` /
  `落后 N · 领先 M`（只有真的漂移才用警示色）。
- **当前分支右键没反应。** 那一行带 `disabled`，浏览器会连右键事件一起吞掉 —— 而当前分支正好是
  最常要更新的那个。现在只有「忙碌中」才禁点击，右键一律有效。
- **无上游的分支只认 `origin`。** 之前只猜 `origin/<name>`，多远程或远程不叫 origin 时就落到
  「没有上游」；现在遍历所有远程找同名分支（`origin` 优先），并返回 `upstreamConfigured`
  让 UI 说明「未配上游，按 `origin/xxx` 判断」。一个同名分支都没有时报错会列出查过哪些远程。

## [1.33.0] - 2026-12-11

### Added

- **本地分支右键更新。** 在「切换分支」弹窗里右键任意本地分支，选 **拉取最新（快进）**：先
  `fetch`，再把这个分支的指针快进到上游，**不切换分支、不动工作区**。优选前先把源分支更新，
  比来回切分支省事，也避免从过期分支挑到一个缺提交的补丁。分叉时（本地有未推送提交、远端又
  有新提交）直接拒绝，不重写本地历史；当前分支走 `merge --ff-only`；分支被别的工作区检出时
  明确报错；没有 upstream 的分支提示先设置上游。
- **分支行显示落后/领先。** `gitBranches` 用 `for-each-ref %(upstream:track)` 一次性取回每个
  本地分支的 `ahead` / `behind`，弹窗在分支名右侧标出 **落后 N · 领先 M**；上游已被删除显示
  「上游已删除」。过期分支不用点开就知道。

### Changed

- 新增 `POST /branch/update`（工具动作 `branchupdate`）与 `lib/git.js` 的 `gitUpdateBranch()`。

## [1.32.0] - 2026-12-11

### Fixed

- **排查会话开到了错的工作区。** 交接时 `startSession` 的第一个参数是 `undefined`，shell 便
  用了当时活动的那个工作区，于是 `D:/Epoint/...` 的构建失败显示在 `ouSHtml` 的会话里。
  现在按仓库路径定位工作区：服务端 `POST /batch/maven/handoff` 返回 `workspace`
  （`id` / `title` / `path`），取**最深的一层**注册路径——`D:/work` 和 `D:/work/shop`
  同时注册时，`D:/work/shop/app` 的仓库归后一个。客户端用这个 workspace 的
  `workspaceId` 调 `startSession(workspaceId, …)`。
- **仓库不在任何工作区里时，为它新建一个。** 以前只能挑一个已有工作区（就是上面那个 bug）。
  现在调 `workspaces.create({ path: repo })` 再开会话，会话的 cwd 正好是仓库根，`mvn`
  不用先 `cd`。新建失败或会话仍打不开时，回落到复制到剪贴板并说明原因，不再静默用错工作区。

## [1.31.0] - 2026-12-11

### Added

- **诊断加载有进度了。** 构建一结束，卡片先出「正在分析失败原因…」+ 不确定进度条，写明
  「在 X 里逐个核对，仓库大的话要十几秒」。这步要在工作区里为每个缺失符号找定义，原来
  什么都不显示，看起来像面板没有诊断功能。诊断请求失败时给一条错误和「重试」，不再
  静默留白。
- **「让 DSH 自己排查」。** 新增 `POST /batch/maven/handoff`（工具动作 `batchhandoff`）：
  把仓库路径、失败模块、错误行、报错文件绝对路径:行、候选修复拼成一段排查提示词。面板
  点一下就用 `uiWorkspace.startSession` 在 DSH 里开新会话，把提示词交给会话里的 agent
  ——那边有读文件、grep、`mvn`、改代码的工具，能直接动手。DSH 没暴露会话导航接口时
  降级为复制到剪贴板。

### Removed

- **插件内 AI 排查**。`/batch/maven/ai`、工具动作 `batchai`、`lib/maven-ai.js` 全部撤掉。
  插件里调模型只能拿到一段文字：没有工具，改不了代码，判不准跨模块依赖；带思考的模型
  还会把 completion 预算全花在推理上，返回一段思考或干脆空串。排查交给会话里的 agent，
  插件只负责把事实整理好。

## [1.30.0] - 2026-12-11

### Fixed

- **点开「问题代码」报「文件路径必须是仓库内的相对路径」。** javac 打印的路径在
  Windows 上会出现三种写法：`D:/proj/src/Foo.java`、`/D:/proj/src/Foo.java`（Git Bash
  启动的 Maven），以及 `C:/D:/proj/src/Foo.java`（POSIX 形式被按当前盘符解析后的残留）。
  旧代码直接拿它做 `path.relative()`，第三种会得到一条**绝对路径**，而判断条件只看
  有没有以 `..` 开头，于是被当成「在仓库内」，链接把绝对路径发给 `/file`，直接报错。
  现在先规范化盘符（去掉前导 `/`、去掉重复盘符），并用 `isAbsolute()` 判定；判定为
  仓库外时按钮置灰并注明「文件不在当前仓库」，不再给出会失败的链接。
- **AI 排查报「AI 没有返回内容」。** 带思考的模型会把 completion 预算先花在
  reasoning 上，`4000` token 有时一点正文都不剩，流以 `max-tokens` 结束。现在：
  - `reasoning-delta` 也会被收集，正文为空但有思考时，把思考摘录交给面板展示，并标明
    「只输出了推理过程，当线索看」，不再是红色空错误；
  - 预算提到 `8000` token；
  - 真的什么都没输出时，错误文案直接说明是 token 上限被思考吃掉了。

### Changed

- 诊断里「问题代码」的标题按情况变化：都能点时写「点击打开」，全在仓库外时写
  「文件不在本仓库」；仓库外的条目在代码位置上显示 `模块 · src/...`，便于判断该先构建谁。

## [1.29.0] - 2026-12-11

### Added

- **跨仓库依赖：先更新并构建上游仓库。** 缺失的类定义在另一个仓库时，`clean` 和 `-U`
  都没用——本地仓库里那个 jar 就没人重新发布。诊断现在按缺失符号在工作区里找定义，
  命中别的仓库时把「先更新并构建上游仓库」放到修复列表第一位：队列先对上游仓库
  `git pull`（ff）再 `mvn install`，然后重跑本仓库；上游行只进 `~/.m2`，不进更新包
  （`pack: false`）。拉取失败（本地有改动、分叉）不阻断构建，行的备注里写明原因。
- **报错定位：`文件:行:列` 可点。** 每条 `javac` 报错解析成一条 issue，日志里的绝对路径
  换算成仓库内相对路径；不在本仓库时保留 `src/...` 尾部和模块名。点击打开文件查看器并
  定位到行，符号名作为查找词高亮。诊断标题也改成「编译在 Foo.java:26 报错」。
- **只编译这个模块。** 新增修复 `compile-module`：`mvn -pl <module> -am compile -q`，
  跳过其它模块和打包，改完代码立刻能验证。模块名只接受 `[A-Za-z0-9_.-]`，带空格或
  `-D` 的值会被拒绝（`MAVEN_FIX_NO_MODULE`）。
- **AI 排查。** 新增 `POST /batch/maven/ai`（工具动作 `batchai`）：把错误行、结构化
  诊断、出错源码前后 45 行发给当前 DSH 模型，返回根因、分析、编号步骤和文件位置；
  文件位置可点击。没有可用模型时返回 `AI_UNAVAILABLE` / `AI_NO_MODEL`，不会假成功。

### Changed

- `符号: 变量 xxx` 与 `符号: 类 xxx` 同等对待；之前只认「类」，截图里那种字段未注入的
  错误提取不到符号名。
- 跨仓库查找只对首字母大写的符号（类/接口）生效：缺失的字段按名字去别的仓库匹配是巧合，
  重建无关模块没有意义。命中的仓库最多 3 个。

## [1.28.0] - 2026-12-11

### Added

- **构建失败会自动诊断，并给出点了就能跑的修复。** 以前失败后只能自己猜：是源码错、
  依赖没下到，还是本地仓库里那个 SNAPSHOT 是旧的。现在对话框顶部直接给结论：
  - `依赖解析失败：com.epoint:sh-mall-api:1.0.1-SNAPSHOT`
  - `xxx-action 编译失败：找不到符号 CqYcOrderInfoDto`
  - 并附一句为什么（`Maven 本地缓存了上次解析失败的结果，不会自动重试` 等）。
  诊断从日志里认三类证据：依赖解析（`Could not find/resolve artifact`、
  `was cached in the local repository`）、编译（`Compilation failure` + `符号:`/`symbol:`）、
  插件（`Failed to execute goal`）。
- **三个可点的修复**（都会重跑一次构建，跑的就是失败的那些仓库）：
  | 动作 | 实际执行 | 治什么 |
  |:--|:--|:--|
  | 强制更新快照 | `-U` | 远程 SNAPSHOT 是新的，本地缓存过期或记着上次失败 |
  | 清理重编 | `clean install -U` | target 里是旧 class / 旧 jar |
  | 删掉本地仓库里的 xxx 再重试 | 删除 `~/.m2/.../<group>/<artifact>/<version>` + `-U` | 本地 jar 缺文件、损坏，或 Maven 拒绝重新下载 |
  参数由服务端按 id 白名单映射，客户端只能选 id、不能塞 `mvn` 目标；删除目标的坐标
  必须先通过 `group:artifact:version` 字符校验。

### Fixed

- **Maven 日志里的中文不再是 `����`。** Windows 控制台按 GBK 输出，插件却按 UTF-8
  解码，于是 `找不到符号`、`程序包不存在` 全变成一串替换字符——恰恰是唯一能说明原因的
  那行。现在原始字节先留底、读取时再判定编码（UTF-8 失败就按 GBK 解），并给 Maven JVM
  加 `-Dsun.stdout.encoding=UTF-8`（不动 `file.encoding`，避免改掉 javac 读源码的编码）。
- 日志缓冲从字符串改成 Buffer，长构建不再因为按字符截断而把多字节汉字切成两半。

## [1.27.0] - 2026-12-11

### Added

- **构建失败后能接着处理，不再是死胡同。** 以前 install 一失败就只剩
  「所有仓库都构建失败，没有可打包的产物」和一颗关闭按钮，多模块工程里
  `action` 编译不过、`api`/`service` 明明编好了也发不出去。现在：
  - 横幅点名失败仓库和原因（`构建失败：xxx · Maven 退出码 1`），并给出下一步；
  - 日志区加了 **只看错误** 勾选，只留 `[ERROR]` / `[WARNING]` / `BUILD FAILURE`，
    几百行 `[INFO]` 不再埋掉编译错误；
  - **重新构建**：只重跑失败的那些仓库，已成功的不重复跑；
  - **用现有产物打包**：不重新构建，直接把 `target` 里现有产物打成更新包。
    失败模块自己的 jar 可能是上一次构建留下的，所以这条永远需要显式点击，
    生成的包里也会标注「用的是现有产物，失败模块可能是旧包」。
- 新增 `POST /batch/maven/repack`（工具动作 `batchrepack`）。打包期间批次状态回到
  running，对话框照常轮询到出包完成；打包失败只写回错误，不丢任务。

## [1.26.0] - 2026-12-11

### Added

- **仓库标题栏新增 `install + 打包`：点一下就直接出更新包。** 单仓库改完往往就是
  "构建一次、打个包发出去"，以前要开 Maven install 等它跑完，再去批量页勾这个仓库
  跑一遍。现在一键：`mvn install` → 构建成功就把该仓库的 `target` 产物打成
  `.rar` 落到 **桌面\更新包**，对话框里直接显示包路径和 **打开文件夹**。
- 右键仓库菜单同时加了 **install + 打包到桌面…**，和按钮同一个入口。
- 这个入口复用批量队列（队列里只有一个仓库），所以关掉对话框不会中断构建，
  打包规则、jar 平铺 / war 保留目录、失败仓库不进包这些行为都和批量按钮完全一致；
  对话框文案改成单仓库说法（`Maven install + 打包`、`已构建并打包 N 个产物`）。

## [1.25.0] - 2026-12-11

### Added

- **文件名搜索支持通配符和正则。** `Control*Action` 一次列出
  `CgOrderControllerAction`、`BannerControllerAction` 这一类；`?` 匹配单个字符。
  写了别的正则语法（`^ $ [ ] ( ) | + \ .*`）时整条按正则处理——这时 `*` 就是正则
  自己的含义，不会和通配符打架。
- **按接口路径找 Controller。** 输入
  `/yichang/basicinfo_index/getbannernotice` 这类请求路径时，文件名里当然找不到，
  于是自动改按接口路径匹配：先找含最后一段的文件，再要求其余各段在该文件里都有。
  类上 `@RequestMapping("/yichang")`、方法上
  `@RequestMapping("/basicinfo_index/getbannernotice")` 这种拆开的写法一样能命中，
  结果直接定位到注解那一行。
- 这条兜底只在**文件名搜索没有结果**且查询至少两段路径时才触发，所以 `src/api`
  仍然表示"找这个目录"，不会被当成接口。

## [1.24.0] - 2026-12-11

### Changed

- **更新包里的 jar 平铺到根目录，不再套 `仓库名/模块/target`。** jar 最终是丢进
  部署目录的 lib 里，那串层级只让人多点三层文件夹。`war` / `zip` 保留目录结构——
  前端产物在 war 里，要按目录解压部署。两个仓库产出同名 jar 时，后一个退回带路径
  的位置（`仓库2/target/xxx.jar`），不会静默覆盖前一个。

### Fixed

- **点「打开文件夹」没反应。** `revealPath()` 调用 explorer 时带了 `windowsHide`，
  而 explorer 认 `STARTF_USESHOWWINDOW`：窗口真的创建了，但以 SW_HIDE 隐藏——进程
  在任务管理器里能看到，桌面上什么都没有。Windows 分支不再传这个标志（explorer 是
  GUI 程序，本来也不会闪黑框），并改成 detached 启动，不再让宿主进程为那 200ms
  卡住。

## [1.23.2] - 2026-12-11

### Fixed

- **批量构建全部成功，却卡在打包：`构建已完成，但打包失败：请选择一个仓库。`**
  队列把成功的仓库以 `{ path, name }` 交给打包入口，而 `packageUpdate()` 只读
  `item.repo`，拿到 `undefined` 就调用 `resolveRepo()`，于是撞上「请选择一个仓库」。
  打包入口现在同时接受 `{ repo }`、`{ path }` 和裸路径——对话框、工具调用、批量队列
  三种写法都能用，不用再靠调用方对齐字段名。

## [1.23.1] - 2026-12-10

### Fixed

- **批量 Maven install 一条都启动不了。** 对话框里每个仓库立刻变红，提示
  `Cannot read properties of undefined (reading 'mavenCommand')`，最后报
  「所有仓库都构建失败，没有可打包的产物」。原因是批量入口把
  `mavenContext()` 的返回值原样交给了 Maven runner：它把解析后的配置叫
  `effective`，runner 要的是 `config`，于是 `buildPlan()` 读到
  `undefined.mavenCommand`。单个仓库的 **Maven install** 走的是另一条路径，
  所以一直正常，只有批量坏。现在批量入口显式把 `effective` 映射成 `config`。
- 配置缺失不再冒泡成 TypeError：`prepare()` 没交出配置时，那一行标
  「读取这个仓库的 Maven 配置失败」，队列继续跑后面的仓库，而不是把一条
  看不懂的 JS 错误当失败原因。

### Notes

- `createCodeCommitService({ ctx, options })` 的 `options` 新增 `mavenRunner`
  注入点，测试可以塞一个假 runner 校验「每个仓库都拿到了自己的配置」，
  不必真的启动 Maven。

## [1.23.0] - 2026-12-10

### Added

- **代码按语法着色，跟 IDEA 一样分色。** 文件查看器、变更文件差异（并排和单栏）、
  AI 冲突预览里的代码不再是一片单色：关键字、类型名、方法名、常量、字符串、数字、
  注释、注解、标签、属性各自有颜色，颜色沿用 IntelliJ Light 的一套（暗色主题下切到
  Darcula 的配色）。
- **支持 Java / Kotlin / Groovy、JS / TS、HTML / XML / JSP、CSS / SCSS、JSON、SQL、
  properties / ini、YAML、Shell、Markdown、Python。** 按扩展名判断，认不出来的类型
  保持原样，不猜。
- 块注释、HTML 注释、CDATA、Markdown 代码块可以跨行延续；properties 和 YAML 的
  键单独着色，值不受影响。

### Notes

- 高亮是词法级的，不做语法树分析，所以 `Foo.bar` 里的 `bar` 会被当成方法名、
  `String` 会被当成类型名——看起来对，但没有语义保证。超过 4000 行的文件不配色，
  只保留查找高亮，避免大 patch 卡住宿主进程。
- 语法色和查找高亮叠加：命中在关键字内部时，背景换成琥珀/实心橙，字的颜色仍是
  该关键字的颜色。

## [1.22.0] - 2026-12-10

### Added

- **在看文件、看差异时按 `Ctrl+F` 就地查找。** 顶部展开一条查找栏：输入即高亮，
  右侧显示 `3 / 12` 这样的命中计数，`Enter` / `↓` 下一个、`Shift+Enter` / `↑`
  上一个，`Esc` 关掉。文件查看器、变更文件差异、AI 冲突预览三处都有；提交详情、
  变更列表这类常驻页不抢 `Ctrl+F`，避免顶掉宿主的快捷键。
- **命中高亮跟 IDEA 一致，分两级。** 所有命中是半透明琥珀底，当前命中是实心橙底 +
  深色字，在绿底的「新增行」、红底的「删除行」上都还看得出来；跳转时把当前命中
  停在视口三分之一处，两栏一起滚到同一行。计数与高亮共用同一个 `findOffsets`，
  `3 / 12` 不会和实际标出来的位置对不上。
- 并排视图的查找只在右栏编号（改写行取新内容、删除行取旧内容），左栏整行一起亮，
  所以上下文行不会把同一个词算两遍。

### Changed

- 查找栏里的 `Esc` 只关查找栏，不再连带关掉整个面板；焦点离开输入框时 `Esc` 仍然
  关面板，和原来一样。
- AI 冲突预览和文件查看器的正文区补了 `flex: 1 1 auto; min-height: 0`，多出来的
  查找栏不会把正文挤到卡片外面。

## [1.21.0] - 2026-12-10

### Added

- **差异视图改成 IDEA 式并排。** 单栏 unified patch 换成一左一右两栏：每行是一个
  行对，两侧各有行号，删除行只占左栏、新增行只占右栏、改写行左右并排（配对的是
  同一段被替换的代码），中间 gutter 用红色/绿色/蓝色块标出这一行的结果。两栏滚动
  同步，行号列横向滚动时固定；没有对应行的一侧用灰底表示，不会把两栏错位。
- **并排 / 单栏随时切换。** 变更文件差异、提交详情、AI 冲突预览共用同一套视图和
  同一个切换：并排看清「改了什么」，单栏在窄窗口里更省宽度。
- **差异跳转。** 每个文件标题右侧有 `↑ / ↓`，在改动之间跳，大文件不必手动找。
- **`parsePatch`：unified patch 转行对模型。** 支持多文件（提交详情一次十几个文件）、
  新增/删除文件、重命名、`\ No newline at end of file`、以及被字节上限截断的补丁；
  hunk 之间没显示的行折成「省略 N 行未改动」。

### Changed

- AI 冲突预览从单栏逐行着色改成左右两栏：左栏是冲突原文（含 `<<<<<<<` 标记），
  右栏是 AI 合并结果，「只看改动」保留。
- 工具 `diff` / `commitdetail` 不再把行对模型塞进返回值，只给 `diff` 文本和
  `changes` 统计，避免模型收到几 MB 的结构体。

### Fixed

- 提交详情原来只渲染 patch 的前 2500 行且没有行号，现在按文件分卡片，各自带行号
  和统计。

## [1.20.0] - 2026-12-10

### Added

- **AI 冲突预览标出改动。** 以前只有一整块纯文本，看不出模型到底动了哪几行。
  现在逐行对照原冲突文件渲染：绿色 `+` 是 AI 写入的行，红色 `-` 是被替换掉的
  行（含 `<<<<<<<` 标记），标题旁显示 `+6 / -4 行`，还能切「只看改动」（保留
  改动前后各 2 行，其余折成「省略 N 行未改动」）。服务端用 `buildLineDiff` 生成，
  首尾相同行先剥掉再比中间段，超大输入退回整段替换而不是分配巨型表格。
- **冲突解决完可以直接完成优选并推送。** 优选（cherry-pick）撞冲突后，界面只给
  「继续变基」，而 git 会拒绝 `rebase --continue`。现在探测 `rebase-merge` /
  `CHERRY_PICK_HEAD` / `REVERT_HEAD` / `MERGE_HEAD` / `sequencer`，按真实操作
  给出「继续优选并推送」「继续回滚」「继续变基」：continue 时 `GIT_EDITOR=true`
  让提交沿用**被优选提交原来的说明**，完成后立即推送。冲突全部解决但还没 continue
  时，变更页顶部会出现提示条（此时 `冲突 0`，其它地方看不出活儿没干完）。
- **右键变更文件可以回滚。** 菜单新增「回滚到远端版本」（`git restore
  --source=@{u} --staged --worktree`）、「回滚到上次提交」和「查看差异」。远端
  没有的文件（本地新增）会被真正删除，索引也清掉，否则仓库永远带着一个删不掉的
  新增文件。工具侧 `restore` 新增 `restoreSource: head|upstream`。

### Changed

- `gitStatus` 每次都会探测 sequencer 状态（多一次 `rev-parse --absolute-git-dir`），
  返回 `sequence: 'rebase'|'cherry-pick'|'revert'|'merge'|null`；`rebaseInProgress`
  保留给旧调用方。
- 新增路由 `POST /sequence` 与工具动作 `sequence`。

## [1.19.1] - 2026-12-10

### Fixed

- **冲突详情页右侧整片被裁。** 标题行的类名
  `SZCGPurchaseContractOrderConfirmDeliveryAction.java` 中间没有空格、不能断行，
  它把内容区撑得比面板还宽：`全部采用当前 / 全部采用传入`、两侧代码列看起来都
  「展示不全」，实际是整页出现了看不见的横向滚动。
- 标题区改成网格（`minmax(0,1fr) auto`）：左列可收缩、文件名任意位置断行，
  **第二行补上完整相对路径**（等宽小字、可断行），右列「AI 帮我解决」不再被压缩。
  只显示文件名时，几个模块里同名的 `*Action.java` 根本分不出来。
- 「逐段选择保留哪一侧」这类提示文字在窄窗口下以省略号收尾，两个批量按钮固定
  不被挤出右边界。
- 冲突块头（`文件第 639-660 行` + `未选择` 标签）与两侧代码区标题
  （`传入分支 · 82e1010696（【永川】商品合并个性化，使用期望单价）`）允许换行，
  长分支说明不再把面板撑宽。

## [1.19.0] - 2026-12-10

### Added

- **优选默认只看近 3 个月。** 目标分支动辄上万个独有提交，全量列表既慢又没法看：
  面板按「近 3 个月」打开，顶部可在 **近 1 个月 / 近 3 个月 / 近 6 个月 / 近一年 /
  全部** 之间切换，也能手填起止日期。窗口同时下发给 git（`--since`），
  `POST /branch/compare` 新增 `since`，只传窗口内的提交。
- 列表标题显示 `显示 177 / 16452`，「全选」在窗口收窄时改称「全选可见未优选」。

### Changed

- **AI 冲突解决改成逐块回答。** 以前让模型重写整个文件：900 行的文件要几万输出
  token，必然撞上长度上限（`AI 输出达到长度上限，结果不完整`），而且它重敲的每一行
  都可能弄丢无关改动。现在只要 `<resolution index="N">`，输出上限 8000 → 16000，
  插件用与「自定义」相同的 `applyConflictChoices` 拼回文件；大文件不再附整份双方
  版本。缺块或截断时明确报「只解决了 x / y 处冲突」，不会半截写入。
- 悬停文件卡片宽度 300 → 400px，文件名加粗、完整目录分行显示并换行，不再出现
  只看得到 `…/szcg/…` 的截断。
- 冲突文件列表左栏 218 → 258px，文件名与路径都换行显示（带完整路径 tooltip）。

## [1.18.2] - 2026-12-10

### Fixed

- **分支代码优选报 `spawn ENAMETOOLONG`。** 在提交量大的仓库（ztb-szcg：
  `release-1.0.6` 对比 `sh-main` 有 15484 个提交）里，判断「是否已优选」时
  会把前 200 个提交涉及的路径一次塞进 `git rev-list --objects` 的路径参数，
  365 个长路径合起来 37562 字节，超过 Windows 命令行 32767 字节上限，进程
  根本没启动，对话框只显示一句 `spawn ENAMETOOLONG`。
- 现在 `git rev-list`、`git show`、`git cherry-pick` 三类调用都按参数字节数
  分批（每批约 6 KB），结果合并；优选分批执行与一次执行的历史顺序完全一致，
  中途出错即停止。
- 即使再遇到启动失败，也不会把 `spawn ENAMETOOLONG` 原样抛给界面：命令行
  过长 / 找不到可执行文件都会翻成中文说明，并且不再以异常形式中断请求。

## [1.18.1] - 2026-12-10

### Added

- **分叉更新有解法了。** `git pull --ff-only` 因本地/远端都提交过而失败时，
  弹出对话框显示「N 个本地提交未推送 / M 个远端提交未拉取」，并让用户选
  **变基到远端**（`pull --rebase`）或 **合并远端**（`pull --no-ff`）。
- **继续 / 中止变基。** 变基停在冲突时，仓库状态带 `rebaseInProgress`，
  冲突页顶部横幅提供「继续变基」「中止变基」；接口 `POST /rebase`
  （`action: continue|abort|skip`），工具动作 `rebase`。
- 推送被拒（`[rejected]` / non-fast-forward）时提示「远端还有 N 个提交没有
  拉取」，并询问是否先更新，而不是抛整段英文。

### Changed

- 更新失败不再把 git 的 `hint:` 提示墙原样塞进 toast：去掉重复前缀、
  去掉「Disable this message」行，再用中文说明原因（分叉 / 工作区不干净 /
  变基冲突）。

### Fixed

- 变基未完成时提交会被 Git 拒绝且提示难懂。现在单个提交与批量提交都会提前
  拦住，提示先继续或中止变基。

### Tests

- 56 → **62 个用例**：真实 bare 远端上构造分叉，断言 `UPDATE_DIVERGED` 的
  ahead/behind/upstream；`rebase` 策略成功、`merge` 策略生成合并提交；
  变基冲突未解决时 `continue` 返回 `REBASE_UNRESOLVED`；解决后可继续、
  `abort` 回到变基前的提交。

## [1.18.0] - 2026-12-10

### Added

- **底部任务条。** 右下角常驻一个小卡片，显示 `Maven 更新包 · 构建中 2/3`、
  当前仓库名和进度条；点「查看」随时回到对话框，批量结束后显示更新包路径，
  点 × 收起。单个仓库的 Maven install 关闭对话框后同样出现在任务条里，
  再次点开时对话框会自动接上正在运行的任务（`/maven/plan` 一并返回运行中的 job）。
- 新接口 `POST /tasks`（一次拿全部运行中任务的聚合快照）、
  `POST /batch/maven/start|status|cancel`；工具动作新增 `mavenbatch`、`batchstatus`。

### Fixed

- **关闭批量构建对话框会中断后续仓库。** 之前队列是前端 `while` 循环驱动的，
  关掉对话框就等于停掉剩下所有仓库，而界面上写着「关闭窗口不会终止构建」。
  现在批量队列在宿主进程里跑（`lib/batch-maven.js`），对话框只是观察者：
  关闭、重开、刷新都不会影响构建和打包。
- 批量构建内部的 Maven 任务不再在任务条里重复出现（`activeJobs` 过滤）。

### Tests

- 49 → **56 个用例**：队列按序执行、失败仓库不影响后续、调用方停止轮询后仍跑完、
  取消会终止当前任务并把未开始的仓库标记为已取消、同时只允许一个批量任务、
  仓库无法启动时标失败但继续、`latest` 优先返回运行中的批次。

## [1.17.0] - 2026-12-10

### Added

- **多仓库批量优选。** 批量页头部新增「批量优选」：每个仓库一行，各带一个
  源分支下拉（默认取所有仓库共有的分支，优先 `sh-main`/`master`/`main`/
  `develop`/`dev`），点一次就对每个仓库读取源分支差异、只挑未优选的提交
  cherry-pick 到各自当前分支。已优选、疑似已优选、标记无需优选和 merge 提交
  都会跳过。仓库串行执行；任一仓库冲突立刻停下，后续仓库不再动。
- **多仓库 Maven install + 一键打更新包。** 批量页头部新增「Maven 更新包」：
  按顺序逐个跑 install，结束后把构建成功仓库的 `target` 产物收集成
  `仓库名/模块/target/xxx.war` 结构，打成 **桌面\更新包\更新包-年月日-时分.rar**。
  输出目录和文件名可以在对话框里改，生成后可一键打开所在文件夹。失败的仓库
  不进包；一个都没成功则直接报错，不生成空包。
- 后端新增 `lib/package.js`：扫描 `target` 产物（只收 jar/war/zip，跳过
  `-sources`/`-javadoc`/`-tests`/`-shaded`/`*.original`）、复制到暂存目录、
  调 WinRAR 的 `Rar.exe` 归档；`Rar.exe` 自动在常见安装目录和 `PATH` 里查找，
  支持 `DSH_CODE_COMMIT_RAR` 覆盖。
- 新接口 `POST /artifacts`（列某仓库产物）、`POST /package`（多仓库打包）、
  `POST /reveal`（在文件管理器里定位 rar）；工具动作新增 `package`
  （`repoDirs` + `packageName` + `packageDir`）。

### Changed

- 7-Zip 能读 rar 但不能写 rar，所以生成更新包依赖 WinRAR；检测不到时返回明确
  提示而不是生成 `.zip` 冒充。

### Tests

- 45 → **49 个用例**：产物扫描会跳过伴生 jar、真实打成 `.rar` 并校验归档路径、
  没有产物时抛 `PACKAGE_EMPTY`、归档内保持模块层级。

## [1.16.2] - 2026-12-10

### Fixed

- **一条被忽略的路径会让整批提交失败。** 「从仓库移除跟踪」留下的
  **D + 已暂存** 文件仍在磁盘上、已从索引移除、又被 `.gitignore` 挡住；提交时
  `git add -A -- <path>` 报 `The following paths are ignored by one of your
  .gitignore files`，156 个勾选文件一个都提交不了。暂存阶段现在先用
  `git check-ignore --no-index` 把这类路径判出来并跳过，其余照常入索引。
  已在索引里的文件不会跳过——忽略规则本来就不作用于已跟踪路径。
- **被忽略的删除记录没法按路径提交。** `git commit -- <path>` 对「索引里已删除、
  HEAD 里还有」的路径不生效（没有索引条目可提交，Git 报 `nothing added to
  commit`），删除记录会永远留在列表里。现在遇到这种路径改用整份索引提交，
  但先校验「索引里的每一条都在本次勾选内」，不满足就明确报错让用户先处理其它
  暂存内容——不会把没勾选的已暂存内容悄悄带进提交。
- 提交成功的提示会区分「含 N 条从仓库移除的删除记录」，不再复用合并提交的文案。

### Tests

- 42 → **45 个用例**：整份索引提交能带走忽略的删除记录、被忽略的新文件不会
  拖垮同批其它文件、索引里混入未勾选内容时拒绝提交且不产生提交。

## [1.16.1] - 2026-12-10

### Fixed

- **层级 / 平铺切换没反应。** `listState` 不看 `tree` 状态，无论选中哪个视图
  都拿 `flattenTree()` 的结果去渲染，于是切到「平铺」以后目录行原封不动，
  只是文件名旁边多出一截重复的目录前缀——按钮文字变了，列表没变。
  平铺分支现在直接用过滤后的文件数组生成单层行，目录行彻底消失。
- 平铺视图的文件名被拆成两个兄弟节点：目录前缀在 `<button>` 里、文件名在
  按钮外，点击文件名不会打开差异，路径还会错位。两者现在都在名称按钮内，
  由 `cc-file-dir-lead` 前缀 + 文件名组成完整相对路径。
- `cc-file-dir-lead` 继承了 `.cc-file-dir` 的 `direction: rtl`，尾部斜杠会被
  甩到目录名左边（`main/src/` 显示成 `/main/src`），平铺视图单独覆盖为
  `direction: ltr`。

## [1.16.0] - 2026-12-10

### Added

- **已跟踪的文件现在真的能“忽略”了。** 忽略规则只对未被跟踪的路径生效，
  之前勾到已跟踪文件时唯一的选项是「停止跟踪」，结果是文件变成一条
  **D + 已暂存** 的删除记录：看着像还没处理完，再点忽略又毫无反应。
  确认框现在给出三种处理方式：
  - **撤销改动**（`POST /restore`）：Git 走 `git restore --source=HEAD --staged
    --worktree`，SVN 走 `svn revert`。修改的文件丢弃改动、删除的文件放回仓库、
    已暂存的新文件取消暂存 —— 之后它们从变更列表消失。
  - **从仓库移除跟踪**：保持不变，但提示改成“提交这条删除记录后才从仓库移除”。
  - **只写忽略规则**：什么都不动，并说明这些文件仍会跟着提交。
- 选中的文件全是「已暂存 删除」时，确认框默认选中「撤销改动」，一次点击就
  把停止跟踪留下的删除记录收回来。

### Changed

- 忽略确认框按文件状态决定规则：撤销改动时只给“之后仍未跟踪”的文件（未跟踪
  的和已暂存新增的）写规则，被恢复的已跟踪文件不再写入无效规则。
- 忽略对话框的主体区域改成可收缩的滚动区（`flex: 1 1 auto; min-height: 0`），
  选项变多时不再把底部按钮挤出卡片。
- 新增工具动作 `restore`，参数与其他动作一致（`repoDir` + `paths`）。

## [1.15.0] - 2026-12-10

### Changed

- **变更列表改为按目录层级展示。** 6318 个文件平铺成一条长列表时，既看不出
  结构，也没法把「一个目录」当成一个整体来处理。现在列表是目录树：父目录单独
  一行，带文件夹图标、文件总数、已选数量，下面是它里面的文件和子目录。
  - 目录行的复选框可以勾选整棵子树（冲突文件自动排除），部分选中显示半选。
  - 目录行右侧有独立的忽略按钮，直接按「这个目录」打开忽略确认框。
  - 点箭头或目录名折叠/展开；工具栏 **全部展开 / 全部收起** 一次处理所有层级。
  - 单链目录自动合并：`code/mallcode/EpointMall-Parent` 显示成一行。
  - 默认展开三层，文件 ≤ 50 个的仓库默认全部展开。
  - 搜索时保留匹配文件及其上级目录并自动展开。
- 工具栏 **完整路径 / 文件名** 换成 **层级 / 平铺**：平铺视图显示完整相对路径，
  层级视图靠缩进表达目录，文件名独占一行。
- 目录行的勾选走一次批量状态更新（`onToggleMany`），不按文件逐个触发重渲染。

### Fixed

- `1.14.0` 的完整路径在层级较深时会被 `direction: rtl` 省略得只剩
  `…es_before_Update_at_2026_7_6_17_59_[Changes]d1257150-…`，目录和文件名
  错位。层级视图不再需要拼接路径，这个问题一并消失。

### Tests

- 目录树逻辑用真实仓库的 6318 条路径离线验证：默认视图 55 行，勾选顶层目录
  一次选中 6249 个文件（3 个冲突文件被排除），搜索只保留匹配文件与祖先目录。
- 36 → **38 个用例全过**（新增的两个是 1.14.0 的忽略用例）。

## [1.14.0] - 2026-12-10

### Added

- **变更超过 100 个文件时显示完整路径。** 只显示文件名时，`.idea` 下一堆
  同名 `compiler.xml`、`encodings.xml` 根本分不清是哪个目录的。现在超过
  100 个文件默认改成「目录 + 文件名」的完整相对路径，工具栏左侧多了
  **完整路径 / 文件名** 切换按钮，切换仓库时按文件数量重新决定。
- **按后缀忽略。** 变更页工具栏新增 **按后缀** 按钮：列出当前仓库变更文件
  涉及的所有后缀及数量（`.xml 7801 个`、`.patch 12 个`……），勾选后写入
  `*.xml`、`*.patch` 这类不带前导斜杠的规则，任意层级的同后缀文件都会消失。
  Git 写 `.gitignore`，SVN 写根目录 `svn:global-ignores`（`svn:ignore` 只能管
  一层目录，覆盖不到子目录）。
- **忽略范围可选「所在目录」并支持批量。** 以前只有单个文件才能选「忽略所在
  目录」，现在勾选任意多个文件都能一键忽略它们所在目录：目录去重、子目录折叠到
  最短祖先（`/src/a/b` 与 `/src/a` 只留 `/src/a`），所以勾一堆 `target/classes`
  下的文件只会得到一条 `/target/` 规则，而不是几千条。
- 忽略对话框现在始终展示 **将写入的规则清单**（最多 8 条 + 剩余数量），
  写入前就能确认实际会是什么规则，不再只列文件路径。

### Changed

- 忽略对话框的范围选项改成可点击的整块卡片，选中态有边框和底色。
- `POST /ignore` 新增 `scope: "ext"` 与 `extensions` 参数；`service.ignore`
  对后缀做白名单校验（只接受字母数字与 `._-`，最多 30 个），避免顺手输入
  的字符变成吞掉无关文件的规则。

### Tests

- 新增 2 个用例：后缀规则覆盖所有层级目录且重复写入不叠加、多文件选择按目录
  忽略并折叠子目录。共 **38 个用例全过**。

## [1.13.0] - 2026-12-10

### Added

- **待推送的提交列表。** 顶部统计说「1 个仓库待推送」、仓库行也有 `↑1`，
  但工作区是干净的，变更页只剩一句「还没有选择文件」——看不到到底哪个提交没推。
  现在分支比远程多出提交时，变更列表上方多一条 **待推送 N 个提交** 横条：
  标题是 `sh-mock → origin/sh-mock`，展开后逐条列出短哈希、提交说明、作者、日期，
  横条上直接能点 **推送**。没有 upstream 的仓库显示「还没有推送到远程」，
  推送时一并设置上游。展开状态在干净工作区默认打开，有改动时默认收起。
- 新增 `POST /pending` 接口（`gitPendingCommits`）：`git rev-parse @{u}` 拿上游，
  `git log <upstream>..HEAD` 拿待推送提交，`git rev-list --count` 拿总数
  （列表最多返回 50 条，总数照实给）。没有 upstream 时退回最近 50 个提交并置
  `firstPush`。
- **仓库右键菜单。** 左侧仓库列表任意仓库右键即可 **更新（拉取）**、
  **切换分支…**、**优选…**、**推送**、**Maven install…**、**复制仓库路径**，
  不必先切到那个仓库。推送项带待推送数量，无待推送或 SVN 仓库时置灰；
  右键会顺带选中该仓库，`Esc` / 点击别处收起。

### Changed

- `doPush` 支持指定仓库路径，右键菜单推送不会误推到当前选中的仓库。

## [1.12.0] - 2026-12-10

### Fixed

- **疑似已优选漏判：只优选了提交的一部分。** 实测 `7fa72f2`
  （`【全流程问题处理20260925】 添加商品下架和变更流程、退货调整、电商对接改造5`，
  louhuan）：源分支改 6 个文件，落到当前分支的 `d114e5af` 只带了其中 3 个，
  另外 3 个（`EcmallFrameCacheController` / `EcmallSsoFrameCacheController` /
  `EcmallFrameCacheService`）是 5 天后由 `168bf8d`（`【优选问题】 调试代码`）
  带进来的。同作者同标题的候选本来是找到了，但「源提交至少 50% 改动落在共同
  文件里」这道下限把它挡了——共同部分只占 35%（154 / 445 行）。
  现在低覆盖率的候选不再直接否掉：共同部分仍有 **30 行以上且逐字相似度 ≥ 0.95**
  时判为疑似已优选，两三条零星行巧合不再可能误判。
- **疑似已优选漏判：内容是通过别的提交进到当前分支的。** 实测 `0943922`
  （`【全流程问题处理】商品发布退回问题处理3`）：两个文件分别是 `1104cf3a` 和
  `e0960fb7` 带进 `sh-mock` 的，标题、作者、提交粒度全对不上，标题配对永远
  看不到。新增按**文件内容**的兜底：`git rev-list --objects` 取当前分支该路径
  历史上出现过的全部 blob，再用 `git cat-file --batch-check` 批量解析源提交
  每个文件的落地 blob，**每个文件都能对上**才判为疑似已优选。删除的文件、落地
  后从未在该分支出现过的文件都不计入，所以不会误判。

### Changed

- 新增兜底只对前两轮都没认出来的提交跑，实测一次批量调用，`sh-mall` 385 个提交
  的对比从 3.7s 变成 4.4s，`ztb-ecmall` 254 个提交 1.8s → 3.1s。

## [1.11.0] - 2026-12-10

### Added

- **提交行右侧的小眼睛**：鼠标悬停浮出这个提交改动的文件清单，带状态
  （A 新增 / M 修改 / D 删除）、每文件增删行数和总计。超过 20 个文件只列前 20 个。
  位置贴着眼睛按钮，下方空间不够时自动翻到上方。结果按提交缓存在前端，
  第二次悬停不再请求；列表滚动或切换分支时自动关闭。
- 新增 `POST /commit-files` 接口（`gitCommitFiles`）：只用
  `git show --name-status --numstat` 取文件清单，不生成 patch 文本，
  比 `/commit-detail` 轻得多。

### Changed

- **打开优选面板时不再预选提交。** 以前会自动勾选全部「未优选」提交，导致筛完只剩
  2 条、只勾了 1 条，底部按钮还写着「优选 27 个提交」。现在初始为空，
  按钮上的数字就是你勾的数量；要一次选全，点 **全选未优选**。

## [1.10.2] - 2026-12-10

### Fixed

- **疑似已优选漏判：优选时多带了一个无关文件。** 实测 `8ee3ff6`
  （`【全流程问题处理20261012】 商品审核问题处理2`，louhuan）：源分支这个
  提交改 2 个文件（+14 / -1），落到当前分支的 `69f8a6d` 改 3 个文件
  （+17 / -4）——多带了 `EcmWelfareBeanWorkflowAction.java`（+3 / -3）。
  两个共同改动的文件补丁逐字相同，却因为预筛拿**整个提交**的增删总量算差值
  （`|14-17| + |1-4| = 6` > 阈值 `5.4`）被直接排除，压根没走到内容比对。
  现在预筛只统计**双方共同改动**的文件，多带文件的 churn 不再影响判定。

### Added

- **弱证据下限**：要求源提交至少 **50%** 的改动落在双方共同改动的文件里。
  没有这道下限，放宽 churn 之后「同标题 + 只碰巧改到同一个文件」就可能误判。
- 两个回归测试：多带文件的优选要认出来（`likelyPicked = true`），同标题不同
  内容的提交不能误判（`likelyPicked = false`）。

## [1.10.1] - 2026-12-10

### Fixed

- **疑似已优选又漏一种：新增文件被优选成修改文件。** 实测 `2507cece`
  （`【全流程问题处理20260922】 退货`）：源分支上这个提交是**新增**一个
  html（+1028 / -0），落到当前分支时该文件已存在旧版本，于是变成**修改**
  （+101 / -97）。

  两个提交的共同文件结果 **blob 完全相同**，确实是优选过，但 1.8.2 的增删
  行预筛只看 churn 差值（1024 远超阈值）就直接排除了。

  现在按 churn 分流：差值小的走原有的增删行相似度比对，差值大的改判
  **提交后的文件 blob 是否一致**（`git ls-tree` 取 blob id）。blob 全等即
  认定优选过，不看增删行数。两类判定各跑一次，330+ 提交的对比耗时从 5 秒
  增加到约 8 秒。

  实测 337 个提交：疑似已优选 21 → 28 条，`2507cece`、`df9c915e`、
  `49df6882` 三个已知漏报全部命中；反向用例（同文件同标题但内容不同）仍为
  `false`。

## [1.10.0] - 2026-12-10

### Added

- **合并提交单独标记**。`Merge remote-tracking branch 'origin/sh-mock' into
  sh-mock` 这类提交之前混在「未优选」里被默认勾上，一点优选就会失败或把整
  条分支的改动拖进来。

  现在有两个以上父提交的提交会被识别为合并提交：灰掉、加
  **Merge remote-tracking** 徽章、默认不勾选、不参与全选，也不再计入「未优
  选」的数量。状态筛选新增同名选项，可以单独把合并提交筛出来看。确实需要
  cherry-pick 时仍可手动勾上。

## [1.9.0] - 2026-12-10

### Added

- **分支优选支持筛选**。目标分支独有几十上百条提交时，翻找要优选的那几条很
  费劲。面板上方新增筛选条：

  - **优选状态** — 全部 / 未优选 / 已优选 / 疑似已优选 / 无需优选，每项带数量
  - **提交人** — 可搜索下拉，按提交数量从多到少排列
  - **提交时间** — 起止日期，任一端留空表示不限
  - **关键词** — 搜索提交名称、hash 或提交人

  筛选只影响显示范围和 `全选` 的作用域：按钮会变成 `全选可见未优选`，只勾选
  当前筛选下真正需要优选的提交。已勾选的提交不会因为被筛掉而取消，底部会提
  示「另有 N 个已勾选提交被筛选隐藏，仍会被优选」。切换目标分支或仓库时筛选
  自动重置。

## [1.8.2] - 2026-12-10

### Fixed

- **疑似已优选仍然漏报**：1.8.1 的兜底要求「改动文件集合完全相同」，但优选
  时经常顺手多带一个文件。实测 `df9c915e`：两边共同改动的 2 个文件补丁逐字
  相同，只是落库那条多改了 `SHPointPoolService.java`，于是被判成没优选。

  现在改为比对**实际增删行的相似度**：对同作者、同标题的候选，取双方共同
  改动的文件，用 `--unified=0` 取出各自的增删行做多重集 Dice 系数比对
  （文件集合完全相同时阈值 0.8，不同时 0.92）。多带文件、冲突解决时的少量
  人工调整都能命中，而「标题相同但内容不同」的提交相似度接近 0，仍然不会
  误判。比对前先用增删总量做预筛，避免无谓的 `git diff`。

  在 337 个提交、276 个已优选的实测仓库上，疑似已优选从 11 条增加到 21 条，
  抽查 6 条全部确认为真实优选（包含 1 条优选时部分内容目标分支已存在、实际
  只落库 69/270 行的情况）。

## [1.8.1] - 2026-12-10

### Fixed

- **已优选判定漏报**：优选时如果解决过冲突，cherry-pick 出来的提交和原提交
  patch 不完全一致（实测：21 个改动文件完全相同，只差 3 行），`git cherry`
  会判成 `+`，界面就显示成没优选过。

  现在加了一层兜底判定：当前分支上存在**同作者、同标题、改动文件集合完全
  相同**的提交时，标记为 **疑似已优选**（点线边框徽章、更淡的灰），同样默认
  不勾选、不参与全选，但仍可手动勾选。文件集合比对能挡住「标题相同但内容
  不同」的重复提交，光比标题挡不住。

- 对比接口的每个提交新增 `likelyPicked: boolean`。

## [1.8.0] - 2026-12-10

### Added

- **分支代码优选**支持右键标记 **无需优选**：在任意提交上点右键，弹出小菜单，
  可以把这条提交标记成不需要优选，再点一次取消。
  - 标记后整条变淡并加删除线、带 **无需优选** 徽章，默认不勾选、不参与
    **全选未优选**，但仍然可以手动勾选。
  - 标记持久化在 `~/.dsh-codecommit/skips.json`，按仓库路径分组，重启 DSH
    后仍然有效。
  - 右键菜单跟随鼠标位置，越界会自动收进窗口；Esc、点击空白、窗口缩放都会关闭。
- 新增 `POST /skip-commit` 接口（`repo`、`hash`、可选 `skipped`），对比接口的
  每个提交新增 `skipped: boolean` 字段。

## [1.7.0] - 2026-12-10

### Added

- **分支代码优选**现在会标出哪些提交的内容已经在当前分支里了。判断用
  `git cherry <current> <target>`，它按 patch id 比对，所以 cherry-pick 过的
  提交即使 hash 已经变了也能识别出来。
  - 已优选的提交整条变灰，并带 **已优选** 徽章。
  - 仍然可以手动勾选（只变灰，不屏蔽），hover 有说明。
  - 默认不再预先勾选它们；**全选未优选** 只勾未被优选的提交，避免选中后
    cherry-pick 出空提交。
  - 底部提示会显示「N 个提交已在当前分支存在（灰色，仍可勾选）」。
- 对比接口的返回里每个提交新增 `picked: boolean` 字段。

## [1.6.3] - 2026-12-10

### Fixed

- **分支代码优选**：提交较多时（例如目标分支独有 325 个提交）列表无法滚动，
  下面的提交和底部操作按钮被裁掉，看不到也点不到。提交列表现在是独立的滚动
  区域，表头 **目标分支独有提交（N）/ 全选** 用 `position: sticky` 固定在顶部；
  弹窗高度改为跟随父级可视区域（原来的 `88vh` 在有侧栏的面板里会超出容器），
  列表容器允许收缩（`min-height: 0`），脚部按钮不再被压缩。

## [1.6.2] - 2026-12-09

### Changed

- Expanded the README installation section with the same style of guide used
  by other DSH plugins:
  - DSH Desktop (Windows): **插件 → 添加插件 →
    `github:youyi233/codecommit` → 安装 → 启用**.
  - DSH Web command line:
    `dsh plugin --profile web add github:youyi233/codecommit`.
  - Local source directory and offline `.tgz` installation.
  - Upgrade, uninstall, post-install checks, environment requirements, and
    troubleshooting.
- Added `docs/images/install-flow.svg`, a five-step installation diagram.

## [1.6.1] - 2026-12-09

### Fixed

- Maven settings auto-detection now strips XML comments before parsing.
  Apache's sample `settings.xml` contains a commented
  `<localRepository>/path/to/local/repo</localRepository>` example; it is no
  longer mistaken for the real local repository.
- When an old configuration still contains a placeholder local repository,
  the Maven plan now reads the real `<localRepository>` from the selected
  settings.xml, or omits `-Dmaven.repo.local` and lets Maven resolve it.

## [1.6.0] - 2026-12-09

### Added

- **Auto-detect Maven configuration** in the Settings view: scan the workspace
  for `settings.xml` / `maven-settings.xml` and Maven Wrapper scripts, parse
  the local repository, mirror URL, repository id, and `mirrorOf`, and apply a
  candidate to the current workspace override.
- **提交记录** tab for Git and SVN: recent commits with author, date, hash,
  subject, changed files, and patch. Git history uses `git log`, SVN uses
  `svn log --xml`.
- **分支代码优选**: compare the current branch with another local/remote
  branch, list commits unique to the target branch, select some or all, and
  cherry-pick them onto the current branch. Conflicts route to the existing
  conflict resolver.
- Agent tool actions `history`, `commitdetail`, `compare`, `cherrypick`, and
  `detectmaven`.

## [1.5.0] - 2026-12-09

### Added

- **Update** for a single repository or all selected repositories:
  Git uses `pull --ff-only` (or `fetch --all --prune` when no upstream), SVN
  uses `svn update`.
- **Branch checkout**: list local and remote branches, search them, and switch
  directly from the repository header. A remote branch is checked out with a
  local tracking branch.
- **Maven install**: start `mvn install` from a repository, preview the exact
  command and effective repository paths, stream the build log, cancel a
  running build, and keep the job output while the dialog is open.
- A **设置** view with global Maven defaults and per-workspace overrides:
  Maven command, goals, extra args, `settings.xml`, local repository, remote
  repository, repository id, profile, timeouts, tests, offline mode, and
  mirror-all.
- Default Maven repository values: local `~/.m2/repository`, remote
  `https://repo.maven.apache.org/maven2`. Per-workspace overrides inherit
  blank fields from the global defaults.
- Maven repository configuration is generated into a temporary `settings.xml`
  at run time; an existing user `settings.xml` is copied and the repository /
  optional `mirrorOf=*` is injected without modifying the user file.
- Agent tool actions `update`, `branches`, `checkout`, `maven`, and
  `mavenstatus`.

## [1.4.0] - 2026-12-09

### Added

- Multi-repository selection in the repository list. Check several
  repositories and the main pane switches to a grouped batch-commit view.
- One shared commit message for all selected repositories, with file
  checkboxes grouped by repository.
- **批量提交** and **批量提交并推送** run the existing commit service once per
  repository, then push successful Git repositories. A result dialog reports
  each repository's commit and push status.
- **批量推送** pushes all selected Git repositories that have local commits.
- Repositories with unresolved conflicts block batch commit and offer a
  shortcut to open that repository's conflict resolver.
- A selection bar in the sidebar shows the selected repository count and can
  clear multi-selection.

### Changed

- Repository rows are now accessible selectable containers rather than a
  single nested button, so each row can hold a batch checkbox.

## [1.3.1] - 2026-12-09

### Changed

- Removed the “已达到最大扫描深度” warning banner. The scanner still stops
  descending at the configured depth, but reaching the normal depth limit is
  no longer presented as a problem.
- Expanded the README with step-by-step usage, concrete examples, and three
  illustrations covering search, Ctrl+click navigation, ignore rules, and
  conflict resolution.

## [1.3.0] - 2026-12-09

### Changed

- Replaced the native workspace `<select>` with a styled, searchable
  dropdown. Workspaces can be filtered by title or path, and each option shows
  its full path.
- Replaced the native search-scope `<select>` with the same searchable
  dropdown. Repositories can be filtered by name, path, or SCM kind, with
  GIT/SVN badges and an active check mark.
- The dropdown closes on outside click or Escape, and Enter selects the first
  matching item. The selected value is truncated cleanly when the header is
  narrow.

## [1.2.0] - 2026-12-09

### Added

- Ctrl+left-click (Cmd+click on macOS) on an identifier in the file viewer
  jumps to its definition. Class, interface, enum, struct, function, method,
  field, constant, variable, and `#define` declarations are recognized.
- Definition lookup searches the current repository first, then falls back to
  every other repository in the workspace, which covers cross-module Java
  classes and shared utilities. If a declaration is not present, a matching
  source file name is offered as a fallback.
- A single unambiguous class/field/method definition jumps immediately;
  ambiguous results open a compact candidate list with file, line, kind, and
  source preview.
- The `codecommit` agent tool gains a `definition` action with `repoDir`,
  `file`, `line`, and `word` parameters.

## [1.1.0] - 2026-12-09

### Added

- A search-first home view with two modes: file-name search and file-content
  search. Results span every Git and SVN repository in the selected workspace,
  and any result opens in a line-aware file viewer.
- Git content search uses `git grep --untracked`, so ignored build output and
  dependency directories never appear in results. SVN repositories use a
  bounded local file scan.
- Per-file and bulk **忽略选中** actions. Git writes exact or directory rules
  to `.gitignore`; SVN writes `svn:ignore` on the parent directory. Existing
  rules are detected and not duplicated.
- Ignoring an already tracked file offers to stop tracking it while keeping
  the local file. The deletion is staged, and the panel explains that the
  removal must be committed.
- The `codecommit` agent tool gains `search`, `readfile`, and `ignore`
  actions.

## [1.0.2] - 2026-12-09

### Changed

- Narrow windows keep the repository list and conflict file list usable by
  stacking them above the detail pane instead of hiding them.
- The file-name filter resets when switching repositories so a filter from one
  repository does not hide another repository's files.
- Installation instructions now point to **Plugins > Add plugin** rather than
  an unverified CLI command.

## [1.0.1] - 2026-12-09

### Fixed

- Git merge commits now commit the whole index when Git refuses a
  pathspec-limited commit during a merge, cherry-pick, or revert. The UI says
  when the whole staged result was included.
- The push button is available when a repository has local commits but no
  upstream yet, so the first push can set the upstream from the panel.
- A very large selection is committed through Git's pathspec file instead of
  the Windows command line.
- Unresolved conflict files are rejected by the Host service even if an agent
  asks to commit them, and symlinked conflict files are never read or written.

### Changed

- Large repositories render the file list progressively with a filename
  filter, and small repositories select all committable files by default while
  large ones start unselected.
- Duplicate scan warnings are collapsed.

## [1.0.0] - 2026-12-09

### Added

- Workspace-wide discovery of every Git and SVN working copy, with a single
  scan that reports modified, staged, untracked, deleted, and conflicted
  files.
- Repository cards with current branch, upstream, ahead/behind state, and
  clear "not committed" / "waiting to push" indicators.
- Per-file commit selection and commit message input. Git commits only the
  selected paths and can set the upstream on the first push; SVN commits the
  selected paths directly to the repository.
- Unified diff viewer for tracked and untracked files.
- Side-by-side conflict resolver: conflict blocks are highlighted, with
  "use current", "use incoming", "keep both", and custom text choices for
  every block, plus whole-file choices for binary or unparseable conflicts.
- Optional AI conflict resolution using the model selected in DSH. The
  suggestion is shown for review before a single click applies it and marks
  the file resolved.
- Agent tool `codecommit` so the same scan, status, commit, push, and
  conflict operations are available from chat.
- Chinese and English plugin metadata, an original icon, and a compact panel
  that follows the host theme and works in light and dark mode.
