# 发布 WeTerm / Releasing WeTerm

从 1.2.0 起，二进制文件保存在 [GitHub Releases](https://github.com/ExternalWayne/weterm/releases)。旧版镜像保留在 Git 历史中，项目源码 ZIP 通过 `.gitattributes` 排除历史安装包和旧测试输出。

## 准备

1. 同步更新 `package.json`、npm 锁文件、Rust 包和锁文件、Tauri 配置、iOS 的 `project.yml` 及 `Info.plist`。新增 `releases/NOTES-<version>.md`，更新首页的下载链接及签名说明。
2. 在干净的源码目录执行 `npm ci`，参照[回归指南](../tests/README.md)验证前端、原生测试和 SSH/SFTP。确认 macOS、Windows、iOS 的分支检查通过。
3. 使用已安装 Xcode 的 Mac 构建相同提交的 Apple 附件。脚本默认输出到 `src-tauri/target/release-assets/<version>`，也可指定 `WETERM_RELEASE_DIR`。单独构建时传入 `macos` 或 `ios`。

```sh
rustup target add aarch64-apple-darwin x86_64-apple-darwin aarch64-apple-ios-sim aarch64-apple-ios
./build_release.sh
```

## 核对和发布

推送与版本号一致的 `v<version>` 标签后，Release 工作流会在 Windows 构建 NSIS，并从同一标签导出源码。工作流只创建草稿，避免自动发布缺少 Apple 附件的版本。确认草稿的提交、说明和附件对应本次发布，再执行以下步骤。

```sh
version=$(node -p 'require("./package.json").version')
tag="v$version"
out="${WETERM_RELEASE_DIR:-src-tauri/target/release-assets/$version}"
gh release download "$tag" --dir "$out" \
  --pattern "Weterm_${version}_x64-setup.exe" --pattern "Weterm_${version}_source.zip"
(
  set -eu
  cd "$out"
  shasum -a 256 "Weterm_${version}_macOS_universal.dmg" \
    "Weterm_${version}_x64-setup.exe" "Weterm_${version}_iOS_arm64_unsigned.ipa" \
    "Weterm_${version}_iOS_simulator_arm64.zip" "Weterm_${version}_source.zip" > "SHA256SUMS-$version.txt"
  shasum -a 256 -c "SHA256SUMS-$version.txt"
)
gh release upload "$tag" "$out/Weterm_${version}_macOS_universal.dmg" \
  "$out/Weterm_${version}_iOS_arm64_unsigned.ipa" "$out/Weterm_${version}_iOS_simulator_arm64.zip" \
  "$out/SHA256SUMS-$version.txt"
```

检查 DMG 内应用的双架构和签名，用模拟器启动 ZIP 内的应用，核实真机包的平台、版本和签名状态。比对草稿附件的摘要和标签源码后，通过 GitHub 发布草稿并设为最新版本。发布后以匿名访问方式复查链接及摘要。
