const store = require('../../store/store');
const { uuid } = require('../../utils/uuid');

Page({
  data: {
    id: '',
    name: '',
    dayActions: [],
    actionCount: 0,
    setCount: 0,
    editing: false
  },

  onLoad(options) {
    const id = options.id || '';
    if (!id) {
      wx.showToast({ title: '模板不存在', icon: 'none' });
      setTimeout(() => wx.navigateBack(), 1000);
      return;
    }
    this.id = id;
    this.load();
  },

  load() {
    const tpl = store.getTemplate(this.id);
    if (!tpl) {
      wx.showToast({ title: '模板已删除', icon: 'none' });
      setTimeout(() => wx.navigateBack(), 1000);
      return;
    }
    const actions = (tpl.dayActions || []).map((a, ai) => ({
      ...a,
      _ai: ai,
      sets: (a.sets || []).map((s, si) => ({ ...s, _si: si }))
    }));
    const totalSets = actions.reduce((sum, a) => sum + (a.sets || []).length, 0);
    wx.setNavigationBarTitle({ title: tpl.name || '计划模板' });
    this.setData({
      id: tpl.id,
      name: tpl.name || '',
      dayActions: actions,
      actionCount: actions.length,
      setCount: totalSets
    });
  },

  // 编辑/完成切换
  toggleEdit() {
    this.setData({ editing: !this.data.editing });
  },

  // 保存编辑
  onSave() {
    const { id, name, dayActions } = this.data;
    if (!name.trim()) {
      wx.showToast({ title: '请输入模板名称', icon: 'none' });
      return;
    }
    // 清理临时字段
    const cleanActions = dayActions.map((a) => ({
      actionId: a.actionId || '',
      snapshot: a.snapshot || { name: '未知动作', recordType: 'weight_reps' },
      seat: a.seat || '',
      handleType: a.handleType || '',
      sets: (a.sets || []).map((s) => ({
        weight: s.weight || '',
        reps: s.reps || ''
      }))
    }));
    const tpl = store.getTemplate(id);
    if (!tpl) return;
    store.saveTemplate({
      ...tpl,
      name: name.trim(),
      dayActions: cleanActions
    });
    wx.showToast({ title: '已保存', icon: 'success' });
    this.setData({ editing: false });
    this.load();
  },

  onNameInput(e) {
    this.setData({ name: e.detail.value });
  },

  // 某组目标修改
  onSetWeight(e) {
    const { ai, si } = e.currentTarget.dataset;
    this.setData({ [`dayActions[${ai}].sets[${si}].weight`]: e.detail.value });
  },
  onSetReps(e) {
    const { ai, si } = e.currentTarget.dataset;
    this.setData({ [`dayActions[${ai}].sets[${si}].reps`]: e.detail.value });
  },

  // 增删组
  onAddSet(e) {
    const { ai } = e.currentTarget.dataset;
    const sets = this.data.dayActions[ai].sets.slice();
    const last = sets[sets.length - 1] || {};
    sets.push({ weight: last.weight || '', reps: last.reps || '' });
    this.setData({ [`dayActions[${ai}].sets`]: sets });
  },
  onRemoveSet(e) {
    const { ai, si } = e.currentTarget.dataset;
    const sets = this.data.dayActions[ai].sets.slice();
    sets.splice(si, 1);
    this.setData({ [`dayActions[${ai}].sets`]: sets });
  },

  // 开始训练
  onStart() {
    store.useTemplate(this.data.id);
    wx.redirectTo({
      url: '/pages/trainRecord/trainRecord?fromTemplate=' + encodeURIComponent(this.data.id)
    });
  },

  // 删除模板
  onDelete() {
    wx.showModal({
      title: '删除模板',
      content: '确定删除「' + this.data.name + '」？已开始的训练和历史成绩不受影响。',
      confirmColor: '#E5484D',
      success: (res) => {
        if (!res.confirm) return;
        store.deleteTemplate(this.data.id);
        wx.showToast({ title: '已删除', icon: 'none' });
        setTimeout(() => wx.navigateBack(), 800);
      }
    });
  }
});
