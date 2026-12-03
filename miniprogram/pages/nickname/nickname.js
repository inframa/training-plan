// 更改昵称：微信风格输入页，保存时走内容安全审核
const store = require('../../store/store');

Page({
  data: {
    nickname: '',
    saving: false,
    error: ''
  },

  onLoad() {
    const u = store.getUser() || {};
    this.setData({ nickname: u.nickname || '' });
  },

  onInput(e) {
    this.setData({ nickname: ((e.detail && e.detail.value) || '').trim(), error: '' });
  },

  async onSave() {
    if (this.data.saving) return;
    const nickname = (this.data.nickname || '').trim();
    if (!nickname) {
      this.setData({ error: '昵称不能为空' });
      return;
    }
    this.setData({ saving: true, error: '' });
    wx.showLoading({ title: '审核保存中…' });
    try {
      await store.saveProfile({ nickname });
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
