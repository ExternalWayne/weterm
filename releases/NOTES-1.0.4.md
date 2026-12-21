Weterm 1.0.4 整理上下文件面板的路径显示：连接标题只保留连接/主机信息，每个面板只保留一个可编辑路径栏，移除重复的静态路径行。

路径栏支持直接输入本地或远程目录并回车跳转；点击聚焦自动选中当前路径，Esc 取消并恢复，空输入恢复当前目录；本地路径支持 `~` 展开，无效路径显示错误与重试入口。

版本号更新为 1.0.4。复验：`npm test` 8/8、`npm run build`、`cargo test` 8 passed（3 ignored）、`cargo clippy --all-targets -- -D warnings` 通过。

Apple Silicon：Weterm_1.0.4_aarch64.dmg；Intel：Weterm_1.0.4_x86_64.dmg。校验文件：SHA256SUMS-1.0.4.txt。安装包为 ad-hoc 签名，未 Apple 公证；Intel 未在实体机器验证。
