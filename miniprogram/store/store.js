// 全局状态 + 同步模块（同步策略：本地优先，整日记录按日期增量推送，服务端按 (_openid,date) 幂等 upsert）
// 离线时写本地并标记"待同步"，网络恢复/启动时自动重试
const api = require('../api/index');
const storage = require('../utils/storage');
const { uuid } = require('../utils/uuid');
const { todayStr } = require('../utils/date');
const capacity = require('../utils/capacity');
const imageUtil = require('../utils/image');
const { DEFAULT_PART_TREE } = require('../utils/constants');

const state = {
  openid: '',
  ready: false,
  loggedIn: false,     // 是否已完成登录，未登录不允许使用小程序
  needConsent: false,  // 是否还在等待用户同意协议
  loginFailed: false,  // 协议已同意但登录失败，等待重试
  user: null,          // 云端用户资料 { nickname, avatar, ... }
  today: '',
  library: [],        // 动作库缓存
  monthMarks: {},     // { '2026-10': { '2026-10-15': {title, volume, status} } }
  templates: [],      // 训练计划模板 [{ id, name, createdAt, lastUsedAt, dayActions, updatedAt, synced }]
  partTree: null,     // 自定义部位分类树；null = 使用默认
  pendingDates: [],   // 待同步的记录日期
  pendingDeletes: [], // 待同步的整日删除 { dailyRecordId, date }
  pendingActions: [], // 待同步的动作操作 { type, id, action? }
  pendingTemplates: [], // 待同步的模板操作 { type: 'save'|'delete', id, template? }
  pendingPartTree: false, // 部位分类树是否有未同步改动
  templateSyncAt: {},     // 本次会话内模板推送成功时间戳（防"刚上传但快照过期"误删）
  cacheUpgrading: false,  // 本次登录是否正在做旧版本缓存归一（需保留本地独有动作）
  pendingAddActionId: '', // 动作编辑页 → 训练记录页 回写
  syncing: false
};

let listeners = [];
let K = null; // 当前用户的存储 key 前缀

function notify() {
  listeners.slice().forEach((fn) => {
    try {
      fn();
    } catch (e) {
      /* ignore */
    }
  });
}

function subscribe(fn) {
  listeners.push(fn);
  return () => {
    listeners = listeners.filter((f) => f !== fn);
  };
}

// ---------- key 管理 ----------
// 本地缓存结构版本：老版本覆盖安装后用于一次性归一历史缓存，避免旧结构造成显示/同步错乱
const CACHE_SCHEMA_VERSION = 2;

function setPrefix(openid) {
  K = {
    library: 'u_' + openid + '_library',
    monthMarks: 'u_' + openid + '_month_marks',
    record: 'u_' + openid + '_record_',
    templates: 'u_' + openid + '_templates',
    pendingDates: 'u_' + openid + '_pending_dates',
    pendingDeletes: 'u_' + openid + '_pending_deletes',
    pendingActions: 'u_' + openid + '_pending_actions',
    pendingTemplates: 'u_' + openid + '_pending_templates',
    partTree: 'u_' + openid + '_part_tree',
    pendingPartTree: 'u_' + openid + '_pending_part_tree',
    cacheVersion: 'u_' + openid + '_cache_version'
  };
}

function keyExists(key) {
  return storage.allKeys().indexOf(key) >= 0;
}

// 列表按 id 合并：同 id 取时间较新的一方（时间相同保留目标桶数据）
function mergeListById(src, dst, timeOf) {
  const map = {};
  (src || []).forEach((item) => {
    if (item && item.id) map[item.id] = item;
  });
  (dst || []).forEach((item) => {
    if (!item || !item.id) return;
    const old = map[item.id];
    if (!old || timeOf(item) > timeOf(old)) map[item.id] = item;
  });
  return Object.values(map);
}

// 待同步操作按 id 合并：目标桶（当前账号）优先
function mergeOpsById(src, dst) {
  const map = {};
  (src || []).forEach((op) => {
    if (op && op.id) map[op.id] = op;
  });
  (dst || []).forEach((op) => {
    if (op && op.id) map[op.id] = op;
  });
  return Object.values(map);
}

// 同一逻辑键在新旧两个桶都存在时的合并策略：保留两边最新/最全的数据，而非直接丢弃旧桶
function mergeCacheValue(suffix, src, dst) {
  if (suffix === 'library') {
    return mergeListById(src, dst, (a) => Math.max(a.updatedAt || 0, a.lastUsedAt || 0));
  }
  if (suffix === 'templates') {
    return mergeListById(src, dst, (t) => Math.max(t.updatedAt || 0, t.createdAt || 0));
  }
  if (suffix === 'pending_actions' || suffix === 'pending_templates') return mergeOpsById(src, dst);
  if (suffix === 'pending_dates') return Array.from(new Set([].concat(src || [], dst || [])));
  if (suffix === 'pending_deletes') {
    const map = {};
    (src || []).forEach((x) => {
      if (x && x.date) map[x.dailyRecordId + '|' + x.date] = x;
    });
    (dst || []).forEach((x) => {
      if (x && x.date) map[x.dailyRecordId + '|' + x.date] = x;
    });
    return Object.values(map);
  }
  if (suffix === 'month_marks') return { ...(src || {}), ...(dst || {}) };
  if (suffix === 'part_tree') {
    return ((src && src.updatedAt) || 0) > ((dst && dst.updatedAt) || 0) ? src : dst;
  }
  if (suffix === 'pending_part_tree') return !!(src || dst);
  if (suffix.indexOf('record_') === 0) {
    return ((src && src.updatedAt) || 0) > ((dst && dst.updatedAt) || 0) ? src : dst;
  }
  return undefined; // cache_version 等其余键保持目标值
}

// 把 fromPrefix 桶搬到 toPrefix 桶：同键按内容合并，避免历史数据被直接覆盖丢失
function moveBucket(fromPrefix, toPrefix) {
  let moved = 0;
  storage.allKeys().forEach((key) => {
    if (key.indexOf(fromPrefix) !== 0) return;
    const suffix = key.slice(fromPrefix.length);
    // 缓存版本号只描述结构，不随旧桶迁移，避免旧桶的版本号误判当前缓存已完成归一
    if (suffix === 'cache_version') {
      wx.removeStorageSync(key);
      return;
    }
    const target = toPrefix + suffix;
    const srcVal = wx.getStorageSync(key);
    if (!keyExists(target)) {
      wx.setStorageSync(target, srcVal);
      moved++;
    } else {
      const merged = mergeCacheValue(suffix, srcVal, wx.getStorageSync(target));
      if (merged !== undefined) {
        wx.setStorageSync(target, merged);
        moved++;
      }
    }
    wx.removeStorageSync(key);
  });
  return moved;
}

// 登录成功后一次性回收历史版本遗留的本地数据（local- 离线身份、已废弃的访客账户）
function migrateLegacyData(openid) {
  const newPrefix = 'u_' + openid + '_';
  let moved = 0;
  const last = wx.getStorageSync('last_openid') || '';
  const localId = wx.getStorageSync('local_openid') || '';
  // 旧版离线/未同意时使用 local- 临时身份：last_openid 与 local_openid 都可能是它
  const legacyIds = [];
  [last, localId].forEach((id) => {
    if (id && id !== openid && id.indexOf('local-') === 0 && legacyIds.indexOf(id) < 0) legacyIds.push(id);
  });
  legacyIds.forEach((id) => {
    moved += moveBucket('u_' + id + '_', newPrefix);
  });
  if (localId && localId !== openid) wx.removeStorageSync('local_openid');
  if (!wx.getStorageSync('legacy_guest_migrated')) {
    moved += moveBucket('u_' + LEGACY_GUEST_OPENID + '_', newPrefix);
    wx.setStorageSync('legacy_guest_migrated', 1);
  }
  // 旧版设备级部位分类树（part_tree_v1，无 openid 隔离）→ 当前账号 key，一次性迁移后删除旧 key
  const legacyTreeKey = 'part_tree_v1';
  const legacyTree = wx.getStorageSync(legacyTreeKey);
  const newTreeKey = newPrefix + 'part_tree';
  if (!wx.getStorageSync(newTreeKey) && legacyTree && Array.isArray(legacyTree.tree) && legacyTree.tree.length) {
    wx.setStorageSync(newTreeKey, {
      tree: legacyTree.tree,
      updatedAt: legacyTree.updatedAt || Date.now(),
      synced: false
    });
    moved++;
  }
  wx.removeStorageSync(legacyTreeKey);
  wx.setStorageSync('last_openid', openid);
  if (moved) console.log('[migrate] 已迁移历史本地数据', moved, '项 →', openid);
}

// 老版本覆盖安装后一次性归一历史缓存，避免旧结构（组序号从 0、状态 draft、模板无 synced 等）造成显示错乱
function normalizeCachedData() {
  if (!K) return;

  // 动作库：补全 id 与记录类型，旧类型 seat_reps 归一为 reps_only
  state.library = (state.library || [])
    .filter((a) => a && (a.id || a._id) && a.name)
    .map((a) => {
      const n = normalizeAction(a);
      if (n.recordType !== 'weight_reps' && n.recordType !== 'reps_only') {
        n.recordType = n.recordType === 'seat_reps' ? 'reps_only' : 'weight_reps';
      }
      if (!Array.isArray(n.imageFileIds)) n.imageFileIds = [];
      if (!Array.isArray(n.bodyParts)) n.bodyParts = [];
      return n;
    });
  storage.set(K.library, state.library);

  // 训练记录：补全 id / 快照，组序号统一从 1 开始
  storage.allKeys().forEach((key) => {
    if (key.indexOf(K.record) !== 0) return;
    const rec = storage.get(key, null);
    if (!rec || !rec.date) {
      storage.remove(key);
      return;
    }
    if (!Array.isArray(rec.dayActions)) rec.dayActions = [];
    rec.dayActions.forEach((a) => {
      if (!a.id) a.id = uuid();
      if (!a.snapshot || !a.snapshot.name) a.snapshot = { name: '未知动作', recordType: 'weight_reps' };
      if (!Array.isArray(a.sets)) a.sets = [];
      a.sets.forEach((s, j) => {
        if (!s.id) s.id = uuid();
        s.setIndex = j + 1;
      });
    });
    storage.set(key, rec);
  });

  // 月历标记：旧版 status=draft 归一为 untrained
  Object.keys(state.monthMarks || {}).forEach((ym) => {
    const map = state.monthMarks[ym];
    if (!map || typeof map !== 'object') {
      delete state.monthMarks[ym];
      return;
    }
    Object.keys(map).forEach((date) => {
      const m = map[date];
      if (!m || typeof m !== 'object') {
        delete map[date];
        return;
      }
      if (m.status !== 'trained') m.status = 'untrained';
      if (typeof m.title !== 'string') m.title = '';
      if (typeof m.volume !== 'number') m.volume = 0;
    });
  });
  storage.set(K.monthMarks, state.monthMarks);

  // 模板：补 id、补快照，并标记为待上云（refreshTemplates 会按 id 幂等上传）
  state.templates = (state.templates || [])
    .filter((t) => t && typeof t === 'object')
    .map((t) => ({
      ...t,
      id: t.id || uuid(),
      synced: t.synced === true,
      dayActions: (t.dayActions || []).map((a) => ({
        ...a,
        snapshot: a.snapshot && a.snapshot.name ? a.snapshot : { name: '未知动作', recordType: 'weight_reps' },
        sets: Array.isArray(a.sets) ? a.sets : []
      }))
    }));
  persistTemplates();

  // 待同步日期去重
  state.pendingDates = Array.from(new Set(state.pendingDates || []));
  storage.set(K.pendingDates, state.pendingDates);
}

// ---------- 协议同意门（consent gate）----------
const CONSENT_KEY = 'consent_agreed';
const CONSENT_VERSION = 1;
const LEGACY_GUEST_OPENID = 'TMP_TEMP_ACCOUNT'; // 已废弃的访客账户，仅用于回收历史数据

function hasAgreedConsent() {
  const v = wx.getStorageSync(CONSENT_KEY);
  return !!(v && v.version === CONSENT_VERSION);
}

function markAgreedConsent() {
  wx.setStorageSync(CONSENT_KEY, { version: CONSENT_VERSION, at: Date.now() });
}

// 切换到某个身份：切换存储前缀 + 加载该身份下的本地缓存
function enterUser(openid) {
  state.openid = openid;
  setPrefix(openid);
  state.library = storage.get(K.library, []);
  state.monthMarks = storage.get(K.monthMarks, {});
  state.templates = storage.get(K.templates, []);
  state.pendingDates = storage.get(K.pendingDates, []);
  state.pendingDeletes = storage.get(K.pendingDeletes, []);
  state.pendingActions = storage.get(K.pendingActions, []);
  state.pendingTemplates = storage.get(K.pendingTemplates, []);
  state.partTree = loadPartTreeLocal();
  state.pendingPartTree = !!storage.get(K.pendingPartTree, false);
  state.templateSyncAt = {};
}

// 云登录：成功后切换身份、加载本地缓存并触发同步
async function login() {
  try {
    const res = await api.login();
    state.user = res.user || null;
    migrateLegacyData(res.openid);
    enterUser(res.openid);
    // 老版本覆盖安装：先归一历史缓存结构，并标记本次登录需把本地独有动作补传云端
    if (storage.get(K.cacheVersion, 0) < CACHE_SCHEMA_VERSION) {
      normalizeCachedData();
      state.cacheUpgrading = true;
    }
    state.loggedIn = true;
    state.loginFailed = false;
    state.needConsent = false;
    state.ready = true;
    api.setCloudEnabled(true);
    notify();
    // 先刷新动作库（升级时并入本地独有动作），再跑离线队列重试，避免本地缓存被云端快照直接覆盖
    refreshLibrary().finally(() => {
      retryAll('login').finally(() => {
        refreshTemplates();
        refreshPartTree();
      });
    });
    return true;
  } catch (e) {
    api.setCloudEnabled(false);
    throw e;
  }
}

// ---------- 初始化 ----------
async function init() {
  if (state.readyPromise) return state.readyPromise;
  state.today = todayStr();
  state.readyPromise = (async () => {
    state.needConsent = !hasAgreedConsent();
    if (state.needConsent) {
      // 未同意协议 → 不调用云函数、不采集身份信息，由登录页拦截
      api.setCloudEnabled(false);
      state.loggedIn = false;
      state.ready = true;
      notify();
      return;
    }
    // 已同意协议 → 必须登录成功才可使用
    try {
      await login();
    } catch (e) {
      console.warn('[init] 云登录失败:', e);
      state.loggedIn = false;
      state.loginFailed = true;
      state.ready = true;
    }
    notify();
  })();
  return state.readyPromise;
}

function ready() {
  return state.readyPromise || init();
}

// 用户同意协议后调用：清除 init 缓存，让下次 ready() 重新走完整云登录流程
function resetForConsent() {
  state.readyPromise = null;
}

// 登录失败 / 网络恢复时重试登录
async function relogin() {
  if (!hasAgreedConsent()) return false;
  try {
    await login();
    return true;
  } catch (e) {
    state.loggedIn = false;
    state.loginFailed = true;
    notify();
    return false;
  }
}

// 更新用户资料（头像 / 昵称 / 跳过标记），云函数端做内容安全审核后写入，并同步本地缓存
async function updateProfile(patch) {
  const user = await api.updateProfile(patch);
  state.user = user || { ...(state.user || {}), ...patch };
  notify();
  return state.user;
}

// 上传并保存头像/昵称：头像先压缩到 ≤1MB 再上传云存储，云函数端做内容安全审核
async function saveProfile({ nickname, avatarTempPath }) {
  const payload = {};
  const nick = (nickname || '').trim();
  if (nick) payload.nickname = nick;
  const temp = avatarTempPath || '';
  if (temp && temp.indexOf('cloud://') !== 0 && state.openid) {
    const compressed = await imageUtil.compressOne(temp);
    const m = (compressed || '').match(/\.(\w+)$/);
    let ext = ((m && m[1]) || 'jpg').toLowerCase();
    if (['jpg', 'jpeg', 'png'].indexOf(ext) < 0) ext = 'jpg';
    const up = await wx.cloud.uploadFile({
      cloudPath: 'user-avatars/' + state.openid + '.' + ext,
      filePath: compressed
    });
    payload.avatar = up.fileID;
    payload.avatarType = ext === 'png' ? 'image/png' : 'image/jpeg';
  }
  if (!Object.keys(payload).length) return state.user;
  return updateProfile(payload);
}

// 退出登录：撤回协议同意并清除登录态，调用方负责跳回登录页
function logout() {
  wx.removeStorageSync(CONSENT_KEY);
  state.readyPromise = null;
  state.ready = false;
  state.loggedIn = false;
  state.loginFailed = false;
  state.needConsent = true;
  state.openid = '';
  state.user = null;
  K = null;
  state.library = [];
  state.monthMarks = {};
  state.templates = [];
  state.partTree = null;
  state.pendingDates = [];
  state.pendingDeletes = [];
  state.pendingActions = [];
  state.pendingTemplates = [];
  state.pendingPartTree = false;
  state.templateSyncAt = {};
  api.setCloudEnabled(false);
  notify();
}

// ---------- 动作库 ----------
function normalizeAction(a) {
  if (!a) return a;
  return {
    ...a,
    id: a.id || a._id,
    lastUsedAt: a.lastUsedAt || 0,
    createdAt: a.createdAt || 0,
    updatedAt: a.updatedAt || 0
  };
}

function sortLibrary(list) {
  return list.slice().sort((a, b) => (b.lastUsedAt || 0) - (a.lastUsedAt || 0) || (b.createdAt || 0) - (a.createdAt || 0));
}

function getLibrary() {
  return state.library;
}

function findAction(id) {
  return state.library.find((a) => a.id === id) || null;
}

function setLibrary(list) {
  state.library = sortLibrary(list);
  if (K) storage.set(K.library, state.library);
  notify();
}

async function refreshLibrary() {
  try {
    const res = await api.action.list({ page: 1, pageSize: 200 });
    const serverList = (res.list || []).map(normalizeAction);
    // 合并本地未同步的操作，避免刷新丢失离线改动
    const map = {};
    serverList.forEach((a) => (map[a.id] = a));
    // 老版本升级：云端没有但本地缓存已有的动作（历史上写库失败的动作）补入待同步队列，避免被刷新清掉
    if (state.cacheUpgrading) {
      state.library.forEach((a) => {
        if (a && a.id && !map[a.id]) {
          map[a.id] = a;
          queueActionOp('create', a.id, a);
        }
      });
    }
    state.pendingActions.forEach((op) => {
      if (op.type === 'delete') delete map[op.id];
      else if (op.action) map[op.id] = normalizeAction(op.action);
    });
    setLibrary(Object.values(map));
    if (state.cacheUpgrading) {
      state.cacheUpgrading = false;
      storage.set(K.cacheVersion, CACHE_SCHEMA_VERSION);
    }
  } catch (e) {
    // 拉取失败保留本地缓存，下次登录继续尝试升级归一
    console.warn('[refreshLibrary] 拉取失败:', e && e.code, e && e.message);
  }
}

function upsertAction(action) {
  const idx = state.library.findIndex((a) => a.id === action.id);
  if (idx >= 0) state.library[idx] = action;
  else state.library.unshift(action);
  setLibrary(state.library);
}

function removeAction(id) {
  setLibrary(state.library.filter((a) => a.id !== id));
}

function queueActionOp(type, id, action) {
  state.pendingActions = state.pendingActions.filter((op) => op.id !== id || op.type === 'delete');
  if (type !== 'delete') {
    state.pendingActions.push({ type, id, action });
  }
  if (K) storage.set(K.pendingActions, state.pendingActions);
}

// 云端同步成功后移除对应待同步条目，避免重复重试与清缓存时残留
function dequeueActionOp(id) {
  const before = state.pendingActions.length;
  state.pendingActions = state.pendingActions.filter((op) => op.id !== id);
  if (state.pendingActions.length !== before && K) {
    storage.set(K.pendingActions, state.pendingActions);
  }
}

// ---------- 训练记录（本地优先） ----------
function getLocalRecord(date) {
  if (!K) return null;
  return storage.get(K.record + date, null);
}

function saveLocalRecord(record) {
  if (!K) return;
  record.updatedAt = Date.now();
  storage.set(K.record + record.date, record);
  setMonthMark(record.date, markOf(record));
  notify();
}

function deleteLocalRecord(date) {
  if (!K) return;
  storage.remove(K.record + date);
  setMonthMark(date, null);
  notify();
}

// 日历标记：训练状态只由「完成训练 / 撤销完成」控制，组的完成情况不影响状态
// 标记内容为训练标题 + 当日容量（旧数据无标题时回退用标签拼接）
function markOf(record) {
  if (!record || !record.dayActions || !record.dayActions.length) return null;
  const title = record.title || (record.tags || []).join('·');
  return { title: title || '', volume: capacity.dayVolume(record.dayActions), status: record.completed ? 'trained' : 'untrained' };
}

// ---------- 月历标记 ----------
function getMonthMarks(ym) {
  return (state.monthMarks && state.monthMarks[ym]) || {};
}

function setMonthMark(date, mark) {
  const ym = date.slice(0, 7);
  if (!state.monthMarks[ym]) state.monthMarks[ym] = {};
  if (mark) state.monthMarks[ym][date] = mark;
  else delete state.monthMarks[ym][date];
  if (K) storage.set(K.monthMarks, state.monthMarks);
}

// 云端月历数据合并（云端为准，待同步日期以本地为准）
function mergeCloudMonth(ym, days) {
  const marks = {};
  (days || []).forEach((d) => {
    const title = d.title || (d.tags || []).join('·');
    // 云端旧结构返回 status=draft，统一归一为 untrained，避免新旧状态混用
    marks[d.date] = { title: title || '', volume: d.volume || 0, status: d.status === 'trained' ? 'trained' : 'untrained' };
  });
  (state.pendingDates || []).forEach((date) => {
    if (date.indexOf(ym) === 0) {
      const rec = getLocalRecord(date);
      const m = markOf(rec);
      if (m) marks[date] = m;
      else delete marks[date];
    }
  });
  state.monthMarks[ym] = marks;
  if (K) storage.set(K.monthMarks, state.monthMarks);
  notify();
}

// ---------- 待同步队列 ----------
function markPendingDate(date) {
  if (state.pendingDates.indexOf(date) < 0) state.pendingDates.push(date);
  if (K) storage.set(K.pendingDates, state.pendingDates);
}

function clearPendingDate(date) {
  state.pendingDates = state.pendingDates.filter((d) => d !== date);
  if (K) storage.set(K.pendingDates, state.pendingDates);
}

function isPending(date) {
  return state.pendingDates.indexOf(date) >= 0;
}

function buildRecordPayload(record) {
  return {
    date: record.date,
    title: record.title || '',
    remark: record.remark || '',
    completed: !!record.completed,
    dayActions: (record.dayActions || []).map((a, i) => ({
      id: a.id,
      actionId: a.actionId || '',
      sort: i,
      snapshot: a.snapshot,
      seat: a.seat || '',
      handleType: a.handleType || '',
      setRecords: (a.sets || []).map((s, j) => ({
        id: s.id,
        setIndex: j + 1,
        weight: s.weight,
        reps: s.reps,
        done: !!s.done,
        remark: s.remark || ''
      }))
    }))
  };
}

// 推送整日记录，成功返回 true，失败标记待同步
async function pushRecord(record) {
  if (!state.loggedIn) return false;
  try {
    const res = await api.record.save(buildRecordPayload(record));
    // 回写云端 dailyRecordId：否则本地缓存仍是临时 id，删除整日记录时找不到云端文档
    if (res && res.dailyRecordId && record.id !== res.dailyRecordId) {
      record.id = res.dailyRecordId;
      if (K) storage.set(K.record + record.date, record);
    }
    clearPendingDate(record.date);
    return true;
  } catch (e) {
    if (e.code !== 4001 && e.code !== 3001) {
      // 参数/权限类错误不重试
      clearPendingDate(record.date);
      return false;
    }
    markPendingDate(record.date);
    return false;
  }
}

async function pushDeleteDay(dailyRecordId, date) {
  if (!state.loggedIn) return false;
  try {
    await api.record.remove(dailyRecordId);
    return true;
  } catch (e) {
    if (e.code === 1002) return true; // 云端本就不存在
    state.pendingDeletes.push({ dailyRecordId, date });
    if (K) storage.set(K.pendingDeletes, state.pendingDeletes);
    return false;
  }
}

// 启动/网络恢复时执行：删除队列 → 动作操作队列 → 记录推送队列
async function retryAll() {
  if (state.syncing || !state.ready) return;
  if (!state.loggedIn) return;
  state.syncing = true;
  try {
    // 整日删除
    if (state.pendingDeletes.length) {
      const deletes = state.pendingDeletes;
      state.pendingDeletes = [];
      if (K) storage.set(K.pendingDeletes, state.pendingDeletes);
      for (const op of deletes) {
        await pushDeleteDay(op.dailyRecordId, op.date);
      }
    }
    // 动作 create/update/delete
    if (state.pendingActions.length) {
      const ops = state.pendingActions;
      state.pendingActions = [];
      if (K) storage.set(K.pendingActions, state.pendingActions);
      for (const op of ops) {
        try {
          if (op.type === 'create') await api.action.create(op.action);
          else if (op.type === 'update') {
            try {
              await api.action.update(op.id, op.action);
            } catch (e2) {
              // 云端不存在（如离线新建后编辑）→ 退化为创建
              if (e2.code === 1002) await api.action.create(op.action);
              else throw e2;
            }
          } else if (op.type === 'delete') await api.action.remove(op.id);
        } catch (e) {
          if (e.code === 1002 && op.type === 'delete') continue;
          // 仍失败：回滚进队列
          state.pendingActions.push(op);
        }
      }
      if (K) storage.set(K.pendingActions, state.pendingActions);
    }
    // 模板 save/delete
    if (state.pendingTemplates.length) {
      const ops = state.pendingTemplates;
      state.pendingTemplates = [];
      if (K) storage.set(K.pendingTemplates, state.pendingTemplates);
      for (const op of ops) {
        try {
          if (op.type === 'delete') {
            await api.planTemplate.remove(op.id);
          } else if (op.template) {
            await api.planTemplate.save(op.template);
            const t = state.templates.find((x) => x.id === op.id);
            if (t) t.synced = true;
          }
        } catch (e) {
          state.pendingTemplates.push(op); // 仍失败回滚进队列
        }
      }
      if (K) {
        storage.set(K.pendingTemplates, state.pendingTemplates);
        storage.set(K.templates, state.templates);
      }
    }
    // 部位分类树
    if (state.pendingPartTree) {
      await pushPartTree();
    }
    // 记录推送
    if (state.pendingDates.length) {
      const dates = state.pendingDates.slice();
      for (const date of dates) {
        const rec = getLocalRecord(date);
        if (!rec) {
          clearPendingDate(date);
          continue;
        }
        await pushRecord(rec);
      }
    }
    notify();
  } finally {
    state.syncing = false;
  }
}

// ---------- 跨页面回写 ----------
function takePendingAddActionId() {
  const id = state.pendingAddActionId;
  state.pendingAddActionId = '';
  return id;
}

// 新建空白记录
function blankRecord(date) {
  return {
    id: uuid(),
    date,
    title: '',
    remark: '',
    updatedAt: 0,
    dayActions: []
  };
}

// ---------- 训练计划模板 ----------
// 模板结构：{ id, name, createdAt, lastUsedAt, dayActions: [{ actionId, snapshot, seat, handleType, sets: [{ weight, reps }] }] }

function getTemplates() {
  return state.templates.slice().sort((a, b) => {
    // 最近使用优先，未使用的按创建时间倒序
    const aUsed = a.lastUsedAt || 0;
    const bUsed = b.lastUsedAt || 0;
    if (aUsed && bUsed) return bUsed - aUsed;
    if (aUsed) return -1;
    if (bUsed) return 1;
    return (b.createdAt || 0) - (a.createdAt || 0);
  });
}

function getTemplate(id) {
  return state.templates.find((t) => t.id === id) || null;
}

// ---------- 模板云同步 ----------
function persistTemplates() {
  if (K) storage.set(K.templates, state.templates);
}

function queueTemplateOp(type, id, template) {
  state.pendingTemplates = state.pendingTemplates.filter((op) => op.id !== id);
  state.pendingTemplates.push({ type, id, template });
  if (K) storage.set(K.pendingTemplates, state.pendingTemplates);
}

function dequeueTemplateOp(id) {
  const before = state.pendingTemplates.length;
  state.pendingTemplates = state.pendingTemplates.filter((op) => op.id !== id);
  if (state.pendingTemplates.length !== before && K) {
    storage.set(K.pendingTemplates, state.pendingTemplates);
  }
}

// 推送单个模板上云：成功标 synced=true，失败进待同步队列（不阻塞本地）
async function pushTemplate(tpl) {
  if (!state.loggedIn) {
    queueTemplateOp('save', tpl.id, tpl);
    return false;
  }
  try {
    await api.planTemplate.save(tpl);
    tpl.synced = true;
    state.templateSyncAt[tpl.id] = Date.now();
    dequeueTemplateOp(tpl.id);
    persistTemplates();
    return true;
  } catch (e) {
    tpl.synced = false;
    queueTemplateOp('save', tpl.id, tpl);
    return false;
  }
}

function saveTemplate(tpl) {
  if (!K) return tpl;
  if (!tpl.id) tpl.id = uuid();
  const now = Date.now();
  if (!tpl.createdAt) tpl.createdAt = now;
  tpl.updatedAt = now;
  tpl.synced = false; // 本地有改动，待上云
  const idx = state.templates.findIndex((t) => t.id === tpl.id);
  if (idx >= 0) state.templates[idx] = tpl;
  else state.templates.push(tpl);
  persistTemplates();
  notify();
  pushTemplate(tpl); // 异步上云
  return tpl;
}

function deleteTemplate(id) {
  if (!K) return;
  state.templates = state.templates.filter((t) => t.id !== id);
  persistTemplates();
  notify();
  // 先入队：保证 refreshTemplates 期间不会被云端旧数据"复活"；删除成功后出队
  queueTemplateOp('delete', id);
  if (state.loggedIn) {
    api.planTemplate.remove(id)
      .then(() => dequeueTemplateOp(id))
      .catch(() => {}); // 失败保留队列，交给 retryAll 重试
  }
}

// 登录/启动时合并云端模板：
// - 本地未同步(synced!==true，含云同步前的老数据)→ 本地优先并上传
// - 已同步但云端已无 → 云端被删 → 本地也删（删除跨设备传播）
// - 云端有本地无 → 下载
async function refreshTemplates() {
  if (!state.loggedIn || !K) return;
  let serverList;
  try {
    const res = await api.planTemplate.list();
    serverList = res.list || [];
  } catch (e) {
    return; // 拉取失败保留本地
  }
  const serverMap = {};
  serverList.forEach((t) => { serverMap[t.id] = t; });
  const localMap = {};
  state.templates.forEach((t) => { localMap[t.id] = t; });
  const pendingMap = {};
  state.pendingTemplates.forEach((op) => { pendingMap[op.id] = op; });

  const merged = {};
  state.templates.forEach((local) => {
    const pend = pendingMap[local.id];
    if (pend && pend.type === 'delete') return; // 本地已删待同步 → 不保留
    const pushedAt = state.templateSyncAt[local.id] || 0;
    const justPushed = pushedAt && Date.now() - pushedAt < 30000; // 刚上传成功，快照可能尚未包含
    if (local.synced !== true || pend || justPushed) {
      merged[local.id] = local; // 本地有新改动 / 刚推送 → 本地优先
    } else if (serverMap[local.id]) {
      merged[local.id] = { ...serverMap[local.id], synced: true }; // 已同步 → 以云端为准
    }
    // 已同步但云端无 → 被其他设备删除 → 不保留
  });
  serverList.forEach((srv) => {
    if (!localMap[srv.id] && !pendingMap[srv.id]) {
      merged[srv.id] = { ...srv, synced: true }; // 云端新增 → 下载
    }
  });

  state.templates = Object.values(merged);
  persistTemplates();

  // 上传所有未同步的本地模板（含云同步前的老数据）
  const toUpload = state.templates.filter((t) => t.synced !== true);
  for (const t of toUpload) {
    await pushTemplate(t);
  }
  persistTemplates();
  notify();
}

function useTemplate(id) {
  const t = getTemplate(id);
  if (!t) return null;
  t.lastUsedAt = Date.now();
  saveTemplate(t);
  return t;
}

// 从训练记录生成模板：保留全部动作与全部训练组（无论是否已完成）
function templateFromRecord(record, name) {
  const dayActions = (record.dayActions || []).map((a) => ({
    actionId: a.actionId || '',
    snapshot: a.snapshot || { name: '未知动作', recordType: 'weight_reps' },
    seat: a.seat || '',
    handleType: a.handleType || '',
    sets: (a.sets || []).map((s) => ({
      weight: s.weight || '',
      reps: s.reps || ''
    }))
  }));
  if (!dayActions.length) return null;
  return {
    id: uuid(),
    name: name || '',
    createdAt: Date.now(),
    lastUsedAt: 0,
    dayActions
  };
}

// 从模板生成训练记录（所有组重置为未完成）
function recordFromTemplate(tpl, date) {
  const now = Date.now();
  return {
    id: uuid(),
    date: date || todayStr(),
    title: tpl.name || '',
    remark: '',
    updatedAt: now,
    dayActions: (tpl.dayActions || []).map((a) => ({
      id: uuid(),
      actionId: a.actionId || '',
      snapshot: a.snapshot || { name: '未知动作', recordType: 'weight_reps' },
      seat: a.seat || '',
      handleType: a.handleType || '',
      sets: (a.sets || []).map((s, j) => ({
        id: uuid(),
        setIndex: j + 1,
        weight: s.weight || '',
        reps: s.reps || '',
        done: false,
        remark: ''
      }))
    }))
  };
}

// ---------- 自定义分类树（云同步，按 openid 隔离） ----------
function loadPartTreeLocal() {
  if (!K) return null;
  const v = storage.get(K.partTree, null);
  return v && Array.isArray(v.tree) && v.tree.length ? v.tree : null;
}

function getPartTree() {
  if (state.partTree && state.partTree.length) return state.partTree;
  return JSON.parse(JSON.stringify(DEFAULT_PART_TREE));
}

function markPartTreePending(v) {
  state.pendingPartTree = !!v;
  if (K) storage.set(K.pendingPartTree, state.pendingPartTree);
}

// 推送部位树上云：未登录或失败则标记待同步，交给 retryAll 重试
async function pushPartTree() {
  if (!K) return false;
  if (!state.loggedIn) {
    markPartTreePending(true);
    return false;
  }
  try {
    await api.partTree.save(state.partTree || null);
    markPartTreePending(false);
    if (state.partTree) {
      storage.set(K.partTree, { tree: state.partTree, updatedAt: Date.now(), synced: true });
    }
    return true;
  } catch (e) {
    markPartTreePending(true);
    return false;
  }
}

// 登录/启动时合并云端部位树：本地有未同步改动优先上传，否则以云端为准
async function refreshPartTree() {
  if (!state.loggedIn || !K) return;
  if (state.pendingPartTree) {
    await pushPartTree();
    return;
  }
  let serverTree = null;
  try {
    const res = await api.partTree.get();
    serverTree = (res && res.tree) || null;
  } catch (e) {
    return; // 拉取失败保留本地
  }
  const local = loadPartTreeLocal();
  if (serverTree) {
    state.partTree = serverTree;
    storage.set(K.partTree, { tree: serverTree, updatedAt: Date.now(), synced: true });
    notify();
  } else if (local) {
    // 云端为空但本地有自定义（云同步上线前的本地数据）→ 上传
    state.partTree = local;
    await pushPartTree();
    notify();
  } else {
    state.partTree = null;
  }
}

// ---------- 部位树保护：被动作使用的部位不允许删除，恢复默认时保留 ----------
function usedPartLabels() {
  const used = new Set();
  (state.library || []).forEach((a) => (a.bodyParts || []).forEach((p) => used.add(p)));
  return used;
}

function treeLabelSet(tree) {
  const set = new Set();
  const walk = (nodes) => (nodes || []).forEach((n) => {
    set.add(n.label);
    walk(n.children);
  });
  walk(tree);
  return set;
}

// 按标签查找节点及其父路径
function findPartNode(nodes, label, parentPath) {
  for (const n of nodes || []) {
    const path = parentPath ? parentPath + '/' + n.label : n.label;
    if (n.label === label) return { node: n, parentPath };
    const hit = findPartNode(n.children, label, path);
    if (hit) return hit;
  }
  return null;
}

// 把节点插入到指定父路径下，父路径不存在返回 false
function insertPartNode(tree, parentPath, node) {
  if (!parentPath) {
    tree.push(node);
    return true;
  }
  let list = tree;
  for (const seg of parentPath.split('/')) {
    const n = (list || []).find((x) => x.label === seg);
    if (!n) return false;
    if (!n.children) n.children = [];
    list = n.children;
  }
  list.push(node);
  return true;
}

// tree 结构与 DEFAULT_PART_TREE 一致：[{ label, children: [{label}] }]；传 null 恢复默认
// 返回 false 表示本次变更被拒绝（删除了被动作使用的部位），状态保持不变
function setPartTree(tree) {
  const isReset = !(Array.isArray(tree) && tree.length);
  const used = usedPartLabels();
  const current = getPartTree();
  const next = isReset ? JSON.parse(JSON.stringify(DEFAULT_PART_TREE)) : JSON.parse(JSON.stringify(tree));
  const nextLabels = treeLabelSet(next);
  const missing = [];
  used.forEach((p) => {
    if (!nextLabels.has(p)) missing.push(p);
  });

  if (missing.length && !isReset) {
    wx.showToast({ title: '「' + missing[0] + '」正被动作使用，无法删除或改名', icon: 'none' });
    return false;
  }

  // 恢复默认：把默认树里没有、但仍被动作使用的部位补回（保持原层级，父级不在则挂到根节点）
  missing.forEach((label) => {
    const hit = findPartNode(current, label, '');
    const node = hit ? JSON.parse(JSON.stringify(hit.node)) : { label };
    if (!hit || !insertPartNode(next, hit.parentPath, node)) next.push(node);
  });
  if (isReset && missing.length) {
    wx.showToast({ title: '已恢复默认，并保留被动作使用的部位', icon: 'none' });
  }

  const custom = isReset && !missing.length ? null : next;
  state.partTree = custom;
  if (K) {
    if (custom) storage.set(K.partTree, { tree: custom, updatedAt: Date.now(), synced: false });
    else storage.remove(K.partTree);
  }
  notify();
  pushPartTree();
  return true;
}

module.exports = {
  state,
  init,
  ready,
  subscribe,
  getOpenid: () => state.openid,
  isReady: () => state.ready,
  // 协议同意门
  hasAgreedConsent,
  markAgreedConsent,
  resetForConsent,
  // 登录态
  isLoggedIn: () => !!state.loggedIn,
  getUser: () => state.user,
  updateProfile,
  saveProfile,
  relogin,
  logout,
  // 动作库
  getLibrary,
  findAction,
  upsertAction,
  removeAction,
  queueActionOp,
  dequeueActionOp,
  // 记录
  getLocalRecord,
  saveLocalRecord,
  deleteLocalRecord,
  blankRecord,
  pushRecord,
  pushDeleteDay,
  isPending,
  // 模板
  getTemplates,
  getTemplate,
  saveTemplate,
  deleteTemplate,
  useTemplate,
  refreshTemplates,
  templateFromRecord,
  recordFromTemplate,
  // 月历
  getMonthMarks,
  mergeCloudMonth,
  // 自定义分类树
  getPartTree,
  setPartTree,
  refreshPartTree,
  // 同步
  retryAll,
  // 回写
  takePendingAddActionId
};
