const store = require('../../store/store');
const { uuid } = require('../../utils/uuid');
const { matchParts } = require('../../utils/parts');

Page({
  data: {
    name: '',
    dayActions: [],
    showPicker: false,
    pickerKeyword: '',
    pickerPart: '',
    partTree: [],
    pickerList: [],
    pickerSelected: {}
  },

  onLoad() {
    store.ready().then(() => {
      this.setData({ partTree: store.getPartTree() });
    });
  },

  onNameInput(e) {
    this.setData({ name: e.detail.value });
  },

  // ---------- 动作选择弹层 ----------
  openPicker() {
    const lib = store.getLibrary().filter((a) => !a.archived);
    this.pickerSource = lib;
    this.setData({
      showPicker: true,
      pickerKeyword: '',
      pickerPart: '',
      pickerSelected: {},
      partTree: store.getPartTree()
    });
    this.buildPickerList();
  },

  buildPickerList() {
    const kw = (this.data.pickerKeyword || '').trim().toLowerCase();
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

  // 分类树筛选（再点一次取消）
  onPickerTreeSelect(e) {
    const p = e.detail.label;
    this.setData({ pickerPart: this.data.pickerPart === p ? '' : p }, () => this.buildPickerList());
  },

  onPickerTap(e) {
    const id = e.detail.id;
    if (!id) return;
    const sel = { ...this.data.pickerSelected };
    if (sel[id]) delete sel[id];
    else sel[id] = true;
    this.setData({ pickerSelected: sel });
  },

  confirmPicker() {
    const sel = this.data.pickerSelected;
    const ids = Object.keys(sel).filter((k) => sel[k]);
    const actions = this.data.dayActions.slice();
    ids.forEach((id) => {
      const action = store.findAction(id);
      if (!action) return;
      actions.push({
        id: uuid(),
        actionId: action.id,
        snapshot: {
          name: action.name,
          recordType: action.recordType || 'weight_reps'
        },
        sets: [{ weight: '', reps: '' }]
      });
    });
    this.setData({ showPicker: false, dayActions: actions });
  },

  closePicker() {
    this.setData({ showPicker: false });
  },

  // ---------- 动作管理 ----------
  onRemoveAction(e) {
    const ai = e.currentTarget.dataset.ai;
    const actions = this.data.dayActions.slice();
    actions.splice(ai, 1);
    this.setData({ dayActions: actions });
  },

  // ---------- 组管理 ----------
  onAddSet(e) {
    const ai = e.currentTarget.dataset.ai;
    const actions = this.data.dayActions.slice();
    const sets = (actions[ai].sets || []).slice();
    const last = sets[sets.length - 1] || {};
    sets.push({ weight: last.weight || '', reps: last.reps || '' });
    actions[ai] = { ...actions[ai], sets };
    this.setData({ dayActions: actions });
  },

  onRemoveSet(e) {
    const { ai, si } = e.currentTarget.dataset;
    const actions = this.data.dayActions.slice();
    const sets = actions[ai].sets.slice();
    sets.splice(si, 1);
    if (!sets.length) {
      wx.showToast({ title: '至少保留一组', icon: 'none' });
      return;
    }
    actions[ai] = { ...actions[ai], sets };
    this.setData({ dayActions: actions });
  },

  onSetWeight(e) {
    const { ai, si } = e.currentTarget.dataset;
    const actions = this.data.dayActions.slice();
    actions[ai] = { ...actions[ai], sets: actions[ai].sets.slice() };
    actions[ai].sets[si] = { ...actions[ai].sets[si], weight: e.detail.value };
    this.setData({ dayActions: actions });
  },

  onSetReps(e) {
    const { ai, si } = e.currentTarget.dataset;
    const actions = this.data.dayActions.slice();
    actions[ai] = { ...actions[ai], sets: actions[ai].sets.slice() };
    actions[ai].sets[si] = { ...actions[ai].sets[si], reps: e.detail.value };
    this.setData({ dayActions: actions });
  },

  // ---------- 保存 ----------
  onSave() {
    const { name, dayActions } = this.data;
    if (!name.trim()) {
      wx.showToast({ title: '请输入模板名称', icon: 'none' });
      return;
    }
    if (!dayActions.length) {
      wx.showToast({ title: '请至少添加一个动作', icon: 'none' });
      return;
    }
    // 同名检查
    const exists = store.getTemplates().some((t) => t.name === name.trim());
    if (exists) {
      wx.showModal({
        title: '名称已存在',
        content: '已有同名模板「' + name.trim() + '」，请修改名称后再保存。',
        showCancel: false
      });
      return;
    }
    const tpl = store.saveTemplate({
      id: uuid(),
      name: name.trim(),
      createdAt: Date.now(),
      lastUsedAt: 0,
      dayActions: dayActions.map((a) => ({
        actionId: a.actionId || '',
        snapshot: a.snapshot || { name: '未知动作', recordType: 'weight_reps' },
        seat: a.seat || '',
        handleType: a.handleType || '',
        sets: (a.sets || []).map((s) => ({ weight: s.weight || '', reps: s.reps || '' }))
      }))
    });
    wx.showToast({ title: '模板已保存', icon: 'success' });
    setTimeout(() => wx.navigateBack(), 800);
  }
});
