const store = require('../../store/store');
const dateUtil = require('../../utils/date');

const DEFAULT_AVATAR = ''; // 未设置时的默认头像，空则显示文字头像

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
    const patch = {
      openid: openid || '',
      trainingDays,
      totalVolume: totalVol.toLocaleString(),
      syncStatus: store.state.pendingDates && store.state.pendingDates.length
        ? ('待同步 ' + store.state.pendingDates.length + ' 条')
        : '已同步',
      lastLogin: dateUtil.todayStr(),
      consentAgreed: store.hasAgreedConsent()
    };
    // 读取用户资料（头像 + 昵称）
    if (openid) {
      try {
        const db = wx.cloud.database();
        const res = await db.collection('user').where({ _openid: openid }).limit(1).get();
        if (res.data && res.data[0]) {
          if (res.data[0].avatar) patch.avatarUrl = res.data[0].avatar;
          if (res.data[0].nickname) patch.nickname = res.data[0].nickname;
        }
      } catch (e) { /* 忽略 */ }
    }
    // 云端读取失败时回退到登录时缓存的资料
    const cached = store.getUser();
    if (cached) {
      if (!patch.avatarUrl && cached.avatar) patch.avatarUrl = cached.avatar;
      if (!patch.nickname && cached.nickname) patch.nickname = cached.nickname;
    }
    this.setData(patch);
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
