// 登录页：未同意协议或未登录时拦截在此；首次登录引导完善头像/昵称（自动审核），之后直接进入主页
const store = require('../../store/store');
const imageUtil = require('../../utils/image');

Page({
  data: {
    loading: false,
    step: 'consent', // consent | profile
    needConsent: true,
    error: '',
    profileNickname: '',
    profileAvatar: '',
    profileError: '',
    savingProfile: false
  },
  unsub: null,
  entered: false,

  onLoad() {
    this.unsub = store.subscribe(() => this.afterLoginState());
  },

  onUnload() {
    if (this.unsub) this.unsub();
  },

  onShow() {
    if (!store.isReady()) this.setData({ loading: true });
    store.ready().then(() => this.afterLoginState());
  },

  // 根据登录态切换页面：未登录 → 协议/错误；已登录 → 首次完善资料或直接进入主页
  afterLoginState() {
    if (this.entered) return;
    if (!store.isLoggedIn()) {
      this.setData({
        loading: false,
        needConsent: store.state.needConsent,
        error: store.state.loginFailed ? '登录失败，请检查网络后重试' : ''
      });
      return;
    }
    // 已登录：已有头像/昵称或曾跳过 → 直接进入；否则（首次）引导完善资料
    const user = store.getUser() || {};
    if (user.nickname || user.avatar || user.profilePromptedAt) {
      this.setData({ loading: false });
      this.enterApp();
      return;
    }
    this.setData({
      loading: false,
      step: 'profile',
      profileNickname: user.nickname || '',
      profileAvatar: user.avatar || '',
      profileError: ''
    });
  },

  enterApp() {
    if (this.entered) return;
    this.entered = true;
    this.setData({ loading: false });
    wx.switchTab({ url: '/pages/calendar/calendar' });
  },

  // 同意协议并登录
  async onAgreeLogin() {
    if (this.data.loading) return;
    this.setData({ loading: true, error: '' });
    store.markAgreedConsent();
    store.resetForConsent();
    await store.ready();
    this.setData({ loading: false });
    this.afterLoginState();
  },

  // 登录失败后重试
  async onRetry() {
    if (this.data.loading) return;
    this.setData({ loading: true, error: '' });
    await store.relogin();
    this.setData({ loading: false });
    this.afterLoginState();
  },

  // ---------- 头像 / 昵称完善（仅首次登录）----------
  onChooseAvatar(e) {
    const avatarUrl = e.detail && e.detail.avatarUrl;
    if (avatarUrl) this.setData({ profileAvatar: avatarUrl, profileError: '' });
  },

  onNicknameInput(e) {
    this.setData({ profileNickname: ((e.detail && e.detail.value) || '').trim(), profileError: '' });
  },

  async onSaveProfile() {
    if (this.data.savingProfile) return;
    const nickname = (this.data.profileNickname || '').trim();
    if (!nickname) {
      this.setData({ profileError: '请填写昵称' });
      return;
    }
    this.setData({ savingProfile: true, profileError: '' });
    wx.showLoading({ title: '审核保存中…' });
    try {
      const openid = store.getOpenid();
      const payload = { nickname };
      // 头像：压缩到 ≤1MB（imgSecCheck 限制）→ 上传云存储 → 云函数端审核
      const avatar = this.data.profileAvatar || '';
      if (avatar && avatar.indexOf('cloud://') !== 0 && openid) {
        const compressed = await imageUtil.compressOne(avatar);
        const m = (compressed || '').match(/\.(\w+)$/);
        let ext = (m && m[1] || 'jpg').toLowerCase();
        if (!['jpg', 'jpeg', 'png'].includes(ext)) ext = 'jpg';
        const up = await wx.cloud.uploadFile({
          cloudPath: 'user-avatars/' + openid + '.' + ext,
          filePath: compressed
        });
        payload.avatar = up.fileID;
        payload.avatarType = ext === 'png' ? 'image/png' : 'image/jpeg';
      }
      // updateProfile 内部做内容安全自动审核；违规会 reject，不进入主页
      await store.updateProfile(payload);
      wx.hideLoading();
      wx.showToast({ title: '已保存', icon: 'success' });
      this.enterApp();
    } catch (e) {
      wx.hideLoading();
      this.setData({ savingProfile: false });
      const msg = (e && e.message) || '保存失败，请重试';
      this.setData({ profileError: msg });
      wx.showToast({ title: msg, icon: 'none' });
    }
  },

  // 跳过完善资料：打标后不再提示
  async onSkipProfile() {
    if (this.data.savingProfile) return;
    this.setData({ savingProfile: true, profileError: '' });
    try {
      await store.updateProfile({ skip: true });
      this.enterApp();
    } catch (e) {
      this.setData({ savingProfile: false });
      wx.showToast({ title: '操作失败，请重试', icon: 'none' });
    }
  },

  onDisagree() {
    wx.showModal({
      title: '提示',
      content: '未同意协议将无法使用本小程序，确定退出吗？',
      confirmText: '退出',
      confirmColor: '#e5484d',
      success: (res) => {
        if (!res.confirm) return;
        wx.exitMiniProgram({
          fail: () => wx.showToast({ title: '请手动关闭小程序', icon: 'none' })
        });
      }
    });
  },

  onViewTerms() {
    wx.navigateTo({ url: '/pages/terms/terms' });
  },

  onViewPrivacy() {
    wx.navigateTo({ url: '/pages/privacy/privacy' });
  }
});
