# 埃及代表处工作台 · 数字人 Web 版

埃及代表处工作台（CS Egypt Workbench，原 Dragon Claw）面向「运营数字人基座」的裁剪版 Web 应用（一期），对话助手名为「小埃」（Nile）。包名和发版文件仍沿用 `dragon-claw-dh`；库里存着旧名「Dragon Claw」时自动改显示新名称。与桌面版双线并行：界面沿用桌面版前端，后端按《运营数字人 · Node.js 服务开发规范 v1.0》重写——Node.js 22.21.1、ESM、Fastify，数据只走基座 REST，身份由底座注入。

> 要改代码、查故障或上基座，先看 [实现细节](docs/README-详细版.md)：对话链路、上下文压缩、工具审批、定时任务、共享对话、数据层、前端适配、构建与排障。


## 一期范围

| 模块 | 路径 | 说明 |
| --- | --- | --- |
| 首页与 AI 对话 | `/` | 精简版智能体「小埃」：对话中可直接查询应用库、读取报表概览、读附件、调用技能、生成并发布 HTML 工具；外观与桌面版一致，桌面版专属入口已隐藏（清单见 `static/css/dh-web-trim.css`）。连续的工具调用折叠成一组步骤；历史消息分页加载，大段工具输出按需再取；任意一条回答可「从此处分支新对话」；每条回答可点「有帮助 / 待改进」，点待改进时选原因（答非所问、数据不准、工具失败、不完整、太慢或格式乱）。侧栏对话列表在切回页面、对话结束时自动刷新。外观可选浅色 / 深色 / 跟随系统 |
| 共享对话 | 首页侧栏右键对话「共享…」 | 把一段对话共享给其他工号：按工号、姓名或拼音搜人（候选来自用过本应用的人和一键催办名录，也可直接输入工号），常用群组与最近共享推荐，复制共享链接；被邀请的人经基座通知收到应用消息，打开应用后看到横幅，错过的在消息中心处理。成员直接进入同一段对话（没有副本），每条消息标注发送人，新的提问按提问人自己的身份和权限执行，同一时间只允许一人提问；成员删除对话即退出，发起者可停止共享。成员调用技能需发起人在会话内批准；问指标时先出「指标查询卡片」选口径再执行。标题旁显示正在看的人（提问人高亮），发起者改名后成员看到的标题跟着变。成员可以选中任意文字或整条消息发评论，评论实时推给在线的人，作者和发起者可删。数据存 `biz_records`，不需要改表 |
| 技能 | 首页「技能·插件·工具」 | 8 个内置技能（含 NetCare 数据）；管理员可在对话里创建、导入、改名、删除；所有人可用 `@技能标识` 调用。每次覆盖、回退、删除前自动留一份历史版本（最多 10 份），可查看和回退 |
| 自定义 HTML 工具 | `/custom-tools/<标识>/` | 对话生成或手工导入的工具，在隔离沙箱里运行。可以导入单个 HTML，也可以导入 ZIP（含 `index.html`、样式、脚本、图片），导入时合成一个自包含页面；导入时由 AI 填中英文名称、简介和标签（模型不可用时手动填）。工具市场列出已开放给全员的工具 |
| 插件个人设置 | 首页「技能·插件·工具」 | 普通用户可给已开放的抓取浮窗插件改显示名、从自己的列表移除（只影响本人），移除的在工具市场里恢复 |
| 数据抓取 | `/uivf12` | 脚本与分类管理、fetch 代码解析、AI 适配、宏生成；不在服务端拉起本地浏览器跑宏 |
| 数据导入 | `/sla` | 分类、目标、规则模板、快照、裕湘模板导出；导入时显示逐表进度 |
| 报表看板 | `/report` | 快照入库、趋势、手工校准附件（存应用库） |
| 一键催办 | `/expedite` | 逾期任务、分发策略，可经基座通知接口发送 |
| 月报 | `/monthly`、`/monthly/legacy` | AI 月报与经典月报，`.msg` 导出（颜色转成 Outlook 能识别的写法，单个图表出错不影响整份导出）；AI 月报可打包成可移植技能（报告、数据、渲染组件和 `SKILL.md` 的 ZIP） |
| 大屏看板 | `/bigscreen` | 责任人矩阵、趋势与告警指标 |
| AI BI 看板 | `/ai-bi.html` | 对话生成布局的自定义 BI 看板（走 `/api/ai-report/bi/plan` 规划、`/api/ai-bi` 存取），所有人可建，删除需管理员 |
| 专题分析 | `/topic-analysis` | NetCare / DataFab 专题快照的历史记录、趋势和月报（EOS、证书、变更、拦截、SR 等），月报可导出 PNG / PDF / HTML / Excel / MSG，中英对照可用模型翻译 |
| 值班表 | `/duty-roster` | 夜间运维值班表，按月保存；周日开始、周五周六为周末；常用人员从已保存的表里统计 |
| FRT 核算 | `/frt` | 上传工单表在浏览器里核算，历史快照存服务器（保留最近 50 份） |
| PR 稽查 | `/praudit` | 稽查模板（字段、检查点、报告字段、筛选规则）存服务器，稽查过程在浏览器里完成 |
| 需求广场 | `/requirements` | 提需求、按流程流转（提交 → 接受 → 实现中 → 完成 → 验收 → 评价，管理员流转、本人可改可删），配图与处理记录；提交内容加密传输，大请求自动分块。另有 AI 回答反馈分析（`/api/ai/feedback/analytics`）：按天数、评价、原因、模型、关键词统计；普通用户只看自己的，管理员可看全部 |
| 内置工具 | `/tools/<标识>` | 随包发布的五个工具：奖励申报与评优、负向事件管理、操作激励统计、会议考勤、六个一信息收集（问卷）。页面在 `static/builtin-tools/`，后端分别是 `/api/reward-program`、`/api/department-reward-penalty`、`/api/operation-incentive-snapshots`、`/api/meeting-snapshots`、`/api/surveys`；证据附件存应用库 |
| 友情链接 / 平台推广 | 首页「更多」 | 管理员维护，全员可见；友情链接有可用性探测（打开首页且结果过期时顺带探测，不开后台定时器），推广点击按天统计 |
| 数据探索 | `/db-explorer` | 仅管理员：只读查询业务表，选表看结构、写 SELECT、结果导出 CSV。与对话里的查库工具共用同一套守卫。「数据治理」包括：表字典、派生表与看板指标、数据巡检（按周期查各表行数，突增 / 突降 / 变空 / 表增减 / 查询报错汇总成一条消息发给管理员）、数据收集（各表前 N 行和字段结构，查不到时说明原因）、长期趋势（ETL 节奏、数据新鲜度、分区表角色、表结构变化）。查询超时有降级处理；多实例靠租约保证同一时间只有一个在跑（`src/services/data-watch-service.js`） |
| 消息中心 | 首页左下角铃铛 | 每人一份站内消息：定时任务的结果、对话里执行的写操作（发给管理员）、模型故障切换、管理员名单变更；警告及以上的消息在后台由模型补一句话摘要（每分钟最多 3 次，失败时显示原文）；对话里记下的跟进任务到点也提醒到这里 |
| 全局设置 | 头像 →「全局设置」 | 菜单与分类、平台标识（名称与 Logo，存应用库、多实例共享）、AI 助手（模型方案、按模型和时间的用量趋势）、智能体工具（工具清单、调用次数，管理员可整组或单项停用）、管理员名单（按用户清单展示环境与库内名单、标记本人） |
| 调试面板 | 右下角「调试模式」 | 仅管理员可见：基座读写、Redis、行数上限、SQL 大小、流式、出站探针，实时日志，管理员名单 |

## 数据存在哪里

应用自己不落任何文件、不带任何本地数据库：

- **业务数据**全部经基座 REST 接口写进平台分配的应用库（MySQL），表结构见 `db/init.sql`（38 张基础表，另有 26 张 `team_` 开头的团队版表），唯一的取数入口是 `src/dao/scoped.js`。
- **团队隔离**：超级管理员可以把账号分到不同团队，非默认团队读写工具页面时自动改用 `team_<表名>`（`src/dao/team-scope.js`）。没分团队的账号用原表，所以老数据不用迁移。团队版表由 `node scripts/gen-team-tables.mjs` 生成，新增工具表时要加进 `TEAM_TABLES` 再重新生成。详见 [实现细节 §8.5](docs/README-详细版.md)。
- **缓存**只用基座提供的 Redis 接口（带应用前缀）。
- **文件类内容**（上传的附件、图片、Logo、自定义工具页面）转成文本存应用库，超过约 128K 字符的字段自动分片存 `dh_chunks`。
- **进程内存**里只有不需要持久化的东西：最近的日志、模型熔断状态、等待确认的写操作、几十秒的配置缓存；重启即清空，多实例之间不共享也不影响正确性。
- 专题分析、值班表、FRT 核算、PR 稽查四个页面，以及需求广场、问卷、会议考勤、操作激励、奖励申报、负向事件、跟进任务、NetCare 表标注，都共用一张记录表 `biz_records`（`src/services/record-store.js`），不各建各的表。
- 浏览器端：界面偏好、月报里手工改过的文案等存在各自浏览器的本地存储里，不上传。

## 自动发版

推送到 `main` 后，GitHub Actions（`.github/workflows/release.yml`）会跑测试、打完整包和精简包并发布 Release。版本号自动确定：`dragon-claw-dh.version` 里的版本比上一个 Release 新就用它（手工升大版本、小版本时改这个文件，或运行 `node scripts/release-version.mjs 1.8.0`），否则在上一个 Release 上把修订号加一。提交说明里带 `[skip release]` 的推送不发版。

## 上基座

1. `npm run build` 生成 `dist/dragon-claw-dh-<版本>.zip`（完整包），`npm run build:lite` 生成精简包。
2. 上传 ZIP 创建应用：建表脚本 `db/init.sql`、升级脚本 `db/upgrade.sql` 都写在 `app.json` 里，基座创建 / 更新应用时自动在应用库执行（升级脚本只有 `CREATE TABLE IF NOT EXISTS`，可重复执行），不需要 DBA 手工操作。
3. 用自己的工号第一个打开应用——首位被识别出工号的访问者自动成为管理员。
4. 打开右下角「调试模式」，按 [docs/基座验证清单.md](docs/基座验证清单.md) 逐项验证。

**两个包怎么选**：先传完整包。如果创建应用时依赖安装失败（内网源缺少 `exceljs`、`@tutao/oxmsg`、`acorn`、`jszip`、`@fastify/multipart` 中的某一个），改传精简包——它只依赖 `fastify`、`@fastify/static`、`pino`、`undici`，应用能正常启动，受影响的功能（服务端 Excel 导出、`.msg` 导出、fetch 代码解析、报表备份包、文件上传）会提示改用完整包。

> `package-lock.json` 里的下载地址指向内网源，但它是在外网生成后替换地址得到的（包名、版本、完整性校验值不变）。合规收尾时请在内网机器上执行一次 `npm install` 重新生成并提交。

## AI 智能体

对话接口 `/api/ai/chat` 背后是一个工具调用循环（`src/agent/`），事件协议与桌面版相同，前端直接复用。

| 工具 | 作用 |
| --- | --- |
| `query_database` / `read_database_table` / `database_schema` / `list_databases` | 只读查询应用库的业务表；注入了 `BUSINESS_DATASOURCE_NAME` 时也能查平台授权的业务数据源 |
| `get_report_overview` | 最新一期报表的总分、分类得分、未达标指标 |
| `read_file` | 读取对话里上传的附件（文本、Excel、Word、PPT 会提取成文字） |
| `read_skill` / `save_skill` | 读取、保存技能 |
| `publish_html_tool` | 把对话里生成的 HTML 发布成自定义工具 |
| `read_custom_tool` | 读取已发布自定义工具的源码与元数据，便于继续修改后重新发布 |
| `find_platform_tools` | 平台有哪些功能页面、怎么打开 |
| `update_plan` / `ask_user` | 多步任务的进度清单；需要用户拍板时给出选项按钮 |
| `calculate` | 精确计算占比、增减幅、工作日等（自写解析器，不用 eval） |
| `memory` | 按工号保存的长期偏好，跨对话生效；拒收密码、密钥 |
| `netcare_tables` / `netcare_describe` / `netcare_query` / `netcare_sql` | NetCare 数据探查：在平台授权的业务数据源上找表、看字段和取数提示、结构化查询、只读 SQL（注入了 `BUSINESS_DATASOURCE_NAME` 才可用） |
| `followup_create` / `followup_list` / `followup_update` / `followup_close` | 跟进任务：只读写本人的任务，按紧急度（埃及工作日）提醒到消息中心，相关人填了工号的也会收到 |
| `get_expiring_followups` | 最新一期入库报表的临期 / 超期催办明细，与「一键催办」同一份数据（只读） |
| `sla_find_metric_rules` / `sla_update_metric_conditions` / `sla_list_metric_rule_changes` / `sla_revert_metric_rule_change` | 数据导入指标规则：查找条件值并对照最近导入数据给出命中行数、批量替换/加别名、查看与回退改动（仅管理员） |
| `read_tool_guide` | 平台页面和内置工具的使用说明（`src/agent/tool-guides.json`） |
| `read_page_config` | 读取各页面保存的配置（催办通讯录、报表看板配置、导入映射模板、月报模板等 SQL 查不到的部分），只读，原样返回 |
| `search_my_conversations` / `read_my_conversation` | 用户明确要求时，查找、读取本人以前的对话（含已加入的共享对话），只有问答正文 |
| `netcare_boards` | 读取数据治理里按看板 SQL 算好的指标结果，问看板指标时优先用它 |
| `sla_read_metric_rules` / `sla_edit_metric_rules` | 读取、整条新增 / 修改 / 删除数据导入指标规则，可回退（仅管理员） |
| `list_uiv_scripts` / `read_uiv_script` / `save_uiv_script` / `move_uiv_script` / `delete_uiv_script` | 查看和管理数据抓取脚本（改动仅管理员） |
| `query_data` | 分析对话里上传的 Excel / CSV：服务端筛选、分组、聚合，只把结果给模型 |
| `view_image` | 看对话里上传的图片（消息里附带的图片会自动附给模型） |
| `insert_database_row` / `update_database_rows` / `delete_database_rows` | 修改 8 张业务配置表（仅管理员；必须带条件；单次最多 200 行） |
| `send_notification` | 经基座通知接口发邮件（仅管理员） |

**写操作要确认**：改数据、发通知、删脚本之前，对话里会弹出确认卡（选「本次会话不再询问」后，同一对话里的同一工具不再弹卡）（写明影响多少行、发给谁），只有发起人能点「允许」，5 分钟不确认按取消。定时任务在无人值守时运行，不执行任何写操作。

**步数预算**：每轮对话先给 30 步，只要还在产出新结果就继续加，最多 120 步；同一调用反复返回相同结果，或工具接连失败，会提前停下。停下后模型不再调工具，直接总结，回复里写明用了多少步、调了几次工具（`src/agent/step-budget.js`；可用 `DH_AGENT_MAX_STEPS`、`DH_AGENT_MAX_STEPS_HARD`、`DH_AGENT_TURN_TOKEN_BUDGET` 调整）。

**长对话**：前端只带最近 12 条消息；更早的消息由服务端从会话记录里补上，攒够 24 条或超出模型上下文预算时压缩成摘要（`/compact` 可手动压缩）；压缩失败会隔几步再试。新对话由模型起一个短标题。

**故障切换**：模型请求在还没输出内容前遇到限流或网关抖动会重试一次；在「AI 助手」里打开「主模型异常时自动切换」后，还会换到其他已配置密钥的方案，某个方案连续失败 3 次会被跳过 60 秒。

**不脱敏**：内容脱敏已于 2026-11-27 取消（误伤技能与业务文本），工具结果、技能、记忆和对话原样交给模型；凭据请勿写入技能或业务数据。

**斜杠命令**：`/new` 新对话，`/session` 找历史会话，`/compact` 压缩上下文，`/schedule` 定时任务，`/plan 任务` 先出计划、确认后再执行，`/btw 问题` 顺便问一句（不计入当前对话、不保存）。

**定时任务**：对话里输入 `/schedule 明天 9:00 汇总昨天的未达标指标`、`/schedule 每个工作日 9:30 看一下待办` 等，到点以创建者身份执行，结果写进对话。左侧「定时任务」查看和取消。工作日沿用桌面版默认日历（周日至周四）。

- **模型接口**：OpenAI 兼容接口（多数内网网关）和 Anthropic Messages，都走流式 + 工具调用。网关不支持工具调用时自动退回纯对话。在「全局设置 → AI 助手」里配置。
- **查库的边界**：只允许单条 `SELECT`；应用库只开放业务表（导入、报表、月报、抓取脚本），对话记录、模型密钥、管理员名单、附件等表查不到；结果最多 500 行，大字段自动省略。规则在 `src/agent/tools.js`，用例在 `tests/agent.test.js`。
- **HTML 工具的边界**：页面在不带 `allow-same-origin` 的沙箱里运行，拿不到平台的登录信息；CSP 禁止一切网络请求和弹窗，数据带不出去。需要平台数据时用页面内置的只读接口 `DH.query(sql)`、`DH.report()`、`DH.me()`，权限与打开工具的人相同。普通用户发布的只有自己可见，管理员发布的所有人可见。
- **附件**：单个最大 20MB，每人保留最近 60 个，只有上传者本人能读。精简包不含上传和 Excel 解析组件，附件功能需要完整包。

## 权限

身份来自底座网关注入的 Cookie `iLearningXUserName`（或 `x-user-*` 请求头），应用不自建登录。

- 管理员 = 环境变量 `DH_ADMIN_USERS`（逗号分隔工号）∪ 调试面板里维护的名单；两者都为空时，首位已识别用户自动成为管理员。
- 不能配环境变量、又想在上线前固定管理员：`db/init.sql` 末尾有一行注释掉的预置语句，填上工号后再打包上传，随建表脚本一起执行。
- 管理员名单被别人占了：让 DBA 把 `sys_kv_store` 里 `kv_key = 'dh_admins'` 的值改成 `["你的工号"]`，30 秒内生效。
- 普通用户可以读所有页面，可以对话、编辑 AI 月报、维护月报快照和个人偏好；改全局配置、导入数据、删除快照、调试接口都需要管理员。规则与桌面版一致，见 `src/core/access.js`。
- 拿不到工号的访问者按普通用户处理，永远不会成为管理员。
- 对话会话只属于创建者。
- 消息中心只能看到和处理自己的消息。数据探索与数据治理仅管理员可用（`src/core/access.js` 的 `ADMIN_READS`）。
- AI 回答反馈分析：普通用户只看自己的反馈，管理员可看全部。插件个人设置只影响本人。
- 技能：所有人可用，只有管理员能新增、修改和回退。自定义 HTML 工具：所有已识别用户都能发布自己的。

## 安全说明（请知悉）

- **基座允许其他应用只读本应用的库。** 对话内容、月报正文、导入的数据对同平台其他应用可读，这是平台机制，应用内无法阻止。
- **模型 API Key 加密后入库**，接口不回显。加密口令取环境变量 `DH_SECRET_KEY`；未配置时按应用 UUID 派生，只能避免明文直接出现在查询结果里，不构成真正的保密。需要保密时请让平台注入 `DH_SECRET_KEY`，或直接用环境变量 `AI_API_KEY` 提供密钥。
- 日志（stdout 与调试面板）不记录 Cookie、密钥和 SQL 里的字面量。

## 真库联调（上基座前）

`devtools/real-base/` 是一个开发用的“真库基座”：按基座 REST 约定把 SQL 交给真实 MySQL 8 执行，并模拟网关（`/digital-human/dh/{UUID}/` 前缀 + 工号 Cookie）。它不随应用包发布。

```bash
# 在一台有 Docker 的 Linux 机器上：MySQL 8 + 真库基座 + 应用，对外只占一个端口 5400
bash devtools/real-base/deploy.sh /path/to/dragon-claw-dh-<版本>.zip

# 在开发机上：把全部接口打到真库上，报告 SQL 报错和 5xx
node devtools/real-base/sweep.mjs http://<那台机器>:5400
# 让接口测试的 SQL 也在真库上执行
DH_REAL_BASE=http://<那台机器>:5400 node --test --test-concurrency=1 tests/   # 各用例共用一个测试库，必须串行
```

浏览器打开 `http://<那台机器>:5400/`，输入任意工号即可以该身份进入应用，用来验证权限和前缀。页面底部显示真库上的 SQL 报错次数。

## 本地开发

```bash
npm run dev      # 内存模式，http://localhost:8000，数据重启即丢，页面底部有提示
npm run check    # 规范红线检查（含 static/ 脚本语法检查，一个文件写坏就拦下）
npm test         # 接口、权限与浏览器端到端测试
```

规范要求基座上跑 Node 22.21.1（`app.json` 与 `.nvmrc` 锁定，`npm run check` 会核对）；本地开发用任意 22.x 即可，`.npmrc` 已关 `engine-strict`，`npm ci` 不会因小版本拒绝安装。浏览器端到端测试需要 Playwright，用 `PLAYWRIGHT_MODULE_PATH`、`CHROMIUM_EXECUTABLE_PATH` 指定位置，找不到时自动跳过。

接真实基座联调：复制 `.env.example` 为 `.env`，填入基座地址并设 `LOCAL_DEV_MEMORY=0`。

## 启动与排障

`run.js` 是一个 CommonJS 启动器，应用代码在 `src/`（由 `src/package.json` 声明 ESM）。

**为什么根目录不是 ESM**：基座启动应用时会在应用目录里放一个它自己的 CommonJS 文件 `dh-identity-loader.js` 并预加载。根目录的 `package.json` 如果声明 `"type": "module"`，Node 会把它当成 ES 模块，报 `require is not defined in ES module scope`，应用还没运行就退出（1.0.0 在基座上就是这样失败的）。`npm run check` 会拦住这种写法。

**启动日志**（stdout，JSON，一行一条，`category` 为 `BOOT`）：

| 日志 | 内容 |
| --- | --- |
| `boot: 启动环境` | Node 版本、工作目录、启动参数、预加载的模块、应用目录里的文件（标出不属于本包的）、环境变量是否注入（只报有无，不打印取值） |
| `依赖检查：…` | 加载应用之前逐个核对：必需依赖（fastify、@fastify/static、pino、undici）和可选依赖是否装上、版本是否与锁文件一致、锁文件里的每个包是否都在 `node_modules`、`npm ci` 是否正常结束、锁文件下载地址是不是内网源。每个问题单独一行，带「处理」建议。必需依赖缺失时直接中止启动，不再抛一屏 `ERR_MODULE_NOT_FOUND` |
| `boot: 这些环境变量没有注入` | 缺了哪些基座地址类变量 |
| `boot: 加载应用模块` / `模块加载完成` / `启动完成` | 各阶段耗时 |
| `启动失败（阶段）` | 错误信息、错误码、堆栈前 12 行，以及针对常见原因的处理提示；同时写到 stderr |
| `server started` | 开始监听 |

启动环境快照也会出现在调试面板的「实时后端日志」里；「身份与环境」页签直接显示依赖检查结论和平台注入的文件。

## 与规范的对应

37 条要求的逐条对照（实现位置、怎么验、偏离项的改法）见 [docs/基座规范对照.md](docs/基座规范对照.md)；下表只列主干。

| 规范要求 | 实现 |
| --- | --- |
| 统一响应体、业务失败 HTTP 200（§8） | 前端垫片声明 `x-dh-envelope` 后，服务端返回 `{code,message,data,total,elapsed_ms,cache_hit}`；垫片再还原成桌面版前端的原协议，页面代码不用改。未声明的调用方保持原协议 |
| API 基址按路径拼接（§12.2） | `static/js/api.js`；从桌面版沿用的页面由 `static/js/shared/dh-runtime.js` 统一改写 |
| 唯一取数入口（§7.3） | `src/dao/scoped.js`，超过单页 1000 行自动翻页；超过约 128K 字符的字段（快照、图片、原始文件）自动切片存进 `dh_chunks`，读取时拼回，单条 SQL 始终远小于 1MB |
| 健康检查（§9） | `/api/healthz`，同时提供 `/health`、`/healthz`；基座探测结果缓存 10 秒，基座抖动不会导致应用被重启 |
| 反代前缀（§11.3） | `rewriteUrl` 剥离 `x-forwarded-prefix`，网关已剥离时原样通过 |
| 日志（§10） | pino 结构化 JSON 输出到 stdout |

已知偏离：`static/` 中沿用自桌面版的脚本仍含 `/api/...` 字面量（运行时由垫片改写，功能正常）。如果平台对 `static/` 做字面量扫描，需要再做一次机械替换。

## 对标与规划

与桌面版 Dragon Claw、基座 Node 规范的逐项对比、搬迁决策、优先级和路线图见 [docs/对标与规划.md](docs/对标与规划.md)（同名 `.xlsx` 可筛选）。

## 前端与桌面版的关系

`static/` 来自桌面版 `tools-platform/frontend` 的一期页面子集，另有少量数字人专用文件和改动，清单见 `frontend-overlay.json`。桌面版前端更新后，运行 `node scripts/frontend-drift.mjs <tools-platform/frontend 路径>` 查看哪些文件需要同步。

首页只有一套实现（`static/index.html`，根元素 `.platform-home`）。旧首页 `home-page.js` / `home-v2.js` 和旧顶部导航 `navbar.js` / `navbar-settings.js` 已删除，不要恢复：

- 首页：`js/home/home-shell.js`（侧栏、账号菜单、搜索、主题）、`js/home/home-tools.js`（工具导入、市场、卡片）、`js/home/tool-frame.js`（内嵌工具容器）。
- 平台共享脚本按顺序加载：`platform-core` → `platform-dialogs` → `platform-settings-controller`（首次打开设置再加载 `platform-settings.js`）→ `platform-alerts` → `platform-services` → `platform-tool-updates` → `platform-runtime`。职责与主线版 `docs/frontend-architecture.md` 一致。
- 基座专有差异：设置里「账号」页签只放审计日志；退出跳 `401.html`；服务状态没有「平台自检」和日志 ZIP 导出（基座后端无这些接口）；路径经 `dh-runtime.js` 处理 `DH_BASE`。
- 自定义工具无论内嵌还是独立窗口都落到静态 `custom-tool.html?slug=`：底座 Nginx 只把 `/api/*` 转给 Node，不要照搬主线版直达 `/custom-tools/<slug>/index.html` 的做法。

`tests/platform-architecture.test.js` 守住以上约束。
