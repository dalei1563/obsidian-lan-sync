# 与 Self-hosted LiveSync 的架构对照及改造方案

日期：2026-12-02
对照版本：`vrtmrz/obsidian-livesync` 1.0.53（commit `cb2acdd`）
结论：**不 fork、不嵌入 LiveSync；保留现有协议和后台，把它的“实时”机制补进来。**

## 1. 结论先说

LiveSync 能做到“真正的 LiveSync”，核心不是它有一个更快的同步引擎，而是它把同步做成了**数据库复制**：

1. Vault 文件变化 → 写入本地 PouchDB；
2. PouchDB 与远端 CouchDB 持续复制；
3. 另一端**挂在 CouchDB `_changes` feed 上**，有新变更时服务端立即返回；
4. 客户端把变更写回 Vault。

它自己的 CLI 文档写得很直白：

> In **LiveSync mode** the `_changes` feed delivers remote changes as they arrive, with sub-second latency. In **polling mode** (`--interval N`) the CLI polls CouchDB every N seconds.
> —— `src/apps/cli/README.md`

所以“实时”= **长轮询/持续 changes feed**，不是 WebSocket，也不是 P2P。我们的服务端本来就架在 CouchDB 上（默认后端），只差一个带 `wait` 的 changes 接口和客户端的常驻监听。

## 2. LiveSync 的实际设计（有出处的部分）

| 能力 | LiveSync 做法 | 出处 |
|---|---|---|
| 变更捕获 | Obsidian 事件 → 本地 PouchDB | `docs/tech_info.md` |
| 上传 | PouchDB → CouchDB 复制 | `docs/tech_info.md` |
| 下发 | 监听 CouchDB `_changes`，默认亚秒级；可退化为 `--interval` 轮询 | `src/apps/cli/README.md` |
| 文件模型 | 每个文件一条 Metadata，`children` 指向内容分块 | `docs/datastructure.md` |
| 去重 | 内容寻址 Chunk，相同内容只存一份 | `docs/datastructure.md` |
| 删除 | 逻辑删除 `deleted: true`，另有 CouchDB `_deleted` 墓碑 | `docs/datastructure.md` |
| 冲突 | CouchDB 修订树 + `_conflicts`，应用层显式解决 | `docs/specs_conflict_resolution.md` |
| 加密 | 客户端 AES-GCM，服务端只见密文；可混淆路径 | `docs/datastructure.md` |
| 后端 | CouchDB、S3 兼容对象存储、P2P（WebRTC） | `docs/design_docs/replicator_architecture.md` |
| 引导 | Setup URI（加密的连接串）+ 独立口令；移动端必须 HTTPS | `docs/quick_setup.md` |
| 管理 | 只有远端锁/解锁/标记已解决，没有多租户后台 | `replicator_architecture.md` 能力表 |

几个容易误解的点：

- **P2P 不是默认路径**，CouchDB 才是；P2P 是附加传输。
- **S3 后端不支持 Continuous**，只能一次性同步；实时能力仍来自 CouchDB changes feed。
- **它没有我们这种后台**：仓库、设备、邀请、活动、备份、恢复、删除都要自己另做。
- **它的引导比我们复杂**：Setup URI 和口令要分两个渠道发，移动端还要 HTTPS。这正是你同事配不上的原因。

## 3. 我们已有什么、缺什么

| 能力 | 我们 | 说明 |
|---|---|---|
| 不可变正文对象 | ✅ | `objects/<vault>/<hash>`，SHA-256 校验 |
| 修订 DAG / heads / 冲突分支 | ✅ | `parents`、`heads`、`conflicts` 已有 |
| 游标 + 代次 + 服务端身份 | ✅ | `cursor`、`epoch`、`serverId` |
| 幂等提交 | ✅ | 操作 ID、重复提交返回同一结果 |
| 拉取变更 | ✅ 仅立即返回 | `/changes` 没有 `wait` |
| 服务端推送 | ❌ | 客户端 5 秒轮询 |
| 增量扫描 | ❌ | 每次同步全量读 Vault |
| 批量提交 | ❌ | 每个文件一次 HTTP |
| 端到端加密 | ❌ | 服务端可见明文 |
| 大文件分块 | ❌ | 整文件对象，单文件 5 MiB 上限 |
| 移动端 | ❌ | 未验证；HTTP 在移动端也不可行 |
| 冲突合并 UI | 部分 | 只能选一边，没有 diff/merge |
| 后台管理 | ✅ | 仓库/设备/邀请/活动/备份/恢复/删除 |
| 一条连接码引导 | ✅ | 比 Setup URI + 口令简单 |

**关键判断：我们缺的不是数据模型，而是“叫醒”和“少读”。** 数据模型已经和 LiveSync 同构（内容寻址 + 修订树 + 游标），没有必要为了实时重写。

## 4. 三条路线

### 路线 A：直接 fork / 嵌入 LiveSync，在它上面加后台

能得到：成熟同步、E2EE、S3、P2P、冲突合并。
代价：

- 代码量约 **18.6 万行** TS/Svelte（含测试），我们自己的仓库约 **6.5 千行**，差 28 倍；
- 上游 1.0.x 还在快速重构（provider 生命周期、数据库兼容、onboarding 都在变），每次合并都要重新验收；
- 引导会退回 Setup URI + 口令 + HTTPS，正是当初放弃它的原因；
- 后台只能围着 CouchDB 做，我们的仓库/设备/审计模型要重新映射；
- MIT 允许 fork，但“能 fork”不等于“维护得起”。

如果目标是“不再维护同步引擎”，更务实的做法不是 fork，而是**只做 LiveSync 的托管后台**：后台建库、发 Setup URI、看状态。但这样就等于放弃我们自己的插件和一条连接码，产品形态会变成另一件事。

### 路线 B：保留自研协议，吸收 LiveSync 的机制（推荐）

分三步，先拿体感，再谈规模：

1. **长轮询 push**：服务端 changes 支持 `wait`，客户端常驻监听；断线退避，保留 5 秒轮询兜底。
2. **增量扫描 + 防抖调小**：只读 mtime/size 变化的文件；防抖 2s → 0.8s；可选批量提交。
3. **按需补课**：SSE/WebSocket、E2EE、大文件分块、移动端 HTTPS、对象 GC、冲突合并 UI。

这条路线不改变现有协议、状态文件、后台和连接码，风险最低，收益最直接。

### 路线 C：双轨

我们的插件继续用；后台额外生成 LiveSync 的 Setup URI，让高级用户用 LiveSync 接同一个 CouchDB。
好处是两条路都通；坏处是两套客户端、两套冲突语义、测试矩阵翻倍。现在不建议做。

**建议：路线 B，先做第 1 步。**

## 5. 第 1 步：长轮询 push 的具体设计

> 状态：**已实现**（2026-12-02）。服务端 `changes` 接受 `wait` 秒数，CouchDB 走原生
> `feed=longpoll`，SQLite 走进程内唤醒；客户端常驻一条监听，旧服务端自动回退 5 秒轮询。
> 本地防抖从 2 秒降到 0.6 秒。实测数据见第 5.3 节。

### 5.1 服务端

新增/扩展：

```http
GET /v1/vaults/{vaultId}/changes?after={cursor}&epoch={epoch}&wait=10
```

- **CouchDB 后端**：内部改发
  `_changes?feed=longpoll&since={after}&limit=1&timeout={wait}`。
  没有变更时 CouchDB 挂起，有变更立即返回；这正是 LiveSync 的做法。
- **SQLite 后端**：`commit` 后唤醒该仓库的等待者（进程内事件），超时则返回。
  单实例部署足够；多实例需要换成数据库轮询或外部 pub/sub。
- **响应结构不变**：`{ changes, cursor, more, epoch, excludedPaths }`。超时返回空
  `changes` 与原游标，客户端立刻重连。
- **等待上限 10 秒**：在服务端 30 秒请求超时和常见反向代理 60 秒读超时之下。
  客户端 transport 有 20 秒上限，10 秒留足余量。
- **`/v1/health` 增加 `longPoll` 字段**（秒）。客户端据此判断，旧网关没有该字段
  时继续用 5 秒轮询，不会误判。
- **限流**：长轮询每次最多 10 秒，即最多 6 次/分钟，远低于 1200 次/分钟。
- **停服**：等待中的请求在 3 秒宽限后被 `closeAllConnections` 断开，客户端按
  普通断线重试。
- **鉴权/隔离**：沿用现有 Bearer token 与 vaultId 校验，不新增信任边界。

### 5.2 客户端

- `Remote.changes(cursor, epoch, waitSeconds)` 带 `wait` 请求；`Remote.longPoll` 从
  `/v1/health` 读取服务端能力，0 表示不支持。
- `main.ts` 的 `watch()` 常驻一条长轮询：
  - 有变更 → 触发一次 `sync(false, true)`（先 pull，确认有变化才全量处理）；
  - 超时 → 立即重新挂起；
  - 网络错误 → 指数退避 1–30 秒；
  - `resync_required` / `vault_missing` / `restore_busy` → 交给普通同步修复；
  - 服务端不支持 `wait` → 保留原来的 5 秒轮询，功能不退化。
- 监听任务独立于 `Engine` 的串行队列；同步正在进行时最多等 200ms 再看，避免空转。
- 本地防抖从 2 秒降到 **0.6 秒**。
- 每次同步前的协议检查缓存 5 分钟；连接失败或服务端升级时自动重新校验。
- 卸载插件时唤醒并停止监听；长轮询最长 10 秒后自行退出。

### 5.3 实测效果（火影 + 本机，走 Tailscale）

0.6.5 基线：

| 方向 | 实测 |
|---|---|
| 本机写入 → 服务器可见 | 1230 ms |
| 服务器提交 → 本机落盘 | 1240 ms |
| 最坏端到端 | ≈7 s（2 s 防抖 + 5 s 轮询） |

0.6.6（各 3–4 轮，取中位数）：

| 方向 | 实测 |
|---|---|
| 本机写入 → 服务器可见 | **955 ms**（3 轮：1003 / 955 / 920） |
| 服务器提交 → 本机落盘 | **544 ms**（3 轮：670 / 544 / 517） |
| 提交唤醒挂起请求 | **187 ms**（服务端直接测得） |
| 空闲长轮询到点返回 | 10.2 s（与 `longPoll` 声明一致） |

本机写入剩下的 955 ms 里，600 ms 是刻意保留的防抖，其余约 350 ms 是「健康检查 + 拉取 + 上传 + 提交 + 再拉取」5 次 Tailscale 往返。两台设备之间的端到端约为 **1.5 s**，且不再有「等到下一个 5 秒节拍」的随机延迟。0.6.9 复测中位数为 930 ms / 513 ms。

0.6.10 又把这条链路上不属于网络的等待去掉了（打开中的笔记原地热更新、空闲同步不重扫本地、去掉多余往返、扫描改直接读盘、防抖 600 → 300 ms）：

| 方向 | 实测（5 轮中位数） |
|---|---|
| 提交 → 本机编辑器文字变化（A 机） | **210 ms**（186 / 202 / 210 / 213 / 217） |
| 提交 → 本机编辑器文字变化（B 机） | **250 ms**（238 / 250 / 251 / 259 / 311） |
| A 机写盘 → B 机编辑器变化（单时钟端到端） | **805 ms**（775 / 795 / 806 / 869 / 1346，含预热轮） |
| 单机 `scan()`（约 260 个文件） | 304 ms → **41 ms** |

剩余 300 ms 是本地防抖，其余主要是 Tailscale 上的对象上传与提交。这个量级已经和 LiveSync 宣称的「亚秒级」同一档，区别在于我们仍然保留了明文 HTTP、后台管理和自研协议。

### 5.4 风险与对策

| 风险 | 对策 |
|---|---|
| NAS/反代缓冲或超时 | 等待 ≤10s；文档写明代理读超时须大于 10s |
| CouchDB 长连接占满 | 每设备一条；到点自动释放 |
| 休眠/断网 | 1–30 秒指数退避重连 |
| 旧服务端不支持 `wait` | `/v1/health` 无 `longPoll` 时回退 5 秒轮询 |
| 多网关实例 | CouchDB 用原生 longpoll，天然跨实例；SQLite 仅支持单实例 |

## 6. 第 2、3 步（不现在做，但先定方向）

### 第 2 步：增量扫描与批量提交

- 本地状态增加 `path → { mtime, size, hash }` 缓存；扫描只 `stat`，变化才读文件。
- 首次运行、时钟异常、外部批量改动时回退全量扫描；定期（如 10 分钟）做一次全量校验。
- 注意 Obsidian 的原子保存/重命名、FAT/exFAT 的 mtime 精度、云盘同步目录。
- 批量提交：`POST /commits/batch`，一次事务写多文件，返回逐文件结果；初装 251 篇可从 251 次请求降到个位数。

### 第 3 步：按需选择

- **SSE/WebSocket**：长轮询已能到 1 秒级；只有追求 200ms 内或大量设备时才值得。
- **E2EE**：如果公司要求“服务器不能看正文”，再做；会牵动分块、搜索、后台预览、备份，工作量远大于 push。
- **大文件分块**：按 1–4 MiB 内容寻址分块，复用现有对象存储；解决 5 MiB 上限和附件。
- **移动端**：必须 HTTPS；先验证证书与后台，再谈后台保活。
- **对象 GC**：按保留期标记清除，必须和备份/恢复演练一起做。
- **冲突 UI**：借鉴 LiveSync 的“保留当前/保留远端/合并”交互，不复制它的代码。

## 7. 和后台管理的关系

后台仍然是我们的核心差异：

- LiveSync 没有多租户后台；它的 central administration 只有锁、解锁、标记已解决。
- 我们的后台可以补上 LiveSync 没有的运维视角：设备最后在线、同步滞后、待处理队列、冲突数、仓库容量、审计、备份、恢复、永久删除。
- 如果以后要兼容 LiveSync 客户端，后台可以生成 Setup URI；但这是独立产品决策，不应影响第 1 步。

## 8. 工时与验收

| 阶段 | 内容 | 估算 | 状态 |
|---|---|---:|---|
| 第 1 步 | 服务端 longpoll（CouchDB + SQLite）、客户端监听、回退、限流、测试 | 2–3 天 | 0.6.6 已实现 |
| 第 1.5 步 | 打开中的笔记原地热更新、空闲同步跳过本地扫描、去掉多余往返、扫描直接读盘、防抖 600 → 300 ms | 2–3 天 | 0.6.10 已实现 |
| 第 2 步 | 增量扫描（`mtime`+`size` 缓存，变化才读）、批量提交 | 2–4 天 | 未开始（防抖与热更新已在 0.6.10 处理） |
| 第 3 步 | SSE、E2EE、分块、移动端、GC、冲突 UI | 每项 1–2 周 | 按需 |

验收口径（沿用现有测速脚本）：

1. A 机写入 → B 机编辑器显示（单一计时时钟）：≤1.5 秒（P95）；0.6.10 实测中位数约 0.8 秒。
2. 服务器提交 → 本机编辑器显示：≤1.5 秒（P95）；0.6.10 实测中位数 0.21–0.25 秒。
3. 断网 30 秒再恢复：自动重连并补齐，不丢修订；
4. 旧服务端（无 `wait`）：自动回退，功能不退化；
5. 两台设备 24 小时挂机：无连接泄漏、无重复提交、无游标回退；
6. 全套测试通过，含新增 longpoll／回退／断线用例。

## 9. 决策点

- **已选**：路线 B 第 1 步，0.6.6 实现，先把 7 秒降到 1–2 秒；验收后再决定第 2 步。
- **明确不做**：端到端加密、HTTPS、P2P、S3、移动端。最终场景是局域网 HTTP，加密只会增加配置负担而不解决体验问题。
- **第 2 步的触发条件**：笔记库超过约 2000 个文件，或本机改一个字就明显卡顿时再做。

## 10. 证据索引

- LiveSync 架构：`docs/tech_info.md`
- 数据结构：`docs/datastructure.md`
- CLI 的 `_changes`/轮询说明：`src/apps/cli/README.md`
- Provider 能力矩阵：`docs/design_docs/replicator_architecture.md`
- 引导流程与移动端 HTTPS：`docs/quick_setup.md`
- 冲突规范：`docs/specs_conflict_resolution.md`
- 我们的现状：`docs/LAN_SYNC_DESIGN.md`、`server/http.ts`、`server/couch-store.ts`、`src/sync/engine.ts`、`src/main.ts`
