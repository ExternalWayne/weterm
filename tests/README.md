# 回归测试

```sh
npm ci
npm test
npm run build
cargo clippy --offline --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --offline --manifest-path src-tauri/Cargo.toml
```

`npm test` 覆盖前端纯逻辑（连接解析、文件名校验、复制命名、主题导入、传输聚合等），不连接任何服务器。`npm run build` 只做 TypeScript 与 Vite 构建检查。

## 隔离 loopback SSH/SFTP 集成测试

SSH 集成测试默认忽略，必须使用临时、仅监听 127.0.0.1 的 OpenSSH 测试服务，开启 internal-sftp，使用当前用户的临时公钥。不要将测试指向生产服务器。测试仅连接 127.0.0.1，并在系统临时目录创建测试数据。

启动隔离服务后，设置以下变量运行五个集成测试：

```sh
export WETERM_DATA_DIR=/private/tmp/weterm-test-data
export WETERM_TEST_SSH_PORT=22486
export WETERM_TEST_SSH_KEY=/absolute/path/to/temporary/test_key
cargo test --offline --manifest-path src-tauri/Cargo.toml -- --include-ignored --nocapture
```

集成测试覆盖：主机密钥确认、拒绝、接受与轮换；SFTP 基础浏览与命令；目录完整往返；空目录、中文/空格/引号/隐藏文件、二进制文件、权限不足、断线与链接目录识别；并发浏览与命令；以及 AppKit `NSFilePromiseProvider` 写入回调对真实隔离 SFTP 文件/文件夹的落点写入。AppKit 测试调用原生 delegate 写入路径，不是人工在 Finder 中鼠标拖放。跨连接测试使用同一本机服务上的两个独立 SSH 连接，不能替代不同厂商服务器兼容性测试。

## 浏览器预览

浏览器预览（`npm run dev`）使用 `src/tauriWebPreview.ts` 模拟 IPC 与事件，只用于检查布局和交互状态（包括路径栏、主题、模拟传输进度条）。预览中的 SFTP 列表、连接和传输数据都是模拟数据，不作为真实 SSH、真实网络传输或 Finder 拖放的功能验证证据。

原生手工回归：连接、切换目录、编辑并保存、拒绝丢弃修改、记事本保存、设置快捷键与焦点、窗口关闭及 ⌘Q。
