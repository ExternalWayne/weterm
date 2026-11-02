# 回归测试

```sh
npm ci
npm test
npm run build
cargo clippy --offline --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --offline --manifest-path src-tauri/Cargo.toml
```

SSH 集成测试默认忽略，必须使用临时、仅监听 127.0.0.1 的 OpenSSH 测试服务，开启 internal-sftp，使用当前用户的临时公钥。不要将测试指向生产服务器。测试仅连接 127.0.0.1，并在系统临时目录创建测试数据。

启动隔离服务后，设置以下变量运行三个集成测试：

```sh
export WETERM_DATA_DIR=/private/tmp/weterm-test-data
export WETERM_TEST_SSH_PORT=22486
export WETERM_TEST_SSH_KEY=/absolute/path/to/temporary/test_key
cargo test --offline --manifest-path src-tauri/Cargo.toml -- --include-ignored --nocapture
```

测试覆盖：UTF-8 跨包、取消保留原文件、覆盖与重名、空目录、目录完整往返、中文/空格/引号/隐藏文件、二进制文件、权限不足、断线、链接目录识别、16 个线程共 320 次目录/命令请求。跨连接测试使用同一本机服务上的两个独立 SSH 连接，不能替代不同厂商服务器兼容性测试。

原生手工回归：连接、切换目录、编辑并保存、拒绝丢弃修改、记事本保存、设置快捷键与焦点、窗口关闭及 ⌘Q。浏览器预览只用于布局检查，模拟数据不作为 SSH 功能验证证据。
