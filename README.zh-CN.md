# Antigravity iOS 模拟器插件（`antigravity-ios-simulator`）

[![License: MIT](https://img.shields.io/badge/License-MIT-green?style=flat-square)](./LICENSE)
[![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Xcode-555?style=flat-square)](#环境要求)
[![Antigravity Plugin](https://img.shields.io/badge/Antigravity-Side%20Pane%20Plugin-4285F4?style=flat-square)](#安装方式)

[English](./README.md) · **简体中文**

> 作者：**湖森堡 (Hooosberg)** —— 独立开发者，专注 AI 工具链与本地优先软件。  
> 个人博客与开发日志：**[hooosberg.com](https://hooosberg.com)** · GitHub：**[@hooosberg](https://github.com/hooosberg)**

面向 macOS 端 **Antigravity** 的轻量级**无头 iOS 模拟器侧边栏插件**。通过 `CoreSimulator` `IOSurface` 直接将已启动的 iOS 模拟器画面投射到 Antigravity 侧边栏（无需弹出 `Simulator.app` 窗口），支持鼠标触控与硬件按键转发，并内置**红绿灯单机交通管制与 FIFO 排队系统（`sim-gate`）**，在多个 AI 对话同时开发测试 iOS 项目时强制最多运行 **1 台模拟器**，自动排队与用完关机，彻底避免 Apple Silicon（如 M1 16GB）内存爆掉与系统卡顿。

<p align="center">
  <img src="./assets/screenshot.png" alt="Antigravity iOS 模拟器插件侧边栏与红绿灯排队界面截图" width="480" />
</p>

## 核心特性

- **红绿灯单机交通管制与 FIFO 排队（`sim-gate`）**：跨多个并发 AI 对话与项目强制限制**同一时刻最多运行 1 台模拟器**。侧边栏实时展示红绿灯状态（绿灯=空闲零内存、黄灯=运行中、红黄灯=多任务排队中）与 FIFO 排队队列，支持同设备热移交（免重启）、空闲自动关机（`2/3/5/10 分钟`）、一键全关（`Kill All`）以及进程崩溃死锁自愈。
- **无头实时投屏（`sim-capture`）**：直接读取 `CoreSimulator` `IOSurface` 帧缓冲并在 GPU 侧缩放到侧边栏分辨率，无需启动 `Simulator.app`。支持 `15 / 20 / 30 / 60 fps` 帧率上限、静止画面自动降为 `0 fps`、空闲自动休眠。
- **实时触控与硬件按键（`sim-input`）**：通过 `SimulatorKit` Indigo HID 注入点击、拖动、滑动、Home 键、锁屏/唤醒、旋转以及一键截图。
- **模拟器独立静音（`sim-mute`）**：基于 macOS CoreAudio Process Tap（`CATapMuted`）仅静音当前模拟器进程音频，不影响 Mac 系统音量与其他应用。
- **折叠屏 `iPhone Duo` 控制（`sim-duo-helper`）**：支持内外屏切换、快捷姿态按钮（`0° / 90° / 180°`）、连续铰链滑块与双屏触控路由。
- **零第三方 npm 运行依赖**：纯 Node.js ESM + 本地编译的原生 Swift / Objective-C 辅助程序，100% 本地运行。

## 环境要求

- **macOS**（Apple Silicon 或 Intel；独立静音功能需 macOS 14.2+）
- **Xcode** 与命令行工具（`xcrun simctl`、`swiftc`、`clang`）
- **Node.js** 20+
- **Antigravity**（支持本地插件）

## 安装方式

```bash
git clone https://github.com/hooosberg/antigravity-ios-simulator.git
cd antigravity-ios-simulator
./scripts/install.sh
```

安装脚本会自动在本地编译原生辅助程序（`sim-capture`、`sim-input`、`sim-mute`），将插件安装到 `~/.gemini/config/plugins/ios-simulator-pane`，并在 `~/.local/bin/sim-gate` 创建交通管制命令行软链。

确认 `~/.local/bin` 已加入 `PATH` 后，在 Antigravity 的 Plugins Manager 中启用 **iOS Simulator** 即可。

## `sim-gate` 交通管制命令行用法

建议在 Agent 或终端执行构建、安装、测试时统一通过 `sim-gate` 调度，代替直接裸跑 `xcrun simctl boot`：

```bash
# FIFO 自动排队 -> 仅启动 1 台模拟器 -> 执行命令 -> 结束自动关机或同机热移交
sim-gate run --owner "Chat-A (Auth)" --udid auto -- bash -c '
  xcrun simctl launch "$SIM_UDID" com.example.MyApp
'

# 查看当前占用者、FIFO 排队队列与本机已启动模拟器状态
sim-gate status

# 非阻塞探活（若被占用返回退出码 2 并输出当前占用者与排队信息）
sim-gate acquire --owner "Chat-B (Checkout)" --udid auto --no-wait

# 一键关闭全部模拟器并清空排队锁，立即释放内存
sim-gate shutdown-all
```

## 目录结构

```text
antigravity-ios-simulator/
├── plugin.json                        # Antigravity 插件清单
├── assets/                            # 插件图标与 README 截图
├── scripts/
│   ├── build-helpers.sh               # 本地编译 macOS 原生辅助程序
│   └── install.sh                     # 一键编译并安装插件与 sim-gate CLI
├── skills/ios-simulator-pane/
│   └── SKILL.md                       # Agent 使用规范与交通管制说明
└── sidecars/ios_simulator/
    ├── sidecar.json                   # Antigravity Sidecar UI 入口配置
    ├── main.mjs                       # Sidecar 服务与生命周期管理
    ├── sim-gate.mjs                   # 全局单实例 FIFO 交通管制模块
    ├── test-sim-gate.mjs              # 并发排队与崩溃恢复自测套件
    ├── index.html / app.js / styles.css
    └── helpers/
        ├── sim-capture.swift          # CoreSimulator IOSurface 帧流采集
        ├── sim-input.m                # Indigo HID 触控与硬件按键注入
        ├── sim-mute.m                 # CoreAudio Process Tap 独立静音
        └── sim-duo-helper.m           # iPhone Duo 折叠屏铰链与触控助手
```

## 运行测试

```bash
node sidecars/ios_simulator/test-sim-gate.mjs
```

## 版本更新记录

完整更新明细见 [CHANGELOG.md](./CHANGELOG.md)。

- **v1.2.0**（2026-12-15）：新增原生 MJPEG 推流端点 `GET /api/stream`（单连接 `multipart/x-mixed-replace` 推帧、256KB 背压丢帧与休眠即时断流）；前端改由 `<img id="screen-stream">` 直连浏览器/WebKit 原生图像管线硬解渲染（绕过 JS `Blob`/`createImageBitmap`/Canvas 解码链路，旧宿主或旋转场景自动无感回退 Canvas），并为 `fitScreenCanvas()` 增加尺寸缓存消除每帧强制同步回流；事件驱动默认帧率上限由 `20 fps` 提升至 `60 fps`（静止画面仍自动回落 `0 fps`）。
- **v1.1.0**（2026-12-15）：新增零空转休眠/唤醒生命周期（`/api/viewer/wake`、`/api/usage/touch`、支持 `?passive=1` 与 `headless` 无头工具调用不唤醒 GPU 捕获、`/api/frame` 休眠态 `204` 护栏以及空闲跳过 `simctl` 轮询）、独立 HTTP 兜底与 `/api/health` 健康探测、尊重外部租约的安全关机逻辑，以及 `sim-gate` 被动侧边栏租约向同机 CLI 的无缝热移交。
- **v1.0.0**（2026-12-06）：首次开源发布，支持 `IOSurface` 无头实时投屏、Indigo HID 触控与按键注入、CoreAudio 模拟器独立静音、折叠屏 `iPhone Duo` 铰链控制与 `sim-gate` FIFO 交通管制。

## 致谢

- Indigo HID 协议格式参考：[facebook/idb](https://github.com/facebook/idb)（`FBSimulatorIndigoHID`）
- 折叠屏铰链与多屏 HID 协议参考：[artemnovichkov/hinge](https://github.com/artemnovichkov/hinge) 与 [skarol/duoctl](https://github.com/skarol/duoctl)

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源 © 2026 Hooosberg。
