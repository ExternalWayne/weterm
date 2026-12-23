# Weterm 1.1.0：主机密钥确认、Finder 拖拽下载、面板与钥匙串修复

检查日期：2026-12-23。基线：1.0.4（保留仓库既有未提交工作）。

## 本轮改动

- 首次 SSH 连接在认证前弹出服务器身份确认：主机、密钥类型、SHA-256 指纹；明确接受才写入 known_hosts，拒绝或关闭不写入；密钥变更阻止连接。探测与信任写入分离（120 秒过期、最多 16 个待确认）。
- 拖拽下载到 Finder 改用 AppKit 原生文件承诺（NSFilePromiseProvider）：保存到实际落点，支持递归文件夹与批量传输；`.weterm-*.part` 暂存 + 原子不覆盖提交，同名冲突报错，失败/取消清理暂存。
- 底部状态栏新增上传/下载进度（按方向聚合、实时网速、数量徽标、完成自动消失），进度订阅外部 progressStore；下载与上传纵向一列多行排列，状态栏高度自动增长，不再横向溢出。首页最近连接列表改为一列多行，长名称与地址在卡片内省略号截断。
- 左侧上下文件面板分隔条可拖到接近窗口底部（下方面板保底 80px），窗口缩放自动钳制；文件栏与终端栏之间支持拖动调整宽度（终端栏保底 280px），窗口缩放或右侧面板显隐时自动收拢；分隔条常驻抓手、拖动高亮。
- 应用图标与内置 Logo 全量重生成：去除灰色外圈与阴影，图形铺满画布并保留圆角（icns/ico/PNG/GIF）。
- 文件列表行高压到 22px（随 UI 字号缩放）、行间距 0；点击 Name/Perms/Owner/Modified/Size 列头切换升序/降序（文件夹优先、dotfiles 置后）；Perms/Owner/Modified/Size 列宽可在列头拖动手柄调整（24–200px，双击手柄复位默认值，列宽持久化到设置并跨启动保留，拖拽监听挂在 window 上防止指针离开手柄后断流）；列头标签在列内居中、列间灰色分隔线在列头与数据行同一竖线上（列头与数据行内边距/占位完全一致）；文件列表滚动条不再占据布局宽度（隐藏显示，滚动仍可用触摸板/滚轮），避免数据列相对列头横移；终端面板头在服务器名与 `user@host:port` 相同时隐藏重复 host 标签；左侧 Server 栏与右侧 Commands/Tasks/Notepad 栏为白色圆角卡片（暗色主题深灰卡片），主终端区域保持深色；连接历史端口不换行；SF Symbols 经 AppKit 原生渲染、Lucide 兜底；默认字体 system-ui，MiSans 可选。
- macOS 窗口背景色设为浅灰 `#f2f2f7`，圆角窗口四角不再露出黑色原生底色（暗色主题下四角为浅灰，与深色内容有对比）。
- 密码保存改用 `/usr/bin/security` CLI 写入 `com.weterm.ssh.v2`，ACL 信任 Apple 签名的 `security` 工具，不再绑定 ad-hoc cdhash；读取优先新条目，兼容旧 `com.weterm.ssh` 的 `username@host` 条目并自动迁移到新条目；不再读取旧 `security-framework` 新格式条目，避免钥匙串授权弹窗与第二次密码输入；已保存连接直接读取密码连接，仅在旧条目不可读时提示一次性输入。
- 版本号更新为 1.1.0（`package.json`、`package-lock.json`、`Cargo.toml`、`Cargo.lock`、`tauri.conf.json`、About/菜单、README）。

## 本轮验证

| 检查 | 结果与边界 |
| --- | --- |
| 浏览器预览（模拟数据） | 主机密钥确认弹窗流程、路径栏堆叠布局、面板拖动范围（垂直至 80px 保底、宽度 180px 至上限、窗口缩放/右侧面板显隐自动钳制）、传输进度一列多行且 1440/800/600px 宽度无横向溢出、图标与 Logo 无灰边；文件行高 28px、点击 Size/Modified/Owner/Perms 表头排序切换正确；白色圆角面板计算样式 `rgb(255,255,255)` / 14px 圆角（暗色 `rgb(44,44,46)`），无页面溢出 |
| 前端测试 | `npm test` 12/12 通过（含文件排序与传输聚合用例） |
| 前端构建 | `npm run build` 通过 |
| Rust 测试 | `cargo test --offline` 14 通过、5 个需隔离 loopback sshd 的集成测试忽略；本轮临时运行真实 login Keychain CLI 往返与旧条目迁移测试通过（临时条目已清理）；`cargo clippy --offline --all-targets -- -D warnings` 零警告 |
| 静态检查 | `git diff --check` 通过 |
| 真实 Keychain 数据迁移 | 现有 6 条 `com.weterm.ssh` 旧 `username@host` 条目已用 `/usr/bin/security` 迁移到 `com.weterm.ssh.v2` 并校验长度一致；`agent@172.25.0.78` 仅有旧 `security-framework` 条目（ACL 绑定历史 cdhash `d6dd...`），未触发系统授权弹窗，首次连接需重新输入一次密码后写入新条目 |
| 安装包 | 1.1.0 的 Apple Silicon 与 Intel 分别编译、ad-hoc 签名、DMG 镜像 `hdiutil verify` 与 SHA-256 校验通过；`CFBundleShortVersionString` 均为 1.1.0 |

安装包尚未 Apple 公证；Intel 版本未在实体机器运行。浏览器预览仅用于布局与模拟交互检查，不作为真实 SSH 或真实 Finder 拖放功能的验证证据。真实 Keychain 测试覆盖 CLI 往返与旧条目迁移，但未通过自动化模拟桌面双击连接或真实 SSH 登录验证最终安装包。
