// 动作详情：器械信息、最近一次训练、复制/归档/删除/编辑
const store = require('../../store/store');
const api = require('../../api/index');
const { uuid } = require('../../utils/uuid');
const { RECORD_TYPE_LABEL } = require('../../utils/constants');
const { tempFileURLs } = require('../../utils/image');

Page({
  data: {
    id: '',
    action: null,
    typeLabel: '',
    viewUrls: [],
    historyList: [],
    historyError: false,
    showHistorySheet: false,
    histItems: [],
    histPage: 0,
    histHasMore: false,
    histLoading: false,
    histError: false,
    histTotal: 0,
    histPages: [],
    histStart: '',
    histEnd: '',
    fields: []
  },
  unsub: null,

  onLoad(options) {
    this.setData({ id: options.id || '' });
    this.unsub = store.subscribe(() => this.refresh());
    store.ready().then(() => this.refresh());
  },

  onUnload() {
    if (this.unsub) this.unsub();
  },

  refresh() {
    const action = store.findAction(this.data.id);
    if (!action) {
      this.setData({ action: null });
      return;
    }
    const fields = [
      ['健身房', action.gym],
      ['把手类型', action.handleType],
      ['默认座椅档位', action.defaultSeat],
      ['其他设置', action.otherSettings],
      ['备注', action.remark]
    ].filter((x) => x[1]);
    this.setData({
      action,
      typeLabel: RECORD_TYPE_LABEL[action.recordType] || '',
      fields
    });
    if (action.imageFileIds && action.imageFileIds.length) {
      tempFileURLs(action.imageFileIds).then((urls) => this.setData({ viewUrls: urls }));
    } else {
      this.setData({ viewUrls: [] });
    }
    this.loadHistory();
  },

  historyQuery(page, filtered) {
    const action = this.data.action || {};
    const q = { actionId: this.data.id, snapshotName: action.name || '', page, pageSize: 5 };
    if (filtered) {
      if (this.data.histStart) q.startDate = this.data.histStart;
      if (this.data.histEnd) q.endDate = this.data.histEnd;
    }
    return q;
  },

  formatHistory(res) {
    return (res.items || []).map((it) => ({
      ...it,
      setsText: (it.sets || [])
        .map((s) => (s.weight != null ? s.weight + 'kg×' : '') + (s.reps != null ? s.reps + '次' : ''))
        .join('，')
    }));
  },

  // 卡片预览：最近 5 条
  async loadHistory() {
    if (this._historyLoading) return;
    this._historyLoading = true;
    try {
      const res = await api.record.actionHistory(this.historyQuery(0, false));
      this.setData({ historyList: this.formatHistory(res), historyError: false });
    } catch (e) {
      this.setData({ historyList: [], historyError: true });
    } finally {
      this._historyLoading = false;
    }
  },

  onRetryHistory() {
    this.loadHistory();
  },

  // ---------- 训练历史详情弹窗：按日期分页，一页 5 条 ----------
  openHistory() {
    this.setData({
      showHistorySheet: true,
      histItems: [],
      histPage: 0,
      histHasMore: false,
      histError: false,
      histTotal: 0,
      histPages: [],
      histStart: '',
      histEnd: ''
    });
    this.loadHistoryPage(0);
  },

  closeHistory() {
    this.setData({ showHistorySheet: false });
  },

  async loadHistoryPage(page) {
    if (this._histLoading) return;
    this._histLoading = true;
    this.setData({ histLoading: true, histError: false });
    try {
      const res = await api.record.actionHistory(this.historyQuery(page, true));
      const total = res.total || 0;
      this.setData({
        histItems: this.formatHistory(res),
        histPage: page,
        histHasMore: !!res.hasMore,
        histTotal: total,
        histPages: this.buildHistPages(page, total),
        histLoading: false
      });
    } catch (e) {
      this.setData({ histLoading: false, histError: true });
    } finally {
      this._histLoading = false;
    }
  },

  // 生成页码：总数 ≤7 全部展示，否则首尾 + 当前页附近，中间以省略号连接
  buildHistPages(page, total) {
    const totalPages = Math.max(1, Math.ceil(total / 5));
    const pages = [];
    if (totalPages <= 7) {
      for (let i = 0; i < totalPages; i++) {
        pages.push({ key: 'p' + i, label: i + 1, page: i, active: i === page });
      }
      return pages;
    }
    const nums = Array.from(new Set([0, totalPages - 1, page - 1, page, page + 1]))
      .filter((n) => n >= 0 && n < totalPages)
      .sort((a, b) => a - b);
    let prev = -1;
    nums.forEach((n) => {
      if (n - prev > 1) pages.push({ key: 'd' + n, dots: true });
      pages.push({ key: 'p' + n, label: n + 1, page: n, active: n === page });
      prev = n;
    });
    return pages;
  },

  onHistPrev() {
    if (this.data.histPage > 0) this.loadHistoryPage(this.data.histPage - 1);
  },

  onHistNext() {
    if (this.data.histHasMore) this.loadHistoryPage(this.data.histPage + 1);
  },

  onHistPageTap(e) {
    const p = Number(e.currentTarget.dataset.page);
    if (!isNaN(p) && p !== this.data.histPage) this.loadHistoryPage(p);
  },

  // ---------- 日期筛选 ----------
  onHistStartChange(e) {
    const v = e.detail.value;
    if (this.data.histEnd && v > this.data.histEnd) {
      wx.showToast({ title: '开始日期不能晚于结束日期', icon: 'none' });
      return;
    }
    this.setData({ histStart: v });
    this.loadHistoryPage(0);
  },

  onHistEndChange(e) {
    const v = e.detail.value;
    if (this.data.histStart && v < this.data.histStart) {
      wx.showToast({ title: '结束日期不能早于开始日期', icon: 'none' });
      return;
    }
    this.setData({ histEnd: v });
    this.loadHistoryPage(0);
  },

  onHistClearDate() {
    this.setData({ histStart: '', histEnd: '' });
    this.loadHistoryPage(0);
  },

  onPreview() {
    if (!this.data.viewUrls.length) return;
    wx.previewImage({ urls: this.data.viewUrls });
  },

  onEdit() {
    wx.navigateTo({ url: '/pages/actionEdit/actionEdit?id=' + this.data.id });
  },

  async onCopy() {
    const newId = uuid();
    const src = this.data.action;
    const applyLocal = () => {
      if (!src) return null;
      const now = Date.now();
      const copy = { ...src, id: newId, name: src.name + ' 副本', archived: false, lastUsedAt: now, createdAt: now, updatedAt: now };
      store.upsertAction(copy);
      return copy;
    };
    try {
      await api.action.copy(this.data.id, newId);
      applyLocal();
      wx.showToast({ title: '已复制' });
      wx.navigateTo({ url: '/pages/actionDetail/actionDetail?id=' + newId });
    } catch (err) {
      if (err.code === 4001 && src) {
        const copy = applyLocal();
        store.queueActionOp('create', newId, copy);
        wx.showToast({ title: '已复制，稍后自动同步', icon: 'none' });
        wx.navigateTo({ url: '/pages/actionDetail/actionDetail?id=' + newId });
      } else {
        wx.showToast({ title: err.message || '复制失败', icon: 'none' });
      }
    }
  },

  onArchive() {
    const action = this.data.action;
    const archived = !action.archived;
    store.upsertAction({ ...action, archived });
    api.action.archive(this.data.id, archived).catch(() => store.queueActionOp('update', this.data.id, { ...action, archived }));
    this.refresh();
  },

  onDelete() {
    wx.showModal({
      title: '删除动作',
      content: '删除后历史记录中的快照仍会保留，确定删除？',
      confirmColor: '#E5484D',
      success: async (res) => {
        if (!res.confirm) return;
        const action = this.data.action;
        store.removeAction(this.data.id);
        try {
          await api.action.remove(this.data.id);
        } catch (err) {
          store.queueActionOp('delete', this.data.id);
        }
        if (action) api.image.deleteFiles(action.imageFileIds);
        wx.navigateBack();
      }
    });
  },

  // 用该动作记录一次今天的训练
  onUse() {
    wx.navigateTo({ url: '/pages/trainRecord/trainRecord?date=' + require('../../utils/date').todayStr() });
  }
});

