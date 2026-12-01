# LAN Note Sync 发布前验收清单

本清单针对 0.6.4，记录 2026-12-01 的实测结果。路线仅限 LAN；飞书方案已废弃。勾选项代表对应环境已实际执行并通过，未勾选项不得用同一批自动化结果推断。

## ① 本机自动化

- [x] Windows、Node.js 24.15.0：`npm run build` 通过；`npm test` **166 项，150 通过、0 失败、16 跳过**。
- [x] 跳过项已逐条说明：15 项真实 CouchDB 集成用例在未配置测试数据库时跳过，1 项 Windows 符号链接用例因 `EPERM` 跳过，未计作通过。
- [x] 覆盖并发冲突、覆盖预览、批量删除确认、空文件、超 5 MiB 拒绝、离线队列与故障注入恢复、目录树双向覆盖、同名重建、安装器切换、更新校验、代理限流。
- [ ] 最终发布提交重新执行 `npm ci`、`npm test`、`npm run build`，并把 OS、Node、提交号与完整计数写入本节。

## ② 真实 CouchDB

- [x] 2026-12-01 在 `huoying-ubuntu` 的隔离 CouchDB 3.5.3（独立容器、临时卷、随机密码）上运行 `npm run test:couch`：**166 项，160 通过、0 失败、6 跳过**；6 项为 Windows 专属。
- [x] 8 项 `real CouchDB:` 同步用例实际执行并通过：配对重试与撤销、BOM/CRLF/空附件往返、并发冲突与重启恢复、压缩后历史保留与导出校验、整库恢复、网关所有权互斥、分页与去重、重复邀请。
- [x] 7 项 CouchDB 目录树与仓库管理用例实际执行并通过：目录与子节点共存、管理台永久删除、归档仓库删除、中断删除恢复、多仓库摘要与活动分页、排除规则持久化、移除仓库后设备拒绝。
- [x] 测试容器、临时卷与凭据文件均已清理，未使用生产数据库。
- [ ] 在真实 CouchDB 网关上补测故障注入、容量采样与代理限流的端到端行为（当前这部分以 SQLite／模拟覆盖为主）。
- [ ] 在隔离环境验证旧版服务及数据升级到 0.6.4，并验证旧插件对新服务、新插件对旧服务的兼容性。
- [ ] 在隔离备份上演练同时恢复 CouchDB 数据、网关所有权状态和配置，记录恢复点之后的变更如何保全。

## ③ 部署

- [x] 2026-12-01 在 `huoying-ubuntu` 把原测试部署的网关从 0.6.2 升级到 0.6.4：`docker compose up -d --no-deps --wait sync` 后 `healthy`。
- [x] 升级前后数据完全一致：594 个文档（`control` 1、`device` 9、`object` 273、`pair` 18、`revision` 288、`vault` 5），设备列表不变。
- [x] `/v1/health` 返回 `{ok:true, protocol:3, backend:"couchdb"}`；`/admin/` 返回 200；`/install/manifest`、`/install/files/{manifest.json,main.js,styles.css}`、`/install/plugin.zip`、`/install.ps1`、`/install.sh` 全部可下载且为 0.6.4。
- [ ] Rocky Linux / 1Panel：在指定隔离部署中检查 Compose 项目、持久卷或数据盘、SELinux enforcing、权限、默认 bridge、升级和健康状态。
- [ ] 跨机 HTTPS：验证真实证书与域名、根路径转发、Authorization、管理后台 Cookie、请求大小和客户端实际同步。
- [ ] 长期运行：记录多月或有代表性的写入、历史和备份增长、剩余磁盘、内存及重建时间。
- [ ] 强制终止：在隔离进程中于正文上传、修订提交、收到回执和本地应用等关键阶段终止并重启，核对队列、基线、正文与历史。

## ④ 真实桌面端

- [x] Windows Obsidian 1.12.7（隔离 Vault + 独立用户目录）：
  - 首次同步预览与确认，状态变为“覆盖完成，已同步”。
  - 完整文件树上传：Markdown、PNG 附件、嵌套目录、空目录；BOM + CRLF 原始字节在远端逐字节一致。
  - 第二台设备通过协议提交的新文件与删除被正确拉取，删除进入系统回收站。
  - 重启 Obsidian 后状态恢复为“已同步”，无待处理项。
  - 两端并发编辑被识别为“1 项需处理”；在界面选择本地版本后生成双父修订，远端历史保留全部 6 个版本。
- [ ] macOS：使用隔离 Vault 在真实 Obsidian GUI 中验证安装、接入、BOM/CRLF/空文件、打开中的笔记、冲突、删除回收站、升级和恢复。
- [ ] Windows 与 macOS 两台真实设备：覆盖并发编辑、重命名、断网多次编辑、预览后两端变更、批量删除、5 MiB 边界及大文件拒绝。
- [ ] Windows 符号链接用例在允许创建链接的账号或环境中重跑。
- [ ] 验证旧版插件与新服务、当前插件与旧服务，以及服务／插件升级和回滚。

## ⑤ 发布物一致性

- [x] `package.json`、`package-lock.json`、`manifest.json`、`shared/version.ts`、`deployment/setup-images.sh` 与 `deployment/bootstrap-images.sh` 的版本号由自动化测试强制一致。
- [x] CLI `help` 与管理台版本号不再硬编码旧版本。
- [ ] 发布包、manifest、镜像 tag、部署模板指向同一经过验证的提交，且远端镜像确实已发布。
- [ ] 发布前更新 `deployment/bootstrap-images.sh` 的 `source_ref` 与两份模板 SHA-256，使其指向本次发布提交。
