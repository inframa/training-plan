const store = require('../../store/store');

// 时间戳 → YYYY-MM-DD
function fmtDate(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const p = (n) => (n < 10 ? '0' + n : '' + n);
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

// openid 脱敏：保留前 3 位和后 3 位
function maskOpenid(id) {
  if (!id) return '';
  if (id.length <= 6) return id;
  return id.slice(0, 3) + '***' + id.slice(-3);
}

Page({
  data: {
    openid: '',
    avatarUrl: '',
    nickname: '',
    trainingDays: 0,
    totalVolume: '0',
    syncStatus: '',
    lastLogin: '',
    consentAgreed: false
  },
  unsub: null,

  onLoad() {
    this.unsub = store.subscribe(() => this.refresh());
    store.ready().then(() => this.refresh());
  },

  onUnload() {
    if (this.unsub) this.unsub();
  },

  onShow() {
    if (store.isReady()) this.refresh();
  },

  async refresh() {
    const openid = store.getOpenid();
    // 累计训练天数：遍历 monthMarks
    const marks = store.state.monthMarks || {};
    let trainingDays = 0;
    let totalVol = 0;
    Object.keys(marks).forEach((ym) => {
      Object.keys(marks[ym]).forEach((d) => {
        const m = marks[ym][d];
        if (m && m.status === 'trained') trainingDays++;
        if (m && m.volume) totalVol += Number(m.volume) || 0;
      });
    });
    const cached = store.getUser() || {};
    const pendingCount =
      (store.state.pendingDates || []).length +
      (store.state.pendingActions || []).length +
      (store.state.pendingTemplates || []).length +
      (store.state.pendingPartTree ? 1 : 0);
    const patch = {
      openid: openid || '',
      openidMasked: maskOpenid(openid),
      trainingDays,
      totalVolume: totalVol.toLocaleString(),
      syncStatus: pendingCount ? ('待同步 ' + pendingCount + ' 条') : '已同步',
      lastLogin: fmtDate(cached.lastSyncAt),
      consentAgreed: store.hasAgreedConsent(),
      avatarUrl: cached.avatar || '',
      nickname: cached.nickname || ''
    };
    this.setData(patch);
  },

  onEditProfile() {
    wx.navigateTo({ url: '/pages/profile/profile' });
  },

  onCopyOpenid() {
    if (!this.data.openid) {
      wx.showToast({ title: '暂无 openid', icon: 'none' });
      return;
    }
    wx.setClipboardData({
      data: this.data.openid,
      success: () => wx.showToast({ title: 'openid 已复制', icon: 'none' })
    });
  },

  onManagePartTree() {
    wx.navigateTo({ url: '/pages/actionLibrary/actionLibrary' });
  },

  onRetrySync() {
    store.retryAll();
    wx.showToast({ title: '同步中…', icon: 'none' });
  },

  onClearCache() {
    wx.showModal({
      title: '清除本地缓存',
      content: '仅清除本地待同步队列，不影响云端已保存的数据。确定？',
      confirmColor: '#E5484D',
      success: (res) => {
        if (!res.confirm) return;
        try {
          wx.clearStorageSync();
          wx.showToast({ title: '已清除，请重启小程序', icon: 'none' });
        } catch (e) {
          wx.showToast({ title: '清除失败', icon: 'none' });
        }
      }
    });
  },

  onFeedback() {
    wx.navigateTo({ url: '/pages/feedback/feedback' });
  },

  // 彩蛋：连续点版本号 7 次进入管理后台（无弹窗提示）
  _aboutTaps: 0,
  _aboutTimer: null,
  onAbout() {
    this._aboutTaps++;
    if (this._aboutTimer) clearTimeout(this._aboutTimer);
    this._aboutTimer = setTimeout(() => { this._aboutTaps = 0; }, 2000);
    if (this._aboutTaps >= 7) {
      this._aboutTaps = 0;
      wx.navigateTo({ url: '/pages/admin/admin' });
    }
  },

  // ---------- 协议入口 ----------
  onViewTerms() {
    wx.navigateTo({ url: '/pages/terms/terms' });
  },

  onViewPrivacy() {
    wx.navigateTo({ url: '/pages/privacy/privacy' });
  },

  onReshowConsent() {
    if (this.data.consentAgreed) {
      wx.showModal({
        title: '撤回协议同意',
        content: '撤回后将退出登录，需重新同意协议并登录才能继续使用。确定撤回吗？',
        confirmText: '撤回并退出',
        confirmColor: '#e64340',
        cancelText: '再想想',
        success: (res) => {
          if (!res.confirm) return;
          store.logout();
          wx.reLaunch({ url: '/pages/login/login' });
        }
      });
    }
  }
});
