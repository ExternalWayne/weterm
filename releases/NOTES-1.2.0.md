# WeTerm 1.2.0 · iPhone 与 Mac 配对

手机离开内网后，仍可通过在线的 Mac 连接已保存的 SSH 服务器，打开终端或使用 SFTP 传输文件。Windows 继续支持独立的 SSH 和 SFTP 会话。

## 先选下载文件

| 文件 | 用途 |
| --- | --- |
| `Weterm_1.2.0_macOS_universal.dmg` | macOS 12+，Apple Silicon 和 Intel 通用。本地签名，未经 Apple 公证。 |
| `Weterm_1.2.0_x64-setup.exe` | Windows x64 桌面安装程序。 |
| `Weterm_1.2.0_iOS_arm64_unsigned.ipa` | iOS 15+ 真机包。**未签名，需要 Apple 开发者签名和描述文件才能安装。** |
| `Weterm_1.2.0_iOS_simulator_arm64.zip` | Apple Silicon Mac 上的 iOS 模拟器。解压后将 Weterm.app 拖入已启动的模拟器。 |
| `Weterm_1.2.0_source.zip` | 对应标签的项目源码、Xcode 工程和测试，不含旧版安装包。 |
| `SHA256SUMS-1.2.0.txt` | 上述五个附件的 SHA-256 校验值。 |

## 从手机连接

1. 在内网 Mac 上保存目标 IP 和 SSH 端口。在 **Settings → 手机连接** 选择模式，生成二维码并保持页面打开。
2. 在 iPhone 上打开 **通过 Mac 连接 → 扫码连接电脑**，五分钟内扫码或粘贴配对码。确认设备编号和连接模式。配对码只用一次，请勿分享。
3. 选择有电脑图标的目标，在手机上核对服务器指纹并登录。绿色表示 SSH 服务可达，灰色 **断开** 表示 Mac 或该服务不可达。

**智能连接** 优先 P2P，必要时自动切到 n0 公共测试中继。**仅直连** 不使用中继或公共发现。**自定义中继** 只使用你指定的 iroh 中继作为备用路径。手机显示实际使用的路径和手机到 Mac 的往返时间。公共中继适合测试，长期使用建议自建。本版没有收费。

每台 Mac 同时配对一部 iPhone。请保持 Mac 唤醒、联网、打开 WeTerm 并启用共享。只共享已保存的 IP 和端口，域名和登录凭据不会同步。暂停共享、解除配对或移除目标会中断相应连接。手机切换模式也会关闭当前通过 Mac 建立的会话。

## 其他改进

- 修复 Mac 快速重启或恢复共享时，旧连接短暂占用端口导致手机无法直连的问题。
- 在智能连接和自定义中继模式下，为首次建连预留更多时间，减少慢速网络上的误报断开。
- 修复 iOS 冷启动、会话切换、离线状态滞后和主动断开时的错误提示。
- 改进文件夹选择、拖放、重名处理和包含特殊字符的文件路径。
- 修改主机、账号、端口、认证方式或密钥路径后，避免误用旧凭据。

## English

WeTerm 1.2.0 adds an iPhone SSH and SFTP client. Scan or paste a single-use code from **Settings → 手机连接** on a Mac within five minutes. The Mac shares saved IP and port pairs while it is awake and running WeTerm. Authenticate on the phone and verify the SSH fingerprint. Passwords and private keys stay on their original device.

Smart prefers P2P with automatic public test relay fallback. Direct only disables relays and discovery. Custom uses only your configured iroh relays for fallback. The phone shows the active route and its RTT to the Mac. A gray computer means the Mac or SSH service is offline. This release also fixes session switching, disconnection notices, file transfers and credential handling.

The universal macOS DMG is ad-hoc signed and unnotarized. Windows users can run the x64 installer. **The iPhone IPA is unsigned and requires signing and provisioning.** Use the separate arm64 simulator ZIP with Xcode on Apple Silicon. The source ZIP and SHA-256 checksums are attached.

[安装与配对指南 / Setup](https://github.com/ExternalWayne/weterm/blob/v1.2.0/README.md#mac-link) · [测试范围 / Verification](https://github.com/ExternalWayne/weterm/blob/v1.2.0/AUDIT-1.2.0.md) · [完整变更 / Changes](https://github.com/ExternalWayne/weterm/compare/v1.1.5...v1.2.0)
