# 训练计划小程序 — 数据库表关系文档

> 云开发环境 `cloud1-d9g45hyic21209d8`，AppID `wxd965dd25294fbdab`
> 免费版云开发：**不能改安全规则**，所有跨用户数据操作必须走云函数。数据库默认规则：「仅创建者可读写」（`_openid` 由云函数自动注入）。

---

## 一、表总览

| # | 集合名 | 用途 | 写入方 | 读取方 | 用户隔离 |
|---|--------|------|--------|--------|----------|
| 1 | `user` | 用户资料（昵称、头像、登录时间） | `login` 云函数 | 前端、`login` 云函数 | `_openid` 精确匹配 |
| 2 | `action` | 动作库（用户自定义的训练动作） | `action` 云函数、`record` 云函数 | `action` 云函数 | `_openid` 精确匹配 |
| 3 | `dailyRecord` | 整日训练记录（日期级） | `record` 云函数 | `record` 云函数 | `_openid + date` |
| 4 | `dayAction` | 记录中的单个动作（快照+关联） | `record` 云函数 | `record` 云函数 | `_openid + dailyRecordId` |
| 5 | `setRecord` | 每个动作下的训练组（重量×次数） | `record` 云函数 | `record` 云函数 | `_openid + dayActionId` |
| 6 | `feedback` | 用户反馈（bug/建议/体验） | `feedback` 云函数 | 前端、管理台 | 自己用 `submitter`，管理员全量 |
| 7 | `admins` | 管理员 openid 白名单 | `feedback` 云函数 | `feedback` 云函数 | 无（全局表） |
| 8 | `planTemplate` | 训练计划模板（云同步） | `planTemplate` 云函数 | `planTemplate` 云函数 | `_openid` 精确匹配 |
| 9 | `partTree` | 自定义部位分类树（云同步） | `partTree` 云函数 | `partTree` 云函数 | `_openid` 精确匹配 |

---

## 二、表详细字段

### 1. `user` — 用户资料表

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `_id` | string | 自动 | 文档 ID |
| `_openid` | string | ✅ | 微信 openid，云函数自动注入 |
| `createdAt` | number | ✅ | 首次注册时间戳（ms） |
| `lastSyncAt` | number | ✅ | 上次登录时间戳（每次 login 更新） |
| `nickname` | string | ❌ | 微信昵称（首次登录通过 `input type="nickname"` 采集，经 `msgSecCheck` 审核） |
| `avatar` | string | ❌ | 头像云存储 fileID（首次登录通过 `chooseAvatar` 采集，压缩后经 `imgSecCheck` 审核） |
| `profilePromptedAt` | number | ❌ | 跳过完善资料的时间戳（设置后不再提示） |

**写入逻辑**：
- `login` 云函数：按 `_openid` 查 count，不存在则 add，存在则 update `lastSyncAt`
- `login` 云函数 `updateProfile` 分支：昵称经 `msgSecCheck`、头像经 `imgSecCheck` 自动审核通过后，更新 `nickname` / `avatar` / `profilePromptedAt`

---

### 2. `action` — 动作库表

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `_id` | string | 可选（客户端生成） | 动作 ID |
| `_openid` | string | ✅ | 微信 openid |
| `name` | string | ✅ | 动作名称（如「杠铃深蹲」） |
| `bodyParts` | string[] | ✅ | 训练部位标签（如 `['股四头肌', '臀大肌']`） |
| `recordType` | string | ✅ | 记录类型：`weight_reps`（重量×次数）或 `reps_only`（仅次数） |
| `imageFileIds` | string[] | ❌ | 动作图片，最多 3 张，云存储 fileID |
| `gym` | string | ❌ | 器械/场所（如「自由深蹲架」） |
| `handleType` | string | ❌ | 把手/握持方式（如「闭握」「宽握」） |
| `defaultSeat` | string | ❌ | 默认档位（老字段保留） |
| `otherSettings` | string | ❌ | 其他设置描述 |
| `remark` | string | ❌ | 备注 |
| `archived` | boolean | ✅ | 是否归档（默认 false）|
| `lastUsedAt` | number | ✅ | 最近一次被训练引用的时间戳（ms）|
| `createdAt` | number | ✅ | 创建时间戳 |
| `updatedAt` | number | ✅ | 更新时间戳 |

**关键查询**：`action` 云函数 `type=list` 默认过滤 `archived = _.neq(true)`（不等于 true 就显示，解决老数据无 `archived` 字段被误过滤的问题）。

**最近使用时间更新**：`record` 云函数 `save` 保存整日记录时，会把当日引用的所有动作 `lastUsedAt` 更新为当前时间（L104-110）。

**客户端生成 ID**：前端新建动作时用 `uuid()` 生成 `id` 字段传上来，云函数检查冲突后幂等写入。

---

### 3. `dailyRecord` — 整日训练记录表

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `_id` | string | 自动 | 记录 ID |
| `_openid` | string | ✅ | 微信 openid |
| `date` | string | ✅ | 日期，格式 `YYYY-MM-DD`（如 `2026-12-02`）|
| `title` | string | ❌ | 训练标题（如「推日」「拉日」）|
| `remark` | string | ❌ | 训练备注 |
| `createdAt` | number | ✅ | 创建时间戳 |
| `updatedAt` | number | ✅ | 更新时间戳（每次 save 重写）|

**幂等 Upsert**：`record` 云函数 `save` 按 `(_openid, date)` 查询——已存在则只更新 `title/remark/updatedAt`，不存在则 add。

---

### 4. `dayAction` — 记录中的单个动作

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `_id` | string | ✅（客户端生成） | 动作实例 ID |
| `_openid` | string | ✅ | 微信 openid |
| `dailyRecordId` | string | ✅ | 父级 `dailyRecord._id`，关联到哪一天 |
| `actionId` | string | ❌ | 动作库引用 ID（可为空，动作库删除时解关联） |
| `snapshot` | object | ✅ | 动作快照（训练当日的名称和参数，即使动作库修改也保留历史）|
| `snapshot.name` | string | ✅ | 快照：动作名称 |
| `snapshot.imageFileIds` | string[] | ❌ | 快照：动作图片 |
| `snapshot.gym` | string | ❌ | 快照：器械 |
| `snapshot.handleType` | string | ❌ | 快照：把手 |
| `snapshot.seat` | string | ❌ | 快照：档位 |
| `snapshot.recordType` | string | ❌ | 快照：记录类型 |
| `seat` | string | ❌ | 训练当日实际档位（可覆盖快照） |
| `handleType` | string | ❌ | 训练当日实际把手 |
| `sort` | number | ✅ | 在当日记录中的顺序（0, 1, 2…） |
| `createdAt` | number | ✅ | 创建时间戳 |

**快照设计**：训练记录保存时，动作的完整信息（名称、器械、图片等）会**复制一份**存入 `snapshot` 字段。这样即使用户后来修改或删除了动作库的动作，历史训练记录里的显示也不会被破坏。

**重建策略**：`record` 云函数 `save` 是**先删后建**——删除当日旧的所有 `dayAction` 和 `setRecord`，再按 payload 重建。保证幂等（重复 save 不会产生重复数据）。

---

### 5. `setRecord` — 训练组记录

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `_id` | string | ✅（客户端生成） | 组 ID |
| `_openid` | string | ✅ | 微信 openid |
| `dayActionId` | string | ✅ | 父级 `dayAction._id` |
| `setIndex` | number | ✅ | 第几组，从 **1** 开始 |
| `weight` | number | ❌ | 重量（kg），可为 null（仅次数记录）|
| `reps` | number | ❌ | 次数，可为 null（仅重量记录场景不适用）|
| `done` | boolean | ✅ | 是否完成 |
| `remark` | string | ❌ | 组备注（如「力竭」「热身」）|
| `createdAt` | number | ✅ | 创建时间戳 |

---

### 6. `feedback` — 用户反馈表

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `_id` | string | 自动 | 反馈 ID |
| `_openid` | string | ✅ | 微信 openid（未登录无法提交反馈，必定存在）|
| `submitter` | string | ✅ | 提交者标识（= openid 或 override） |
| `type` | string | ✅ | 类型：`bug` / `feature` / `experience` / `other` |
| `content` | string | ✅ | 反馈内容（最多 1000 字）|
| `contact` | string | ❌ | 联系方式 |
| `status` | string | ✅ | 状态：`pending`（待处理）/ `resolved`（已处理）|
| `createdAt` | number | ✅ | 提交时间戳 |
| `resolvedAt` | number | ❌ | 标记已处理的时间戳 |
| `adminReply` | string | ❌ | 管理员回复内容（最多 500 字）|
| `repliedAt` | number | ❌ | 管理员回复时间戳 |

---

### 7. `admins` — 管理员白名单

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `_id` | string | 自动 | 文档 ID |
| `openid` | string | ✅ | 管理员 openid |
| `remark` | string | ❌ | 备注（如"创始人"）|
| `addedBy` | string | ✅ | 添加者标识 |
| `addedAt` | number | ✅ | 添加时间戳 |

**管理员鉴权三级**：
1. `ADMIN_KEY`（云函数环境变量）匹配 → 直接通过
2. `admins` 集合查询 → openid 在白名单 → 通过
3. 集合为空/不存在 → **默认所有人都是管理员**（首次部署场景）

---

### 8. `planTemplate` — 训练计划模板表（云同步）

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `_id` | string | 客户端生成 | 模板 ID（本地 uuid，保证离线创建幂等） |
| `_openid` | string | ✅ | 归属用户（云函数显式写入） |
| `name` | string | ❌ | 模板名称（空名兜底为「未命名模板」） |
| `dayActions` | array | ✅ | 模板动作列表 `[{ actionId, snapshot, seat, handleType, sets: [{ weight, reps }] }]` |
| `createdAt` | number | ❌ | 创建时间戳 |
| `lastUsedAt` | number | ❌ | 最近使用时间戳 |
| `updatedAt` | number | ✅ | 云端最后更新时间戳 |

> `synced` 仅是客户端本地标记（是否已上云），不写入云端。

---

### 9. `partTree` — 自定义部位分类树（云同步）

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `_id` | string | 自动 | 文档 ID |
| `_openid` | string | ✅ | 归属用户（云函数显式写入） |
| `tree` | array | ✅ | 分类树 `[{ label, children: [{ label }] }]` |
| `updatedAt` | number | ✅ | 最后更新时间戳 |

> 每个用户最多一条文档；`tree` 为空时云端直接删除该文档（客户端回退到默认分类树）。

---

## 三、表间关系图

```
user (1) ──── (N) action          按 _openid 关联（用户拥有的动作）
 │
 │ (无直接外键，通过 _openid 隐式关联)
 ▼
dailyRecord (1) ──── (N) dayAction ──── (N) setRecord
  按 date 唯一         按 dailyRecordId       按 dayActionId
  (同一用户一日一条)   (先删后建)              (顺序按 setIndex)

dayAction.actionId ──────── action._id        可选外键（动作库引用，可空）
dayAction.snapshot ──────── 冗余自 action     快照，保证历史不可变

feedback._openid / .submitter ── user._openid  用户自己的反馈
admins.openid ────────────────── user._openid  管理员白名单
```

**关系特征**：
- 所有表通过 `_openid` 做用户隔离（免费版安全规则要求）
- 没有用外键（CloudBase NoSQL），靠 `_id` + openid 条件查询
- `dayAction → action` 是**弱关联**（`actionId` 可为空，动作库删除时置空而非级联删除）
- `snapshot` 是重要设计——训练记录里存动作快照，保证历史训练不受动作库修改影响

---

## 四、本地 Storage 结构

### 按 openid 隔离的桶（`u_<openid>_` 前缀）

| Key | 值类型 | 说明 |
|-----|--------|------|
| `u_<openid>_library` | Action[] | 动作库本地缓存（从云端拉取 + 离线编辑合并） |
| `u_<openid>_month_marks` | `{ 'YYYY-MM': { 'YYYY-MM-DD': { title, volume, status } } }` | 月历标记缓存 |
| `u_<openid>_record_<YYYY-MM-DD>` | Record | 每日训练记录（整日 JSON） |
| `u_<openid>_templates` | Template[] | 训练计划模板本地缓存（云端 `planTemplate` 集合同步，含 synced 标记） |
| `u_<openid>_pending_dates` | string[] | 待推送到云端的记录日期列表 |
| `u_<openid>_pending_deletes` | `{ dailyRecordId, date }[]` | 待推送的整日删除队列 |
| `u_<openid>_pending_actions` | `{ type: 'create'|'update'|'delete', id, action? }[]` | 待推送的动作操作队列 |
| `u_<openid>_pending_templates` | `{ type: 'save'|'delete', id, template? }[]` | 待推送的模板操作队列 |
| `u_<openid>_part_tree` | `{ tree, updatedAt, synced }` | 自定义部位分类树本地缓存（云端 `partTree` 集合同步） |
| `u_<openid>_pending_part_tree` | boolean | 部位分类树是否有未同步改动 |

### 设备级 Key（不随 openid 变化）

| Key | 值类型 | 说明 |
|-----|--------|------|
| `consent_agreed` | `{ version: 1, at: timestamp }` | 协议同意标记（设备级；未同意不调用任何云函数） |
| `last_openid` | string | 最后成功登录的 openid（仅用于回收历史版本遗留的本地数据） |
| `legacy_guest_migrated` | number | 历史访客桶（`u_TMP_TEMP_ACCOUNT_*`）一次性回收标记 |
| `part_tree_v1` | `{ tree: PartTree[] }` | **已废弃**：旧版设备级部位分类树，登录时一次性迁移到 `u_<openid>_part_tree` 并删除 |

---

## 五、同步机制

```
离线编辑 ──→ 写本地 storage + 进 pending 队列 ──→ 网络恢复/启动时 retryAll()
                                                      │
                                                      ├─→ pushDeleteDay (整日删除)
                                                      ├─→ api.action.create/update/remove (动作队列)
                                                      ├─→ api.planTemplate.save/remove (模板队列)
                                                      ├─→ api.partTree.save (部位分类树)
                                                      └─→ pushRecord (整日记录)
云端返回 ──→ refreshLibrary() 合并 pendingActions ──→ 更新本地缓存
         └─→ refreshTemplates() 双向合并（本地上传/云端下载/删除传播）──→ 更新本地模板
         └─→ refreshPartTree() 双向合并（本地优先/云端为准）──→ 更新本地分类树
```

**未登录拦截**（登录门禁）：
- 未同意协议：不调用任何云函数，停留在登录页（`login` 云函数也不会被调用）
- 登录失败：`callCloud` 直接拒绝业务请求（code 4001），停留在登录页重试
- 登录成功：才开启云函数调用并触发 `refreshLibrary()` / `retryAll()`

---

## 六、数据隔离与迁移

### 用户隔离机制
所有云端集合天然带 `_openid` 字段，CloudBase 默认安全规则是「仅创建者可读写」。前端永远不直接操作云端数据库，所有读写**必须走云函数**——云函数通过 `cloud.getWXContext().OPENID` 获取 openid 并自动注入查询条件。

### 登录与首次建档
```
启动 → 读取 consent_agreed
     ├─ 未同意 → 停留在登录页，不调用任何云函数
     └─ 已同意 → api.login() → 换取正式 openid
                → 写入/更新 user 表（lastSyncAt）
                → setPrefix(openid) + 加载本地缓存
                → refreshLibrary() + retryAll()
                → 首次：引导完善头像/昵称（自动审核）→ 进入主页；非首次：直接进入
```

### 历史数据一次性回收
```
正式登录成功 → migrateLegacyData(openid)
             ├─ 若 last_openid 为 local- 前缀 → 搬到新桶（不覆盖已有数据）
             └─ 若未标记 legacy_guest_migrated → 回收 u_TMP_TEMP_ACCOUNT_* 桶并打标
```
> 仅用于兼容旧版本，v1.2 起已移除访客模式，正常登录不会再产生临时桶数据。

### openid 变化场景
- 换设备 → 全新 openid，云端数据不互通
- 同设备 → openid 稳定（微信 openid 在同一个小程序内不会变）

---

## 七、已修复的问题

| 问题 | 位置 | 描述 | 修复 |
|------|------|------|------|
| **动作列表 archived 过滤** | `cloudfunctions/action/index.js` L58 | `archived = false` 精确匹配不命中字段不存在的老数据 | 改为 `archived = _.neq(true)` |
| **移除访客模式** | `miniprogram/store/store.js` | 未登录/未同意协议仍可读写本地数据，存在数据污染风险 | v1.2 起强制登录门禁，未登录拦截全部功能；历史临时桶数据一次性回收 |
| **登录页头像昵称缺失** | `miniprogram/pages/login/*` | 旧版本删除了头像昵称采集，云端资料始终为空 | 改为仅首次登录采集一次：`chooseAvatar` + `input type="nickname"`，提交后用微信内容安全 API（`msgSecCheck` / `imgSecCheck`）自动审核，通过才写库；可跳过，跳过后不再提示 |

### 待处理（非紧急）

| 问题 | 描述 | 影响 |
|------|------|------|
| **模板无云端同步** | 训练计划模板只存本地 storage，跨设备/跨版本丢失 | 用户换设备看不到之前存的模板 |

---

## 八、初始化与部署

### 首次部署
调用 `init` 云函数（一次即可）：
```bash
# 微信开发者工具 → 云开发 → 云函数 → init → 云端测试
```
它会尝试创建 9 个集合：`user`, `action`, `dailyRecord`, `dayAction`, `setRecord`, `feedback`, `admins`, `planTemplate`, `partTree`（已存在则跳过）。

### 安全规则
CloudBase 默认规则：**仅创建者可读写**。免费版无法修改，所有跨用户操作必须走云函数。

### 索引建议（可选，提升查询性能）
- `dailyRecord`: `(_openid, date)` 唯一索引
- `dayAction`: `(_openid, dailyRecordId)`
- `setRecord`: `(_openid, dayActionId, setIndex)`
- `action`: `(_openid, archived, lastUsedAt desc)`

---

## 九、云函数清单

| 云函数 | 接口 | 集合 |
|--------|------|------|
| `login` | `login`, `updateProfile` | `user` |
| `action` | `list`, `detail`, `create`, `update`, `copy`, `archive`, `delete` | `action` |
| `record` | `save`, `get`, `month`, `lastAction`, `delete` | `dailyRecord`, `dayAction`, `setRecord`, `action` |
| `feedback` | `submit`, `list`, `listAll`, `markResolved`, `reply`, `delete`, `stats`, `checkAdmin`, `listAdmins`, `addAdmin`, `removeAdmin` | `feedback`, `admins` |
| `planTemplate` | `list`, `save`, `delete` | `planTemplate` |
| `partTree` | `get`, `save` | `partTree` |
| `init` | 创建全部集合 | - |
