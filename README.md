<p align="center">
  <img src="public/weterm-blink.gif" width="64" alt="WeTerm" />
</p>

# WeTerm · SSH & SFTP for macOS, Windows and iOS

**用 iPhone 访问内网服务器。** 在 Mac 上保存 SSH 地址，打开手机连接，在 iPhone 上扫码。离开局域网后，只要 Mac 保持在线、唤醒并运行 WeTerm，就能从手机打开终端或传输文件。也可以从手机直接连接可达的 SSH 服务器。

**Reach private servers from your iPhone.** Pair with an awake Mac running WeTerm to use its saved SSH addresses over a direct or relayed connection. You can also connect from the phone directly. On desktop, keep terminal tabs, SFTP transfers and remote editing in one window.

[下载 v1.2.0 · Downloads](https://github.com/ExternalWayne/weterm/releases/tag/v1.2.0) · [配对指南 · Pairing](#mac-link) · [功能对照 · Features](FEATURES.md) · [更新说明 · Release notes](releases/NOTES-1.2.0.md) · [测试范围 · Verification](AUDIT-1.2.0.md)

## 安装说明 / Installation

| 平台 / Platform | 下载 / Download | 使用说明 / Requirements |
| --- | --- | --- |
| macOS 12+ | [Universal DMG](https://github.com/ExternalWayne/weterm/releases/download/v1.2.0/Weterm_1.2.0_macOS_universal.dmg) | Apple Silicon 与 Intel 共用。打开磁盘映像，将 Weterm.app 拖入「应用程序」。 / Drag Weterm.app to Applications. |
| Windows 10/11 x64 | [NSIS 安装程序 · Installer](https://github.com/ExternalWayne/weterm/releases/download/v1.2.0/Weterm_1.2.0_x64-setup.exe) | 运行安装程序，按提示完成安装。 / Run the installer and follow the prompts. |
| iPhone · iOS 15+ | [未签名 IPA · Unsigned](https://github.com/ExternalWayne/weterm/releases/download/v1.2.0/Weterm_1.2.0_iOS_arm64_unsigned.ipa) | 真机 arm64 构建，需要签名及描述文件，无法直接点开安装。 / Requires signing and provisioning before installation. |
| iOS Simulator | [arm64 模拟器 ZIP](https://github.com/ExternalWayne/weterm/releases/download/v1.2.0/Weterm_1.2.0_iOS_simulator_arm64.zip) | Apple Silicon Mac 和 Xcode，仅限模拟器。 / For Simulator on an Apple Silicon Mac with Xcode. |
| 源码 / Source | [完整项目 ZIP](https://github.com/ExternalWayne/weterm/releases/download/v1.2.0/Weterm_1.2.0_source.zip) | 包含前端、Rust、Xcode 工程、依赖锁文件和测试。 / Includes the frontend, Rust backend, Xcode project, lockfiles and tests. |

**下载校验 / Verify your download** · [SHA-256 校验清单](https://github.com/ExternalWayne/weterm/releases/download/v1.2.0/SHA256SUMS-1.2.0.txt)

在下载目录运行对应命令，将输出与清单中同名文件的摘要比对。

Run the command for the file you downloaded and compare the result with its entry in the checksum list.

```sh
# macOS
shasum -a 256 Weterm_1.2.0_macOS_universal.dmg
```

```powershell
# Windows PowerShell
Get-FileHash .\Weterm_1.2.0_x64-setup.exe -Algorithm SHA256
```

- **macOS** 应用已在本地签名，未经 Apple Developer ID 签名和公证。系统可能提示无法验证开发者。请先核对来源和校验值。 / The app is ad-hoc signed and has no Apple notarization. Verify the source and digest before opening.
- **iPhone** 从源码运行时，请在 Xcode 中为 `weterm_iOS` 选择自己的开发团队和可用的 Bundle ID。发行附件不含签名证书、私钥或描述文件。 / To run from source, configure your development team and an available bundle identifier for `weterm_iOS` in Xcode. No developer credentials are included.
- **模拟器 / Simulator** 在 Xcode 启动一台 iPhone 模拟器，解压模拟器 ZIP，把 `Weterm.app` 拖入模拟器。可粘贴配对码。 / Boot an iPhone simulator, unzip the simulator build and drag `Weterm.app` into it. Paste the pairing code to connect.

## 目录 / Table of Contents

1. [安装说明 / Installation](#安装说明--installation)
2. [核心功能 / Core Features](#核心功能--core-features)
3. [连接管理 / Connection Management](#连接管理--connection-management)
4. [文件浏览器 / File Browser](#文件浏览器--file-browser)
5. [拖拽传输 / Drag-and-Drop Transfer](#拖拽传输--drag-and-drop-transfer)
6. [终端操作 / Terminal Operations](#终端操作--terminal-operations)
7. [任务面板 / Task Panel](#任务面板--task-panel)
8. [命令面板 / Commands Panel](#命令面板--commands-panel)
9. [记事本 / Notepad](#记事本--notepad)
10. [文件编辑器 / File Editor](#文件编辑器--file-editor)
11. [会话录制与回放 / Session Recording & Replay](#会话录制与回放--session-recording--replay)
12. [设置 / Settings](#设置--settings) · [iPhone 通过 Mac 连接 / Pair with a Mac](#mac-link)
13. [快捷键 / Keyboard Shortcuts](#快捷键--keyboard-shortcuts)
14. [技术架构 / Technical Architecture](#技术架构--technical-architecture)
15. [开发者指南 / Developer Guide](#开发者指南--developer-guide)

---

## 核心功能 / Core Features

### 概览 / Overview

| 平台 / Platform | 功能 / What you can do |
| --- | --- |
| macOS · Windows | 多标签 SSH、SFTP 双面板、拖放传输、远程编辑、命令与会话录制。 / Terminal tabs, dual-pane SFTP, drag-and-drop, remote editing, commands and session recording. |
| iPhone | 多会话终端、SSH 指纹确认、文件及文件夹传输、任务进度。 / Multiple sessions, SSH fingerprint verification, file and folder transfers, and progress tracking. |
| Mac + iPhone | 扫码配对、已保存地址授权、P2P 优先与中继回退、路径和往返延迟。 / QR pairing, saved destinations, direct-first networking with relay fallback and live RTT. |

下文菜单和快捷键主要适用于桌面端。Windows 支持独立 SSH 和 SFTP，手机配对的电脑端仅支持 Mac。

The following menus and shortcuts describe the desktop app. Windows supports standalone SSH and SFTP. Pairing requires a Mac.

**支持的认证方式 / Supported Authentication Methods:**
* 密码认证 / Password authentication
* SSH 密钥认证 / SSH key authentication
* 桌面版支持 SSH Agent / SSH agent on desktop

**密码存储 / Password Storage**
* iOS 使用系统钥匙串保存本机凭据。通过 Mac 连接时仍在手机上完成认证。 / iOS uses Keychain. SSH authentication stays on the phone when connecting through a Mac.
* macOS：密码安全存储在钥匙串，经 `/usr/bin/security` CLI 写入 `com.weterm.ssh.v2` 条目，ACL 稳定不随应用升级变化 / macOS: passwords are stored in Keychain via the `/usr/bin/security` CLI into `com.weterm.ssh.v2` items with a stable ACL that survives app upgrades
* Windows：密码安全存储在凭据管理器（Credential Manager，CredWriteW/CredReadW），按机器持久化，升级后保留 / Windows: passwords are stored in Windows Credential Manager (CredWriteW/CredReadW), persisted per machine and preserved across upgrades

**首次连接服务器身份确认 / Server Identity Verification:**
* 首次连接时在认证前弹出 **Verify Server Identity** 窗口，展示主机、密钥类型与 SHA-256 指纹 / On first connect a **Verify Server Identity** dialog shows host, key type and SHA-256 fingerprint **before** any credentials are sent
* 明确点击 **Trust and Connect** 才写入 known_hosts 并继续；选择 **Not Now** 或关闭窗口不留下任何记录 / Only **Trust and Connect** writes to known_hosts; **Not Now** or closing the window records nothing
* 已知主机密钥变更时阻止连接并提示差异 / Connections are blocked with a diff warning when a known host key changes

---

## 连接管理 / Connection Management

### 新建连接 / New Connection
点击顶部 `+` 按钮，填写主机地址、端口、用户名和认证方式，即可建立新的 SSH 连接。
Click the `+` button in the top bar, fill in host, port, username, and authentication method to establish a new SSH connection.

### 连接历史 / Connection History
成功直连的服务器会保存在本机历史记录中。经 Mac 访问的地址单独列出，手机不会把它们自动存成直连记录。
Successful direct connections appear in local history. The iPhone keeps targets shared by a Mac separate from direct connections.

### 编辑已保存的连接 / Edit Saved Connections
每条历史记录右侧有 **✐ 编辑** 按钮，可以修改：
Each history entry has an **✐ Edit** button on the right to modify:

* **昵称** — 自定义显示名称，替代默认的 user@host:port 格式
* **Nickname** — Custom display name replacing the default user@host:port format
* **主机地址** — 修改服务器地址 / **Host** — Change server address
* **端口** — 修改 SSH 端口 / **Port** — Change SSH port
* **用户名** — 修改登录用户 / **Username** — Change login user
* **认证方式** — 在密码/密钥/Agent 之间切换 / **Auth Type** — Switch between password/key/agent
* **密码** — 只有账号、地址、端口、认证方式及私钥路径未变时，留空才会保留原凭据。 / **Password** — A blank field keeps a saved secret only for the same user, host, port, authentication method and private key.

### 删除连接 / Delete Connection
每条历史记录右侧有 **✕ 删除** 按钮，确认后删除该连接及关联的钥匙串密码。
Each history entry has an **✕ Delete** button. Confirm to delete the connection and its associated keychain password.

### 标签页管理 / Tab Management
* 每个连接在顶部以标签页形式显示 / Each connection is displayed as a tab in the top bar
* **右键标签页**可执行以下操作 / **Right-click a tab** for these actions:
  * **克隆标签页** — 使用相同配置创建新连接，并保持在当前工作目录 / **Clone Tab** — Create new connection with same config, preserving current working directory
  * **重新连接** — 断开并重新连接到当前服务器，**同时恢复当前工作目录** / **Reconnect** — Disconnect and reconnect to the same server, **restoring the current working directory**

### 双面板模式 / Dual-Panel Mode
软件支持上下两个独立面板，每个面板可独立连接不同的服务器或浏览本地文件。
The app supports two independent panels (top and bottom), each can connect to different servers or browse local files.

* **顶部面板** — 始终为远程 SSH 连接 / **Top Panel** — Always a remote SSH connection
* **底部面板** — 可切换为远程 SSH 连接或本地文件浏览 / **Bottom Panel** — Switchable between remote SSH connection and local file browsing
* 点击面板标题切换连接模式 / Click panel header to switch connection mode
* 面板之间可通过拖拽调整大小 / Panels can be resized by dragging the divider

---

## 文件浏览器 / File Browser

### 文件列表 / File Listing
* 显示当前目录下的所有文件和文件夹 / Displays all files and folders in the current directory
* **双击文件夹**进入子目录 / **Double-click folder** to navigate into it
* **双击文件**（远程）在内置编辑器中打开 / **Double-click file** (remote) to open in built-in editor
* 点击 `..` 返回上级目录 / Click `..` to go to parent directory

### 文件信息列 / File Information Columns
可通过设置独立控制以下列的显示：
Each column can be independently toggled in Settings:

| 列 / Column | 说明 / Description | 示例 / Example |
|---|---|---|
| **权限 / Permissions** | Unix 文件权限 / Unix file permissions | `drwxr-xr-x` |
| **所有者 / Owner** | 文件所有者与组 / File owner and group | `root:wheel` |
| **修改时间 / Modified** | 最后修改日期 / Last modified date | `2025-07-30` |
| **大小 / Size** | 文件大小 / File size | `1.5GB`, `256KB` |

### 列宽调整 / Column Resizing
* 拖动 **Perms / Owner / Modified / Size** 列头左缘的手柄可调整列宽（24–200px），文件名列自动占据剩余空间
* **双击手柄**恢复该列默认宽度；列宽跨启动保留
* 拖动 **文件栏与终端栏之间**的分隔条可调整整个文件面板的宽度
* Drag the handle at the left edge of the **Perms / Owner / Modified / Size** headers to resize columns (24–200px); the Name column takes the remaining space. **Double-click a handle** to reset that column to its default width. Column widths persist across launches. Drag the divider between the file panel and the terminal to resize the whole file panel.

### 文件搜索 / File Search
* 文件列表上方有搜索过滤栏 / Search filter bar at the top of file list
* 输入关键字即时过滤文件 / Type to instantly filter files by name
* 按 `Escape` 键清空搜索 / Press `Escape` to clear search

### 多选操作 / Multi-Select Operations
* **点击复选框**切换选中状态 / **Click the checkbox** to toggle selection
* **Ctrl/Cmd + 点击**切换单个项目的选中 / **Ctrl/Cmd + Click** to toggle single item selection
* **Shift + 点击**范围选择 / **Shift + Click** for range selection
* 选中文件后，底部出现**批量操作栏** / After selecting files, a **batch action bar** appears at the bottom

### 右键菜单 / Right-Click Context Menu

**远程文件 / Remote Files:**

| 操作 / Action | 图标 / Icon | 说明 / Description |
|---|---|---|
| 下载 / Download | ⤓ | 下载文件/文件夹到本地 / Download file/folder to local |
| 跨服务器传输 / Transfer | ⇉ | 传输到另一个连接的远程服务器 / Transfer to another connected remote server |
| 编辑 / Edit | ✐ | 在内置编辑器中打开文件 / Open file in built-in editor |
| 复制路径 / Copy Path | ⧉ | 将完整路径复制到剪贴板 / Copy full path to clipboard |
| 复制文件 / Copy File | ⎘ | 复制文件到剪贴板（用于粘贴） / Copy file to clipboard (for paste) |
| 粘贴 / Paste | ⎙ | 将剪贴板中的文件粘贴到当前目录 / Paste clipboard file into current directory |
| 重命名 / Rename | ✐ | 重命名文件或文件夹 / Rename file or folder |
| 删除 / Delete | ⨯ | 删除文件或文件夹 / Delete file or folder |
| 刷新 / Refresh | ⟳ | 刷新文件列表 / Refresh file list |

**本地文件 / Local Files:**

| 操作 / Action | 图标 / Icon | 说明 / Description |
|---|---|---|
| 上传 / Upload | ⤒ | 上传文件/文件夹到远程服务器 / Upload file/folder to remote server |
| 复制路径 / Copy Path | ⧉ | 将完整路径复制到剪贴板 / Copy full path to clipboard |
| 复制文件 / Copy File | ⎘ | 复制文件到剪贴板 / Copy file to clipboard |
| 重命名 / Rename | ✐ | 重命名文件或文件夹 / Rename file or folder |
| 删除 / Delete | ⨯ | 删除文件或文件夹 / Delete file or folder |
| 刷新 / Refresh | ⟳ | 刷新文件列表 / Refresh file list |

**空白区域右键 / Empty-Space Right-Click:**

| 操作 / Action | 图标 / Icon | 说明 / Description |
|---|---|---|
| 新建文件夹 / New Folder | ⊕ | 在当前目录创建新文件夹 / Create a new folder in current directory |
| 复制文件夹路径 / Copy Folder Path | ⧉ | 复制当前目录路径 / Copy current directory path |
| 刷新 / Refresh | ⟳ | 刷新文件列表 / Refresh file list |

---

## 拖拽传输 / Drag-and-Drop Transfer

拖拽功能是 Weterm 的核心亮点之一，支持多种场景下的文件传输。
Drag-and-drop is one of Weterm's core features, supporting file transfers in multiple scenarios.

### 场景 1：从远程拖拽到本地面板 / Scenario 1: Remote → Local Panel

**操作：** 将远程文件/文件夹拖放到本地文件浏览器面板
**Action:** Drag remote file/folder and drop onto the local file browser panel

**行为 / Behavior:**
- 自动确定目标为当前本地路径 / Automatically determines the destination as the current local path
- 如遇同名文件自动重命名（如 `file (1).txt`） / Auto-renames on name conflict (e.g., `file (1).txt`)
- 支持同时拖拽多个文件（批量下载） / Supports dragging multiple files at once (batch download)
- 下载任务出现在任务面板中 / Download tasks appear in the Task Panel

### 场景 2：从本地拖拽到远程面板 / Scenario 2: Local → Remote Panel

**操作：** 将本地文件/文件夹拖放到远程文件浏览器面板
**Action:** Drag local file/folder and drop onto the remote file browser panel

**行为 / Behavior:**
- 自动上传到远程服务器的当前目录 / Automatically uploads to the remote server's current directory
- 支持批量上传 / Supports batch upload

### 场景 3：从远程 A 拖拽到远程 B（跨服务器传输） / Scenario 3: Remote A → Remote B (Cross-Server Transfer)

**操作：** 将顶部面板的远程文件拖放到底部面板（底部已连接另一个远程服务器）
**Action:** Drag remote files from the top panel and drop onto the bottom panel (when bottom is connected to another remote server)

**行为 / Behavior:**
- 自动执行两阶段传输：先下载到临时目录，再上传到目标服务器 / Automatically performs two-phase transfer: downloads to temp directory, then uploads to target server
- 完成后自动清理临时文件 / Auto-cleans temporary files after completion

### 场景 4：从 Finder/资源管理器拖入 Weterm / Scenario 4: Finder/Explorer → Weterm

**操作：** 从 macOS Finder 或 Windows 资源管理器将文件/文件夹拖入 Weterm 面板
**Action:** Drag files/folders from macOS Finder or Windows Explorer into a Weterm panel

**行为 / Behavior:**
- 拖入远程面板 → 自动上传 / Drop on remote panel → auto-upload
- 拖入本地面板 → 自动显示文件 / Drop on local panel → auto-display files
- 自动解析 `file://` URI（含 `file:///C:/…` 盘符路径）和 HTML5 File API / Auto-parses `file://` URIs (including Windows `file:///C:/…` drive paths) and the HTML5 File API

### 场景 5：从 Weterm 拖出到 Finder/资源管理器 / Scenario 5: Weterm → Finder/Explorer

**操作：** 将文件从 Weterm 拖出到 macOS Finder 或 Windows 资源管理器
**Action:** Drag files from Weterm out to macOS Finder or Windows Explorer

**行为 / Behavior:**
- macOS：采用原生文件承诺（**NSFilePromiseProvider**），文件会**实际保存到拖放落点**，而非仅提供 URI / macOS: native file promises (**NSFilePromiseProvider**) — files are **actually saved to the drop location**, not just URI references
- Windows：先将远程文件同步下载到暂存目录，再以 **OLE 拖放（CF_HDROP）** 交给资源管理器，拖放结束后自动清理暂存目录 / Windows: remote files are staged synchronously first, then handed to Explorer as a real **OLE CF_HDROP drag**; the staging folder is cleaned up afterwards
- **本地与远程文件均支持**：远程文件先写入 `.weterm-*.part` 暂存文件，成功后原子提交（不覆盖已有文件） / **Both local and remote files**: remote files stream into a `.weterm-*.part` staging file, then commit atomically without overwriting
- 支持递归整个文件夹与批量拖拽 / Supports recursive folders and batch drags
- 同名冲突直接报错；失败或取消自动清理暂存文件 / Name conflicts error out; failed or cancelled drags clean up staging files
- 下载任务出现在任务面板中，带实时进度 / Download tasks appear in the Task Panel with live progress

### 场景 6：拖拽文件到终端 / Scenario 6: Drag to Terminal

**操作：** 将文件/文件夹拖放到 SSH 终端区域
**Action:** Drag file/folder and drop onto the SSH terminal area

**行为 / Behavior:**
- 自动在终端中粘贴完整路径 / Automatically pastes the full path into the terminal
- 例如：`/home/user/project/main.py `（末尾带空格便于继续输入命令） / Example: `/home/user/project/main.py ` (trailing space for continued command input)

### 场景 7：拖拽文件到记事本 / Scenario 7: Drag to Notepad

**操作：** 将文件/文件夹拖放到记事本区域
**Action:** Drag file/folder and drop onto the Notepad area

**行为 / Behavior:**
* **文件夹** — 粘贴文件夹路径 / **Folder** — Pastes the folder path
* **本地文件** — 读取文件内容并插入记事本（附带路径注释），自动触发保存 / **Local file** — Reads file content and inserts into notepad (with path comment), auto-triggers save
* **远程文件** — 粘贴远程路径 / **Remote file** — Pastes the remote path

### 技术实现细节 / Technical Implementation Details

* 使用 HTML5 Drag-and-Drop API / Uses HTML5 Drag-and-Drop API
* 通过 `window.__weterm_drag` 持久化拖拽数据，解决 WKWebView 的 `getData()` 限制 / Persists drag data via `window.__weterm_drag` to work around WKWebView's `getData()` restrictions
* 在 `dragover` 事件中捕获数据作为备用方案 / Captures data during `dragover` events as fallback
* 拖拽离开区域后保留数据150ms延迟清除，防止快速移动导致数据丢失 / Retains data for 150ms after dragleave to prevent data loss from fast mouse movement
* 远程文件预缓存机制：点击文件时自动在后台下载到本地缓存 / Remote file pre-caching: auto-downloads to local cache on click

---

## 终端操作 / Terminal Operations

### 终端功能 / Terminal Features
* 基于 **xterm.js v5** 的完整终端模拟器 / Full terminal emulator based on **xterm.js v5**
* 支持 256 色和 True Color / Supports 256 colors and True Color
* 自适应窗口大小（FitAddon）/ Auto-fits to window size (FitAddon)
* 支持明/暗两种主题，跟随系统设置 / Supports light/dark themes, follows system settings
* 可自定义终端字体和字号 / Customizable terminal font and font size

### 终端交互 / Terminal Interaction
* **双击命令历史**条目自动粘贴到终端 / **Double-click command history** entry to auto-paste into terminal
* **双击自定义命令**条目自动粘贴到终端 / **Double-click custom command** entry to auto-paste into terminal
* **拖拽文件/文件夹到终端**自动粘贴路径 / **Drag file/folder to terminal** auto-pastes path

### 命令历史 / Command History
* 所有输入的命令自动记录 / All typed commands are auto-recorded
* 按日期分组显示 / Grouped by date
* 支持搜索过滤 / Supports search filtering
* 可配置最大保存条数 / Configurable maximum saved entries

---

## 任务面板 / Task Panel

### 传输管理 / Transfer Management
所有文件传输任务在右侧任务面板中集中管理。
All file transfer tasks are centrally managed in the right-side Task Panel.

### 传输状态 / Transfer Status

| 状态 / Status | 说明 / Description |
|---|---|
| **ACTIVE** | 正在传输中的任务 / Currently transferring |
| **WAITING** | 排队等待传输的任务 / Queued, waiting for a slot |
| **RECENT** | 已完成/已取消/出错的任务 / Completed/cancelled/errored tasks |
| **✓ Done** | 传输成功完成 / Transfer completed successfully |
| **✗ Error** | 传输出错 / Transfer failed with error |
| **⊘ Cancelled** | 用户取消传输 / User cancelled the transfer |

### 传输详情 / Transfer Details
每个任务项显示 / Each task item displays:
* **序号** — 全局任务编号 / **Index** — Global task number
* **方向箭头** — 上传 ↑（蓝色）/ 下载 ↓（绿色） / **Direction arrow** — Upload ↑ (blue) / Download ↓ (green)
* **文件名** — 自动换行显示，不再截断 / **File name** — Auto-wraps, no longer truncated
* **传输路径** — 完整的源→目标路径，支持自动换行 / **Transfer path** — Full source→destination path with auto-wrap

### 状态栏传输进度 / Status Bar Progress
* 底部状态栏按 **下载 / 上传方向聚合**显示活动传输，含进度条、百分比与实时网速 / The bottom status bar aggregates active transfers by **download/upload direction**, with progress bars, percentages and live speed
* 多个同向任务显示**数量徽标**，任务完成后自动消失 / Multiple same-direction tasks show a **count badge**; entries disappear automatically on completion
* 下载与上传各占一行纵向排列，状态栏高度自适应 / Downloads and uploads stack vertically; the bar grows as needed
* **进度条** — 实时更新 / **Progress bar** — Real-time updates
* **速度** — 实时传输速度 / **Speed** — Real-time transfer speed
* **预估时间** — 剩余时间预估 / **ETA** — Estimated time remaining
* **取消按钮** — 随时取消进行中的传输 / **Cancel button** — Cancel ongoing transfer at any time

### 传输并发控制 / Transfer Concurrency
* 最多同时运行 2 个传输任务 / Maximum 2 concurrent transfer tasks
* 其他任务在队列中等待 / Additional tasks queue and wait
* 250ms 轮询间隔，快速获取可用槽位 / 250ms poll interval for fast slot acquisition

### 传输历史 / Transfer History
* 点击 "History" 按钮查看历史传输记录 / Click "History" button to view past transfers
* 按日期分组显示 / Grouped by date
* 支持搜索过滤 / Supports search filtering
* 双击历史条目可插入 SCP 命令到终端 / Double-click history entry to insert SCP command into terminal

### 性能优化 / Performance Optimization
* 进度数据使用外部 Store（`useSyncExternalStore`），仅 TaskPanel 重新渲染 / Progress data uses external store (`useSyncExternalStore`), only TaskPanel re-renders
* Rust 端每 250ms 发送一次进度更新（256KB 缓冲区）/ Rust side emits progress every 250ms (256KB buffer)
* 前端每 500ms 批量处理进度事件 / Frontend batches progress events every 500ms
* 使用 React `startTransition` 实现低优先级状态更新 / Uses React `startTransition` for low-priority state updates

---

## 命令面板 / Commands Panel

### 自定义命令 / Custom Commands

**创建自定义命令 / Creating Custom Commands:**
1. 切换到 "Custom" 视图 / Switch to "Custom" view
2. 点击 **"+ New"** 按钮 / Click **"+ New"** button
3. 输入命令名称（如 "Deploy"）和命令内容（如 `./deploy.sh`） / Enter command name (e.g., "Deploy") and command (e.g., `./deploy.sh`)
4. 点击 "Add" 保存 / Click "Add" to save

**使用自定义命令 / Using Custom Commands:**
* 双击命令条目自动粘贴到终端 / Double-click command entry to auto-paste into terminal
* 命令自动持久化保存 / Commands are auto-persisted to disk

**管理自定义命令 / Managing Custom Commands:**
* 搜索过滤：输入关键字过滤命令名称和命令内容 / Search filter: type to filter by command name and content
* 删除：点击 ✕ 按钮删除命令 / Delete: click ✕ button to delete command

### 命令历史 / Command History
* 切换到 "History" 视图查看所有输入过的命令 / Switch to "History" view to see all typed commands
* 按日期分组 / Grouped by date
* 支持搜索过滤 / Supports search filtering
* 双击自动粘贴到终端 / Double-click to auto-paste into terminal

---

## 记事本 / Notepad

### 文本编辑 / Text Editing
* 内置纯文本编辑器，适合临时记录 / Built-in plain text editor for quick notes
* **自动保存** — 停止输入 1.5 秒后自动保存 / **Auto-save** — Auto-saves 1.5 seconds after you stop typing
* **上次文件记忆** — 每次启动自动打开上次编辑的文件 / **Last file memory** — Automatically reopens the last edited file on startup
* 保存状态指示器（● 表示未保存）/ Save status indicator (● = unsaved)

### 工具栏 / Toolbar

| 按钮 / Button | 功能 / Function |
|---|---|
| **New** | 创建新的文本文档 / Create a new text document |
| **Open** | 使用 macOS 原生文件对话框打开文件 / Open file via native macOS file dialog |
| **Save** | 保存到 Weterm 内部记事本 / Save to Weterm internal notepad |
| **Save As…** | 使用 macOS 原生保存对话框导出 / Export via native macOS save dialog |

工具栏支持自动换行，面板缩窄时按钮自动折行。
The toolbar wraps automatically when the panel is narrow.

### 文件管理 / File Management
* 点击 "Notepad ▼" 标题展开文件列表 / Click "Notepad ▼" header to expand file list
* **双击文件名**加载文件 / **Double-click filename** to load file
* **点击文件名**可重命名 / **Click filename** to rename
* **✕ 按钮**删除文件（需确认）/ **✕ button** to delete file (with confirmation)

### 拖拽到记事本 / Drag to Notepad
* **文件夹** → 粘贴文件夹路径 / **Folder** → Pastes folder path
* **本地文件** → 读取完整内容并插入记事本 / **Local file** → Reads full content and inserts into notepad
* **远程文件** → 粘贴远程路径 / **Remote file** → Pastes remote path

---

## 文件编辑器 / File Editor

### 编辑远程文件 / Editing Remote Files
* 双击远程文本文件在内置编辑器中打开 / Double-click remote text file to open in built-in editor
* 支持语法高亮的基础代码编辑 / Plain UTF-8 text editing (up to 8 MiB)
* **Save** — 保存并上传到远程服务器 / Save and upload to remote server
* **Revert** — 撤销更改 / Undo changes
* **Close** — 关闭编辑器 / Close editor

---

## 会话录制与回放 / Session Recording & Replay

### 录制终端会话 / Recording Terminal Sessions
* 点击录制按钮开始录制终端输出 / Click record button to start recording terminal output
* 红色指示灯闪烁表示正在录制 / Flashing red indicator shows recording is active
* 显示录制时长 / Displays recording duration
* 录制内容自动保存 / Recording auto-saves

### 回放 / Replay
* 点击回放按钮打开回放面板 / Click replay button to open the Replay panel
* 左侧列表选择要回放的会话 / Select session to replay from the left list
* 右侧播放器按时间顺序重现终端输出 / Right-side player reproduces terminal output in chronological order

---

## 设置 / Settings

点击左上角 Weterm 图标 → **⚙ Settings** 打开设置面板。
Click the Weterm icon in the top-left corner → **⚙ Settings** to open the Settings panel.

<a id="mac-link"></a>

### 通过 Mac 连接内网 SSH / Connect through a Mac

1. 在内网 Mac 上用 WeTerm 直连并保存服务器。只共享已保存的 IPv4 或 IPv6 地址及其 SSH 端口。域名不会共享，同一个地址和端口的多个账号只显示一次。
2. 在 Mac 的 **Settings → 手机连接** 中检查共享数量，选择连接模式，再点击 **生成配对二维码**。新码以 `WT2.` 开头，包含设备编号、Mac 的候选网络地址、连接策略和一次性邀请码。5 分钟内有效，请勿转发。扫码前请保持配对页打开，关闭会取消尚未使用的邀请码。
3. 在 iPhone 的 **通过 Mac 连接 → 扫码连接电脑** 中扫码或粘贴配对码。核对电脑编号、模式和中继地址后确认。每台 Mac 同时配对一部手机。新版本可读取旧版 `WT1.` 配对码和已有配对记录。扫描新版二维码前请更新手机端。
4. 选择带电脑图标的地址，输入手机端的 SSH 登录信息，并与管理员核对主机指纹。手机会按 Mac 分别保存信任记录，不会下载 Mac 的密码或私钥。

Mac 需保持唤醒、联网、打开 WeTerm 且开启共享。绿色电脑图标表示最近一次检查收到了 SSH 服务标识，仍需登录成功才能使用。灰色图标和 **断开** 表示 Mac 或目标 SSH 服务不可达。回到首页会自动刷新，也可点 **刷新**。离线时保留最近的地址列表，不会自动尝试手机所在网络的同名地址。

在 Mac 暂停共享会断开中转会话，恢复后无需重新配对。删除同一 IP 和端口的最后一条保存记录会撤销该地址。换手机或丢失设备时，请在 Mac 上 **解除配对**。在手机上解除配对会清除本机记录，Mac 上仍须解除旧配对。

#### 连接模式和延迟

共享默认关闭。在生成配对码之前选择模式。

| 模式 | iPhone 与 Mac 的连接方式 |
| --- | --- |
| **智能连接**（默认） | iroh 优先选择可用的 P2P 路径。使用 n0 发现服务和公共测试中继协助建连。网络不允许直连时自动通过中继传输加密数据，直连恢复后可自动切回。 |
| **仅直连** | 只使用配对码中的 Mac IPv4 / IPv6 地址，不注册中继或使用公共发现。适合同一局域网或两端 IP 可达的网络。严格 NAT、防火墙、UDP 不通或地址变化可能导致断开。 |
| **自定义中继** | 直连优先。仅使用指定的 iroh 中继，停用 n0 公共发现。每行一个 HTTPS 根地址，最多三个，例如 `https://relay.example.com`。不要填写用户名、密码、路径或查询参数。 |

- 新码包含有效直连地址时，iPhone 在配对确认页和 **管理配对** 中可以选择 **仅直连**，也可以恢复 Mac 授权的原模式。改变手机策略会关闭当前经 Mac 的会话并重建链路。Mac 指定仅直连时，手机不能启用中继。要更换 Mac 的模式、中继列表或更新失效的直连地址，在两端解除配对后重新扫码。
- 手机首页、管理配对页、会话顶栏和 Mac 设置显示当前承载数据的路径。**P2P 直连** 和 **中继连接** 后的数字是 iPhone 与 Mac 之间 QUIC 路径的估算往返时间，不含 Mac 到目标 SSH 服务的延迟。同一台 Mac 的目标共用该链路。没有有效测量时显示检测状态，断开时清除延迟。
- [公共中继](https://docs.iroh.computer/concepts/relays)用于开发和测试，有限速且不保证在线率。中继能看到设备标识、网络地址和流量大小，无法读取端到端加密的内容。自建中继暂时离线时，仍可尝试通过可达的 IP 配对和连接。中继不可用且无法直连时，手机会显示断开。
- 当前版本不收费。原生层为后续自营中继预留[订阅和买断授权接口](src-tauri/src/desktop_link/relay_access.rs)，不包含支付、购买恢复或线上授权服务。自建中继和直连均可独立使用。

**Pairing on iPhone**

1. Save the SSH server on your Mac by its IPv4 or IPv6 address. Only saved IP and port pairs are shared. Hostnames, usernames, passwords and private keys stay on the Mac.
2. Choose **Settings → 手机连接** and select a mode. **Smart** prefers P2P and can fall back to a public test relay. **Direct only** disables relays and public discovery. **Custom relays** permits up to three specified HTTPS iroh relay URLs alongside direct connections.
3. Click **生成配对二维码** and keep the settings page open. On your iPhone, open **通过 Mac 连接 → 扫码连接电脑**, scan the QR code or paste the single-use code within five minutes, then check the Mac ID and relay details. Keep the code private.
4. Tap a computer icon, enter your SSH credentials and verify the server fingerprint. Green means the last check reached an SSH service. Gray **断开** indicates an unavailable Mac or SSH service. The phone shows the active path and its estimated round-trip time to the Mac. The separate Mac-to-server hop is excluded.

Keep the Mac awake and sharing enabled. The phone can restrict the link to direct connections. Changing the phone's mode ends existing sessions through that Mac. Pause sharing to disconnect immediately or remove the last saved entry for an IP and port to revoke that destination. Each Mac pairs with one phone at a time. Revoke a lost phone on the Mac using **解除配对**.

The public relay is for testing. For sustained use, choose a reachable direct path or provide your own iroh relay. WeTerm 1.2.0 includes no subscription or purchase requirement.

### 外观设置 / Appearance

| 设置 / Setting | 说明 / Description |
|---|---|
| **UI 字体 / UI Font** | 界面字体，默认使用 macOS 系统字体 / UI font, defaults to the macOS system font |
| **UI 字号 / UI Font Size** | 界面文字大小 / UI text size |
| **终端字体 / Terminal Font** | 终端字体，默认使用 SF Mono / Terminal font, defaults to SF Mono |
| **终端字号 / Terminal Font Size** | 终端文字大小 / Terminal text size |
| **↺ Reset Fonts to Defaults** | 一键恢复 macOS 系统 UI 字体与系统等宽字体 / Reset to macOS system UI and monospaced fonts |
| **主题 / Theme** | 明色 / 暗色 / 跟随系统 / Light / Dark / Follow System（默认浅色 / Light by default） |

### 功能设置 / Functionality

| 设置 / Setting | 说明 / Description |
|---|---|
| **最大历史条目 / Max History Entries** | 命令和传输历史的最大保存条数 / Maximum number of command and transfer history entries to keep |
| **显示权限 / Show Permissions** | 是否显示文件权限列 / Toggle file permissions column visibility |
| **显示所有者 / Show Owner** | 是否显示文件所有者列 / Toggle file owner column visibility |
| **显示修改时间 / Show Modified** | 是否显示修改时间列 / Toggle modified time column visibility |
| **显示大小 / Show Size** | 是否显示文件大小列 / Toggle file size column visibility |

---

## 快捷键 / Keyboard Shortcuts

| 快捷键 / Shortcut | 功能 / Function |
|---|---|
| `Escape` | 关闭右键菜单、清空搜索 / Close context menu, clear search |
| `Ctrl/Cmd + Click` | 切换文件选中 / Toggle file selection |
| `Shift + Click` | 范围选择文件 / Range-select files |
| `Enter` | 确认重命名 / 新建文件夹 / 添加自定义命令 / Confirm rename / new folder / add custom command |
| `Double-click` (文件) | 打开/进入 / Open/navigate |
| `Double-click` (历史) | 插入到终端 / Insert into terminal |

---

## 技术架构 / Technical Architecture

### 技术栈 / Tech Stack

| 层 / Layer | 技术 / Technology | 说明 / Notes |
|---|---|---|
| **应用框架 / App Framework** | Tauri v2 | Rust 后端 + WebView 前端 / Rust backend + WebView frontend |
| **前端 / Frontend** | React 19 + TypeScript + Vite | 现代化组件式 UI / Modern component-based UI |
| **终端 / Terminal** | xterm.js v5 + FitAddon | 完整终端模拟 / Full terminal emulation |
| **手机连接 / Mac link** | iroh · QUIC | P2P、公共或自定义中继 / P2P, public or custom relays |
| **SSH 协议 / SSH Protocol** | libssh2 (via ssh2 crate) | SFTP 文件传输 / SFTP file transfers |
| **密码存储 / Password Storage** | macOS / iOS Keychain · Windows Credential Manager | macOS 经 `/usr/bin/security` CLI 写入（ACL 稳定，不随构建变化）；旧 `username@host` 条目自动迁移。Windows 经 CredWriteW/CredReadW 按机器持久化 / macOS via `/usr/bin/security` CLI (stable ACL across builds; legacy `username@host` items migrate automatically). Windows via CredWriteW/CredReadW, persisted per machine |
| **文件对话框 / File Dialogs** | @tauri-apps/plugin-dialog | 系统原生文件选择器 / Native OS file picker |
| **样式 / Styling** | CSS Custom Properties | 明暗双主题 / Light and dark themes |

### 项目结构 / Project Structure

```
Weterm/
├── src/                          # 前端源码 / Frontend source
│   ├── App.tsx                   # 主应用组件 / Main app component
│   ├── App.css                   # 全局样式 / Global styles
│   ├── types.ts                  # TypeScript 类型定义 / TypeScript type definitions
│   ├── mobile/                   # iPhone 终端、文件和配对 / iPhone terminal, files and pairing
│   ├── savedConnections.ts       # 历史记录与凭据 / Connection history and credentials
│   ├── progressStore.ts          # 传输进度外部 Store / Transfer progress external store
│   └── components/
│       ├── TopBar.tsx            # 顶部标签栏 + 品牌菜单 / Top tab bar + brand menu
│       ├── FileBrowser.tsx       # 文件浏览器（远程+本地）/ File browser (remote + local)
│       ├── TaskPanel.tsx         # 传输任务面板 / Transfer task panel
│       ├── ActivityLog.tsx       # 命令面板（历史+自定义）/ Commands panel (history + custom)
│       ├── Notepad.tsx           # 记事本 / Notepad
│       ├── FileEditor.tsx        # 文件编辑器 / File editor
│       ├── SshTerminal.tsx       # SSH 终端组件 / SSH terminal component
│       ├── RecapPanel.tsx        # 会话录制回放 / Session recording replay
│       ├── SettingsModal.tsx     # 设置面板 / Settings panel
│       ├── DesktopLinkSettings.tsx    # 手机配对与共享 / Phone pairing and sharing
│       ├── ConnectionPickerModal.tsx  # 连接选择器 / Connection picker
│       ├── ConfirmReplaceModal.tsx    # 文件替换确认 / File replace confirmation
│       └── ResizeHandle.tsx      # 面板大小调整 / Panel resize handle
├── src-tauri/                    # Rust 后端 / Rust backend
│   ├── Cargo.toml                # Rust 依赖 / Rust dependencies
│   ├── tauri.conf.json           # Tauri 配置 / Tauri configuration
│   └── src/
│       ├── lib.rs                # Tauri 命令注册 / Tauri command registration
│       ├── main.rs               # 程序入口 / Program entry point
│       ├── desktop_link/         # 授权、连接与中继 / Authorization, transport and relay
│       ├── ios_qr_scanner.m      # 原生扫码 / Native QR scanner
│       ├── ssh_manager.rs        # SSH 连接和传输管理 / SSH connection & transfer management
│       └── sftp_manager.rs       # SFTP 操作实现 / SFTP operation implementation
└── public/                       # 静态资源 / Static assets
    ├── fonts/MiSans-LICENSE.txt  # MiSans 字体版权与许可说明 / MiSans font license
    └── weterm-blink.gif          # 应用图标 / App icon
```

### 字体版权 / Font Attribution

Weterm 界面默认使用各平台系统字体（macOS 为系统 UI 字体，Windows 为系统 UI 字体）；MiSans 作为可选界面字体随应用提供。MiSans 由小米设计开发，版权归小米所有，依据《MiSans 字体知识产权许可协议》使用；MiSans 为全球免费商用字体。详见 `public/fonts/MiSans-LICENSE.txt` 或官方页面 <https://hyperos.mi.com/font/zh/>。

Weterm defaults to each platform's system UI font and includes MiSans as an optional UI font. MiSans is designed and developed by Xiaomi; copyright © Xiaomi. It is used under the MiSans Font Intellectual Property License and is free for global commercial use. See `public/fonts/MiSans-LICENSE.txt` or <https://hyperos.mi.com/font/zh/>.

---

## 开发者指南 / Developer Guide

### 环境要求 / Prerequisites

* Node.js 22.18+ 和 npm（测试直接加载 TypeScript）/ Node.js 22.18+ and npm for native TypeScript tests
* Rust 稳定版工具链 / Current stable Rust toolchain (rustup, cargo)
* macOS 12+ (需要 Xcode Command Line Tools) 或 Windows 10/11 (需要 Visual Studio Build Tools + Windows SDK) / macOS 12+ (Xcode Command Line Tools required) or Windows 10/11 (Visual Studio Build Tools + Windows SDK required)
* 构建 iOS 15+ 应用需要 Mac、完整的 Xcode 和 iOS SDK。 / Building for iOS 15+ requires a Mac with Xcode and the iOS SDK.

### 本地开发 / Local Development

```bash
# 安装前端依赖 / Install frontend dependencies
npm ci
npm test

# 启动开发服务器（热重载）/ Start dev server (hot reload)
npm run tauri dev

# 构建前端 / Build frontend only
npm run build

# 构建发布版本 / Build release version
npm run tauri build
```

### 构建多架构版本 / Building for Multiple Architectures

```bash
# 从项目根目录构建通用 Mac 应用 / Universal Mac app from the repository root
rustup target add aarch64-apple-darwin x86_64-apple-darwin
npm run tauri -- build --target universal-apple-darwin --bundles app

# 制作双架构安装包并校验 / Create and verify a universal DMG
./build_release.sh macos

# Apple 芯片上的 iOS 模拟器 / iOS Simulator on Apple silicon
rustup target add aarch64-apple-ios-sim aarch64-apple-ios
npm run tauri -- ios build --target aarch64-sim --ci

# 只检查真机编译和归档 / Unsigned device build for verification
npm run tauri -- ios build --target aarch64 --no-sign --ci
```

模拟器请保留 Xcode 本地签名以使用钥匙串。真机安装需使用 Apple 开发者签名。[回归测试](tests/README.md) 包含 SSH 隔离测试和强制中继测试。

Keep local signing enabled on the simulator for Keychain access. A device install needs Apple developer signing. See the [regression guide](tests/README.md) for isolated SSH and relay tests.

更多构建、附件校验和发布步骤见[发布指南 / Release guide](releases/README.md)。

### 反馈 / Feedback

[提交问题 / Report an issue](https://github.com/ExternalWayne/weterm/issues) · **weterm@foxmail.com**

请注明 WeTerm 版本、系统版本和复现步骤。公开反馈前请删除配对码、账号、密钥及内部地址。

Include your WeTerm and OS versions and steps to reproduce. Remove pairing codes, credentials and private network details before posting.

---

<p align="center">
  <sub>WeTerm v1.2.0 · Νείλος · Built with Tauri v2 + React 19 · © 2025 Benz lau</sub>
</p>
