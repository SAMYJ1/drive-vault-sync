# Drive Vault Sync

A self-hosted Obsidian plugin for Markdown and attachments on desktop and mobile. Each operator runs their own Cloudflare Worker with an independent Google OAuth client. There is no shared login service or hard-coded personal account in the generic build.

**0.4.0 · 工作记忆和文件管理**　iPhone、Mac 和其他设备分别登录同一 Google 账号，同步到自己的私有 Drive 目录。电脑不用常开。每个服务只允许一个账号，多台设备可以分别登录和撤销。

## 快速开始

1. 服务维护者按[部署指南](docs/setup.md)创建一个 Worker 和自己的 Google Web OAuth 客户端。应用密钥只交给自有部署。
2. 从仓库构建插件或下载[通用安装包](https://github.com/SAMYJ1/drive-vault-sync/releases/latest)。在新本地库中启用插件，填写服务的 HTTPS 地址，点「使用 Google 登录」。授权后点「返回 Obsidian」。插件本身不要求 API Key、Secret 或配对码。
3. 第一台设备在插件里新建私有云端库。其他设备各建空白库，登录同一账号，选择刚才创建的云端库。建议分别使用「MacBook」「Mac mini」等名称，方便撤销设备。
4. 先用一篇带图片的测试笔记验证两端的上传和下载。正式资料需独立备份。同一目录不要同时使用 iCloud、Obsidian Sync 或其他同步工具。

## 从 Dot、ChatGPT 或 Codex 读写笔记

可选的 [Drive Vault Notes 连接](docs/mcp.md) 把同一个 Worker 作为远程 MCP 服务。ChatGPT 和 Dot 可以使用一份个人云插件，Codex 也可以用 `codex mcp add` 直接连接。不用额外安装 Obsidian 插件。

服务默认关闭，只绑定一份已同步的库。只读模式支持搜索、读取与项目召回。读写模式可新建、追加、精确修改笔记或记录开发进展和视频选题。文件管理模式需另行授权，支持附件、移动、改名和移入回收站。已有文件按版本校验并先备份，未解决的冲突阻止写入。没有永久删除、切换库和对外共享的工具。

使用时可以说「用 Drive Vault Notes 把本次开发的结果和下一步追加到 `项目/进度.md`，保留原文，写完后读回确认」。希望省去每次点名插件的步骤，可选用[按任务召回和记录的指令](docs/work-memory.md)。默认不采集对话、源代码和终端日志。

## 两台设备改了同一个文件

在「设置 → Drive Vault Sync → 打开冲突管理中心」或命令面板里的「Drive Vault Sync: 冲突管理中心」查看。Mac 上有待处理项时也可以点状态栏。

- **笔记**　插件对照上次确认的共同版本，在设备上合并互不重叠的行。同一行的不同修改、同一位置的不同插入、无法可靠核对的内容会保留两份，留给你对比。可以看高亮差异、手动编辑合并稿，也可以稍后决定。没有 AI 合并。
- **图片**　左右对比、放大查看，再选「保留主文件」「采用副本」或「两份都保留」。选副本会把内容写到原主文件路径，笔记里的原链接仍可用。两份都保留会留下两个独立文件，第二份沿用副本名。
- **跨设备**　一台确认后，其他设备在下一次同步时应用结果并更新列表。另一台仍在编辑的合并稿可先复制，过期选择无法再次提交。iPhone 需要让 Obsidian 回到前台。
- **历史版本**　在「历史版本 · 30 天」按文件名或路径查找，点「恢复」可预览笔记和支持的图片。点「确认恢复」会在原目录创建带「恢复」标记的新文件，当前文件保持原样。

首次升级请先更新 Worker，再更新所有连接这份库的客户端。各端完成一次同步后再并行编辑。请保留现有插件数据和服务密钥。旧版的同名冲突副本会标为「旧版副本」，需人工确认。

## 同步行为

| 功能 | 行为 |
| --- | --- |
| Markdown | 原始 UTF-8 文本，每篇最多 1 MiB |
| 附件 | 图片、PDF、Office、音视频、电子书和部分其他文件，每个最多 24 MiB。保持原路径和文件字节，不改正文链接 |
| 频率 | 编辑后合并上传，手机约 2 秒、桌面约 5 秒。启动、回前台和约每分钟检查，也可手动触发 |
| 并发 | 不同文件可分别修改。同一文件的改名和独立内容编辑可组合。Markdown 可按行三方合并，重叠编辑及附件分歧进入冲突管理中心 |
| 旧版本 | 插件覆盖云端内容前备份旧版，自动合并和人工决定前备份两份原稿。私有 Drive 恢复目录占用账号空间 |
| 删除 | 普通本机删除不传播。已获文件管理权限的 `trash_file` 可显式回收单个文件并通知其他设备。合并或只留一份时，已核对的冲突副本移到回收站。离线新增编辑另存 |
| 范围 | 只跟踪由本应用登记的私有 My Drive 文件。每库最多 3,000 个文件和目录，最多 16 层路径。排除隐藏目录、插件配置和根目录下的 `_Local/` |

详见[支持格式、安全模型与恢复](docs/safety.md)。升级保留原有附件开关。没有该选项的早期通用版升级后默认关闭附件，全新安装默认启用。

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

插件内包含 [diff](https://github.com/kpdecker/jsdiff) 的部分代码。打包后的 `main.js` 保留其 BSD-3-Clause 声明。
