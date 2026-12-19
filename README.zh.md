# DSH Bridge

把本地运行的 [DeepSeek Harness (DSH)](https://www.npmjs.com/package/@deepseek-ai/dsh) 作为 AI 协作者嵌入 Obsidian：vault 就是它的工作目录，DSH 可以直接读、写、搜索你的笔记。

[English](./README.md)

## 为什么选它

市面上多数 Obsidian ↔ agent 桥接要么嵌一个网页界面，要么套一层命令行。这个插件是**原生客户端**：直接讲 DSH 自己的 RPC 与事件流，再用 Obsidian 自己的 UI 渲染一切。

- **原生，不是套壳**——聊天、工具卡片、审批、计划模式都是真正的 Obsidian 界面：跟随你的主题、字体与快捷键。
- **内联编辑带词级 diff**——选中文本、给一句指令、看 diff、应用；`Cmd+Z` 即可撤销。
- **审批就落在你眼前**——DSH 的写文件/执行确认与追问都在面板内弹出，不用切窗口，断线重连后也不会丢。
- **连接诊断**——`401` / `404` / 连接被拒 / TLS 与自定义 CA 故障会被翻译成一句可执行的结论（设置 →「诊断连接」）。
- **经得起长期使用**——890+ 个单元测试、TypeScript 严格构建、产物字节可复现、已上架社区插件库。

插件是客户端而非运行时：它需要一个本地 DSH 来对话（见「前置条件」）。出问题时，诊断按钮会告诉你到底是哪一边的问题。

## 前置条件

- **本机运行中的 DSH 服务**——**端口不用你操心**。哪怕 DSH 桌面版每次启动都会换随机端口（`dsh web` 默认 `3080`），插件启动时也不会卡界面，会在后台自动定位真实端口并连上；DSH 后启动或重启换端口时也会自动重连。
- **你的 vault 在 DSH 允许访问的目录范围内**（由 DSH 的沙箱 / 工作区配置决定）。
- **Obsidian ≥ 1.7.2，且必须是桌面版**（这是两条独立的限制）：
  - **版本 ≥ 1.7.2**：侧边栏视图布局（`revealLeaf` 等）需要该版本以上 API。
  - **仅桌面版（`isDesktopOnly: true`）**：插件需要读取 `~/.dsh/.credentials.yaml` 中的密钥来签名认证，移动端没有 Node 文件系统能力，因此仅支持桌面端。
  - **桌面 App 与 `dsh web` 均可使用**：两者共用 `~/.dsh/.credentials.yaml` 里的同一套认证密钥，`3080` 也是内置默认候选端口。桌面 App 已完整真机验证；`dsh web` 协议路径一致，但尚未单独做端到端实测（见文末兼容表）。
- **非回环地址与 HTTPS（如 Tailscale IP）**：自动端口发现刻意只扫描本机回环（`http://127.0.0.1`）。若 DSH `webserver` 监听在非回环地址（如 `https://100.64.0.10:3080`）或开启了 `https://`，请在设置页手动填写 **DSH 地址**（关闭设置页、点击「诊断连接」或「重新连接」后会立即生效）。若服务端使用自签、`mkcert` 或内网私有证书，请在设置页填写 **HTTPS CA 根证书文件路径**（`mkcert` 请填 `mkcert -CAROOT` 下的 `rootCA.pem`，不要只填单站点的 `cert.pem`）或配置环境变量 `NODE_EXTRA_CA_CERTS`；插件会将其追加到默认信任库并同时用于 `https` RPC 与 `wss` 实时事件流。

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

1. 打开 **设置 → 第三方插件 → 浏览**，搜索 **DSH Bridge**，点击 **安装** 并 **启用**（仅桌面端）。
2. 确保本地 DSH 正在运行即可——**不需要手填地址**，插件会在后台自动发现真实端口并写回设置。
3. 点击左侧工具栏的机器人图标（或在命令面板运行「打开 DSH 面板」）即可开始对话。

如果 DSH 在 Obsidian 之后才启动，或者重启换了端口：切回 Obsidian 窗口、点击面板里的「重新连接」，或者点设置里的「诊断连接」，都会自动原地切过去，不需要重启 Obsidian。

**界面语言**：默认自动跟随 Obsidian 的语言设置（中文环境显示中文，其它语言显示英文）；也可以随时在 **设置 → 界面语言** 里切换为 **跟随 Obsidian / 中文 / English**——设置页、状态栏、左侧图标提示和已打开的聊天面板都会立刻生效，命令面板名称在重载插件后更新。

偏好手动安装？从 [GitHub Release 页面](https://github.com/wozoulesky/dsh-obsidian/releases) 下载 `main.js`、`manifest.json`、`styles.css`，放到 `vault/.obsidian/plugins/dsh-bridge/` 即可。

## 安装（本地开发）

1. `npm install && npm run build`
2. 把 `main.js`、`manifest.json`、`styles.css` 复制到 `vault/.obsidian/plugins/dsh-bridge/`
3. 设置 → 第三方插件 → 启用「DSH Bridge」

## 隐私

所有数据经本地 DSH 转发到其配置的模型供应商，与 DSH Web GUI 使用同一策略。插件本身不发送任何遥测。

## 翻译 / 本地化

插件内置中/英文两套 UI 文案表，并支持通过外部 JSON 覆写自定义任意语言或措辞：

1. 在插件设置面板点击「导出 i18n 模板」——会按当前生效语言在 **vault 根目录**生成 `dsh-bridge.i18n.json`（Obsidian 文件树里直接可见）；若文件已存在会先弹出确认框，避免误覆盖已有翻译。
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

- **传输层**：一元 RPC 走 Node `http`/`https`（`POST /api/<namespace>/<method>` + `{args}` 载荷 + 自签 browser-session cookie）；实时事件流走打包内置的 `ws` WebSocket（`/api/remote.mux` — `session/follow`、`session/control`、`$events`），并支持将自定义 CA 证书追加到默认信任库同时用于 `https` 与 `wss`。核心层把会话事件折叠为视图模型；UI 层渲染侧边栏与弹窗。
- **零外部命令多级端口发现与运行期自愈**（适配 DSH 0.2.1+ 随机端口与 DSH 0.2.2+ 无磁盘 Cookie）：启动非阻塞，后台按「已保存地址 → Linux `/proc/net/tcp` 与兼容 0.2.1 的 Cookie 库 → 静态候选（`19387` / `3080`）→ 256 并发回环临时端口扫描（`HEAD /` 401 指纹 + 重签 `session/list` 校验）」定位并原地热切换；运行中遇到断线会按退避冷却重新探测，并在切回窗口（分级节流）、点击重试或「诊断连接」时立即触发。

### DSH 版本兼容性

| DSH 版本线 | 插件版本 | 状态 |
| --- | --- | --- |
| **0.3.0 线**（已在 `0.3.0-rc.1` 验证） | 0.3.1+ | ✅ **Obsidian 1.15.1 真机实测通过**（2026-12-12）：零外部命令随机端口探测与热切换、Session Format V4 `tool/result` 正文与失败状态展示、真实 `approval/request` 弹窗（本地化 `displayReason` 与 `$events/result` 应答）、`subagent` 会话过滤（`session/list`）、`models/catalog` 主端点加载，以及固定 `nonce` 缓存与按地址复用认证实例（启动仅登记 1 台设备、交互期间 `~/.dsh/.credentials.yaml` `deviceId` 零增长）；`user/message`（`retry` / `user-question-reply`）、401 注销恢复、HTTPS 双 Cookie、`side` 过滤与对齐后的 `ImageAttachmentRef` 由单测覆盖。`0.3.2+` 另于 Obsidian 1.15.1 真机（2026-12-19）通过非回环 `https://` + `wss://` 完整证书链与自定义 CA 热同步验证 |
| **0.2.3 线**（对照 `0.2.3-alpha.4` 核查） | 0.3.0+ | ✅ **兼容**（默认优先请求 `models/catalog` 并自动回退 `session/modelCatalog`；尚未单独在 0.2.3 桌面端真机实测） |
| **0.2.2 线**（已在 `0.2.2-rc.5` 验证） | 0.3.0+ | ✅ **Obsidian 1.15.1 真机实测通过**（2026-12-06）：无磁盘 Cookie 端口自动发现（~0.8s）+ DSH 重启自动热切、批量 `projection.changes`、`session/follow` `activate`、流式对话、滚动锚定翻页、审批弹窗、连接诊断、内联编辑 diff、实时切换语言全部实测通过；`ImageAttachmentRef` 与 `corrupt-record` 降级由单测覆盖 |
| **0.2.0 / 0.2.1 线**（已在 `0.2.0-rc.2` 验证） | 0.1.8+ | ✅ **Obsidian 1.13.7 真机实测通过**（2026-10-01）：认证、18 个 RPC 端点、三条事件流、@提及、审批、内联编辑与随机端口探测（Cookie 库 + 回环扫描）。详细记录见 [docs/dsh-0.2-compat-audit-2026-10-01.md](docs/dsh-0.2-compat-audit-2026-10-01.md) |
| **0.1.5 线**（已在 `0.1.5-rc.1` 验证） | 0.1.6+（含 0.1.7） | ✅ **真机验收通过**（2026-09-13）：流式输出、审批弹窗、内联编辑 diff、断线重连 |
| **`dsh web` 启动方式**（默认端口 `3080`） | 0.2.0+ | ⚠️ **未单独端到端实测**：与桌面 App 共用 `~/.dsh/.credentials.yaml` 认证与 RPC/WS 协议，`19387 / 3080` 已作为内置静态候选。遇到问题请提 issue |
| **0.1.2 线**（`0.1.2-rc.1`、`0.1.2`） | 0.1.5+ | ✅ **支持**：通过能力探测自动忽略服务端不支持的 0.1.5 字段；0.1.5 已真机验收，此后由单测保持 |
| 0.1.2 之前（如 `0.1.0-rc.6`） | ≤ 0.1.4 | ❌ **不支持**——返回 401/404。请升级 DSH，或继续使用插件 0.1.4 |
| 比 0.3.0 更新的 DSH（0.3.1+ / 0.4+） | 最新插件 | ⚠️ **未验证**——DSH 跨版本会调整端点与消息格式，升级 DSH 后面板异常时请先检查插件是否有新版本 |

**直接文件系统访问（依社区审核要求披露）：** 插件仅在三类场景使用 Node `fs` 访问 vault 根目录之外的路径（vault API 无法越过根目录）；全部为**严格只读**、不写盘、不外传密钥本身、零 `child_process` 外部命令调用：
1. **鉴权（`~/.dsh/.credentials.yaml` / `$DSH_HOME/.credentials.yaml` 或设置中的自定义路径）：** 仅读取签名密钥用于为你配置的 DSH 地址（默认本机）签发 browser-session cookie，绝不写入、绝不记录或外传密钥本身。
2. **本地端口发现回退：** 仅在自动定位本机 DSH 端口时只读 Linux `/proc/net/tcp` 与 `/proc/net/tcp6`（无需派生 `lsof`/`ss`），以及兼容旧版 DSH `0.2.1` 桌面端时只读其 Chromium `Cookies` / `Network/Cookies` 文件（位于系统 Electron 用户目录 `@deepseek-ai/dsh-desktop` 下）。
3. **自定义 HTTPS CA 根证书（可选设置项或 `$NODE_EXTRA_CA_CERTS`）：** 严格只读，且**仅在**配置了 `https://` 地址与自定义 CA 路径（或 `NODE_EXTRA_CA_CERTS`）时才读取，用于校验用户指定的 TLS 服务端证书。
