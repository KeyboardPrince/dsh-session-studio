<p align="center">
  <img src="icon.svg" alt="dsh-session-studio" width="80">
</p>

# dsh-session-studio

DeepSeek Harness（DSH）会话管理中枢插件：提供**永久删除会话**（连同日志目录、投影缓存与回退快照彻底清除，并级联清理子代理子会话）与**侧边栏工作区按最近活动排序**。

纯 ESM JavaScript，**无构建步骤**、不依赖任何 `@deepseek-ai/*` 客户端包，只硬依赖宿主 `connection` 服务。

---

## 安装

需要 DeepSeek Harness `0.2.1-rc.2` / `0.2.1-rc.3`、Node.js 18+。三种装法任选：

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
dsh plugin --profile <你的 profile 名> add github:KeyboardPrince/dsh-session-studio#v0.1.0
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
2. 打开 **「设置 → 会话管理」**，应看到总占用空间统计、残留子对话一键清理以及支持按大小排序的批量永久删除列表。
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
- **单条删除 + 「设置 → 会话管理」中枢**：会话行「`...`」菜单保持精简，仅提供单条「删除会话 / 删除归档」（30 秒超时保护）；打开 **「设置 → 会话管理」** 即可查看**总占用空间统计**、**一键清理残留子对话（含体积预览与二次确认）**，以及完整**批量永久删除**列表（支持状态与工作区筛选、关键词搜索、**按时间 / 按大小排序**、下属子对话体积汇总、**Shift+点击连选**、一键全选跳过运行中与数据库存储会话、单次上限 200 条、二次确认与 60 秒超时保护）。
- **先驱逐后删除 + 确定性队列清缓存**：驱逐内存会话后，直接通过主程序投影缓存的 FIFO 写入队列删除缓存（同步清空硬盘与内存表，消除盲等 300 ms 延迟与缓存复活竞态）；缺失该接口的旧版宿主自动回退到共享宽限复查。
- **内存活账本 + 零冷日志解压级联清理**：宿主维护轻巧的懒加载头文件/族谱/目录路径索引（通过快速目录名比对感知外部改动），删除历史对话时绝不解压正文日志，并通过分阶段并发流水线一次性清理父会话与下属全部子代理会话（运行中的子会话自动跳过）。
- **彻底释放注册表引用与秒关收尾**：释放归档/置顶并精准解绑所属工作区；删除当前打开的会话时自动跳转到同工作区其他未归档会话（绝不新建空白会话），确认驱逐后弹窗立刻关闭并在后台静默核对目录。
- **DSH 0.3.x 数据库存储防护**：识别新版 SQLite 存储会话并礼貌拒绝（返回 `409 sqlite-session`），绝不静默假装删除成功。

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

## 宿主侧管理 API（无 UI 入口）

除行菜单调用的 `/api/dsh-session-studio.delete` 外，插件还提供一个受鉴权的多路复用管理端点 `/api/dsh-session-studio.api`（POST JSON），可在浏览器同源环境下直接调用：

| `action` | 说明 |
|---|---|
| `listOrphans` | 列出所有父会话已不存在的孤儿子代理会话 |
| `sweepOrphans` | 清理全部孤儿子代理（支持 `{ action: 'sweepOrphans', dryRun: true }` 预览；自动跳过运行中孤儿） |
| `list` | 列出已持久化会话（含 `live` / `orphan` / `sizeBytes`）、标注、设置与历史回收站条目 |
| `delete` | 删除单个会话（`{ action: 'delete', sessionId }`） |
| `deleteMany` | 串行批量永久删除（`{ action: 'deleteMany', sessionIds: [...] }`，单次上限 **200** 个，单条失败不中断整批） |
| `annotate` / `settings` | 读写会话标签、备注、优先级与自动清理天数 |
| `restore` / `purgeTrash` / `emptyTrash` / `cleanTrash` | 保留的历史回收站管理端点（当前删除不写入回收站；恢复前校验目录与投影缓存冲突，冲突返回 `409`） |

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
node test/service-contract-check.mjs      # 直读 app.asar 校验 0.2.x/0.3.x 宿主服务与设置页契约
node test/perf-regression-check.mjs       # 性能红线、FIFO 队列屏障、活账本与 0.3.x SQLite 防护（20 项）
```

更多术语定义见 [GLOSSARY.md](GLOSSARY.md)，协作约定见 [AGENTS.md](AGENTS.md)。

---

## 许可

MIT，见 [LICENSE](LICENSE)。
