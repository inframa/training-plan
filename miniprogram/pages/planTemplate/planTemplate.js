const store = require('../../store/store');
const { todayStr, weekDayCN } = require('../../utils/date');

Page({
  data: {
    myTemplates: [],
    emptyHint: '',
    startSheetVisible: false,
    startTemplateId: '',
    startDate: '',
    startWeek: ''
  },

  unsub: null,

  onLoad() {
    this.unsub = store.subscribe(() => this.load());
    store.ready().then(() => this.load());
  },

  onUnload() {
    if (this.unsub) this.unsub();
  },

  onShow() {
    if (store.isReady()) this.load();
  },

  load() {
    const list = store.getTemplates();
    const items = list.map((t) => {
      const actions = t.dayActions || [];
      const totalSets = actions.reduce((sum, a) => sum + (a.sets || []).length, 0);
      return {
        id: t.id,
        name: t.name || '未命名模板',
        actionCount: actions.length,
        setCount: totalSets,
        preview: actions.slice(0, 2).map((a) => a.snapshot && a.snapshot.name).filter(Boolean).join(' · ')
      };
    });
    this.setData({
      myTemplates: items,
      emptyHint: '把一次训练存为模板，下次就能直接用'
    });
  },

  // 开始训练 → 先选择训练日期
  onStart(e) {
    const id = e.currentTarget.dataset.id;
    const tpl = store.getTemplate(id);
    if (!tpl) {
      wx.showToast({ title: '模板不存在', icon: 'none' });
      return;
    }
    const today = todayStr();
    this.setData({
      startSheetVisible: true,
      startTemplateId: id,
      startDate: today,
      startWeek: weekDayCN(today)
    });
  },

  closeStartSheet() {
    this.setData({ startSheetVisible: false });
  },

  onStartDateChange(e) {
    const date = e.detail.value;
    this.setData({ startDate: date, startWeek: weekDayCN(date) });
  },

  onStartToday() {
    const today = todayStr();
    this.setData({ startDate: today, startWeek: weekDayCN(today) });
  },

  // 确认日期 → 模板动作追加到该日训练记录
  confirmStart() {
    const id = this.data.startTemplateId;
    const tpl = store.useTemplate(id);
    if (!tpl) {
      wx.showToast({ title: '模板不存在', icon: 'none' });
      return;
    }
    const date = this.data.startDate;
    this.setData({ startSheetVisible: false });
    wx.navigateTo({
      url: '/pages/trainRecord/trainRecord?date=' + encodeURIComponent(date)
        + '&fromTemplate=' + encodeURIComponent(id)
    });
  },

  // 查看/编辑模板详情
  onDetail(e) {
    const id = e.currentTarget.dataset.id;
    wx.navigateTo({
      url: '/pages/planDetail/planDetail?id=' + encodeURIComponent(id)
    });
  },

  // 从空白新建模板
  onCreateTemplate() {
    wx.navigateTo({ url: '/pages/planEditor/planEditor' });
  }
});
