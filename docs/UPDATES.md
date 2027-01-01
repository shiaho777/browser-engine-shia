# Shia 桌面安装与更新

## 使用离线包

先退出所有 Shia 窗口。托管安装需要独立的空目录，默认档案仍位于用户目录下的 `.browser-engine-shia/profile`。不要把档案放在安装目录内。程序回退不会回滚档案，跨版本迁移前应单独备份档案。

通过可信渠道单独取得 Ed25519 公钥和更新器。不要用待验证下载目录里附带的公钥作为信任来源。命令需要 Node 24 或更高版本，也可使用可信安装随附的 `bin/shia-update` 替换 `node tools/shia-update.mjs`。macOS 的工具在 `Shia.app/Contents/Resources/bin`，Linux 的工具在 `Shia/lib/bin`。将对应平台的安装包与同名 `.update.json` 放在同一目录。

```sh
install_dir="$HOME/.local/share/shia-desktop"
platform="$(node -p 'process.platform+"-"+process.arch')"
manifest="$HOME/Downloads/Shia-$platform.update.json"
trusted_key="$HOME/.config/shia/update-public.pem"
node tools/shia-update.mjs verify "$manifest" "$trusted_key"
node tools/shia-update.mjs install "$install_dir" "$manifest" "$trusted_key"
node tools/shia-update.mjs status "$install_dir"
```

macOS 打开 `current/Shia.app`，Linux 运行 `current/Shia/shia`。下一版替换下载目录内的清单和安装包后运行更新命令。以下操作按需单独执行。

| 操作 | 命令 |
|---|---|
| 升级 | `node tools/shia-update.mjs update "$install_dir" "$manifest"` |
| 切回前一版 | `node tools/shia-update.mjs rollback "$install_dir"` |
| 卸载托管版本，保留个人档案 | `node tools/shia-update.mjs uninstall "$install_dir"` |

更新器固定首次安装使用的公钥和渠道，拒绝旧版重放和跨渠道替换。每次切换先验签、核对包长与 SHA-256，在独立目录展开，核对平台、版本、源码及依赖锁。macOS 会校验应用签名，并对正式渠道执行系统评估。准备完成后用一次重命名切换 current 链接。进程中断时可通过 status 核对版本，未切换则重试。保留最近两代包以支持离线回退。安装锁随进程退出释放。

## 构建

在两个平台使用同一源码、依赖锁、渠道与版本，分别执行 `node tools/package-native.mjs 输出目录`。本地构建可用 SHIA_LOCAL_VERSION 指定三段数字版本。未提供私钥时只生成包、媒体源归档和摘要。临时演练密钥仅用于本地渠道。

正式发布使用 SHIA_RELEASE_VERSION 和 SHIA_UPDATE_PRIVATE_KEY_FILE。后者指向工作树以外、仅所有者可读的 Ed25519 私钥 PEM 文件。macOS 同时需要 SHIA_SIGNING_IDENTITY 指定完整的 Developer ID Application 身份，以及 SHIA_NOTARY_PROFILE 指定钥匙串中的公证配置。仅在已授权发行时执行正式构建，该命令会将已签名应用和磁盘镜像提交给 Apple 公证。正式构建从锁定源码编译媒体依赖，不接受 SHIA_MEDIA_CACHE。发布前仍须执行双端实机六门验收。

## 档案迁移

退出使用相同档案的窗口，再使用启动程序的 `--export-bookmarks 文件.html` 导出或 `--import-bookmarks 文件.html` 合并。导出不会覆盖已有文件。迁移保留网址和标题，文件夹会展平。可用 `--profile 目录` 指定独立档案。默认档案中的持久 Cookie、会话和书签以未加密文件保存，临时会话用 `--temp-profile` 启动。

## 清理本地档案

退出使用该档案的窗口后，使用包含本轮源码的启动程序执行以下命令。可在命令中加上 `--profile 目录` 选择其他档案。清理会直接删除对应数据，无法撤销。

- `--clear-site-data` 删除持久 Cookie、本地存储及 Service Worker 缓存。再次打开网站可能需要重新登录。
- `--clear-history` 删除标签会话与恢复备份，下次启动不会恢复这些标签。

两个选项可以一起使用。程序需要先独占锁定档案，清理后退出。书签、已下载文件和 HSTS 策略保留。临时档案不接受清理命令。
