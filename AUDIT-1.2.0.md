# WeTerm 1.2.0 验证记录 / Verification

## 范围

本版首次将 iPhone 客户端和 Mac 配对功能一起发布到主分支。Windows 保留独立 SSH/SFTP 功能。复现命令见[回归指南](tests/README.md)，构建步骤见[发布指南](releases/README.md)。

## 发布前检查

| 检查 | 覆盖范围 |
| --- | --- |
| 前端 | 37 项测试。覆盖保存记录和凭据复用、主动断开提示、配对码输入、模式、图标、路径和延迟。另做 TypeScript 与 Vite 生产构建。 |
| 原生层 | 27 项 Rust 测试。覆盖配对码过期、旧版格式、授权目标、模式、停用与恢复、路径和中继授权边界。macOS、iOS 真机架构与模拟器执行 Clippy 严格检查。 |
| 集成 | 6 项独立的 OpenSSH 测试，包括主机密钥确认与轮换、SFTP、终端命令、跨会话传输、文件承诺、撤销授权。使用临时密钥和回环 SSH 服务。另开启实际网络接口与强制中继检查，验证 P2P、回退和恢复。 |
| 发布包 | 从干净的项目源码构建。对照版本、Bundle ID、最低系统版本和 CPU 架构。只读挂载 Mac 磁盘映像，检查副本签名。分别检查模拟器和真机包的平台，防止拿错文件。 |

### 快速重启

首轮 macOS 云端测试发现，退出后立刻恢复可能没有直连路径。让旧端点在关闭后再持有 50 毫秒，可以重现 UDP 端口仍被占用的问题。修复后只在恢复已保存端口且返回地址占用错误时进行有限重试。重启用例检查关闭通知、原有配对记录、原端口和新连接的实际路径。长期占用时，仅直连模式仍会拒绝改用中继。

本机并发重复运行上述重启测试 120 轮，全部通过。其中 30 轮同时运行该模块的其他非忽略测试。

### 中继回退

模拟 Mac 失去 UDP 后，曾实测一次允许中继的建连耗时 10.62 秒，超过原来的 10 秒限制。现在智能连接和自定义中继允许最多 25 秒完成建连，路径可用后立即继续。仅直连和已建立连接的控制请求仍保留 10 秒限制。恢复测试还会核对 Mac 是否重新绑定了配对时公布的端口。

### 交互与限制

- 在 Apple Silicon Mac 和 iOS 模拟器上验证了配对码、SSH 登录及命令回显、断开的灰色图标、暂停/恢复共享和重新连接。使用独立测试配置。Mac 的界面检查使用单独标识和临时签名的应用副本，避免影响已安装的应用。
- 使用 Vision 对生成的二维码进行可读性检查，不能替代实体 iPhone 的相机或真实蜂窝网络测试。尚未在实体 iPhone、Intel Mac 或 Windows 桌面上进行人工操作验证。Windows 覆盖 GitHub Actions 构建和测试。
- Mac 采用本地签名，未经 Apple 公证。iOS 真机包未签名。模拟器包使用 Xcode 本地签名，便于测试钥匙串和配对功能。
- 公共中继只用于测试。路径显示的是 iPhone 与 Mac 之间的 QUIC 往返时间。网络变化时，已有 SSH 会话可能需要重新登录。没有部署付费中继或支付服务。

## English

The release checks cover 37 frontend tests, 27 Rust tests and six isolated SSH/SFTP integration tests on macOS. The network tests exercise P2P, relay fallback, recovery and access revocation. The restart regression keeps the old endpoint alive briefly to verify that the Mac can reclaim the saved port without changing the pairing.

Interactive coverage uses Apple Silicon and iOS Simulator. Physical iPhone camera and cellular handoff, Intel hardware and Windows desktop interaction remain unverified. The macOS app is ad-hoc signed, the iOS device package is unsigned, and the simulator build has a local signature.
