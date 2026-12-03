// 编辑个人资料：头像 / 昵称（提交后由云函数自动内容审核）
const store = require('../../store/store');

Page({
  data: {
    avatar: '',
    nickname: '',
    saving: false,
    error: ''
  },

  onLoad() {
    const u = store.getUser() || {};
    this.setData({ avatar: u.avatar || '', nickname: u.nickname || '' });
  },

  onChooseAvatar(e) {
    const url = e.detail && e.detail.avatarUrl;
    if (url) this.setData({ avatar: url, error: '' });
  },

  onNicknameInput(e) {
    this.setData({ nickname: ((e.detail && e.detail.value) || '').trim(), error: '' });
  },

  async onSave() {
    if (this.data.saving) return;
    const nickname = (this.data.nickname || '').trim();
    if (!nickname) {
      this.setData({ error: '请填写昵称' });
      return;
    }
    this.setData({ saving: true, error: '' });
    wx.showLoading({ title: '审核保存中…' });
    try {
      await store.saveProfile({ nickname, avatarTempPath: this.data.avatar });
      wx.hideLoading();
      wx.showToast({ title: '已保存', icon: 'success' });
      setTimeout(() => wx.navigateBack(), 400);
    } catch (e) {
      wx.hideLoading();
      const msg = (e && e.message) || '保存失败，请重试';
      this.setData({ saving: false, error: msg });
      wx.showToast({ title: msg, icon: 'none' });
    }
  }
});
