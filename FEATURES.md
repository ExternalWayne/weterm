# WeTerm 1.2.0 功能指南 / Feature guide

[下载与安装](README.md#安装说明--installation) · [手机配对](README.md#mac-link) · [本版变更](releases/NOTES-1.2.0.md) · [验证范围](AUDIT-1.2.0.md)

## 选择设备 / Choose a device

| 操作 / Task | macOS | Windows x64 | iPhone |
| --- | --- | --- | --- |
| SSH 终端、SFTP、主机指纹确认 / SSH, SFTP and host key verification | ✓ | ✓ | ✓ |
| 密码和私钥认证 / Password and private key | ✓ | ✓ | ✓ |
| 本机凭据存储 / Credential storage | Keychain | Credential Manager | Keychain |
| 多会话 / Multiple sessions | 标签页 | 标签页 | 会话列表 |
| 本地文件 / Local files | Finder | Explorer | 文件 App / Files |
| 远程编辑、MultiExec、录制与回放 / Editor, MultiExec and recording | ✓ | ✓ | — |
| 分享已保存的 SSH 目标 / Share saved SSH destinations | ✓ | — | — |
| 配对电脑并访问内网 / Connect through a paired computer | — | — | ✓ |

## iPhone 连接方式 / iPhone connections

**直接连服务器**　手机能访问服务器时，在首页新建连接，填写主机、端口、用户和认证信息。无需配对 Mac。

**通过 Mac**　服务器仅在另一张网络里时，在那里的 Mac 保存 IP 和 SSH 端口，打开 WeTerm 的 **Settings → 手机连接**。选择模式、生成二维码，用手机的 **通过 Mac 连接 → 扫码连接电脑** 扫码或粘贴一次性配对码。手机自行验证 SSH 指纹和登录凭据。电脑上的密码和私钥不会传给手机。

| 配对模式 | 直连可用时 | 无法直连时 |
| --- | --- | --- |
| 智能连接 / Smart | 优先 P2P | 自动使用 n0 公共测试中继，可恢复直连 |
| 仅直连 / Direct only | 只用 Mac 的直连地址 | 显示断开，不启用中继或公共发现 |
| 自定义中继 / Custom relays | 优先 P2P | 只用配对时指定的 HTTPS iroh 中继，最多三个 |

- 电脑图标变绿表示 Mac 收到了该目标的 SSH 服务标识。灰色 **断开** 表示 Mac 或 SSH 服务不可用。点击 **刷新** 可重新检查。
- 路径旁的延迟是手机与 Mac 之间的往返时间。Mac 到服务器的连接耗时另计。
- 共享范围包含 Mac 上所有符合条件的已保存 IP 和端口。域名、临时地址和手机自行输入的新端口不会通过配对链路转发。同一地址的多个账号合并显示。
- 暂停共享会关闭转发连接。删除相同 IP 和端口的最后一条记录可撤销该目标。手机遗失时，在 Mac 上解除配对。
- 每台 Mac 同时配对一部 iPhone。Mac 需要保持唤醒、联网并打开共享。公共中继供测试使用，长期运行可选择自建中继。此版本没有收费功能。

An iPhone can connect to a reachable server directly or pair with a Mac. Pairing shares only saved IP and port pairs. Keep the Mac awake with sharing enabled. Smart and Custom prefer P2P. Direct only disables discovery and relay fallback. A gray computer means the Mac or SSH service is unavailable. RTT covers the phone-to-Mac link. [Full setup guide](README.md#mac-link).

## 桌面操作 / Desktop workflow

- **连接管理**　按名称、主机、用户或分组查找已保存的连接，使用收藏和最近连接快速打开会话。
- **终端**　标签页分别保留会话。MultiExec 可向选中的会话发送命令，执行前请核对目标。可录制终端输出并在应用中回放。
- **文件**　在本地和远程面板之间拖放文件或文件夹，查看任务进度，处理重名冲突。可在应用内打开并保存远程文件。
- **工作区**　按需显示任务、命令和记事本面板，调整界面和终端字体并选择主题。

## 后续方向 / Roadmap

第三方会话导入、ProxyJump、通用端口转发、VNC、RDP 和 X11 属于后续方向。当前的 Mac 配对功能只面向已保存的 SSH 目标。原生层保留了未来自营中继的[订阅与买断授权接口](src-tauri/src/desktop_link/relay_access.rs)，尚未接入支付或在线授权。
