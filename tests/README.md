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

启动隔离服务后，设置以下变量运行六个集成测试。主机信任和连接记录测试会写入测试目录，请使用空目录并串行运行。

```sh
export WETERM_DATA_DIR=/private/tmp/weterm-test-data
export WETERM_TEST_SSH_PORT=22486
export WETERM_TEST_SSH_KEY=/absolute/path/to/temporary/test_key
cargo test --offline --locked --manifest-path src-tauri/Cargo.toml --lib -- --ignored --test-threads=1
```

集成测试覆盖：主机密钥确认、拒绝、接受与轮换；SFTP 基础浏览与命令；目录完整往返；空目录、中文/空格/引号/隐藏文件、二进制文件、权限不足、断线与链接目录识别；并发浏览与命令；以及 AppKit `NSFilePromiseProvider` 写入回调对真实隔离 SFTP 文件/文件夹的落点写入。AppKit 测试调用原生 delegate 写入路径，不是人工在 Finder 中鼠标拖放。跨连接测试使用同一本机服务上的两个独立 SSH 连接，不能替代不同厂商服务器兼容性测试。

## 手机配对与中继

三种模式的本机回归需要允许绑定回环 UDP 端口。默认集成测试只在回环地址打开两端，禁用公共中继和地址发现。测试覆盖一次性配对、过期、重放、端口拒绝、非 SSH 服务拒绝、终端、SFTP、命令、移除 IP 后断开、暂停恢复及离线列表。使用独立的临时设备密钥，测试不会读写日常使用的钥匙串记录。

如需额外验证真实公网中继，在运行上面的隔离测试时设置 `WETERM_TEST_RELAY_ONLY=1`。测试关闭两端直连，检查实际路径和往返时间，确认 SSH 指纹并登录终端，再并行建立传输和浏览所用的两条 SFTP 连接，核对主目录并执行命令。默认使用 n0 公共测试服务，会向服务提供方暴露临时端点标识及网络元数据。也可设置 `WETERM_TEST_RELAY_URL` 指向自有的 HTTPS iroh 中继。Cargo 的 `--offline` 只限制依赖下载。

设置 `WETERM_TEST_NATIVE_LINK=1` 会额外用 Mac 的真实网络接口和临时身份验证纯直连与智能模式，通过 SSH 执行命令。测试保留同一配对身份，让 Mac 只剩中继可用，核对智能回退、仅直连失败且延迟被清空、再恢复中继和直连。恢复时允许 iroh 在第一次状态返回后继续验证直连路径，要求升级过程保持同一连接编号。此项会访问 n0 公共测试服务，测试设备需要可用 IP 和互联网。可与 `WETERM_TEST_RELAY_ONLY=1` 一起运行。对自定义列表可在 `WETERM_TEST_RELAY_URL` 中填写一至三个以换行分隔的地址。

普通单元测试覆盖新旧配对码、超长配对信息、IPv6、多个中继和手机的仅直连限制。中继收费预留接口使用测试授权，覆盖订阅有效期、买断、过期令牌、错误设备、错误地址和自建中继不携带服务令牌。接入自营服务时应由可信原生配置限定服务地址，在服务器核验购买记录，并为每个设备与中继签发短期凭证。服务端负责续期、撤销和用量控制。不要把服务密钥或购买凭证写入配对码或本地配对 JSON。

在 macOS 上构建两个 iOS 目标时，先安装 Xcode、相应 SDK 和 Rust targets。未签名的真机包需要使用开发者证书签名后才能安装。

```sh
cargo clippy --offline --locked --manifest-path src-tauri/Cargo.toml --target aarch64-apple-ios-sim --all-targets -- -D warnings
cargo clippy --offline --locked --manifest-path src-tauri/Cargo.toml --target aarch64-apple-ios --all-targets -- -D warnings
npm run tauri -- ios build --debug --target aarch64-sim --ci
npm run tauri -- ios build --no-sign --target aarch64 --ci
```

模拟器构建应保留 Xcode 的本地签名。给模拟器传入 `--no-sign` 会缺少钥匙串的应用标识，登录或配对可能返回 OSStatus -34018。可粘贴配对码验证交互，检查可连接的 IP 显示绿色电脑、不可用的 IP 显示灰色电脑和“断开”。连接后执行 `pwd`、在 Files 下载文件，再暂停共享，检查现有会话断开，恢复共享后能刷新地址。相机扫码和从 Wi-Fi 切换到蜂窝网络需要真机复测。

在两端进行以下关闭操作回归时，使用独立的测试账号和测试会话。

1. 终端中确认主动断开，首页移除该会话，其他会话不变，不应弹出网络错误。
2. 经 Mac 登录后返回首页，在管理配对中切换为仅直连。确认按钮选中状态、切换进度和连接结果。先前的 SSH 会话应标为断开，再次登录应使用新连接。
3. 从 Mac 暂停共享，确认 iPhone 的灰色图标、断开状态和实际掉线提示仍可见。恢复共享后再次检查连接方式与往返时间。
4. 确认共享启用后用 ⌘Q 正常退出 Mac 应用，手机应收到关闭通知，移除延迟并将图标变灰。重开 Mac 应用后应使用原配对自动连接。
5. 从 iPhone 解除配对，检查解除过程中不显示故障提示，完成后地址列表清空。再从 Mac 清除测试配对。

## 浏览器预览

浏览器预览（`npm run dev`）使用 `src/tauriWebPreview.ts` 模拟 IPC 与事件，只用于检查布局和交互状态（包括路径栏、主题、模拟传输进度条）。预览中的 SFTP 列表、连接和传输数据都是模拟数据，不作为真实 SSH、真实网络传输或 Finder 拖放的功能验证证据。

原生手工回归：连接、切换目录、编辑并保存、拒绝丢弃修改、记事本保存、设置快捷键与焦点、窗口关闭及 ⌘Q。
