// 全局状态 + 同步模块（同步策略：本地优先，整日记录按日期增量推送，服务端按 (_openid,date) 幂等 upsert）
// 离线时写本地并标记"待同步"，网络恢复/启动时自动重试
const api = require('../api/index');
const storage = require('../utils/storage');
const { uuid } = require('../utils/uuid');
const { todayStr } = require('../utils/date');
const capacity = require('../utils/capacity');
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
  templates: [],      // 训练计划模板 [{ id, name, createdAt, lastUsedAt, dayActions }]
  pendingDates: [],   // 待同步的记录日期
  pendingDeletes: [], // 待同步的整日删除 { dailyRecordId, date }
  pendingActions: [], // 待同步的动作操作 { type, id, action? }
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
function setPrefix(openid) {
  K = {
    library: 'u_' + openid + '_library',
    monthMarks: 'u_' + openid + '_month_marks',
    record: 'u_' + openid + '_record_',
    templates: 'u_' + openid + '_templates',
    pendingDates: 'u_' + openid + '_pending_dates',
    pendingDeletes: 'u_' + openid + '_pending_deletes',
    pendingActions: 'u_' + openid + '_pending_actions'
  };
}

function keyExists(key) {
  return storage.allKeys().indexOf(key) >= 0;
}

// 把 fromPrefix 桶搬到 toPrefix 桶：目标已存在的 key 不覆盖
function moveBucket(fromPrefix, toPrefix) {
  let moved = 0;
  storage.allKeys().forEach((key) => {
    if (key.indexOf(fromPrefix) !== 0) return;
    const target = toPrefix + key.slice(fromPrefix.length);
    if (!keyExists(target)) {
      wx.setStorageSync(target, wx.getStorageSync(key));
      moved++;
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
  if (last.indexOf('local-') === 0 && last !== openid) {
    moved += moveBucket('u_' + last + '_', newPrefix);
  }
  if (!wx.getStorageSync('legacy_guest_migrated')) {
    moved += moveBucket('u_' + LEGACY_GUEST_OPENID + '_', newPrefix);
    wx.setStorageSync('legacy_guest_migrated', 1);
  }
  wx.setStorageSync('last_openid', openid);
  if (moved) console.log('[migrate] 已迁移历史本地数据', moved, '项 →', openid);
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
}

// 云登录：成功后切换身份、加载本地缓存并触发同步
async function login() {
  try {
    const res = await api.login();
    state.user = res.user || null;
    migrateLegacyData(res.openid);
    enterUser(res.openid);
    state.loggedIn = true;
    state.loginFailed = false;
    state.needConsent = false;
    state.ready = true;
    api.setCloudEnabled(true);
    notify();
    refreshLibrary();
    retryAll('login');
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
  state.pendingDates = [];
  state.pendingDeletes = [];
  state.pendingActions = [];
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
    // === DEBUG ===
    console.log('[DEBUG refreshLibrary] 云端返回 list 条数=', serverList.length, 'total=', res.total);
    console.log('[DEBUG refreshLibrary] state.pendingActions=', JSON.stringify(state.pendingActions));
    // === END DEBUG ===
    // 合并本地未同步的操作，避免刷新丢失离线改动
    const map = {};
    serverList.forEach((a) => (map[a.id] = a));
    state.pendingActions.forEach((op) => {
      // === DEBUG ===
      console.log('[DEBUG refreshLibrary] 处理 pending op:', JSON.stringify(op).slice(0, 200));
      // === END DEBUG ===
      if (op.type === 'delete') delete map[op.id];
      else if (op.action) map[op.id] = normalizeAction(op.action);
    });
    setLibrary(Object.values(map));
    console.log('[DEBUG refreshLibrary] 合并后 library 条数=', state.library.length);
  } catch (e) {
    console.log('[DEBUG refreshLibrary] 异常，保留本地缓存:', e && e.code, e && e.message);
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

// 日历标记：有动作且无已完成组 → 未训练；有已完成组 → 已训练
// 标记内容为训练标题 + 当日容量（旧数据无标题时回退用标签拼接）
function markOf(record) {
  if (!record || !record.dayActions || !record.dayActions.length) return null;
  const done = record.dayActions.some((a) => (a.sets || []).some((s) => s.done));
  const title = record.title || (record.tags || []).join('·');
  return { title: title || '', volume: capacity.dayVolume(record.dayActions), status: done ? 'trained' : 'untrained' };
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
    marks[d.date] = { title: title || '', volume: d.volume || 0, status: d.status || 'untrained' };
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
    await api.record.save(buildRecordPayload(record));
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

function saveTemplate(tpl) {
  if (!K) return tpl;
  if (!tpl.id) tpl.id = uuid();
  const now = Date.now();
  if (!tpl.createdAt) tpl.createdAt = now;
  const idx = state.templates.findIndex((t) => t.id === tpl.id);
  if (idx >= 0) state.templates[idx] = tpl;
  else state.templates.push(tpl);
  storage.set(K.templates, state.templates);
  notify();
  return tpl;
}

function deleteTemplate(id) {
  if (!K) return;
  state.templates = state.templates.filter((t) => t.id !== id);
  storage.set(K.templates, state.templates);
  notify();
}

function useTemplate(id) {
  const t = getTemplate(id);
  if (!t) return null;
  t.lastUsedAt = Date.now();
  saveTemplate(t);
  return t;
}

// 从训练记录生成模板：跳过未完成组，某动作所有组未完成则跳过整个动作
function templateFromRecord(record, name) {
  const dayActions = [];
  (record.dayActions || []).forEach((a) => {
    const doneSets = (a.sets || []).filter((s) => s.done);
    if (!doneSets.length) return; // 跳过所有组都未完成的动作
    dayActions.push({
      actionId: a.actionId || '',
      snapshot: a.snapshot || { name: '未知动作', recordType: 'weight_reps' },
      seat: a.seat || '',
      handleType: a.handleType || '',
      sets: doneSets.map((s) => ({
        weight: s.weight || '',
        reps: s.reps || ''
      }))
    });
  });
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

// ---------- 自定义分类树（设备级偏好，本地存储） ----------
const PART_TREE_KEY = 'part_tree_v1';

function getPartTree() {
  const custom = wx.getStorageSync(PART_TREE_KEY);
  if (custom && Array.isArray(custom.tree) && custom.tree.length) return custom.tree;
  return JSON.parse(JSON.stringify(DEFAULT_PART_TREE));
}

// tree 结构与 DEFAULT_PART_TREE 一致：[{ label, children: [{label}] }]；传 null 恢复默认
function setPartTree(tree) {
  if (!tree || !tree.length) {
    wx.removeStorageSync(PART_TREE_KEY);
    return;
  }
  wx.setStorageSync(PART_TREE_KEY, { tree, updatedAt: Date.now() });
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
  templateFromRecord,
  recordFromTemplate,
  // 月历
  getMonthMarks,
  mergeCloudMonth,
  // 自定义分类树
  getPartTree,
  setPartTree,
  // 同步
  retryAll,
  // 回写
  takePendingAddActionId
};
