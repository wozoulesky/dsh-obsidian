# DSH Bridge

把本地运行的 [DeepSeek Harness (DSH)](https://www.npmjs.com/package/@deepseek-ai/dsh) 作为 AI 协作者嵌入 Obsidian：vault 就是它的工作目录，DSH 可以直接读、写、搜索你的笔记。

[English](./README.md)

## 为什么选它

市面上多数 Obsidian ↔ agent 桥接要么嵌一个网页界面，要么套一层命令行。这个插件是**原生客户端**：直接讲 DSH 自己的 RPC 与事件流，再用 Obsidian 自己的 UI 渲染一切。

- **原生，不是套壳**——聊天、工具卡片、审批、计划模式都是真正的 Obsidian 界面：跟随你的主题、字体与快捷键。
- **内联编辑带词级 diff**——选中文本、给一句指令、看 diff、应用；`Cmd+Z` 即可撤销。
- **审批就落在你眼前**——DSH 的写文件/执行确认与追问都在面板内弹出，不用切窗口，断线重连后也不会丢。
- **连接诊断**——`401` / `404` / 连接被拒会被翻译成一句可执行的结论（设置 →「诊断连接」）。
- **经得起长期使用**——760+ 个单元测试、TypeScript 严格构建、产物字节可复现、已上架社区插件库。

插件是客户端而非运行时：它需要一个本地 DSH 来对话（见「前置条件」）。出问题时，诊断按钮会告诉你到底是哪一边的问题。

## 前置条件

- 本机运行中的 DSH 服务。**端口不用你操心**：桌面 App 自 DSH 0.2.1 起每次启动会分配**随机端口**（此前固定 `19387`），`dsh web` 命令默认 `3080`。此外，DSH 0.2.2+ 不再把桌面端 Cookie 写入磁盘，因此插件采用**非阻塞启动 + 零外部命令多级端口发现**：启动时秒开不卡界面，在后台依次尝试已保存地址 → Linux `/proc/net/tcp` 与兼容 0.2.1 的 Cookie 库 → 静态候选（`19387` / `3080`）→ 256 并发滑动窗口回环临时端口扫描（结合 `HEAD /` 401 指纹识别与重签 `session/list` 校验），命中即写回设置并热切换——**一般不需要手填地址**。**运行中也会自动自愈**：DSH 重启或换端口后，插件会在断线退避冷却后自动重新探测；切回 Obsidian 窗口（分级节流）或手动点击重试也会触发探测；在设置页点击「诊断连接」命中新端口也会**原地热切换，无需重载 Obsidian**
- 你的 vault 位于 DSH 可访问的目录范围（DSH 沙箱/工作区配置决定）
- **Obsidian ≥ 1.7.2，且必须是桌面版**。两条限制来源不同，别混：
  - `1.7.2` 是 Obsidian **版本**要求（侧栏 `revealLeaf` 等 API）。更低版本请升级 Obsidian。
  - 「桌面版」是 Obsidian **客户端形态**要求，与版本无关：插件要读 `~/.dsh/.credentials.yaml` 的 secret 来签认证 cookie，移动端没有 Node 文件系统能力，签不出 cookie，因此 `isDesktopOnly: true`。
  - **这不限制 DSH 侧的启动方式**：认证用的是 `~/.dsh/.credentials.yaml` 里同一个 `client-connection/browser-session` secret，与 DSH 以桌面 App 还是 `dsh web` 启动无关；`19387` 与 `3080`（`dsh web` 默认端口）已作为内建静态候选（按 `19387 / 3080` 顺序探测）。桌面 App 已完整真机验证；`dsh web` 走同一条认证与协议路径，但**未单独端到端实测**（见下方兼容性表）。

## 功能

**对话**

- **聊天侧边栏**：流式回复、工具调用卡片、会话切换与新建、加载更早、断线自动重同步
- **审批 / 提问弹窗**：可重试、按会话分组，重连后会重新浮现
- **思考过程**：正文上方的可折叠推理块，流式跟随、回合结束定格
- **图片附件**：从 vault 选图随消息发送，agent 可直接读图

**编辑笔记**

- **内联编辑**：选中文本 + 热键（在 Obsidian 设置中分配）→ 指令 → 词级 diff 预览 → 替换；应用前会复检选区，大段内容降级为确认弹窗
- **@提及文件**：输入 `@` 选择 vault 文件（内容注入）或文件夹（注入目录树），超长截断、缺失有提示
- **斜杠命令与计划模式**：命令清单来自正在运行的 DSH（始终与你的安装一致），另含本地 `/clear`；`Shift+Tab` 切换计划模式

**上下文与掌控**

- **模型与推理档位**：面板内直接切换 provider/模型与 reasoning effort，分组取自你的 DSH 模型目录
- **上下文用量**：状态行显示上下文占用（投影 tokens / 上下文窗口）与输出 tokens
- **待办清单**：展示 agent 的实时待办，含待办/进行中/已完成三态
- **Goal 面板**：查看与操作长期目标（创建 / 暂停 / 继续 / 完成 / 清除）

长会话不会无限膨胀：DSH 压缩历史时，被替换的消息会收敛进摘要而不是持续堆积。

## 截图演示

| 聊天侧边栏 | @ 提及文件选择 |
| --- | --- |
| ![聊天侧边栏：流式会话](https://raw.githubusercontent.com/wozoulesky/dsh-obsidian/master/docs/screenshots/01-chat-panel.png) | ![@ 提及文件选择弹层](https://raw.githubusercontent.com/wozoulesky/dsh-obsidian/master/docs/screenshots/02-mention-picker.png) |

| 内联编辑 diff 预览 | 工具审批弹窗 |
| --- | --- |
| ![内联编辑词级 diff 预览](https://raw.githubusercontent.com/wozoulesky/dsh-obsidian/master/docs/screenshots/03-inline-edit-diff.png) | ![DSH 工具审批弹窗](https://raw.githubusercontent.com/wozoulesky/dsh-obsidian/master/docs/screenshots/04-approval.png) |

| 思考过程与上下文用量 | 待办与目标 |
| --- | --- |
| ![流式中的可折叠思考过程块 + 上下文/输出用量状态行](https://raw.githubusercontent.com/wozoulesky/dsh-obsidian/master/docs/screenshots/05-thinking-context.png) | ![实时待办清单（三态）+ Goal 目标条](https://raw.githubusercontent.com/wozoulesky/dsh-obsidian/master/docs/screenshots/06-todos-goal.png) |

| 模型与推理档位 | 连接诊断 |
| --- | --- |
| ![按 provider 分组的模型下拉 + 推理档位选择](https://raw.githubusercontent.com/wozoulesky/dsh-obsidian/master/docs/screenshots/07-model-effort.png) | ![设置 →「诊断连接」报告连接正常](https://raw.githubusercontent.com/wozoulesky/dsh-obsidian/master/docs/screenshots/09-diagnose-ok.png) |

## 安装（社区插件库）

1. 设置 → 第三方插件 → 浏览 → 搜索 **DSH Bridge** → 安装 → 启用（仅桌面端）
2. 确保本地 DSH 正在运行即可——**地址无需手填**，插件启动不阻塞界面，会在后台通过零外部命令多级探测自动发现真实端口并写回设置。若 DSH 之后才启动或重启换了端口，切回 Obsidian 窗口、点击面板重试或等待后台退避探测都会自动重新连上；仍连不上时可点设置里的「诊断连接」，命中新端口后同样会原地热切换（无需重载）。

界面语言默认**自动跟随 Obsidian 的语言设置**（中文环境显示中文，其它语言显示英文），也可在设置 →「界面语言」中随时手动切换为 **中文** 或 **English**（设置页、状态栏与聊天面板立即生效，命令面板名称在重载后更新）。

偏好手动安装？从 [GitHub Release 页面](https://github.com/wozoulesky/dsh-obsidian/releases) 下载最新产物，解压到 `vault/.obsidian/plugins/dsh-bridge/`。

## 安装（本地开发）

1. `npm install && npm run build`
2. 把 `main.js`、`manifest.json`、`styles.css` 复制到 `vault/.obsidian/plugins/dsh-bridge/`
3. 设置 → 第三方插件 → 启用「DSH Bridge」

## 隐私

所有数据经本地 DSH 转发到其配置的模型供应商，与 DSH Web GUI 使用同一策略。插件本身不发送任何遥测。

## 翻译 / 本地化

插件内置中/英文两套 UI 文案表，并支持通过外部 JSON 覆写自定义任意语言或措辞：

1. 在插件设置面板点击「导出 i18n 模板」——会按当前生效语言在 **vault 根目录**生成 `dsh-bridge.i18n.json`（Obsidian 文件树里直接可见）。
2. 把冒号后的值替换成目标语言（可交给本地 DSH 或任意翻译工具）。
3. 重载 Obsidian（或在设置里关/开插件）生效；反复编辑重载即可调整。

vault 根目录的文件优先；插件目录（`.obsidian/plugins/dsh-bridge/`）里旧式的 `i18n.json` 仍作为回退读取。存在外部覆盖文件时，其中的条目会优先于内置中/英文设置生效（设置页会提示当前生效路径）；删除或重命名该文件即可恢复内置语言。缺失键、空字符串或非法 JSON 会静默回落默认文案。面向模型的指令（内联编辑提示词、@提及展开文本）仍保持中文；这张 UI 文案表可安全翻译。

## 开发

```bash
npm install
npm run dev    # 监听构建
npm test       # 单元测试
```

## 架构

传输层：一元 RPC 走 Node `http`（`POST /api/<namespace>/<method>` + `{args}` 载荷 + 自签 browser-session cookie）；事件流走 `ws` WebSocket（`/api/remote.mux` — `session/follow`、`session/control`、`$events`）。核心层把会话事件折叠为视图模型；UI 层渲染侧边栏与弹窗。

### DSH 版本兼容性

| DSH 版本线 | 插件版本 | 状态 |
| --- | --- | --- |
| **0.2.3 线**（对照 `0.2.3-alpha.4` 协议核查） | 0.2.0+（当前分支） | ✅ **前瞻兼容（尚未在 0.2.3 桌面端真机实测）**：支持 `models/catalog` ↔ `session/modelCatalog` 双路自动回退；Cookie 认证与 WS 多路复用帧协议保持兼容 |
| **0.2.2 线**（已在 `0.2.2-rc.5` 验证） | 0.2.0+（当前分支） | ✅ **协议层真机验证 + Obsidian 1.15.1 界面实测均通过**（2026-12-06）：零外部命令多级端口发现（无磁盘 Cookie 下 787ms 命中随机端口，且 DSH 重启换端口后 Obsidian 无需重启后台自动热切换）、批量 `projection.changes`（标题/上下文/输出实时刷新）、`session/follow` `activate` 能力协商、流式回复、历史翻页与滚动锚定、审批弹窗（含 Esc 关闭不循环与后台切换恢复）、连接诊断及内联编辑 diff 预览全部实测通过；`session/attachment` `ImageAttachmentRef` 契约与 `corrupt-record` 降级已由单测覆盖 |
| **0.2.0 / 0.2.1 线**（已在 `0.2.0-rc.2` 验证） | 0.1.8+ | ✅ **协议层真机验证 + Obsidian 内界面验收均通过**（2026-10-01）：用插件自身代码直连运行中的 0.2.0-rc.2（真实 HTTP + WebSocket），认证、18 个 RPC 端点、`$events`/`session/control`/`session/follow` 三条流全部通过；并在真实 Obsidian 1.13.7 中验收了 @提及、流式输出、审批写文件、内联编辑 diff 与端口自动探测。0.2.1 起桌面 App 每次启动分配随机端口（`dsh web` 仍默认 3080），插件现已兼容 Cookie 库与零命令回环扫描双路径发现。逐条核对记录与验证边界见 [docs/dsh-0.2-compat-audit-2026-10-01.md](docs/dsh-0.2-compat-audit-2026-10-01.md)（其中端口结论已标注过期说明） |
| **0.1.5 线**（已在 `0.1.5-rc.1` 验证） | 0.1.6+（含 0.1.7） | ✅ **真机验收通过**（2026-09-13）：流式输出、审批弹窗、内联编辑 diff、断线重连 |
| **`dsh web` 启动方式**（默认端口 3080） | 0.2.0+ | ⚠️ **未单独端到端实测**。认证、RPC 信封、WS 帧协议与桌面 App 完全相同（共用 `~/.dsh/.credentials.yaml` 里同一个 `client-connection/browser-session` secret），`19387` 与 `3080` 已作为内建静态候选（按 `19387 / 3080` 顺序探测），因此预期可用；但截至 0.2.0 没有在真实 `dsh web` 实例上跑过完整验收。遇到问题请提 issue。 |
| **0.1.2 线**（`0.1.2-rc.1`、`0.1.2`） | 0.1.5+ | ✅ **支持**——本插件最初适配的契约。0.1.6+ 通过能力探测继续兼容：0.1.5 的流式通道按字段请求，服务端拒绝则自动去参重试。真机验收于插件 0.1.5 完成，此后由单测保持 |
| 0.1.2 之前（如 `0.1.0-rc.6`） | ≤ 0.1.4 | ❌ **不支持**——返回 401/404。请升级 DSH，或继续使用插件 0.1.4 |
| 比 0.2.3 更新的 DSH（0.3+） | 最新插件 | ⚠️ **未验证**——DSH 迭代频繁，此前已多次演进部分端点与会话通道契约（0.1.2 → 0.1.5 → 0.2.2 → 0.2.3）。升级 DSH 后面板异常时，请先确认插件是否已更新 |

**直接文件系统访问（依社区审核要求披露）：** DSH 的 browser-session 认证需要读取签名密钥 `~/.dsh/.credentials.yaml`（DSH 进程的凭据库，位于 vault 之外）。本插件对该文件**只读**——绝不写入、绝不记录其内容，仅用该密钥签发 DSH 的 browser-session API（0.1.2-rc.1 起）所需的每请求 cookie。vault API 无法访问该路径（在 vault 根目录之外），因此这一处必须使用 Node `fs`。

## 关联项目

- [obsidian-project-management](https://github.com/wozoulesky/obsidian-project-management)：本插件开发协作所遵循的 Obsidian 项目协作 Skill（项目记录以本机 Obsidian Vault 为唯一事实来源）
