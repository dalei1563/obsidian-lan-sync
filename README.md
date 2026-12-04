# LAN Note Sync 0.6：CouchDB + 独立 Obsidian 插件

**项目路线：只开发自建 LAN Note Sync。原飞书云盘／多维表格方案已于 2026-11-10 废弃；原 SPEC 仅作历史归档，不是后续需求或验收依据。** 现行设计见 [CouchDB 设计](docs/COUCHDB_DESIGN.md) 与 [文件与目录树覆盖](docs/TREE_MIRROR.md)；[LAN 同步设计](docs/LAN_SYNC_DESIGN.md) 记录的是 v0.2 SQLite 方案，已归档。

原 SPEC 在本工作区中被 Git 忽略且未跟踪，已在本地文件顶部标注废弃；它不随仓库提交或构建包分发。

目标是把配置留在服务端：管理员部署一次，Windows 和 macOS 用户运行一条安装命令、选择笔记库，在 Obsidian 中启用插件并确认首次同步。

这是一套独立实现，不依赖或派生自 Self-hosted LiveSync。CouchDB 负责持久化，插件和网关使用本项目自己的同步协议。当前是可试用版本，尚未完成 macOS 实机和长期运行验收。

0.6 起同步完整文件树：Markdown、附件（图片、PDF 等原始字节）、文件夹和空文件夹，协议 3。0.5 引入的双向覆盖预览、后台整库历史恢复、插件自动下载更新和 ZIP 手动安装继续可用。从 0.5 及更早版本升级的已有设备首次升级仍需运行一次安装命令；之后插件可自动下载新版，重启 Obsidian 后生效。

## 部署和接入

**Rocky Linux / 1Panel 镜像部署**：使用 [GHCR 和 1Panel 指南](docs/ONEPANEL_GHCR.md) 及 `compose.production.yaml`；以下为本地源码构建方式。管理员后台、多仓库和排除规则见[管理员指南](docs/ADMIN_GUIDE.md)，浏览器打开服务地址的 `/admin/` 即可管理。

数据盘安装可在快捷 SSH 安装命令末尾加 `--data-dir /data/lan-note-sync`，将数据库、网关状态和部署配置都放到该目录；已有部署不会自动迁移，详见指南。

先安装并启动 Docker Desktop（Linux 服务器使用 Docker Engine + Compose v2），解压服务部署包，在包根目录执行：

Windows PowerShell：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\deployment\setup.ps1
```

macOS / Linux：

```bash
bash deployment/setup.sh
```

脚本自动生成 CouchDB 密码和管理员密码、创建数据卷、构建两个容器、等待数据库与网关健康，并输出 Windows / macOS 安装命令。首次需要下载基础镜像和构建依赖。默认只允许本机访问。

发给其他电脑使用时，需要一个它们能够访问的服务地址。可信局域网试用示例（替换示例 IP）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\deployment\setup.ps1 -PublicUrl http://192.168.1.10:27123 -ExposeLan
```

```bash
bash deployment/setup.sh --public-url http://192.168.1.10:27123 --expose-lan
```

局域网和 Tailscale 可直接使用 HTTP；公开到互联网时使用 HTTPS。脚本不会自动申请域名、配置公网穿透或处理防火墙。已有 `.env` 会保留；更改地址和监听范围的方法见[部署说明](docs/SERVER_QUICKSTART.md)。

管理员把生成的对应系统安装命令发给用户。用户无需填写数据库地址、账号、密码或同步参数：

1. 在 Obsidian 建立或打开目标笔记库。
2. 运行安装命令。Windows 只有一个已登记笔记库时自动选择，否则弹窗；macOS 弹窗选择。
3. 在 Obsidian 的第三方插件中启用 **LAN Note Sync**。已有窗口未发现新插件时重新打开笔记库。
4. 插件自动读取连接信息；选择云端覆盖本地或本地覆盖云端，查看每项变化后确认。云端覆盖前需自行备份本地笔记库。HTTP 内网连接另有一次明文连接提示。

首次启用第三方插件仍需用户操作。安装器不会替用户关闭受限模式或修改插件启用列表。

给第二台设备生成新邀请：

```text
docker compose exec -T sync node dist/server/cli.cjs invite
```

重复邀请默认加入同一个远端笔记库。每台设备独立邀请，10 分钟有效；不要转发同一条命令给多人。已安装插件的用户也可以只粘贴完整 `lansync:` 连接码。创建独立远端笔记库使用 `invite --new-vault`；后续加入该库用 `--vault <ID>`。

## 当前功能和范围

- 一个管理员密码管理后台：总览、独立仓库、一次性设备接入、修订记录、撤销授权与排除同步。
- 每个本地 Vault 独立绑定；多个 Vault 可连接同一个服务，远端数据按仓库隔离。
- 完整文件树：Markdown、附件、文件夹、空文件夹的新建、修改、移动、删除，保留 UTF-8 原始字节、BOM、CRLF 和空文件。
- 离线后重试、提交幂等、并发冲突保留、显式版本选择、历史预览及恢复。
- 首次及已绑定仓库均可选择覆盖方向，执行前列出变化；发送和接收两侧有批量删除确认。
- 管理后台可预览文件和单个文件历史，也可将整个仓库恢复到一次变更后的状态；恢复会追加新版本。
- 插件从服务自动下载更新（默认开启），重启 Obsidian 后生效；管理后台也提供 ZIP 手动安装。
- 一次性连接码、设备独立凭证和撤销；永久凭证保存在 Obsidian 密钥存储。
- CouchDB 自动初始化，Docker 数据卷持久化，网关异常重启后重新核对基线。

**不支持**：移动端、`.obsidian` 配置同步、端到端加密、自动服务器迁移、多网关高可用、自动文本合并、实时协同编辑、历史自动清理。

**保护上限**：单个文件 5 MiB；单次扫描的本地正文合计 128 MiB；每个仓库最多 10,000 个文件与文件夹节点（包括已删除文件的逻辑身份）。超出会停止并明确提示，不会静默跳过。

插件提供容量采样和可配置告警，也可在预览、明确确认后清理本机恢复快照。该清理不可从原目录撤销，可能删除尚未提交内容的唯一恢复副本；先确认独立备份。历史容量是已引用正文的去重逻辑估算，不能代替服务器物理磁盘监测；回收站统计不含系统回收站。详见[保留策略](docs/RETENTION_POLICY.md)。

插件不直连 CouchDB。结构为：`Obsidian 插件 → HTTP(S) 网关 → CouchDB`。客户端不接触 CouchDB 管理员密码，也不需要配置 CouchDB CORS。Compose 只发布网关端口，数据库留在内部网络。

运行时固定 Node.js 24.15.0、CouchDB 3.5.3；Obsidian 最低 1.11.4。网关使用 TypeScript + Node 原生 HTTP；没有额外 Web 框架。CouchDB 是持久化底座，文件应用、冲突和断线恢复仍由本项目实现和验证。

## 已知限制

这些是当前设计的已知边界，不是待修 bug，部署前应连同[验收清单](docs/RELEASE_CHECKLIST.md)一起评估：

- **历史和正文不会自动清理**。每次提交都保留不可变修订，孤立正文也不回收。长期使用需要定期采样容量、自行监测服务器磁盘，或按[保留策略](docs/RETENTION_POLICY.md)在确认后手动清理本机快照。
- **网关索引保存在内存**，启动时从 CouchDB `_changes` 重建。历史增长会增加重建时间和内存占用；尚未做大型库压力验收。
- **单实例、无高可用**。进程锁与数据库所有权记录用于防止重复写入，不是分布式锁，不支持共享卷多主。
- **限流是单进程内存限流**，按来源地址计数（配对 10 次/分，其他接口 1200 次/分）。部署在反向代理后面时，请参照[部署说明](docs/SERVER_QUICKSTART.md)显式设置 `SYNC_TRUST_PROXY`，否则所有客户端会共用代理的同一个桶。
- **移动与回收存在检查到执行之间的竞争窗口**。仅改变大小写、关闭插件期间“同时改名又改内容”等场景仍需人工核对，回收站和快照用于恢复。
- **没有端到端加密**。服务主机管理员可以读取全部已同步内容。局域网 HTTP 为明文，插件会单独确认。
- **插件自动更新信任本服务**：从已连接服务下载并用哈希校验，没有独立签名。自建场景可接受，但不要指向不受控的服务地址。

## 验证结果

2026-12-04 对 0.6.13 工作副本的检查：

- **Windows 本机**（Node.js 24.15.0）：`npm run build` 通过；`npm test` 共 **181 项，163 通过、0 失败、18 跳过**。18 项跳过中 16 项是需要真实 CouchDB 的集成用例，1 项是 Windows 无法创建符号链接（`EPERM`），1 项为需要 Linux 安装脚本的用例。
- **火影（Ubuntu）+ 独立 CouchDB 3.5.3**：在隔离的 Docker `node:24.15.0` 容器中运行全套测试，共 **181 项，175 通过、0 失败、6 跳过**（6 项为 Windows 专属）。其中 9 项“real CouchDB”同步用例与 7 项 CouchDB 仓库管理／目录树用例全部实际执行并通过，包含新增的长轮询唤醒与超时用例。
- **火影部署升级**：原测试部署的网关从 0.6.2 镜像升级到 0.6.4，`healthy`；升级前后 CouchDB 文档数完全一致（594：`control` 1、`device` 9、`object` 273、`pair` 18、`revision` 288、`vault` 5），设备列表不变；`/v1/health` 返回协议 3；`/admin/` 返回 200；`/install/manifest` 与 `/install/files/*`、`/install/plugin.zip` 均为 0.6.4。
- **Windows 本机真实 Obsidian 1.15.1 GUI**（隔离 Vault 和独立用户目录）：完成首次同步预览与确认；本地完整文件树（Markdown、PNG 附件、嵌套目录、空目录、BOM + CRLF）上传后远端逐字节一致；第二台“设备”通过协议提交的新文件和删除被正确拉取；重启 Obsidian 后状态恢复为“已同步”；两端并发编辑被识别为“1 项需处理”，在界面选择本地版本后生成双父修订，历史保留全部版本。
- **Windows 双机实时性**（`MagicBook-Tian` + `LAPTOP-ELIL4P2G`，Tailscale 上的火影网关）：笔记在两台机器的编辑器中都保持打开时，A 机写盘到 B 机编辑器显示约 0.8 秒（5 轮中位数），另一设备提交到本机编辑器约 0.21–0.25 秒（各 5 轮）；全程未关闭标签页、未重启 Obsidian。编辑器中有未保存草稿时远端提交被拦下，磁盘与草稿都保持原样。

上述结果为 0.6.13 的当前记录，替换此前 0.5.0 的 129 项统计。macOS Obsidian GUI、实际 Rocky Linux/1Panel、跨机 HTTPS、长期运行、强杀恢复及生产跨版本升级仍未验收。

详见[设计](docs/COUCHDB_DESIGN.md)、[部署与运维](docs/SERVER_QUICKSTART.md)、[测试记录](docs/COUCHDB_TEST_REPORT.md)。

## 开发

```text
npm ci
npm run build
npm test
```

真实 CouchDB 集成测试需要先在 `.test-runtime/couch-test.json` 配置专用测试数据库的 `{url,user,password}`，再执行 `npm run test:couch`。不要使用生产数据库凭证或生产数据库。测试创建随机数据库并清理。

默认后端是 CouchDB。旧 SQLite 后端仅保留为显式 `SYNC_BACKEND=sqlite` 的开发/旧版本兼容路径；没有从 v0.2 数据库到 CouchDB 的自动迁移。旧版文档为归档，不再作为当前部署指南。

`src/feishu/auth.ts` 和 `tests/auth.test.cjs` 是已废弃的飞书 POC 鉴权探针及其独立模拟测试，保留作历史参考。它们不被 `src/main.ts` 或 LAN 运行时引用，探针不打入插件包，也不属于默认 `npm test`；TypeScript 检查仍包含 `src/feishu/auth.ts`。不要把该探针用于正式接入或据此判断飞书同步已实现。

不要删除 `data.json` / `local-state` 来修复连接，也不要把插件状态复制到第二台设备。先用测试笔记库验证，正式切换时保留原库和服务数据，并停止同一目录的其他同步工具。
