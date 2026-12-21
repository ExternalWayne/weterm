# Weterm 1.0.4：路径栏整理与版本更新

检查日期：2026-12-21。基线：1.0.3（保留仓库既有未提交工作）。

## 本轮改动

- 上下文件面板的连接标题只显示连接/主机信息；移除重复的静态路径行，每个面板只保留一个可编辑路径栏。
- 路径栏支持直接输入本地或远程目录并回车跳转；聚焦自动选中当前路径，Esc 取消并恢复，空输入恢复当前目录。
- 本地路径支持 `~` 与 `~/` 展开（沿用后端 `resolve_tilde`）；远程路径由 SFTP 列表校验，无效路径显示错误与重试入口。
- 路径栏增加文件夹图标、悬停与聚焦反馈，明确其为可输入控件。
- 版本号更新为 1.0.4（`package.json`、`package-lock.json`、`Cargo.toml`、`Cargo.lock`、`tauri.conf.json`、About/菜单、README）。

## 本轮验证

| 检查 | 结果与边界 |
| --- | --- |
| 浏览器预览（模拟数据） | 上下各仅一个路径栏；输入 `~/Desktop/Projects` 回车后列表跳转到对应目录；聚焦选中全部路径；路径栏聚焦样式正常 |
| 前端测试 | `npm test` 8/8 通过 |
| 前端构建 | `npm run build` 通过（含 MiSans 字体资源） |
| Rust 测试 | `cargo test` 8 passed、3 ignored（SSH 集成测试需隔离 fixture） |
| 静态检查 | `cargo clippy --all-targets -- -D warnings` 零警告；`git diff --check` 通过 |
| 安装包 | 1.0.4 的 Apple Silicon 与 Intel 分别编译、ad-hoc 签名、DMG 镜像及 SHA-256 校验通过；`CFBundleShortVersionString` 均为 1.0.4 |

安装包尚未 Apple 公证；Intel 版本未在实体机器运行。浏览器预览仅用于布局与模拟交互检查，不作为真实 SFTP 功能验证证据。
