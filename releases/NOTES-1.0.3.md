Weterm 1.0.3 改善文件类型识别：蓝色分层文件夹、中性纸张文件、展开目录样式和符号链接箭头。树形/平铺、本地/远程列表使用一致图标。

拖拽预览显示类型、名称和数量，长名称截断。窄面板的批量操作按钮自动换行，避免被裁切。修复开发预览展开目录时的循环数据问题。

界面改版为浅灰底、白卡片、大圆角、轻阴影与胶囊分段控件；默认浅色主题，UI 字体改用小米 MiSans（Regular 400 / Semibold 650），About 弹窗与 `public/fonts/MiSans-LICENSE.txt` 注明字体版权与许可。

19 项自动测试通过；原生目录上传下载后，内容、权限、链接与空目录比较一致。详情见 AUDIT-1.0.3.md。本次界面改版后复验：`npm test` 8/8、`npm run build`、`cargo test` 8 passed（3 ignored）、`cargo clippy --all-targets -- -D warnings` 通过。

Apple Silicon：Weterm_1.0.3_aarch64.dmg；Intel：Weterm_1.0.3_x86_64.dmg。校验文件：SHA256SUMS-1.0.3.txt。安装包为 ad-hoc 签名，未 Apple 公证；Intel 未在实体机器验证。
