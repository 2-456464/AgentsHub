# Agent Hub

一款精致的 Electron 桌面应用，用于管理和启动 AI Agent CLI 工具（OpenCode、Claude Code 及自定义命令），每个 Agent 在独立的终端会话中运行。

## 功能特性

### 核心功能
- **多 Agent 管理** — 创建、编辑、删除 Agent 配置，支持设置项目目录、工具类型和自定义命令
- **终端持久化** — 每个 Agent 拥有独立的 xterm.js 终端会话；切换 Agent 时保留终端状态，不会终止进程
- **真实 PTY** — 基于 `node-pty` 实现真正的终端模拟（ANSI 颜色、光标控制、TUI 应用）；若 `node-pty` 不可用则自动回退到 `child_process`
- **内置工具支持** — 预配置 OpenCode 和 Claude Code CLI，同时支持任意自定义 CLI 命令

### 智能状态检测
- **空闲**（灰色）— Agent 未启动
- **启动中**（黄色脉冲）— 进程正在创建
- **运行中**（绿色脉冲）— Agent 已启动，等待用户输入
- **执行中**（黄色快速脉冲）— 检测到终端输出，Agent 正在执行任务
- **已停止 / 已退出**（灰色）— 进程已终止

### 主题系统
- **暗夜黑** — 深色背景搭配紫色强调色
- **珠光白** — 柔和暖白搭配配套配色
- 一键切换，`localStorage` 持久化保存，内联防闪烁脚本确保刷新无跳动

### 界面交互
- 自定义 HTML 菜单栏（File / View 下拉）替代原生 Electron 菜单
- 自定义删除确认弹窗，带平滑缩放动画
- macOS 风格终端标题栏（红黄绿圆点）
- 基于 CSS 变量的设计体系，统一的阴影、圆角和间距规范
- 后台日志使用 `chalk` 彩色输出，内置噪声过滤器

## 技术栈

| 层级 | 技术 |
|------|------|
| 外壳 | Electron 32.x |
| 终端模拟器 | xterm.js 5.x + xterm-addon-fit |
| PTY | node-pty 1.x（预编译，无需 electron-rebuild） |
| 日志 | chalk 4.x（强制 truecolor） |
| 数据存储 | JSON 文件（`.data/agents.json`） |

## 快速开始

### 环境要求

- [Node.js](https://nodejs.org/) 18+（已测试 20.x / 22.x）
- npm 或兼容的包管理器

### 安装依赖

```bash
npm install
```

### 启动应用

```bash
npm start
```

> **注意：** Windows 上启动脚本会显式清除 `ELECTRON_RUN_AS_NODE` 环境变量，确保 Electron 以 GUI 模式启动（部分开发环境会设置此变量）。

### 打包构建

```bash
# 构建当前平台安装包
npm run build

# 构建 Windows 安装包（NSIS）
npm run build:win
```

构建产物输出到 `dist/` 目录。

## 使用说明

1. **添加 Agent** — 点击侧边栏「添加 Agent」按钮，或通过 File 菜单添加。填写名称，选择项目目录，选择工具类型（OpenCode / Claude / 自定义），可选填写自定义命令。

2. **启动** — 在侧边栏选中 Agent，点击「启动」按钮，终端在主区域打开。

3. **切换** — 点击侧边栏任意 Agent 即可切换到其终端。运行中的终端在后台保持存活。

4. **停止** — 点击「停止」按钮终止 Agent 进程，终端会话随之销毁。

5. **切换主题** — 点击侧边栏底部的太阳/月亮图标，在暗夜黑和珠光白之间切换。

## 项目结构

```
agent-hub/
  main.js          # Electron 主进程：窗口管理、IPC 通信、PTY 管理、日志
  index.html       # 渲染进程：界面 UI、xterm.js 终端、主题系统
  assets/
    icon.ico       # 应用图标
  .data/
    agents.json    # Agent 配置数据（自动创建）
  package.json
```

## 实现原理

### 终端持久化

每个 Agent 拥有独立的 DOM 容器（`termContainers[agentId]`）。切换 Agent 时，容器通过 `display: none` 隐藏/显示而非销毁/重建。PTY 进程在后台持续运行，终端输出始终写入正确的 xterm 实例，与当前显示的 Agent 无关。

### 忙状态检测

渲染进程监听 `terminal-data` IPC 事件。收到输出数据时，Agent 状态从 `running` 升级为 `busy`；输出静默 2 秒后自动恢复为 `running`。此逻辑纯前端实现，主进程不感知该状态。

### 日志噪声过滤

主进程包装了 `process.stdout.write` 和 `process.stderr.write`，过滤掉 Chromium、libpng、搜狗输入法、GPU 着色器和裸 HTTP 状态码等无意义噪声。只有 Agent Hub 自身的 `[Agent Hub]` 日志行和无法识别的有意义输出才会通过。

## Windows 注意事项

- `node-pty` 在 Windows 上使用 ConPTY（`useConpty: true`）
- npm 全局 CLI 命令（如 `opencode`、`claude`）是 `.cmd` 脚本，需通过 `cmd.exe /c <command>` 包裹启动
- 进程终止使用 `taskkill /F /T /PID`，确保杀掉整个进程树

## License

MIT
