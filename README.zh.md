---
description: "Ctrl/Cmd+F 搜索当前会话，Ctrl/Cmd+Shift+F 打开 Codex 风格命令菜单：聊天、操作、工作区文件与文本一屏直达。"
kind: "package-bundle"
---

# dsh-command-menu-search

[English](README.md) | 中文

<a href="https://github.com/mentu420/dsh-command-menu-search/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/mentu420/dsh-command-menu-search/actions/workflows/ci.yml/badge.svg" /></a>
<a href="https://github.com/mentu420/dsh-command-menu-search/releases"><img alt="Release" src="https://img.shields.io/github/v/release/mentu420/dsh-command-menu-search" /></a>
<a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-yellow.svg" /></a>
<img alt="DSH: 0.4" src="https://img.shields.io/badge/DSH-0.4-4d6bfe" />

## Summary

这是一个「当前会话搜索 + 命令菜单」插件。`Ctrl/Cmd+F` 保留为当前对话内的紧凑查找条；`Cmd/Ctrl+Shift+F` 打开 Codex 风格的命令菜单，在一个弹窗里完成四件事：找回历史聊天、执行 DSH 的常用操作与设置入口、按文件名/路径查找当前工作区文件、按内容检索工作区文本并直接跳到命中行。会话正文与工具输出由宿主进程落进本地 SQLite FTS5 索引，浏览器半只负责交互与结果展示；文件和文本检索只接受 DSH 已经登记过的工作区目录。

## Table of Contents

- [使用这个插件](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与暂缓事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用这个插件

在 Web 或 Desktop 的 **插件** 页启用 **会话搜索与命令菜单**。插件在 `shell.overlay` 注册一个整帧浮层，同时把宿主路由挂到 `/session-search`。不需要构建步骤，`lib/*.js` 就是分发产物。

### 安装

从 npm 安装：

```sh
dsh plugin --profile <profile> add dsh-command-menu-search
```

pnpm 的 24 小时新版本窗口可能跳过刚发布的版本；需要立即安装或可复现安装时写明确版本：

```sh
dsh plugin --profile <profile> add dsh-command-menu-search@0.7.1
```

发布流程也会把预构建 tarball 附在 GitHub Release 上，作为不依赖 registry 的备选：

```sh
dsh plugin --profile <profile> add https://github.com/mentu420/dsh-command-menu-search/releases/latest/download/dsh-command-menu-search.tgz
```

Desktop 可以在 **插件** → **添加插件** 里选择本地目录；本地开发时用 `dsh plugin --profile <profile> add /path/to/dsh-command-menu-search`。如果使用 npx 启动 harness，在命令前加 `npx @deepseek-ai/dsh`。

安装或更新后刷新窗口（`Cmd/Ctrl+R`）加载新的 client bundle。修改了宿主半 `lib/index.js` 或 `lib/store.js` 后，必须完全重启 DSH 才会重新加载路由与索引逻辑；只改 `lib/client.js` 时刷新页面即可。数据库路径和 localStorage 键仍沿用 `dsh-find-in-sessions` 前缀，保证升级后不丢已有索引和用户设置。

### 兼容性

- DeepSeek Harness：`^0.4.0-rc.1`（见 `package.json` 的 `engines.dsh`）
- Node.js：`^24.22.3 || >=26.13.1`（使用内置 `node:sqlite` + FTS5）
- 可选侧栏：`dsh-better-sidebar`（实测 0.35.1）。仅用于会话命中、工具命中的侧栏预览；文件/文本命中使用 DSH 原生右侧栏，不依赖它

### 用法

1. 在任意会话里按 `Ctrl/Cmd+F` 打开当前会话查找条，输入关键词后按 `Enter` 连续跳到下一处命中，`Shift+Enter` 回到上一处，`Esc` 关闭。
2. 按 `Cmd/Ctrl+Shift+F` 打开全局命令菜单。顶部输入框随标签切换 placeholder：`搜索会话` / `搜索操作` / `搜索文件`。
3. 用底部 `全部 / 聊天 / 操作 / 文件 / 文本` 切换范围，`↑` `↓` 移动选中，`Enter` 打开，`Esc` 或点击遮罩关闭。
4. 「全部」空输入时依次显示「快捷操作」「聊天（最近会话）」「最近的文件」；输入关键词后同时聚合聊天、操作、文件与文本命中。
5. 「文件」空输入时显示当前工作区的最近文件，输入后按文件名/路径过滤；底部可切换 Workspace。点击文件通过 DSH 原生右侧栏打开预览。
6. 「文本」输入关键词后检索当前工作区文件内容，显示路径、行号与命中片段；底部可选 Workspace 和文件类型（如 `*.ts`、`*.vue`），点击带行号打开文件预览。

### 键盘

| 按键 | 行为 |
| --- | --- |
| `Ctrl/Cmd+F` | 打开当前会话查找条 |
| `Cmd/Ctrl+Shift+F` | 打开或唤起全局命令菜单 |
| `Enter`（局部查找） | 跳到下一处命中；没有选中时从第一条开始，末尾回绕 |
| `Shift+Enter`（局部查找） | 跳到上一处命中 |
| `↑` / `↓` | 局部查找：选择并跳转；全局菜单：只移动选中 |
| `←` / `→`（全局菜单输入框） | 移动光标 |
| `Enter`（全局菜单） | 打开当前选中的操作、会话、文件或文本命中 |
| `Esc` | 关闭当前查找条或命令菜单 |
| `F3` / `Shift+F3` | 局部查找中前进/后退一处命中 |

`Cmd/Ctrl+K` 已被 DSH 占用，`Cmd/Ctrl+P` 是 DSH 内置文件面板的快捷键，本插件不绑定它们。

### 当前会话查找条

- 宽度不超过 420px，贴在会话内容区上沿下方；量不到内容区时退回视口居中。
- 第一行是放大镜、输入框和 `×` 关闭按钮；第二行是 `↑` `↓` 导航与状态文字。
- 默认检索当前会话正文的最近 7 天；当前没有打开的会话时自动落到全部会话。
- 检索对象、时间窗口通过 localStorage 切换：`dsh-find-in-sessions:mode`（`text` / `tool`）、`dsh-find-in-sessions:range`（`1d` / `3d` / `7d` / `30d` / `all`）。切到 `tool` 后检索工具输出，工具索引首次使用时懒建，输入框提示变为「搜索工具输出」。
- 当前会话内命中直接就地滚动并高亮；目标在当前已加载窗口之外、工具命中或跨会话命中时优先走侧栏预览。

### 全局命令菜单

- **尺寸与字体**：默认约 `720×500`，跟随 DSH 字体变量 `--dsh-content-font-size` / `--dsh-content-font-size-secondary` / `--dsh-content-font-delta`；右下角可拖拽缩放，尺寸保存在 `dsh-find-in-sessions:global-size:v2`。
- **聊天**：搜索所有会话的标题与正文命中，不再只过滤标题命中；空输入时显示最近会话。
- **操作**：空输入列出「快捷操作」（新聊天 / 打开文件夹）、「设置」（通用设置、模型、账号、远程连接、智能体预设、打开配置文件、插件管理）以及 DSH 在当前页面注册的动态命令；输入关键词后按相关度筛选。点击时寻找页面中真实存在的 DSH 按钮或命令入口；找不到入口会提示，不伪造动作。
- **文件**：搜索当前工作区文件名 / 相对路径；空输入显示「最近的文件」，最近打开过的优先，其次按修改时间排序；点击通过 `sidebarRight.openResource` 打开 DSH 文件预览。
- **文本**：搜索当前工作区文件内容，默认按 `*` 全部文本类型，支持 `*.ts`、`*.tsx`、`*.js`、`*.vue`、`*.md`、`*.json` 等过滤；空输入提示「输入内容以搜索文件」，点击带行号打开预览。
- **全部**：空输入为快捷操作 + 最近会话 + 最近文件；输入后聚合匹配的操作、聊天、文件与文本结果。

### 索引范围与更新

- 正文索引与工具索引共用一个本地 SQLite 数据库，路径沿用 `~/.dsh/cache/dsh-find-in-sessions/index.db`，当前 `INDEX_VERSION = 2`。版本变化时自动丢弃旧库重建。
- 正文取 `user/message` / `assistant/message` 的 `text` 块，剔除 `<system-reminder>` 等运行时注入；工具输出取 `tool/result` 的 `text` 块，按 `kind = 'tool'` 单独分区。
- 中文按两字 bigram 切词，ASCII 按整词小写，FTS5 粗筛后必要时用原文终判；长消息按 4000 字分块入索引。
- 启动后后台预热正文索引；之后订阅 `session/event`、`session/created`、`session/disposed`，2 秒防抖后只补变动会话，检索路径不再做全量对齐。
- 工作区文件/文本接口只接受 DSH session header 中出现过的工作区；自动跳过 `node_modules`、`.git`、`dist`、`build`、`out`、`coverage` 等目录、二进制文件与超过 512 KB 的文本文件，文件清单按工作区缓存 15 秒。

### 文件与接口

宿主半只注册一个路由 `/session-search`（`webServer.register`，`auth: 'required'`），用 `op` 区分：

| `op` | 用途 |
| --- | --- |
| `query` | 全文检索命中；`scope=all` 时附带线程级 `threads`、`totalThreads`、`nextCursor` |
| `context` | 命中上下文（前/后各若干条） |
| `occurrences` | 单个会话的命中列表 |
| `recent` | 最近会话 |
| `files` | 会话正文中出现的文件路径（旧接口保留） |
| `workspaces` | 当前已知工作区列表 |
| `workspace-files` | 工作区文件名/路径搜索；空查询返回最近文件 |
| `workspace-text` | 工作区文件内容搜索，支持 `type` 过滤 |

### 失败与恢复

- 找不到真实 DSH 按钮时，操作项会返回中文提示，不会假装执行成功。
- 未安装 `dsh-better-sidebar` 时，会话/工具命中的侧栏预览不可用：会话命中退回切会话并定位，文件/文本命中仍走 DSH 原生右侧栏。
- 非法的 `cwd`（不在 session header 工作区集合里）返回 `403`，避免插件变成任意文件读取器。
- 大工作区首次扫描可能需要几百毫秒；之后 15 秒内命中缓存。扫描超过 20,000 个文件或 12 层目录会截断，不递归符号链接。
- 会话事件有 2 秒防抖，刚写入的最新消息可能稍晚才进索引；稍等再搜即可。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节 —— 点击展开</summary>

### 设计概念

- **两套搜索，共用一条路由。** 当前会话查找与全局命令菜单共用 `/session-search`，通过 `op` 和 `scope` 分流；鉴权围栏只有宿主 `webServer.register` 这一处。
- **当前会话与全局检索的取舍不同。** 当前会话命中和视图在同一屏，`↑↓` 边选边跳，`Enter` 连续前进；全局/工具命中只在 `Enter` 时走侧栏或切换会话，避免跨会话重建页面。
- **文件与文本在工作区现场读。** 会话正文索引交给 SQLite FTS5；工作区文件不建持久索引，按需扫描目录并缓存文件清单，文本搜索按候选文件批量读取。
- **文件打开走 DSH 原生能力。** 用 `dsh-resource://file/session/<sessionId>/<encoded path>` 资源地址调用 `sidebarRight.openResource`，文本命中附带 `{ params: { line } }`；不依赖第三方侧栏插件。

### 源码地图

| 文件 | 作用 |
|---|---|
| [`lib/index.js`](lib/index.js) | 宿主半：`/session-search` 路由、事件订阅与增量同步、查询与上下文响应、工作区接口接入 |
| [`lib/store.js`](lib/store.js) | SQLite FTS5 索引层：bigram 切词、分块、检索、会话线程与上下文查询 |
| [`lib/workspace.js`](lib/workspace.js) | 工作区文件扫描缓存、文件名/路径评分、文本内容检索、工作区汇总 |
| [`lib/client.js`](lib/client.js) | 浏览器半：`Ctrl/Cmd+F` 查找条、`Cmd/Ctrl+Shift+F` 命令菜单、跳转高亮、better-sidebar 预览 tab |
| [`cordis.patch.yml`](cordis.patch.yml) | 插件清单补丁：把包挂载到 DSH profile |
| [`locale/zh.json`](locale/zh.json)、[`locale/en.json`](locale/en.json) | 插件列表显示名称与描述 |
| [`package.json`](package.json) | 包名、版本、导出、DSH 兼容范围与分发文件清单 |

### 检索流程

1. 宿主启动 2.5 秒后在后台预热 `text` 索引：读取 `sessionPersistence.list()` 的会话快照，按 `sizeBytes` 跳过未变化会话，只同步变化的部分。
2. 会话事件到达时只记录脏会话 id，2 秒后 `syncDirty` 对每个 id 做 `stat`，增量或全量重读并写库。
3. 当前会话查找命中来自 `op=query&scope=session`；全局命令菜单的「聊天」来自 `op=query&scope=all` 返回的 `threads`；文件/文本来自 `op=workspace-files` 与 `op=workspace-text`。
4. 文件/文本结果通过 `sidebarRight.openResource` 打开 DSH 右侧栏预览；会话命中优先 `dsh-better-sidebar` 的「命中预览」tab，未安装时退回切会话 + 就地定位。

### 重命名兼容性

插件包名与模块名已改为 `dsh-command-menu-search`，但本地缓存目录 `~/.dsh/cache/dsh-find-in-sessions/`、浏览器 localStorage 键 `dsh-find-in-sessions:*` 与样式 id 保持旧名，避免升级时丢失索引、尺寸、工作区选择等用户状态。

</details>

-----

<a id="further-exploration"></a>
## 进一步阅读

- [功能预览](docs/DETAIL.zh.md) —— 插件页展示的单图说明文档。
- [变更记录](CHANGELOG.md) —— 每个版本改了什么。
- [DeepSeek Harness 插件市场文档](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/plugin-market.md) —— bundle 如何被发现与挂载。
- [DSH 插件管理器文档](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/boot/plugin-manager/README.md) —— 安装、更新与卸载规则。

-----

<a id="model-experience"></a>
## 模型体验

### 模型看到什么

没有。本插件不注册模型工具、不向会话注入指令或上下文，也不写入模型读取的 host row。索引、文件扫描和命令菜单都只服务浏览器半与宿主路由。

### Token 影响

零。包内没有工具声明，插件的请求不会进入 Session。

### KV Cache 影响

无。不会向请求追加任何内容，启用前后可复用的请求前缀一致。

## 已知限制与暂缓事项

<a id="known-limitations-and-deferred-work"></a>

- **召回是字面子串，不是语义搜索。** 搜「本地搜索」不会命中「本地全文搜索」；空格分隔多个词表示同一块内都出现，不要求相邻。
- **单字中文查询较慢。** 一个汉字凑不出 bigram，只能全表扫；多打一个字会快很多。
- **局部查找默认最近 7 天。** 更早的内容需要把 `dsh-find-in-sessions:range` 改成 `30d` 或 `all`。
- **工具输出默认不建索引。** 第一次切到工具模式需读全部会话，约两分钟量级；之后增量更新。
- **文件/文本搜索有边界。** 只扫描已知工作区，跳过依赖/构建目录、二进制文件与 >512 KB 文本；超过 20,000 个文件或 12 层目录会截断；不递归符号链接。
- **文件最近使用记录在浏览器本地。** 最近打开过的文件路径存于 localStorage；换浏览器或清缓存后只剩按修改时间排序的最近文件。
- **操作入口依赖 DSH 当前 DOM 文案。** DSH 设置页或按钮文案大改时，对应操作可能提示「没有找到」，不会伪造动作。
- **全局入口不是 Codex 的 `Cmd/Ctrl+K`。** DSH 已占用该快捷键，本插件改用 `Cmd/Ctrl+Shift+F`，也不绑定 DSH 的 `Cmd/Ctrl+P`。
- **改名保留旧内部键。** 缓存目录、localStorage 键与样式 id 仍以 `dsh-find-in-sessions` 开头，便于已有用户无感升级；新安装用户不受影响。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者上下文 —— 点击展开</summary>

无构建步骤、无第三方运行时依赖，`lib/*.js` 直接分发：

```sh
node --check lib/index.js
node --check lib/client.js
node --check lib/store.js
node --check lib/workspace.js
npm run verify      # 语法检查 + verify-package.mjs + npm pack --dry-run
```

宿主路由的改动需要完全重启 DSH 才能加载；浏览器半改完后刷新页面即可。宿主半与浏览器半通过 `/session-search` 通信，改动 `op` 白名单时同步更新客户端请求与 README 的接口表。索引与切词的取舍写在 `lib/store.js` 的注释里，工作区扫描与缓存策略写在 `lib/workspace.js` 的注释里。

</details>

## License

MIT。见 [LICENSE](LICENSE)；上游仓库为 [ChengGuanjin666/dsh-find-in-sessions](https://github.com/ChengGuanjin666/dsh-find-in-sessions)，版权归 ChengGuanjin666 所有。
