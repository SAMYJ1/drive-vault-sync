# Drive Vault Sync

A self-hosted Obsidian plugin for Markdown and attachments on desktop and mobile. Each operator runs their own Cloudflare Worker with an independent Google OAuth client. There is no shared login service or hard-coded personal account in the generic build.

**0.2.0 · 个人自托管版**　iPhone、Mac 和其他设备分别登录同一 Google 账号，同步到自己的私有 Drive 目录。电脑不用常开。每个服务只允许一个账号，多台设备可以分别登录和撤销。

## 快速开始

1. 服务维护者按[部署指南](docs/setup.md)创建一个 Worker 和自己的 Google Web OAuth 客户端。应用密钥只交给自有部署。
2. 从仓库构建插件或下载[通用安装包](https://github.com/SAMYJ1/drive-vault-sync/releases/latest)。在新本地库中启用插件，填写服务的 HTTPS 地址，点「使用 Google 登录」。授权后点「返回 Obsidian」。插件本身不要求 API Key、Secret 或配对码。
3. 第一台设备在插件里新建私有云端库。其他设备各建空白库，登录同一账号，选择刚才创建的云端库。建议分别使用「MacBook」「Mac mini」等名称，方便撤销设备。
4. 先用一篇带图片的测试笔记验证两端的上传和下载。正式资料需独立备份。同一目录不要同时使用 iCloud、Obsidian Sync 或其他同步工具。

## 同步行为

| 功能 | 行为 |
| --- | --- |
| Markdown | 原始 UTF-8 文本，每篇最多 1 MiB |
| 附件 | 图片、PDF、Office、音视频、电子书和部分其他文件，每个最多 24 MiB。保持原路径和文件字节，不改正文链接 |
| 频率 | 编辑后合并上传，手机约 2 秒、桌面约 5 秒。启动、回前台和约每分钟检查，也可手动触发 |
| 并发 | 不同文件可以分别修改。同一文件的改名和独立内容编辑可组合。同一文件内容不同则保留冲突副本，供人工核对 |
| 删除 | 不自动连带删除。原件丢失、权限变化或清单异常时停止相关操作 |
| 范围 | 只跟踪由本应用登记的私有 My Drive 文件。每库最多 3,000 个文件和目录，最多 16 层路径。排除隐藏目录、插件配置和根目录下的 `_Local/` |

详见[支持格式、安全模型与恢复](docs/safety.md)。升级到 0.2.0 时先升级 Worker，再升级各端插件。通用版已有库升级后默认保持附件关闭，请在相应设备上主动开启。全新安装默认启用，第一次同步前可以关闭。

## 构建和验证

使用 Node.js 24 LTS 与 npm。

```sh
npm ci
npm run verify
```

使用 `npm run build:public` 可忽略私人预设并生成无绑定的通用包。通用客户端在 `dist/plugin/`，Worker 的构建产物在 `.cloudflare/output/v1/`。使用 `npm run setup:secrets` 可为全新部署生成本地配置。支持独立域名、已登记的备用域名和自定义 OAuth 回调路径，详见[部署指南](docs/setup.md)。

`npm test` 在本地 workerd 中使用 SQLite Durable Object 和模拟 Google 服务，不需要真实账号。Mac 还可以运行 `npm run test:mac`，使用两个隔离的 Obsidian 实例验证冲突、附件和自动同步。详见[测试说明](docs/verification.md)。

| 目录 | 内容 |
| --- | --- |
| `src/plugin` | Obsidian 入口、同步引擎、文件读写和设置 |
| `src/worker` | 授权回调、设备会话、写入协调和 Drive 访问 |
| `src/shared` | 传输格式、文件类型、摘要和路径校验 |
| `scripts` 与 `test` | 构建、首次配置和本地验证 |

## 使用边界

Google Drive 保存可直接打开的原始文件，Worker 可以在处理时读取正文和附件。没有端到端加密，请只连接完全信任的部署，并只在本地库中启用可信插件。设备凭证保存在 Obsidian SecretStorage。不要上传密钥、登录状态或真实笔记到公开 Issue。

本项目是独立开发的个人同步工具，与 Obsidian、Google 和 Cloudflare 均无隶属关系。

## 许可证

[MIT](LICENSE) · Copyright © 2026 Eugene。允许个人使用、商业使用、修改和再发布，请在软件副本或实质性部分中保留版权与许可声明。
