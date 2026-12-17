# 项目维护上下文

更新日期：2026-12-17。

## 文档职责

- [README](../README.md)：功能、运行要求与使用入口。
- [开发指南](development.md)：模块职责、生命周期、构建和验证方法。
- [贡献指南](../CONTRIBUTING.md)：变更流程与 Conventional Commits。
- [安全说明](../SECURITY.md)：运行时、凭据、主机信任、SFTP 与远端监控/进程安全边界。
- [AGENTS.md](../AGENTS.md)：统一 AI 协作与事实核验规则。

本文件仅保留后续开发所需的状态与关键决策，不重复使用说明、安全细节或单次验证流水；短期计划与本地记录放在已忽略的 `docs/plans/` 或 `docs/local/`。文档描述不能代替源码核对或本轮运行验证。

## 当前范围

- Electron + React + TypeScript + shadcn/ui 桌面应用，已有本地 PTY、SSH 直连、多标签、连接与分组管理、设置、终端剪贴板 / 搜索 / 外链、公开连接导入导出、SFTP 传输中心与目录批次，以及 SSH 系统监控与进程管理。
- 标签默认上限 4（可设 1–8），后台终端保持挂载；关闭活动会话默认确认，退出后保留输出并支持显式重连；刷新或退出不恢复会话、不自动重连或重放命令。
- 仅维护桌面运行模式。Vite 只服务于 `127.0.0.1:5180` 开发热更新；正式资源经 `app://novaterminal/` 加载，不监听 HTTP / WebSocket。
- Windows x64 支持构建自包含可运行目录包（无需系统 Node.js 或 Vite）。安装器、代码签名、自动更新、跳板机、SSH Agent 与交互式多因素认证未实现。

## 关键实现决策

- **工程与依赖**：使用 npm + `package-lock.json`；源码按 `src/main` / `src/preload` / `src/renderer` / `src/server` / `src/shared` 分层，Vite 根为 `src/renderer`（`@`、`@shared`）。Electron 44.12.0、打包工具与 esbuild 固定版本；ASAR 解包原生模块与 ConPTY；macOS `postinstall` 修复 `node-pty` 1.1.0 当前架构 `spawn-helper` 执行位。
- **UI 与窗口**：官方 shadcn CLI（Radix / Nova）+ 统一主题 tokens，完整保留 `.agents/skills/shadcn/`、`THIRD_PARTY_NOTICES.txt` 与 `licenses/`；保留 `src/renderer/src/lib/utils.ts` 兼容 CLI 配置。窗口无系统边框，48px React 页头可拖动、交互区与浮层 `no-drag`，`novaWindow` 仅允许固定窗口动作；macOS 保留最小 `appMenu` / `editMenu`，Windows / Linux 清空菜单；Windows 启动保留 `windowsHide: false`。右键菜单弹起后屏蔽触发按键释放防误选。
- **进程与安全**：renderer 开启沙箱与上下文隔离、关闭 Node 集成；每会话独立 utility process；同用户数据目录使用 Electron 单实例锁。设置页为应用内独立页（共享草稿、工作区挂载但隐藏/inert），外观更新直接应用到已有 xterm。退出协调使用编号 + ACK，5 秒无界面响应才强制继续。
- **终端输入输出与搜索**：有界缓冲、UTF-16 ACK 背压、整批 IPC 输入预留（主进程按速率限流、会话进程 256 KiB 写入队列，超限整批拒绝不中断会话）；`onBinary` 按 Latin-1 Buffer 保留旧式鼠标报告。普通搜索用 SearchAddon，正则在独立 Worker 中限时 500ms 执行（快照上限 4,194,304 UTF-16 单元，保持 proposed API 关闭）；外链仅允许 http/https。
- **SSH 右侧互斥抽屉**：标签栏右侧提供 `文件传输` / `监控` / `进程` 互斥开关，同一时间仅展开一个面板，底部状态栏只保留状态、尺寸与编码。
  - **SFTP**：`src/main/transfers/` 管理队列、路由和版本化恢复，默认全局 4、每服务器 2。共享模式使用会话工作进程，独立模式按需启动 `file-worker.cjs`，固定主连接身份，空闲 120 秒回收。面板卸载不停止任务。只有独立进程已承载的任务可明确选择脱离终端。系统选择器授权路径，临时文件非覆盖发布，恢复时校验已有前缀。目录批次最多 1000 项，支持跳过和保留两份，未开放覆盖。
  - **系统监控与进程管理**：主连接独立 exec。自动监控采用有界流，保留手动和兼容快照，隐藏时取消。进程列表默认 5 秒刷新，最多 300 条，按 boot ID 和启动计数核对，使用一次性引用，仅允许 PID 大于 1 的 TERM/KILL，身份不可靠时只读。

## 数据与兼容性

- **认证与凭据**：密码优先标准 password，PAM keyboard-interactive 仅应答单个隐藏 `Password:` / `密码：`；秘密仅经 `safeStorage` 加密存储（不返 renderer、不降级明文）。本机私钥文件按窗口绑定临时令牌保存路径与可选口令，每次连接实时校验并读取原文件。资产上限 500 项 / 8 层分组（凭据库预留 1 条替换空间共 501 条），每次加载校验资产后按有效 `credentialId` 回收无引用密文。
- **存储与交换**：正式与开发模式的资产、凭据、设置隔离存储。主机指纹按端点与公钥算法硬链接原子发布，无算法旧记录继续约束该端点；握手与认证/启动各限时 20s（总启动 120s）。公开导入导出为 `novaterminal.connections` v1（上限 2 MiB，白名单排除所有秘密与指纹，导入 SSH 须编辑补全认证）。资产无根/未分组容器，顶层分组优先、同类按创建顺序。

## 验证边界

- 自动化测试入口见 [开发指南](development.md#自动化测试)；Node.js 进程适配仅位于 `tests/`，桌面变更须跑真实 Electron 冒烟，目录包另跑 `test:package`。macOS 冒烟可显式传入 `--mock-keychain`，真实 Keychain 授权与升级读取已有密文仍需专项验证。
- SSH / SFTP / 远端监控与进程自动化均使用本机临时协议夹具、测试密钥与合成点击/弹窗返回值，不等同于真实多发行版 Linux / BusyBox / 非 Linux 服务器、物理键鼠、真实 IME、原生选择器、系统主题视觉或断网故障残留验收。
- 尚无持续集成；单次本机验收与 `npm audit` 结果不代表跨平台或长期无漏洞。
