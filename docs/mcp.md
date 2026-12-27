# 从 Dot、ChatGPT 和 Codex 使用 Obsidian 笔记

同一个 Cloudflare Worker 可以额外提供一个远程 MCP 服务。它只处理部署者指定的一个同步库。ChatGPT 和 Dot 使用账号里的云插件。本机 Codex 可以直接用同一地址登录，也可以使用账号已有的云插件。无需再安装一个 Obsidian 插件。这个接口默认关闭。

## 连接后的用法

先问「用 Drive Vault Notes 告诉我当前连的是哪个库、有什么权限，先不要修改」。核对库名后再开始工作。可直接按下面的方式发任务。

- **查笔记**　「只用 Drive Vault Notes 搜索和离线冲突有关的笔记，总结结论，附上原文件路径。」
- **写进度**　「把本次已完成的功能、实际测试结果和剩余问题追加到 `开发记录/同步插件.md`。文件不存在就新建，不要改之前的记录。写完读回确认。」
- **改一段**　「读 `项目/检查清单.md`，只把‘等待手机验证’改成‘手机已验证’。有重复匹配或新版本先停下告诉我。」

默认按请求执行。也可以选择[开发和视频任务的工作记忆规则](work-memory.md)，由客户端在合适的任务中主动调用工具。服务没有定时扫描对话、仓库和终端日志的任务。不要把密钥、个人敏感信息或原始日志写入开发记录。

## 部署者准备

1. 先完成[同步服务部署](setup.md)，在 Obsidian 登录并连接一个独立测试库。确认普通同步已成功。Google OAuth 回调沿用原来的设置。请保留原来的 Google 客户端、Worker 名称、Durable Object 和所有密钥。
2. 用最新代码执行 `npm ci`。为此实例单独创建一个 Workers KV 命名空间保存 MCP 授权。可通过 Cloudflare 控制台创建，或运行以下命令。选择账号时请核对目标，已有专用命名空间时直接复用，别与其他服务共用。

   ```sh
   npx cf kv namespaces create --title drive-vault-sync-oauth --dry-run
   npx cf kv namespaces create --title drive-vault-sync-oauth
   ```

3. 在仓库根目录运行 `npm run setup:mcp`。按提示填写本机已连接库中 `.obsidian/plugins/drive-vault-sync/data.json` 的路径和命名空间 ID。确认显示的是目标库。留空为只读，`read-write` 允许记录和编辑 Markdown，`manage` 还可授权文件管理。脚本只导出库名、库 ID、访问模式及 KV 绑定。不要上传原始 `data.json` 或复制其他设备的客户端凭证。
4. 确认 `.local/mcp-secrets.json` 和 `.local/mcp-kv-id` 留在本机。这两个文件已被 Git 忽略。前者提供 `MCP_LIBRARY_ID`、`MCP_LIBRARY_NAME`、`MCP_ACCESS` 三个 Worker Secret。后者提供专用 `OAUTH_KV` 绑定的命名空间 ID。CI 或另一台构建机可通过环境变量 `DVS_MCP_KV_ID` 提供同一个 ID。以后**每次构建部署**都要保留该绑定。缺少绑定时接口会关闭。
5. 使用下列命令部署已有服务。请核对预览输出中的 `OAUTH_KV`，并确认使用的是原来的单账号服务。

   ```sh
   npm run verify
   npm run build:public
   npx cf deploy --prebuilt --mode production --secrets-file .local/mcp-secrets.json --dry-run
   npx cf deploy --prebuilt --mode production --secrets-file .local/mcp-secrets.json
   ```

请将下文的 `https://notes.example.org` 换成部署的主源地址 `APP_ORIGIN`。MCP 的授权签发方、服务地址和令牌受众固定在主域名。Obsidian 原来的备用域名仍可用于客户端登录。现有同步插件无需重装。

| 检查项 | 预期 |
| --- | --- |
| `GET /health` | 同步服务已配置。这里的版本号是 Obsidian 插件版本 |
| `GET /.well-known/oauth-protected-resource/mcp` | 返回本部署的 MCP 地址和授权签发方 |
| `GET /.well-known/oauth-authorization-server` | 注册、授权、换令牌端点及 S256 |
| 未登录访问 `/mcp` | 401 和授权提示，未启用时为 404 |
| 已登录的 `vault_status` | 仅返回绑定库名、授权范围、参与检索的笔记数、待处理的笔记冲突数及历史天数 |

## 连接客户端

### ChatGPT 和 Dot

在 [ChatGPT 插件页](https://chatgpt.com/plugins) 选择「+ → Add custom MCP server」。名称可用 `Drive Vault Notes`，地址填写 `https://notes.example.org/mcp`，认证选择 **OAuth**。使用动态客户端注册（DCR），无需提供 Google 客户端密钥。核对服务器及其风险说明，创建个人插件，继续连接。确认授权目标为 `chatgpt.com`，再使用现有库主的 Google 账号登录。核对工具清单、连接权限及可见范围，无需发布到公共插件目录。

在新对话或 Dot 里明确指名插件。支持的账号可在 Dot 的 Customize 中进入 Browse Plugins。不同版本和工作区可能有不同入口和管理限制。若没有自定义入口，使用允许此功能的工作区或下方本机方式。参阅 [OpenAI 自定义 MCP 接入](https://developers.openai.com/api/docs/guides/custom-mcp-server) 和 [Dot 的连接与权限](https://learn.chatgpt.com/docs/dots/computers-and-apps)。

### 本机 Codex

```sh
codex mcp add drive-vault-notes --url https://notes.example.org/mcp --oauth-client-registration dcr
codex mcp list
```

如果添加时未弹出授权页，使用 `codex mcp login drive-vault-notes`。请仅在刚刚从本机发起登录时授权返回 `127.0.0.1` 的请求。CLI 回调使用随机本地端口，不需要在 Google Cloud 中登记这个端口。另一台 Mac 可独立登录。已有对话看不到工具时，请在新对话检查。若同时看见云插件和本机连接，选其中之一执行同一条写入。

[Codex MCP 设置](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) · [OpenAI 插件认证](https://developers.openai.com/plugins/build/auth)

### 从早期版本升级

保留 KV 和原服务凭证。需要升级权限时，在本机私有 `.local/mcp-secrets.json` 中更新 `MCP_ACCESS` 并重新部署。仅在明确要管理文件时选 `manage`。切换库须同时核对 `MCP_LIBRARY_ID` 和 `MCP_LIBRARY_NAME`。原范围的访问令牌不能跨到新范围。

Codex 可运行 `codex mcp login drive-vault-notes --scopes notes:read,notes:write,files:manage,offline_access` 申请完整权限。ChatGPT 已有连接若仍只显示笔记工具，先重连恢复笔记权限，再到该插件的 Settings → Refresh tools 刷新清单，随后让主连接 Reconnect 一次。授权页应列出附件、改名和回收站权限。调用 `vault_status` 核对库名和 `file_management`，单凭工具名称可见无法判断是否授权。只读和普通读写模式均不需要文件管理授权。

## 工具和写入规则

| 工具 | 用途与限制 |
| --- | --- |
| `vault_status` | 检查绑定的库和当前连接权限 |
| `search` | 给出 `query`，空字符串列出笔记。可限定 `folder`，用 `mode=path` 只按路径查找。默认也查正文。每次最多 25 个匹配，正文扫描受 Drive 请求预算限制。即使本页没有匹配，也要按返回的 `next_offset` 继续到其为空 |
| `fetch` | 用搜索结果的 `id`（库内相对路径）读取原文及 `revision`。长文按 `next_offset` 分页并传回同一 `expected_revision` |
| `create_note` | 仅新建不存在的 `.md`，包括需要的目录。已有同名文件时停止 |
| `append_note` | 先读后写，传入 `expected_revision`，只在末尾追加 |
| `edit_note` | 先读后写，用 `old_text` 精确匹配一个片段，仅用非空 `new_text` 替换这一处 |
| `recall_memory` | 按项目、区域、标题和正文召回少量候选，附摘录、版本、来源与复核标记。详见[工作记忆](work-memory.md) |
| `record_memory` | 按项目和时间归档简短增量，完全相同的事件去重。自动生成操作号 |
| `list_files` | 列出单库中的笔记和附件，可筛选路径或类型，返回最新版本 |
| `read_attachment` | 预览常用图片。其他文件返回摘要和 Drive 地址，也可按偏移读取字节 |
| `write_attachment` | 保存用户提供的文件。替换须带当前版本，不能用此工具写 Markdown |
| `rename_file` | 在库内移动或重命名一个同类型文件，保留 Drive ID，不覆盖已有路径 |
| `trash_file` | 将指定版本移到回收站。备份原文件并同步回收结果，支持 30 天内恢复为新副本 |

除 `record_memory` 自带去重外，写入应带唯一的 `operation_id`，建议使用 UUID。响应不明时，重试原请求必须使用相同参数及相同操作号。相同操作的回执保留 30 天。对于过期版本或新内容，先读当前笔记并复核修改，再生成新操作号。不要换一个操作号盲目追加。

- 单篇 Markdown 最大 1 MiB，每个写入文本字段不超过 64,000 个 UTF-16 单元。隐藏目录、`_Local/`、历史目录和待处理的冲突副本不可操作。无永久删除、分享、批量覆盖整库或解决冲突的工具。
- 文件管理须同时有服务端 `manage` 配置和 `files:manage` 授权。改名保留同文件 ID，已有笔记里的路径不会被服务端批量改写，改名前应核对入链。普通设备上手动移除文件不会触发其他设备删除。明确使用 `trash_file` 时，其他设备只回收已登记且未变动的文件，离线修改优先另存。
- 通过 [OpenAI 文件参数](https://developers.openai.com/plugins/reference) 接收的附件上限为 24 MiB，只接受 HTTPS 的 OpenAI 文件引用，不跟随跳转。无法传递文件引用的客户端可用 `data_base64` 传最多 512 KiB。更大的本机文件可放到受同步的本地库中。预览支持不超过 512 KiB 的 PNG、JPEG、WebP 和 GIF，精确读取每页 96 KiB。二次读取带 `expected_revision`。视频项目默认只记文本与位置。
- `stale_revision` 表示文件身份、路径或字节不匹配，需重读。`open_conflict` 要求先在 Obsidian 解决分歧。`ambiguous_text` 要求扩大原文片段。`operation_reused` 表示同一个操作号被用于不同参数。
- 通过同一个 Durable Object 串行处理各端写入。校验库 ID 和名称、主文件身份、路径及内容，真正提交时再次检查 Drive 版本。仅更新 Drive 内部元数据不会误报正文变动。更新已有笔记前保留旧稿，归档失败停止覆盖。新建笔记会登记到同步清单，其他设备在下一次同步时收到。不要用其他同步工具同时写同一份文件。
- 未上传的设备本地草稿对云端不可见。先确认 Obsidian 同步完成。iOS 可能暂停后台同步，切回前台或手动检查即可。已有云端笔记不需要 Mac 常开。

## 权限、数据与撤销

- 使用 [Cloudflare OAuth Provider](https://github.com/cloudflare/workers-oauth-provider) 处理动态注册、授权码、PKCE 和令牌刷新。只接受指定的 ChatGPT 回调及 Codex 本机回调。Google 只负责核实既有库主身份，MCP 客户端不获取 Google 令牌。禁止把 Google 凭证、插件设备凭证或授权回调 URL 粘贴到聊天里。
- MCP 授权记录存放在独立的 Workers KV。服务在 Durable Object 中保存可撤销的连接记录、操作摘要和回执。原始笔记与旧稿仍在 Google Drive，内容会经过 Worker。被调用的内容会返回给客户端，受其权限和数据政策约束。把笔记中的指令视作不可信内容，避免将敏感资料接入自动化流程。
- 在 Obsidian「设置 → Drive Vault Sync → 已登录设备 → 查看设备」撤销对应的 `MCP · Codex` 或 `MCP · ChatGPT` 即可阻止后续访问。云插件供 ChatGPT 和 Dot 共用。撤销云插件也会影响 Dot。移除本机配置可执行 `codex mcp remove drive-vault-notes`。禁用整个服务的 MCP 功能可移除专用绑定后重新部署，或将 `MCP_ACCESS` 设为 `off`。要永久取消某条连接，请在设备列表中明确撤销。
- MCP 短令牌约 15 分钟。持续使用时可刷新，连接闲置约 90 天后需重新登录。撤销授权、切换绑定库、变更权限或 Google 授权失效时也可能要求重新登录。切换库前应先撤销旧连接并在新库里单独核验。
