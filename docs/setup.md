# 个人部署

每个部署服务单个 Google 账号，各设备共用同一 Worker 和 OAuth 身份。没有默认公共服务。公开的仓库不含任何真实部署的账号、密钥或笔记。

## 1 · 构建和首次部署

安装 Node.js 24 LTS。选择自己的唯一 Worker 名称，修改 `cloudflare.config.ts` 的 `worker.name`，不要覆盖现有服务。使用 Cloudflare CLI 登录到有 Workers 部署权限的账号，配置中已声明 SQLite 类型的 Durable Object。

```sh
npm ci
npx cf auth login
npx cf auth whoami
npm run verify
npx cf deploy --prebuilt --mode production --dry-run
npx cf deploy --prebuilt --mode production
```

记录输出的 HTTPS 源地址，不能加路径或末尾斜线。打开 `/health` 应看到 `configured: false`。这时服务拒绝真实登录。当前配置关闭了请求日志和跟踪，避免回调地址中的授权码被记录。

## 2 · 一次性设置 Google

在独立的 Google Cloud 项目里启用 Google Drive API。配置 Google Auth Platform 的应用信息、支持邮箱、受众和开发者联系方式，阅读并自行确认适用政策。个人 Gmail 可先使用 External / Testing，把自己的账号加入测试用户列表。

- Data Access 只选择 `openid`、`https://www.googleapis.com/auth/userinfo.email` 和 `https://www.googleapis.com/auth/drive.file`。
- 创建 Web application 类型的 OAuth Client。唯一的 Authorized redirect URI 为 `https://你的域名/oauth/callback`，必须与 Worker 的 `APP_ORIGIN` 完全对应。
- 不需要 JavaScript 来源、桌面回环端口或 API Key。此客户端只供普通笔记同步使用。未来的 AI 客户端应使用独立授权。
- 下载 Web 客户端 JSON，保存在受保护位置。不要提交此文件或将密钥写入前端。Google 可能只提供一次下载机会。

[Web OAuth 流程](https://developers.google.com/identity/protocols/oauth2/web-server) · [Drive 授权范围](https://developers.google.com/workspace/drive/api/guides/api-specific-auth) · [测试模式的刷新令牌有效期](https://developers.google.com/identity/protocols/oauth2#expiration)

## 3 · 加入 Worker Secrets

通过 Cloudflare 控制台或 CLI 导入下列五个加密绑定。CLI 的 JSON 文件应放在仓库外且只有当前用户可读。请勿把密钥放入命令行参数、代码、截图或日志。

| 名称 | 内容 |
| --- | --- |
| APP_ORIGIN | Worker 的 HTTPS 源地址，不能有路径和末尾斜线 |
| ALLOWED_EMAIL | 允许登录的 Google 主邮箱，仅一个账号 |
| GOOGLE_CLIENT_ID | Web 客户端 JSON 中的 `web.client_id` |
| GOOGLE_CLIENT_SECRET | 同一客户端的 `web.client_secret` |
| WRAP_KEY | 单独生成的 32 字节随机值，以不带填充的 base64url 编码，保存在安全的密码管理器 |

可以用下面的命令在个人终端中离线生成 WRAP_KEY，避免录屏或共享终端。后续部署保持密钥不变。更换它将导致已存刷新凭证无法解密，需要重新登录。

```sh
node -e 'console.log(require("node:crypto").randomBytes(32).toString("base64url"))'
```

若需批量部署，准备权限为 600 的仓库外 JSON 对象，键名与表中相同。将路径放在 `SYNC_SECRETS_FILE` 环境变量中。

```sh
npx cf deploy --prebuilt --mode production --secrets-file "$SYNC_SECRETS_FILE" --dry-run
npx cf deploy --prebuilt --mode production --secrets-file "$SYNC_SECRETS_FILE"
```

`/health` 应返回 `configured: true`，这只代表配置项齐全。还需在插件中完成登录并确认真实文件可上传与下载。不要在包含真实密钥的环境中运行来自不可信分支的构建。

## 4 · 安装和验证

在新本地库建立 `.obsidian/plugins/drive-vault-sync/`，仅复制 `dist/plugin` 中的 `manifest.json`、`main.js` 和 `styles.css`。在设置中启用插件，填写自己部署的服务地址并登录。应用和插件版本应满足 manifest 要求。

也可构建带预置服务地址的私人测试包。请把示例域名替换为实际服务。`LAB_ONLY=1` 将插件限制在名为 `DriveSyncLab` 的本地库和同名云端库，适合新设备验证。

```sh
SYNC_ORIGIN=https://sync.example.org LAB_ONLY=1 npm run build
```

手机上可将已装插件但未登录的空库打包，用文件 App 解压到「我的 iPhone / Obsidian」，保留隐藏的 `.obsidian` 目录。也可使用 Finder 文件共享。首次打开需确认库来源并启用插件。请勿复制其他设备的 `data.json` 或凭证。

测试顺序为首台设备建库、第二台空库加入、互相更新同一篇、两端离线冲突和撤销一台设备。切勿在公开仓库中附带私人部署的密钥文件或登录后的整个库。
