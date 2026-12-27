# 自行部署 Drive Vault Sync

每份部署服务一个 Google 账号。通用插件不包含服务地址、账号、OAuth 客户端或密钥。每个部署者自主管理 Google 项目和 Cloudflare 资源。

## 1 · 部署空服务

安装 Node.js 24 LTS，克隆代码，进入仓库根目录。如需不同服务名称，修改 `cloudflare.config.ts` 的 `worker.name`。确认账号内没有同名生产服务。配置中已包含 SQLite Durable Object。

```sh
npm ci
npx cf auth login
npx cf auth whoami
npm run verify
npx cf deploy --prebuilt --mode production --dry-run
npx cf deploy --prebuilt --mode production
```

保存输出的 HTTPS 源地址。例如 `https://notes.example.org`。先在这个域名上打开 `/health`，未配置密钥时应显示 `configured: false`。项目默认关闭请求日志和跟踪以保护 OAuth 授权码。仅在本地回环测试时允许 HTTP。

## 2 · 注册自己的 Google 客户端

在独立 Google 项目中启用 Google Drive API，配置 Google Auth Platform。个人使用可选择 Google 提供的 Personal 模式（如新建项目支持），或选择 External。现有 External 应用不能直接改成 Personal。若使用 External，完成应用信息、支持邮箱和开发者联系方式，填写此部署的首页与 `/privacy`，根据自己的部署修改公开说明，阅读并确认适用政策。

在 Data Access 中只申请 `openid`、`https://www.googleapis.com/auth/userinfo.email` 和 `https://www.googleapis.com/auth/drive.file`。新建 **Web application** 类型的 OAuth 客户端，不需要浏览器 JavaScript 来源、设备端口或 API Key。此客户端只服务普通同步。

### 回调如何匹配

插件填写 Worker 源地址，Google 登记的是对应的完整 HTTPS 回调地址。用户选择哪个服务，就用那个服务已登记的回调。客户端不能自行指定任意跳转目标。

| 插件内填写的服务地址 | Google Authorized redirect URI |
| --- | --- |
| `https://notes.example.org` | `https://notes.example.org/oauth/callback` |
| `https://alternate.example.org` | `https://alternate.example.org/oauth/callback` |

也可以改用 `/google/complete` 之类的自定义路径。多个域名需要同时指向这一份 Worker，在同一 Google 客户端逐个精确登记并使用相同的路径。不要用通配符、查询串、片段、外部跳转页或保留的 API 路径。一次登录从发起到兑换都固定同一个源地址和回调。浏览器最终通过插件动作返回发起登录的本地库。授权密钥不会经过 Obsidian URI。

### 长期授权

External 的 Testing 状态会导致涉及 Drive 的测试授权约 7 天过期。要长期运行，在 Audience 页确认满足发布要求后选择 Publish app，检查状态变为 In production。生产状态下，其他账号也能看到 Google 授权页面。服务端以已验证的唯一主邮箱及绑定的 Google `sub` 控制实际访问，拒绝未授权账号。Personal 模式由 Google 自身限制为创建者账号，不能用现有 External 项目直接切换。

切换后请在一台已连接的设备点击「重新登录」，授权新的离线访问。已有设备共用服务端 Google 授权，不需要逐台重连。撤回授权、长期不使用、管理员限制等情况仍可能要求重新登录。正常设备在使用中会续期，单台设备连续 90 天不使用后应重新登录。

[Google 受众和发布状态](https://support.google.com/cloud/answer/15549945?hl=en) · [OAuth 令牌有效期](https://developers.google.com/identity/protocols/oauth2#expiration) · [Web OAuth](https://developers.google.com/identity/protocols/oauth2/web-server) · [Drive 权限](https://developers.google.com/workspace/drive/api/guides/api-specific-auth)

## 3 · 配置 Worker Secrets

### 新建服务

下载 Google Web 客户端 JSON，保存在仓库之外。以下命令在本机读取该文件，交互询问唯一允许的主邮箱与完整回调地址，校验已登记的 URI，生成独立随机加密密钥。除了文件路径，无须复制凭证。它只创建 `.local/first-deploy.json`，文件权限为 600，已排除在 Git 之外，不会覆盖同名文件。不要用它升级现有实例或提交输出文件。

```sh
npm run setup:secrets
npx cf deploy --prebuilt --mode production --secrets-file .local/first-deploy.json --dry-run
npx cf deploy --prebuilt --mode production --secrets-file .local/first-deploy.json
```

安全保管初始设置与原始客户端 JSON。生产环境避免长时间留存明文副本。可以使用 Cloudflare 控制台手动设置以下变量，或由密码管理工具生成批量导入文件。请勿将秘密放在命令行参数、公开仓库、截图或错误报告中。

| 名称 | 用途 |
| --- | --- |
| `APP_ORIGIN` | 服务主源地址，包含 HTTPS 协议，不含路径 |
| `ADDITIONAL_ORIGINS` | 可选。备用源地址以逗号分隔，含主域名在内总计最多 10 个 |
| `OAUTH_CALLBACK_PATH` | 可选。默认 `/oauth/callback`，与 Google 登记的路径一致 |
| `ALLOWED_EMAIL` | 唯一允许登录的 Google 主邮箱 |
| `ALLOWED_SUB_SHA256` | 可选。额外锁定既有所有者，在首次成功登录并核实个人账号后，把本机插件 `data.json` 的 `account` 摘要作为私有绑定。不要公开该值 |
| `GOOGLE_CLIENT_ID` 和 `GOOGLE_CLIENT_SECRET` | 此部署的 Web OAuth 应用凭证 |
| `WRAP_KEY` | 独立 32 字节随机值的无填充 base64url 编码。升级时切勿更换 |
| `GRANT_REVISION` | 可选。更换短期测试授权时设为一个新的固定标识。下次登录必须取得并实际刷新新令牌才会提交替换。请勿每次部署都改动它 |

### 升级已有服务

保留原来的 Worker 名称、Durable Object 类和密钥。先编译并预览变更，再部署。不要再次生成 `WRAP_KEY`。如果已启用 [MCP 笔记接口](mcp.md)，每次构建都要保留 `.local/mcp-kv-id` 或提供 `DVS_MCP_KV_ID`，并检查预览含原来的 `OAUTH_KV` 绑定。

```sh
npm ci
npm run verify
npx cf deploy --prebuilt --mode production --dry-run
npx cf deploy --prebuilt --mode production
```

部署后 `/health` 应显示 `configured: true`，还需要在测试库里验证文件收发。更换服务域名时，先在 Google 和 Worker 登记新旧地址，在新地址使用空白本地库重新登录，确认同步后再停用旧地址。不要复制旧设备的插件状态或登录凭证。

### 从 0.1 或 0.2 升级到 0.3

1. 让旧版客户端先完成同步，备份笔记。保持原有 Cloudflare 存储、域名和密钥。升级服务后检查 `/health` 版本。沿用原来的 Google 客户端和 `drive.file` 权限，无需为历史记录额外授权。
2. 在每台设备上替换插件文件，保留该设备自己的 `data.json` 和凭证。重新启用插件或重启 Obsidian，在各端完成一次同步。0.3 客户端连接旧服务时会提示先升级服务。所有客户端升完级后再处理冲突，旧客户端不了解副本回收记录。
3. 首次覆盖或处理分歧会在 Google Drive 中创建独立的私有 `Drive Vault Sync · Recovery` 文件夹。预留空间，不要分享、移动或修改备份文件。版本到期由同一 Worker 的 Durable Object Alarm 批量处理，无须另设 Cron。应用会保存已处理副本的标识，长期离线的设备重连后仍可得知处理结果。
4. 0.3 开始记录通过本服务执行的覆盖、合并和确认，无法补建升级前的版本。首次同步前已产生的分歧缺少共同版本时会保留两份。

## 4 · 安装客户端

将 `dist/plugin` 中的 `manifest.json`、`main.js`、`styles.css` 放到新本地库的 `.obsidian/plugins/drive-vault-sync/`。发行版提供的 LICENSE 也应随插件保留。只在信任来源后启用插件。通用版填写自己部署的 HTTPS 地址，选择同一个账号。建议在「查看设备」下把两台 Mac 分别命名。

可选的私人构建允许预填服务地址。`LAB_ONLY=1` 仅允许名为 `DriveSyncLab` 的本地库和同名云端库，适合隔离验证。通用构建不设置这两个环境变量。

```sh
SYNC_ORIGIN=https://notes.example.org LAB_ONLY=1 npm run build
```

iPhone 可使用 Finder 文件共享或文件 App，将预装插件但尚未登录的空白库放到「我的 iPhone / Obsidian」，保留隐藏目录。新设备选择现有云端库时，本地同步范围必须为空。正式使用前先验证两端接收、并发冲突和重要附件。

## 5 · 选配 Dot、ChatGPT 与 Codex

普通同步无需启用 MCP。希望从对话读写时，先按[单库接入指南](mcp.md)配置独立授权存储、库范围和访问级别。MCP 令牌仅能调用获准的笔记工具，不会获得 Obsidian 设备的同步或账号管理权限。
