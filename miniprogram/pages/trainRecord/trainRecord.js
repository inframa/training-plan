// 每日训练记录：动作管理、训练组录入（重量用计算器）、容量实时计算、档位/把手逻辑、本地优先保存
const store = require('../../store/store');
const api = require('../../api/index');
const { uuid } = require('../../utils/uuid');
const { DATE_RE } = require('../../utils/constants');
const dateUtil = require('../../utils/date');
const cap = require('../../utils/capacity');
const { matchParts } = require('../../utils/parts');

Page({
  data: {
    date: '',
    isFuture: false,
    completed: false,
    allDone: false,
    dateTitle: '',
    title: '',
    remark: '',
    dayActions: [],
    totalVolume: '0',
    doneActionCount: 0,
    doneSetCount: 0,
    totalSetCount: 0,
    uncountedHint: false,
    saveStatus: 'none',
    today: '',
    // 动作选择弹层（左树右列表）
    showPicker: false,
    // 按模板训练弹层（多选合并）
    showTemplatePicker: false,
    templateList: [],
    templateSelected: {},
    pickerKeyword: '',
    pickerPart: '',
    partTree: [],
    pickerList: [],
    pickerSelected: {},
    // 重量计算器
    calcVisible: false,
    calcAi: -1,
    calcSi: -1,
    calcValue: '',
    // 批量建组弹层
    showBatch: false,
    batchAi: -1,
    batchCount: '3',
    batchWeight: '',
    batchReps: '',
    // 删除单组撤销
    undo: null,
    undoText: '',
    pickerTreeManaging: false
  },

  record: null,
  saveTimer: null,
  undoTimer: null,
  pushing: false,
  repush: false,

  // 已完成训练的记录处于锁定状态：不可编辑、删除，仅可撤销完成
  isLocked() {
    return !!(this.record && this.record.completed);
  },

  // ---------- 按模板训练（支持多选合并） ----------
  openTemplatePicker() {
    if (this.isLocked()) return;
    const templates = store.getTemplates();
    if (!templates.length) {
      wx.showToast({ title: '还没有训练模板', icon: 'none' });
      return;
    }
    const list = templates.map((t) => ({
      ...t,
      actionNames: (t.dayActions || [])
        .map((a) => (a.snapshot && a.snapshot.name) || '未知动作')
        .join('、')
    }));
    this.setData({ showTemplatePicker: true, templateList: list, templateSelected: {} });
  },

  closeTemplatePicker() {
    this.setData({ showTemplatePicker: false });
  },

  onTemplateTap(e) {
    const id = e.currentTarget.dataset.id;
    const selected = { ...this.data.templateSelected };
    if (selected[id]) delete selected[id];
    else selected[id] = true;
    this.setData({ templateSelected: selected });
  },

  // 合并多个模板：全部动作原样追加到记录末尾
  confirmTemplatePicker() {
    if (!this.record) return;
    const selected = this.data.templateSelected;
    const ids = this.data.templateList.filter((t) => selected[t.id]).map((t) => t.id);
    if (!ids.length) {
      wx.showToast({ title: '请选择模板', icon: 'none' });
      return;
    }
    const names = [];
    let added = 0;
    ids.forEach((id) => {
      const tpl = store.getTemplate(id);
      if (!tpl) return;
      names.push(tpl.name);
      const n = this.appendTemplate(this.record, tpl);
      added += n;
      if (n) store.useTemplate(id); // 更新使用时间，保持最近使用排序
    });
    this.setData({ showTemplatePicker: false });
    if (!added) {
      wx.showToast({ title: '所选模板没有动作', icon: 'none' });
      return;
    }
    this.record.completed = false; // 新增未完成动作，训练状态自动回到未训练
    if (!this.record.title) this.record.title = names.join(' + ');
    store.saveLocalRecord(this.record);
    store.pushRecord(this.record);
    this.setData({ title: this.record.title || '' });
    this.recompute();
    wx.showToast({ title: '已合并 ' + names.length + ' 个模板，追加 ' + added + ' 个动作', icon: 'none' });
  },

  // 把模板动作原样追加到记录末尾（模板允许重复动作，不做去重），返回新增数量
  appendTemplate(record, tpl) {
    if (!record || !tpl) return 0;
    if (!Array.isArray(record.dayActions)) record.dayActions = [];
    const tplRecord = store.recordFromTemplate(tpl, this.data.date);
    const newActions = tplRecord.dayActions || [];
    newActions.forEach((a) => record.dayActions.push(a));
    return newActions.length;
  },

  onLoad(options) {
    let date = options.date || '';
    // 允许未来日期录入（提前安排训练），仅校验日期格式
    if (!DATE_RE.test(date)) {
      date = dateUtil.todayStr();
    }
    this.fromTemplateId = options.fromTemplate || '';
    const today = dateUtil.todayStr();
    this.setData({
      date,
      today,
      isFuture: date > today,
      partTree: store.getPartTree()
    });
    store.ready().then(() => this.load());
  },

  onShow() {
    // 从动作编辑页返回：回写新建动作
    const newId = store.takePendingAddActionId();
    if (newId) this.addActionById(newId);
  },

  onHide() {
    this.flushSave();
  },
  onUnload() {
    this.flushSave();
    if (this.undoTimer) clearTimeout(this.undoTimer);
  },

  flushSave() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
      if (this.record && this.record.dayActions.length) this.doPush();
    }
  },

  buildTitle(date) {
    const d = dateUtil.parseDate(date);
    return d.getMonth() + 1 + '月' + d.getDate() + '日 周' + dateUtil.weekDayCN(date);
  },

  async load() {
    const date = this.data.date;
    let record = store.getLocalRecord(date);
    const pending = store.isPending(date);
    // 未标记待同步时以云端为准：本地缓存可能来自旧版本或其它设备，避免旧缓存覆盖较新的云端记录
    if (!pending) {
      try {
        const cloud = await api.record.get(date);
        if (cloud && cloud.exists) {
          const cloudTs = cloud.record.updatedAt || 0;
          if (!record || cloudTs > (record.updatedAt || 0)) {
            record = this.fromCloud(cloud);
          } else if (record.completed === undefined) {
            // 旧版本缓存没有 completed 字段：沿用云端的完成锁定状态
            record.completed = !!cloud.record.completed;
          }
        }
      } catch (e) {
        // 离线：使用本地缓存
      }
    }
    if (!record) record = store.blankRecord(date);
    else if (record.updatedAt && !pending) store.saveLocalRecord(record); // 云端数据落本地缓存
    // 按模板开始训练：把模板内容追加到当天记录末尾，不删除、不覆盖已有内容
    if (this.fromTemplateId) {
      const tpl = store.getTemplate(this.fromTemplateId);
      this.fromTemplateId = '';
      if (tpl) {
        const added = this.appendTemplate(record, tpl);
        if (added) {
          record.completed = false; // 新增了未完成动作，训练状态自动回到未训练
          if (!record.title) record.title = tpl.name || '';
          store.saveLocalRecord(record);
          store.pushRecord(record);
          wx.showToast({ title: '已追加「' + tpl.name + '」' + added + ' 个动作', icon: 'none' });
        } else {
          wx.showToast({ title: '模板没有动作', icon: 'none' });
        }
      }
    }
    this.record = record;
    this.setData({
      title: record.title || '',
      remark: record.remark || '',
      dateTitle: this.buildTitle(date)
    });
    this.recompute();
  },

  // 云端结构 → 本地结构
  fromCloud(cloud) {
    return {
      id: cloud.record.id,
      date: cloud.record.date,
      title: cloud.record.title || (cloud.record.tags || []).join('·'),
      remark: cloud.record.remark || '',
      completed: !!cloud.record.completed,
      updatedAt: cloud.record.updatedAt || 0,
      dayActions: (cloud.dayActions || []).map((da) => ({
        id: da.id,
        actionId: da.actionId || '',
        snapshot: da.snapshot || { name: '未知动作', recordType: 'weight_reps' },
        seat: da.seat || '',
        handleType: da.handleType || (da.snapshot && da.snapshot.handleType) || '',
        sets: (da.sets || []).map((s) => ({
          id: s.id,
          setIndex: s.setIndex,
          weight: s.weight === null || s.weight === undefined ? '' : String(s.weight),
          reps: s.reps === null || s.reps === undefined ? '' : String(s.reps),
          done: !!s.done,
          remark: s.remark || ''
        }))
      }))
    };
  },

  // ---------- 保存（本地优先 + 防抖推送） ----------
  touch() {
    if (!this.record) return;
    store.saveLocalRecord(this.record);
    this.recompute();
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.doPush();
    }, 1200);
  },

  async doPush() {
    if (!this.record || !this.record.dayActions.length) {
      // 空记录仅本地存在，不推送
      if (this.data.saveStatus !== 'none') this.setData({ saveStatus: 'none' });
      return;
    }
    if (this.pushing) {
      this.repush = true;
      return;
    }
    this.pushing = true;
    this.setData({ saveStatus: 'saving' });
    const ok = await store.pushRecord(this.record);
    this.setData({ saveStatus: ok ? 'saved' : 'error' });
    this.pushing = false;
    if (this.repush) {
      this.repush = false;
      this.schedulePush();
    }
  },

  schedulePush() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.doPush();
    }, 800);
  },

  // ---------- 派生数据重算 ----------
  recompute() {
    const r = this.record;
    if (!r) return;
    const dayActions = r.dayActions.map((a) => ({
      ...a,
      seatChanged: !!a.seat && a.seat !== (a.snapshot.seat || ''),
      handleChanged: !!a.handleType && a.handleType !== (a.snapshot.handleType || ''),
      volume: cap.fmtVol(cap.actionVolume(a)),
      doneSets: cap.countDoneSets(a.sets),
      setsCount: (a.sets || []).length,
      thumb: (a.snapshot.imageFileIds && a.snapshot.imageFileIds[0]) || ''
    }));
    const doneSetCount = cap.countDoneSets(r.dayActions.reduce((arr, a) => arr.concat(a.sets || []), []));
    const totalSetCount = cap.countTotalSets(r.dayActions);
    const hasActions = r.dayActions.length > 0;
    // 训练状态仅由整日「完成训练 / 撤销完成」决定，单组完成按钮不改变状态
    const recordStatus = !hasActions ? '' : r.completed ? 'trained' : 'untrained';
    this.setData({
      dayActions,
      totalVolume: cap.fmtVol(cap.dayVolume(r.dayActions)),
      doneActionCount: cap.countDoneActions(r.dayActions),
      doneSetCount,
      totalSetCount,
      allDone: totalSetCount > 0 && doneSetCount === totalSetCount,
      completed: !!r.completed,
      uncountedHint: cap.hasUncounted(r.dayActions),
      recordStatus
    });
  },

  // ---------- 状态流转 ----------
  // 手动完成训练：必须所有训练组都已标记完成，完成后整日记录锁定
  finishTraining() {
    if (this.data.isFuture) {
      wx.showToast({ title: '未来日期不能标记为已训练', icon: 'none' });
      return;
    }
    if (!this.record || !this.record.dayActions.length) return;
    if (!this.data.totalSetCount) {
      wx.showToast({ title: '请先添加训练组', icon: 'none' });
      return;
    }
    if (!this.data.allDone) {
      wx.showToast({ title: '还有训练组未标记完成', icon: 'none' });
      return;
    }
    this.record.completed = true;
    this.touch();
    wx.showToast({ title: '已完成训练', icon: 'success' });
  },

  // 撤销完成：仅解除锁定，不改动各组完成状态
  undoFinish() {
    if (!this.record) return;
    this.record.completed = false;
    this.touch();
    wx.showToast({ title: '已撤销完成', icon: 'none' });
  },

  // ---------- 标题 / 备注 ----------
  onTitleInput(e) {
    if (this.isLocked()) return;
    this.record.title = e.detail.value;
    this.touch();
  },

  onRemark(e) {
    if (this.isLocked()) return;
    this.record.remark = e.detail.value;
    this.touch();
  },

  // ---------- 动作管理（左树右列表弹层） ----------
  openPicker() {
    if (this.isLocked()) return;
    const lib = store.getLibrary().filter((a) => !a.archived);
    this.pickerSource = lib;
    this.setData({ showPicker: true, pickerKeyword: '', pickerPart: '', pickerSelected: {}, partTree: store.getPartTree() });
    this.buildPickerList();
  },

  buildPickerList() {
    const kw = this.data.pickerKeyword.trim().toLowerCase();
    const { pickerPart, partTree } = this.data;
    const list = (this.pickerSource || []).filter((a) => {
      if (pickerPart && !matchParts(pickerPart, a.bodyParts, partTree)) return false;
      if (kw && a.name.toLowerCase().indexOf(kw) < 0) return false;
      return true;
    });
    this.setData({ pickerList: list });
  },

  onPickerKeyword(e) {
    this.setData({ pickerKeyword: e.detail.value }, () => this.buildPickerList());
  },

  onPickerTreeSelect(e) {
    const p = e.detail.label;
    this.setData({ pickerPart: this.data.pickerPart === p ? '' : p }, () => this.buildPickerList());
  },

  onPickerTreeChange(e) {
    store.setPartTree(e.detail.tree);
    this.setData({ partTree: store.getPartTree() }, () => this.buildPickerList());
  },

  onPickerTreeManagingChange(e) {
    this.setData({ pickerTreeManaging: e.detail.managing });
  },

  onPickerTap(e) {
    const id = e.detail.id;
    const sel = { ...this.data.pickerSelected };
    if (sel[id]) delete sel[id];
    else sel[id] = true;
    this.setData({ pickerSelected: sel });
  },

  onCreateFromPicker() {
    this.setData({ showPicker: false });
    wx.navigateTo({ url: '/pages/actionEdit/actionEdit?from=record' });
  },

  confirmPicker() {
    const sel = this.data.pickerSelected;
    const ids = Object.keys(sel).filter((k) => sel[k]);
    let added = 0;
    ids.forEach((id) => {
      if (this.addActionById(id)) added++;
    });
    this.setData({ showPicker: false });
    if (added) wx.showToast({ title: '已添加 ' + added + ' 个动作', icon: 'none' });
  },

  closePicker() {
    this.setData({ showPicker: false });
  },

  // 添加动作（从动作库生成快照），返回是否添加成功
  addActionById(id) {
    if (!this.record || this.isLocked()) return false;
    if (this.record.dayActions.some((a) => a.actionId === id)) return false;
    const action = store.findAction(id);
    if (!action) return false;
    this.record.dayActions.push({
      id: uuid(),
      actionId: action.id,
      snapshot: {
        name: action.name,
        imageFileIds: action.imageFileIds || [],
        gym: action.gym || '',
        handleType: action.handleType || '',
        seat: action.defaultSeat || '',
        recordType: action.recordType
      },
      seat: action.defaultSeat || '',
      handleType: action.handleType || '',
      sets: []
    });
    this.touch();
    return true;
  },

  onRemoveAction(e) {
    if (this.isLocked()) return;
    const ai = e.currentTarget.dataset.ai;
    const name = this.record.dayActions[ai].snapshot.name;
    wx.showModal({
      title: '删除动作',
      content: '将删除「' + name + '」及其全部训练组，确定？',
      confirmColor: '#E5484D',
      success: (res) => {
        if (!res.confirm) return;
        this.record.dayActions.splice(ai, 1);
        this.touch();
      }
    });
  },

  // ---------- 训练组 ----------
  addSet(e) {
    if (this.isLocked()) return;
    const ai = e.currentTarget.dataset.ai;
    this.record.dayActions[ai].sets.push({ id: uuid(), setIndex: 0, weight: '', reps: '', done: false, remark: '' });
    this.renumber(ai);
    this.touch();
  },

  copyLastSet(e) {
    if (this.isLocked()) return;
    const ai = e.currentTarget.dataset.ai;
    const sets = this.record.dayActions[ai].sets;
    if (!sets.length) {
      wx.showToast({ title: '暂无可复制的组', icon: 'none' });
      return;
    }
    const last = sets[sets.length - 1];
    sets.push({ id: uuid(), setIndex: 0, weight: last.weight, reps: last.reps, done: false, remark: last.remark });
    this.renumber(ai);
    this.touch();
  },

  renumber(ai) {
    this.record.dayActions[ai].sets.forEach((s, j) => (s.setIndex = j + 1));
  },

  // 批量建组
  openBatch(e) {
    if (this.isLocked()) return;
    const ai = e.currentTarget.dataset.ai;
    this.setData({ showBatch: true, batchAi: ai, batchCount: '3', batchWeight: '', batchReps: '' });
  },
  closeBatch() {
    this.setData({ showBatch: false });
  },
  onBatchCount(e) {
    this.setData({ batchCount: e.detail.value });
  },
  onBatchWeight(e) {
    this.setData({ batchWeight: e.detail.value });
  },
  onBatchReps(e) {
    this.setData({ batchReps: e.detail.value });
  },
  confirmBatch() {
    if (this.isLocked()) return;
    const { batchAi, batchCount, batchWeight, batchReps } = this.data;
    const n = Math.min(20, Math.max(1, parseInt(batchCount, 10) || 0));
    if (!n) {
      wx.showToast({ title: '请输入组数', icon: 'none' });
      return;
    }
    const sets = this.record.dayActions[batchAi].sets;
    for (let i = 0; i < n; i++) {
      sets.push({ id: uuid(), setIndex: 0, weight: batchWeight, reps: batchReps, done: false, remark: '' });
    }
    this.renumber(batchAi);
    this.setData({ showBatch: false });
    this.touch();
  },

  // set-row 事件
  onSetInput(e) {
    if (this.isLocked()) return;
    const { ai, si } = e.currentTarget.dataset;
    const { field, value } = e.detail;
    const set = this.record.dayActions[ai].sets[si];
    set[field] = value;
    // 输入过程中只重算汇总，不整体刷新列表（避免输入框光标跳动）
    const r = this.record;
    const dsc = cap.countDoneSets(r.dayActions.reduce((arr, a) => arr.concat(a.sets || []), []));
    const hasActions = r.dayActions.length > 0;
    const recordStatus = !hasActions ? '' : dsc > 0 ? 'trained' : 'untrained';
    this.setData({
      totalVolume: cap.fmtVol(cap.dayVolume(r.dayActions)),
      doneActionCount: cap.countDoneActions(r.dayActions),
      doneSetCount: dsc,
      uncountedHint: cap.hasUncounted(r.dayActions),
      recordStatus
    });
    store.saveLocalRecord(r);
    this.schedulePush();
  },

  onSetBlur(e) {
    if (this.isLocked()) return;
    const { ai, si } = e.currentTarget.dataset;
    const { field, value } = e.detail;
    const set = this.record.dayActions[ai].sets[si];
    let v = (value || '').trim();
    if (field === 'weight') {
      const m = v.match(/^\d*(\.\d{0,2})?/);
      v = m ? m[0] : '';
      if (parseFloat(v) <= 0) v = '';
    } else {
      v = v.replace(/[^\d]/g, '');
      if (parseInt(v, 10) <= 0) v = '';
    }
    set[field] = v;
    this.touch();
  },

  // 重量点击 → 计算器
  onWeightTap(e) {
    if (this.isLocked()) return;
    const { ai, si } = e.currentTarget.dataset;
    const a = parseInt(ai, 10);
    const s = parseInt(si, 10);
    const set = this.record.dayActions[a].sets[s];
    this.setData({ calcVisible: true, calcAi: a, calcSi: s, calcValue: set.weight || '' });
  },

  onCalcConfirm(e) {
    if (this.isLocked()) return;
    const { calcAi: ai, calcSi: si } = this.data;
    if (ai < 0 || si < 0) return;
    const v = (e.detail.value || '').trim();
    this.record.dayActions[ai].sets[si].weight = v;
    this.setData({ calcVisible: false, calcAi: -1, calcSi: -1, calcValue: '' });
    this.touch();
  },

  onCalcClose() {
    this.setData({ calcVisible: false, calcAi: -1, calcSi: -1, calcValue: '' });
  },

  onSetToggle(e) {
    if (this.isLocked()) return;
    if (this.data.isFuture) {
      wx.showToast({ title: '未来日期不能标记为已训练', icon: 'none' });
      return;
    }
    const { ai, si } = e.currentTarget.dataset;
    const set = this.record.dayActions[ai].sets[si];
    set.done = !set.done;
    this.touch();
  },

  onSetRemark(e) {
    if (this.isLocked()) return;
    const { ai, si } = e.currentTarget.dataset;
    const set = this.record.dayActions[ai].sets[si];
    wx.showModal({
      title: '组备注',
      editable: true,
      placeholderText: '如：临时调整档位等',
      content: set.remark || '',
      success: (res) => {
        if (res.cancel) return;
        set.remark = (res.content || '').trim();
        this.touch();
      }
    });
  },

  onSetCopy(e) {
    if (this.isLocked()) return;
    const { ai, si } = e.currentTarget.dataset;
    const sets = this.record.dayActions[ai].sets;
    const src = sets[si];
    sets.splice(si + 1, 0, { id: uuid(), setIndex: 0, weight: src.weight, reps: src.reps, done: false, remark: src.remark });
    this.renumber(ai);
    this.touch();
  },

  onSetRemove(e) {
    if (this.isLocked()) return;
    const { ai, si } = e.currentTarget.dataset;
    const sets = this.record.dayActions[ai].sets;
    const removed = sets.splice(si, 1)[0];
    this.renumber(ai);
    this.touch();
    if (this.undoTimer) clearTimeout(this.undoTimer);
    this.setData({ undo: { ai, si, set: removed }, undoText: '已删除第 ' + removed.setIndex + ' 组' });
    this.undoTimer = setTimeout(() => {
      this.setData({ undo: null, undoText: '' });
    }, 5000);
  },

  onUndo() {
    if (this.isLocked()) return;
    const u = this.data.undo;
    if (!u || !this.record) return;
    const sets = this.record.dayActions[u.ai] && this.record.dayActions[u.ai].sets;
    if (sets) {
      sets.splice(Math.min(u.si, sets.length), 0, u.set);
      this.renumber(u.ai);
      this.touch();
    }
    if (this.undoTimer) clearTimeout(this.undoTimer);
    this.setData({ undo: null, undoText: '' });
  },

  // ---------- 复制上次训练 ----------
  async copyLast(e) {
    if (this.isLocked()) return;
    const ai = e.currentTarget.dataset.ai;
    const act = this.record.dayActions[ai];
    try {
      const res = await api.record.lastAction({
        actionId: act.actionId || undefined,
        snapshotName: act.actionId ? undefined : act.snapshot.name,
        beforeDate: this.data.date
      });
      if (!res.found) {
        wx.showToast({ title: '暂无历史记录', icon: 'none' });
        return;
      }
      act.sets = (res.dayAction.sets || []).map((s) => ({
        id: uuid(),
        setIndex: 0,
        weight: s.weight === null || s.weight === undefined ? '' : String(s.weight),
        reps: s.reps === null || s.reps === undefined ? '' : String(s.reps),
        done: false,
        remark: s.remark || ''
      }));
      this.renumber(ai);
      this.touch();
      wx.showToast({ title: '已复制 ' + res.date.slice(5) + ' 的全部组', icon: 'none' });
    } catch (err) {
      wx.showToast({ title: '获取历史失败', icon: 'none' });
    }
  },

  // ---------- 座椅档位 / 把手类型 ----------
  onSeatInput(e) {
    if (this.isLocked()) return;
    const ai = e.currentTarget.dataset.ai;
    const seat = e.detail.value;
    const act = this.record.dayActions[ai];
    act.seat = seat;
    this.setData({
      ['dayActions[' + ai + '].seat']: seat,
      ['dayActions[' + ai + '].seatChanged']: !!seat && seat !== (act.snapshot.seat || '')
    });
    store.saveLocalRecord(this.record);
    this.schedulePush();
  },

  // 本次档位同步回动作库默认档位
  async syncSeat(e) {
    if (this.isLocked()) return;
    const ai = e.currentTarget.dataset.ai;
    const act = this.record.dayActions[ai];
    if (!act.actionId) {
      wx.showToast({ title: '该动作未关联动作库', icon: 'none' });
      return;
    }
    try {
      await api.action.update(act.actionId, { defaultSeat: act.seat });
      act.snapshot.seat = act.seat;
      this.recompute();
      this.touch();
      wx.showToast({ title: '已同步到动作库', icon: 'none' });
    } catch (err) {
      wx.showToast({ title: '同步失败', icon: 'none' });
    }
  },

  onHandleInput(e) {
    if (this.isLocked()) return;
    const ai = e.currentTarget.dataset.ai;
    const val = e.detail.value;
    const act = this.record.dayActions[ai];
    act.handleType = val;
    this.setData({
      ['dayActions[' + ai + '].handleType']: val,
      ['dayActions[' + ai + '].handleChanged']: !!val && val !== (act.snapshot.handleType || '')
    });
    store.saveLocalRecord(this.record);
    this.schedulePush();
  },

  // 本次把手类型同步回动作库默认值
  async syncHandle(e) {
    if (this.isLocked()) return;
    const ai = e.currentTarget.dataset.ai;
    const act = this.record.dayActions[ai];
    if (!act.actionId) {
      wx.showToast({ title: '该动作未关联动作库', icon: 'none' });
      return;
    }
    try {
      await api.action.update(act.actionId, { handleType: act.handleType });
      act.snapshot.handleType = act.handleType;
      this.recompute();
      this.touch();
      wx.showToast({ title: '已同步到动作库', icon: 'none' });
    } catch (err) {
      wx.showToast({ title: '同步失败', icon: 'none' });
    }
  },

  // ---------- 保存为模板 ----------
  onSaveAsTemplate() {
    if (!this.record || !this.record.dayActions.length) {
      wx.showToast({ title: '还没有动作，无法保存', icon: 'none' });
      return;
    }
    // 任何情况下都允许保存为模板：不要求训练组已完成
    // 弹出输入模板名称
    wx.showModal({
      title: '保存为模板',
      content: '',
      editable: true,
      placeholderText: '请输入模板名称，如：胸部 A',
      success: (res) => {
        if (res.cancel) return;
        const name = (res.content || '').trim();
        if (!name) {
          wx.showToast({ title: '请输入名称', icon: 'none' });
          return;
        }
        // 同名检查
        if (store.getTemplates().some((t) => t.name === name)) {
          wx.showModal({
            title: '名称已存在',
            content: '已有同名模板「' + name + '」，请修改名称。',
            showCancel: false
          });
          return;
        }
        const tpl = store.templateFromRecord(this.record, name);
        if (!tpl) {
          wx.showToast({ title: '还没有可保存的训练组', icon: 'none' });
          return;
        }
        store.saveTemplate(tpl);
        wx.showToast({ title: '已保存为模板', icon: 'success' });
      }
    });
  },

  // ---------- 删除整日 ----------
  onDeleteDay() {
    if (this.isLocked()) {
      wx.showToast({ title: '已完成训练，撤销后才能删除', icon: 'none' });
      return;
    }
    wx.showModal({
      title: '删除整日记录',
      content: '将删除该日全部动作与训练组，确定？',
      confirmColor: '#E5484D',
      success: async (res) => {
        if (!res.confirm) return;
        const rec = this.record;
        if (this.saveTimer) clearTimeout(this.saveTimer);
        store.deleteLocalRecord(rec.date);
        store.pushDeleteDay(rec.id, rec.date);
        this.record = null;
        wx.navigateBack();
      }
    });
  }
});
