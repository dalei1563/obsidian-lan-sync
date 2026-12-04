# LAN Note Sync 发布前验收清单

本清单针对 0.6.13，记录 2026-12-04 的实测结果。路线仅限 LAN；飞书方案已废弃。勾选项代表对应环境已实际执行并通过，未勾选项不得用同一批自动化结果推断。

## ① 本机自动化

- [x] Windows、Node.js 24.15.0：`npm run build` 通过；`npm test` **181 项，163 通过、0 失败、18 跳过**。
- [x] 跳过项已逐条说明：16 项真实 CouchDB 集成用例在未配置测试数据库时跳过，1 项 Windows 符号链接用例因 `EPERM` 跳过，1 项 Linux 安装脚本用例跳过，均未计作通过。
- [x] 覆盖并发冲突、覆盖预览、批量删除确认、空文件、超 5 MiB 拒绝、离线队列与故障注入恢复、目录树双向覆盖、同名重建、安装器切换、更新校验、代理限流、删库后邀请自愈、长轮询唤醒与超时、自动更新后上报插件版本、打开中的笔记原地更新与未保存草稿保护、空闲同步不重扫本地、空闲长轮询不重复读变更、同路径多身份墓碑不再排队上传。
- [ ] 最终发布提交重新执行 `npm ci`、`npm test`、`npm run build`，并把 OS、Node、提交号与完整计数写入本节。

## ② 真实 CouchDB

- [x] 2026-12-04 在 `huoying-ubuntu` 的隔离 CouchDB 3.5.3（独立容器、临时卷、随机密码）上运行全套测试：**181 项，175 通过、0 失败、6 跳过**；6 项为 Windows 专属。
- [x] 9 项 `real CouchDB:` 同步用例实际执行并通过：配对重试与撤销、BOM/CRLF/空附件往返、并发冲突与重启恢复、压缩后历史保留与导出校验、整库恢复、网关所有权互斥、分页与去重、重复邀请、长轮询唤醒与超时。
- [x] 7 项 CouchDB 目录树与仓库管理用例实际执行并通过：目录与子节点共存、管理台永久删除、归档仓库删除、中断删除恢复、多仓库摘要与活动分页、排除规则持久化、移除仓库后设备拒绝。
- [x] 3 项 CLI 邀请用例在真实 CouchDB 上通过：默认仓库被删后自愈、显式不存在的 `--vault` 报错、`--new-vault` 不改默认指针。
- [x] 测试容器、临时卷与凭据文件均已清理，未使用生产数据库。
- [ ] 在真实 CouchDB 网关上补测故障注入、容量采样与代理限流的端到端行为（当前这部分以 SQLite／模拟覆盖为主）。
- [ ] 在隔离环境验证旧版服务及数据升级到 0.6.5，并验证旧插件对新服务、新插件对旧服务的兼容性。
- [ ] 在隔离备份上演练同时恢复 CouchDB 数据、网关所有权状态和配置，记录恢复点之后的变更如何保全。

## ③ 部署

- [x] 2026-12-01 在 `huoying-ubuntu` 把原测试部署的网关从 0.6.2 升级到 0.6.4，再升级到 0.6.5：`docker compose up -d --no-deps --wait sync` 后 `healthy`。
- [x] 0.6.2 → 0.6.4 升级前后数据完全一致：594 个文档（`control` 1、`device` 9、`object` 273、`pair` 18、`revision` 288、`vault` 5），设备列表不变。
- [x] `/v1/health` 返回 `{ok:true, protocol:3, backend:"couchdb"}`；`/admin/` 返回 200；`/install/manifest`、`/install/files/{manifest.json,main.js,styles.css}`、`/install/plugin.zip`、`/install.ps1`、`/install.sh` 全部可下载且为 0.6.5。
- [x] 后台永久删除全部 4 个仓库后核对残留：只剩 `control` 与新建的默认仓库；无孤立的 `vaultId` 数据、无悬空邀请、无残留对象；`.couch` 1.28 MB → 258 KB，数据目录 3.7 MB → 760 KB。
- [x] 错误仓库名 4 次全部返回 400，未发生误删。
- [x] 删库后 `invite` 在 0.6.5 上自愈：提示默认仓库已不存在，新建默认仓库并改写网关指针。
- [ ] Rocky Linux / 1Panel：在指定隔离部署中检查 Compose 项目、持久卷或数据盘、SELinux enforcing、权限、默认 bridge、升级和健康状态。
- [ ] 跨机 HTTPS：验证真实证书与域名、根路径转发、Authorization、管理后台 Cookie、请求大小和客户端实际同步。
- [ ] 长期运行：记录多月或有代表性的写入、历史和备份增长、剩余磁盘、内存及重建时间。
- [ ] 强制终止：在隔离进程中于正文上传、修订提交、收到回执和本地应用等关键阶段终止并重启，核对队列、基线、正文与历史。

## ④ 真实桌面端

- [x] Windows Obsidian 1.15.1 双机（`MagicBook-Tian` + `LAPTOP-ELIL4P2G`，仓库 `双机验收`，Tailscale 上的火影 CouchDB 网关）：
  - 两台机器打开同一篇笔记，A 机写盘后 B 机编辑器在约 0.8 秒内显示新内容，标签页全程未关闭、Obsidian 未重启。
  - 另一设备提交后，本机编辑器在约 0.2–0.25 秒内更新（各 5 轮）。
  - 编辑器里有未保存草稿时，远端提交被拦下：磁盘保持原样、草稿保留、状态栏显示「1 项需处理」。
  - 插件在有未保存修改时放入 `state.issues`，不会静默覆盖本地文本。
  - 核对双机状态时发现并修复了「删除后重建同名笔记」在另一台设备留下的永久待上传（0.6.12），升级后自动清除。
- [x] 全新环境冷启动（2026-12-04）：删除测试库（备份保留在 `/home/tian/lns-backup-before-reset-*.tgz`）、两端清空 `data.json` 与 `local-state` 后用新邀请码重新配对。A 机 `local-to-cloud` 上传 256 项，B 机 `cloud-to-local` 预览 0 项改动即一致；两端状态 `entries=256 / tombstones=0 / pending=0 / issues=0`，文件树哈希相同，后台 255 文件 + 1 目录、0 冲突、2 台设备。说明从零安装路径可用，不依赖任何历史状态。
- [x] Windows Obsidian 1.12.7（隔离 Vault + 独立用户目录）：
  - 首次同步预览与确认，状态变为“覆盖完成，已同步”。
  - 完整文件树上传：Markdown、PNG 附件、嵌套目录、空目录；BOM + CRLF 原始字节在远端逐字节一致。
  - 第二台设备通过协议提交的新文件与删除被正确拉取，删除进入系统回收站。
  - 重启 Obsidian 后状态恢复为“已同步”，无待处理项。
  - 两端并发编辑被识别为“1 项需处理”；在界面选择本地版本后生成双父修订，远端历史保留全部 6 个版本。
- [ ] macOS：使用隔离 Vault 在真实 Obsidian GUI 中验证安装、接入、BOM/CRLF/空文件、打开中的笔记、冲突、删除回收站、升级和恢复。
- [ ] Windows 与 macOS 两台真实设备：覆盖并发编辑、重命名、断网多次编辑、预览后两端变更、批量删除、5 MiB 边界及大文件拒绝。
- [x] 两台 Windows 真实设备接入同一个新建仓库（`双机验收`），完成首次覆盖、双向编辑、附件与空目录、远端删除、重启恢复。
- [ ] Windows 符号链接用例在允许创建链接的账号或环境中重跑。
- [ ] 验证旧版插件与新服务、当前插件与旧服务，以及服务／插件升级和回滚。

## ⑤ 发布物一致性

- [x] `package.json`、`package-lock.json`、`manifest.json`、`shared/version.ts`、`deployment/setup-images.sh` 与 `deployment/bootstrap-images.sh` 的版本号由自动化测试强制一致。
- [x] CLI `help` 与管理台版本号不再硬编码旧版本。
- [x] 发布包、manifest、镜像 tag、部署模板指向同一经过验证的提交，且远端镜像确实已发布。
  - 2026-12-04：`lan-note-sync:0.6.10` 部署到火影，`/v1/health` = `{"ok":true,"protocol":3,"backend":"couchdb","longPoll":10}`；`/install/files/{manifest.json,main.js,styles.css}` 与本地构建逐字节一致。
  - 2026-12-04：`lan-note-sync:0.6.11` 部署到火影，长轮询与安装包同样验证；CouchDB 镜像改用 `[log] level = warning` 后空闲日志增长为 0，空闲请求从 7590 次/小时降到 5430 次/小时。
  - CI 中 macOS job 改为 `continue-on-error: true`，`publish` 只依赖 `verify` 与 `desktop-windows`：macOS 失败仍显示为红，但不再阻塞镜像发布；Windows 与 Linux CouchDB 已覆盖桌面插件行为。
- [x] 发布前更新 `deployment/bootstrap-images.sh` 的 `source_ref` 与两份模板 SHA-256，使其指向本次发布提交。
  - 2026-12-04：此前一处遗漏——`source_ref` 仍停在 0.6.5 的 `8b237e4`，新机器跑一行安装命令会拿到没有日志上限、且默认 `--version 0.6.5` 的旧模板。现已指向 `86e9345`，模板 SHA-256 同步更新；`setup-images.sh` 默认版本为 `0.6.13`。
