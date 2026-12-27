# Drive Vault Sync

Obsidian 的个人 Markdown 同步插件。iPhone 与 Mac 分别登录 Google，连接同一份私有 Drive 目录，无需一台常开的电脑。本仓库包含客户端、Cloudflare Worker 和本地集成测试。

**0.1.0 · 测试版**　仅在新建的本地空库试用。不要将同一个库同时交给 iCloud、Obsidian Sync 或其他同步插件。正式笔记应另做独立备份。

## 日常使用

1. 服务维护者按[部署指南](docs/setup.md)配置一次 Google Web OAuth 客户端和 Worker。每台设备只需插件和可信的服务地址。私人构建可以预填该地址。
2. 第一台设备在插件设置里点「使用 Google 登录」。选择账号，允许访问这款应用使用的指定文件，点「返回 Obsidian」。在新建的云端库里上传第一篇测试笔记。
3. 另一台设备在空白本地库中登录同一账号，选择刚才的库。可从命令面板运行「立即同步」及「查看同步状态」。
4. 在一端输入一行，等云端确认，再到另一端查看。手机切到后台可能被系统挂起，回到前台会重新检查。

| 处理范围 | 行为 |
| --- | --- |
| 同步 | 普通 UTF-8 Markdown、嵌套目录、文件移动、编辑、冲突副本 |
| 不同步 | 隐藏路径、Obsidian 配置、根目录下的 `_Local/`、附件及其他非 Markdown 文件 |
| 同步频率 | 保存后合并发送，手机约 2 秒，桌面约 5 秒。持续编辑最长约 20 秒尝试一次。打开、回到前台以及每分钟检查 |
| 小库限制 | 单篇 1 MiB，云端清单最多 3,000 项含文件夹，路径不超过 16 段。仅支持本应用创建的私有 My Drive 根目录 |
| 删除与冲突 | 不自动连带删除。双端改动保留可见的冲突副本，请核对后再整理。批量缺失会暂停写入 |

## 开发与验证

使用 Node.js 22.18+ 或 24 LTS 和 npm。

```sh
npm ci
npm run verify
```

构建输出位于 `dist/plugin/` 和 `.cloudflare/output/v1/`。`npm test` 使用本地 workerd、SQLite Durable Object、临时签名密钥和模拟 Google 端点，运行时不需要真实账号。可在已装 Obsidian 的 Mac 上额外运行 `npm run test:mac`。这会启动两个隔离测试实例，验证实际插件的自动上传、断网、冲突和定时接收，通常需要约一分钟。[测试说明](docs/verification.md)

- `src/plugin` 包含 Obsidian 入口、设置、网络客户端及文件适配。
- `src/plugin/engine.ts` 实现两端版本比对、重试和冲突处理。
- `src/worker` 包含登录回调、设备会话、写入协调和 Drive API 封装。
- `src/shared` 定义传输格式、校验及路径规则。

## 隐私与边界

这是供单个 Google 账号自托管的应用。没有公共同步服务器。笔记以普通 Markdown 保存在 Google Drive，数据经 Worker 处理，没有端到端加密。请只连接可信的部署，仔细检查浏览器中的域名。Google 令牌不会分发给 Obsidian。设备会话凭证保存在 SecretStorage，同库其他插件仍可能读取它。

官方测试模式可能要求约每 7 天重新授权。仅启用可信插件。不要把个人凭证、真实笔记或同步状态上传到公开的 Issue 或 Git 仓库。详见[安全模型和故障恢复](docs/safety.md)。

Independent project, unaffiliated with Obsidian, Google or Cloudflare.
