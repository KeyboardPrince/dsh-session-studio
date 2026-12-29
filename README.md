<p align="center">
  <img src="icon.svg" alt="dsh-session-studio" width="80">
</p>

# dsh-session-studio

简体中文 | [English](README.en.md)

DeepSeek Harness（DSH）会话管理中枢插件：提供**永久删除会话**（支持 JSONL 与 DSH 0.3.x / 0.4.x SQLite、删除前影响预览与运行中提前拦截、级联清理子代理与原生侧边对话）、**「设置 → 会话管理」整理台**（总空间统计、回退快照瘦身、残留子对话清理、SQLite 空间压缩、工作区空间排行与失效体检、Markdown 笔记导出、批量归档与批量永久删除），以及可开关的**侧边栏工作区按最近活动排序**。

纯 ESM JavaScript，**无构建步骤**、不依赖任何 `@deepseek-ai/*` 客户端包，只硬依赖宿主 `connection` 服务。

---

## 安装

需要 DeepSeek Harness `0.2.1-rc.2` ～ `0.4.x`、Node.js 18+。三种装法任选：

### 方式一：npm 包名（推荐）

包名 `dsh-session-studio`。在 DSH 侧栏「插件」页点击 **Add plugin** 填入这个包名，或使用 CLI（`dsh plugin` 会把参数转发给 profile 目录里的 `pnpm`）：

```sh
dsh plugin --profile <你的 profile 名> add dsh-session-studio
```

常见 profile 名如 `web`、`desktop`、`tui`、`headless`。

### 方式二：GitHub 仓库

在 DSH 侧栏「插件」页点击 **Add plugin**，填入：

```text
github:KeyboardPrince/dsh-session-studio
```

或使用 CLI：

```sh
dsh plugin --profile <你的 profile 名> add github:KeyboardPrince/dsh-session-studio
```

如需锁定版本，可以指定标签或 commit：

```sh
dsh plugin --profile <你的 profile 名> add github:KeyboardPrince/dsh-session-studio#v0.1.4
```

### 方式三：本地目录（开发调试 / 桌面端本地安装）

```sh
git clone https://github.com/KeyboardPrince/dsh-session-studio.git
dsh plugin --profile <你的 profile 名> add ./dsh-session-studio
```

如果使用桌面版插件管理器，也可以直接通过本地安装入口（`install_bundle`）指向克隆下来的 `dsh-session-studio` 目录。

> 安装完成后，宿主侧变更需**重启 DSH**，客户端侧变更需**硬刷新页面**（`Cmd/Ctrl+Shift+R`）。

### 验证安装成功

1. 在侧边栏任意会话行点击「`...`」菜单，官方「归档」之下应出现危险色的 **「删除会话」**（已归档会话显示 **「删除归档」**）。
2. 打开 **「设置 → 会话管理」**，应看到空间概览、回退快照瘦身、残留子对话清理、工作区空间排行与失效工作区体检、完整会话整理台（导出笔记 / 批量归档 / 永久删除）以及工作区自动排序开关。
3. 侧边栏多个工作区会自动按最近活动顺序排列。

> **注意**：删除操作执行就地 `rm -rf`，**不可恢复**。首次验证建议只在新建的测试会话上试用。

---

## 核心功能

### 1. 永久删除会话

DSH 原生不提供会话删除 API（仅支持归档 / 置顶 / 重命名 / 分叉），会话日志与缓存会持续堆积。本插件在宿主侧通过受鉴权的 `/api` 路由完成完整清理：

| 清理产物 | 路径 | 处置方式 |
|---|---|---|
| 会话日志目录 | `<DSH_HOME>/sessions/--<project-key>--/<encoded-id>/` | 就地 `rm -rf` |
| 投影缓存 | `<DSH_HOME>/storages/session_projcache/sessions/<id>.json` | `rm` |
| 回退快照（`dsh-rewind-plugin`） | `<DSH_HOME>/rewind-snapshots/<id>/` | 存在时 `rm -rf` |

> **不触碰** `<DSH_HOME>/attachments/`（内容寻址且无引用计数，可能被其他会话共享）。

关键机制：
- **单条删除 + 「设置 → 会话管理」中枢**：会话行「`...`」菜单保持精简，仅提供单条「删除会话 / 删除归档」（30 秒超时保护）；打开 **「设置 → 会话管理」** 即可使用完整整理台：
  - **总占用空间与工作区排行**：统计对话日志、子对话与回退快照总占用；按工作区排行并高亮本地目录已不存在的失效工作区（支持一键移除）；
  - **空间瘦身**：一键清空文件回退快照（**保留全部聊天记录**）、一键清理多层残留子对话（含原生侧边对话），以及调用宿主后台 `VACUUM` 压缩 SQLite 空闲页；
  - **一键导出干净笔记**：勾选单条或多条对话导出 Markdown 笔记（单条直下 `.md`，多条由服务端 DEFLATE 打包标准 UTF-8 `.zip`），支持「仅保留问答（过滤思考过程与工具细节）」「完整导出」与可选 **YAML Frontmatter**（兼容 Obsidian 等笔记软件）；
  - **批量整理**：支持状态筛选、快捷筛选（超 30 天未动 / 几乎空白）、工作区筛选、搜索、按时间/按大小排序、点击「查看」跳转预览、**批量归档/取消归档**、仅清所选快照，以及带 Shift 连选与二次确认的批量永久删除；
  - **侧边栏排序开关**：随时开启或关闭工作区按最近活动自动排序（关闭立即恢复官方顺序）。
- **先驱逐后删除 + 确定性队列清缓存**：驱逐内存会话后，直接通过主程序投影缓存的 FIFO 写入队列删除缓存（同步清空硬盘与内存表，消除盲等 300 ms 延迟与缓存复活竞态）；缺失该接口的旧版宿主自动回退到共享宽限复查。
- **内存活账本 + 零冷日志解压级联清理**：宿主维护轻巧的懒加载头文件/族谱/目录路径索引（通过快速目录名比对感知外部改动），删除历史对话时绝不解压正文日志，并通过分阶段并发流水线一次性清理父会话与下属全部子代理会话（运行中的子会话自动跳过）。
- **DSH 0.3.x / 0.4.x SQLite 真删除（2PC + 分叉安全）**：通过两阶段路由标记隔离与宿主 SQLite 单原子事务删除目标会话，仅回收无任何存活会话引用的段、派生表、`.jsonl.zst` 冷归档文件与路由标记，绝不误伤分叉兄弟会话，事务结束前原样恢复数据库触发器并校验未知触发器；若宿主未暴露数据库句柄则安全返回 `409 sqlite-session`。
- **彻底释放注册表引用与秒关收尾**：释放归档/置顶并精准解绑所属工作区；删除当前打开的会话时自动跳转到同工作区其他未归档会话（绝不新建空白会话），确认驱逐后弹窗立刻关闭并在后台静默核对目录。

### 2. 侧边栏工作区按最近活动排序

侧边栏工作区分组自动按四层规则稳定排序（层内保持官方原有相对顺序）：

1. **刚创建的空工作区**（120 秒宽限期，便于新建后立刻定位）
2. **有会话正在运行的工作区**（因 DSH 的 `lastPromptAt` 仅在用户发消息时推进，单独置顶运行中工作区避免长任务沉底）
3. **其余有会话的工作区**（按最新活动时间戳倒序）
4. **空工作区**

边界保护：
- **仅计默认视图可见会话**：自动忽略子代理会话与已归档会话。
- **交互时自动冻结**：鼠标悬停在工作区/会话行上（`data-row-key`），或有菜单/弹窗/下拉列表打开时暂停重排，防止行在点击瞬间移走。
- **纯视图排序、不写盘**：通过客户端模型内部方法 `installOrder` 仅调整展示顺序，不改写 `storages/workspace.json`；若未来宿主版本移除 `installOrder`，自动安静退回官方顺序。

---

## 安全设计

- **鉴权继承**：全部路由通过 `connection.fetch.register` 挂载在 `/api` 之下，自动继承 Connection 的 Host/Origin 栅栏与浏览器会话 Cookie，不暴露无鉴权端点，也不接触 token。
- **运行闸硬拒绝**：通过 `workspace/session-activity`（回退 `agents` 状态）检测运行中的回合、后台任务、子代理与定时提醒，拒绝删除运行中的会话（返回 `409`）；级联清理与孤儿清扫同样遵守运行闸。
- **子代理保护**：拒绝通过删除接口直接单独删除 `origin === 'subagent'` 会话（返回 `409` 并指出父会话），防止 Side Chat 标签页变成无法打开的孤儿。
- **路径穿越纵深防御**：`isSessionId` 白名单显式拒绝 `.`、`..` 与非 `[A-Za-z0-9._-]` 字符；目录定位使用 `encodeSegment` 转义；快照目录与回收站条目解析均额外校验根目录前缀包含关系。
- **状态文件并发安全**：插件自身状态存于 `<DSH_HOME>/.dsh-session-studio/state.json`（不写入会话日志），所有写路径通过 `withStateLock` 串行化与唯一临时文件原子替换。

---

## 宿主侧管理 API

除行菜单调用的 `/api/dsh-session-studio.delete` 外，插件还提供一个受鉴权的多路复用管理端点 `/api/dsh-session-studio.api`（POST JSON），由「设置 → 会话管理」驱动：

| `action` | 说明 |
|---|---|
| `list` | 返回会话列表（含 JSONL/SQLite `sizeBytes`、`snapshotBytes`、`live`、`orphan`、`deletable`）、插件偏好 `settings`、工作区健康状态 `workspaces` 与回退快照汇总 `rewindSnapshots` |
| `inspect` | 只读预览单个会话的运行状态、级联子代理数量（含运行中数量）与预计释放空间 |
| `delete` / `deleteMany` | 永久删除单个或批量会话（单次上限 200 个；同时支持 JSONL 与 DSH 0.3.x / 0.4.x SQLite） |
| `listOrphans` / `sweepOrphans` | 列出或一键清扫全部孤儿子代理与原生侧边对话（含多层嵌套孤儿，支持 `dryRun: true`） |
| `cleanSnapshots` | 仅清理全部或指定会话的回退快照（保留全部聊天记录，跳过运行中会话） |
| `compactSqlite` | 触发宿主后台 SQLite `VACUUM` 空间压缩并回报释放字节数 |
| `exportSessions` | 导出单条或批量会话为干净 Markdown 笔记（`mode: 'qa' \| 'full'`，可选 `frontmatter: true`；批量 ZIP 另由 `/api/dsh-session-studio.export-zip` 服务端压缩） |
| `batchArchive` | 批量归档 / 取消归档会话 |
| `deleteWorkspace` | 通过官方注册表移除目录已失效的工作区 |
| `settings` | 读写插件偏好（`workspaceAutoOrder`） |

示例（在 DSH 页面 DevTools 控制台预览并清理孤儿子会话）：

```js
// 预览孤儿子会话
await fetch('api/dsh-session-studio.api', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ action: 'sweepOrphans', dryRun: true })
}).then(r => r.json())
```

---

## 项目结构

```text
package.json        插件清单（dsh.bundle.patch + dsh.client）
cordis.patch.yml    宿主插件注入配置
index.js            宿主侧：永久删除引擎、级联清理、孤儿清扫、复查与 /api 路由
client.js           客户端侧：菜单项、确认弹窗、超时反馈与工作区排序（纯 JS，无构建）
locale/{zh,en}.json 插件卡片中英文标题与描述
icon.svg            插件图标
test/               离线单测、真实路径校验与契约检查套件
```

---

## 测试与开发

```powershell
node test/guard-check.mjs                 # 测试护栏与合成残留清扫（21 项）
node test/host-selftest.mjs               # 宿主删除/级联/运行闸/复查/加固回归（121 项）
node test/client-selftest.mjs             # 客户端菜单项/确认弹窗/设置页注册/超时反馈
node test/bulk-delete-check.mjs           # 设置页会话管理（空间统计/按大小排序/孤儿清理/批量删除）
node test/workspace-order-check.mjs       # 工作区排序四层/宽限/冻结/降级（25 项）
node test/settle-check.mjs                # 删除后目录收尾回归（16 项）
node test/catalog-refresh-check.mjs       # 目录并集刷新与事件中继（10 项）
node test/host-catalog-union-check.mjs    # 宿主并集、驱逐顺序与缓存复活竞态（37 项）
node test/delete-visibility-check.mjs     # 默认/归档双视图可见性规则（14 项）
node test/path-resolution-check.mjs       # 真实磁盘路径推导校验（10 项）
node test/service-contract-check.mjs      # 直读 app.asar 校验 0.2.x/0.3.x/0.4.x 宿主服务与设置页契约
node test/perf-regression-check.mjs       # 性能红线、FIFO 队列屏障、活账本与 SQLite 降级防护
node test/studio-features-check.mjs       # 真实 SQLite 分叉安全真删除、快照瘦身、Markdown 导出、批量归档与工作区体检
node test/optimization-regression-check.mjs # 0.4.x SQLite 2PC/压缩、side 级联、服务端 ZIP 导出与 semver 矩阵回归（18 项）
```

更多术语定义见 [GLOSSARY.md](GLOSSARY.md)，协作约定见 [AGENTS.md](AGENTS.md)。

---

## 许可

MIT，见 [LICENSE](LICENSE)。
