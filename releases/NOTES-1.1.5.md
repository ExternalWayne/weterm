Weterm 1.1.5 是自 1.1.0 以来的 Windows 版修复与交互完善汇总（1.1.1 – 1.1.5）。

Windows 支持：平台服务集中在 `src-tauri/src/windows_support.rs`（凭据用 Windows Credential Manager、目录监控、权限），拖出到资源管理器使用原生 OLE `DoDragDrop` + `CF_HDROP`（`windows_drag_out.rs`），拖出暂存由后端同步完成，每个文件下载前发出 `native-transfer-started` 事件使任务面板正确显示进度。版本推进：1.1.0 → 1.1.1 → 1.1.2（首个带进度修复的 Windows 安装器）→ 1.1.3 → 1.1.4 → 1.1.5。

修复：远程面板“返回上一级”在 Windows SSH 服务器（SFTP 返回 `C:\Users\...` 风格路径）时每次跳回根目录——`FileBrowser.up()` 现同时识别 `/` 与 `\` 并正确处理盘符根，`hasParentRow` 在远程盘符根隐藏 `..` 行。任务面板“打开目标文件夹”按钮此前静默失败（tauri-plugin-shell 的 JS `open()` 需要额外配置门控且已弃用），改为原生 `reveal_in_file_manager` 命令：macOS Finder `open -R`、Windows `explorer /select`、其他 `xdg-open`，路径不存在时回退到最近的已存在父目录；按钮仅对本地目标路径显示。

交互：文件行悬停恢复普通箭头光标，仅拖动过程中显示抓取手势；拖动时精确高亮光标下的文件夹行（脉冲描边）并在拖拽浮标上加主题色光环，松开即传入该文件夹并自动进入；行在拖动开始时捕获指针，重渲染不丢事件。任务面板路径按“起点（前景色）→ 目的（绿色）”双色显示，每个本地目标任务带“打开目标文件夹”按钮（macOS 与 Windows 行为一致）。本地重命名/新建文件夹使用 `validateLocalFileName` 校验，`start_windows_drag_out` 对文件名加 `validate_name` 守卫。

Apple Silicon：Weterm_1.1.5_aarch64.dmg；Intel：Weterm_1.1.5_x86_64.dmg。校验文件：SHA256SUMS-1.1.5.txt。安装包为 ad-hoc 签名，未 Apple 公证；Intel 未在实体机器验证。
