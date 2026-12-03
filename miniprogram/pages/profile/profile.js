// 个人信息：头像选择 + 昵称进入更改昵称页；无保存按钮，返回时自动保存头像
const store = require('../../store/store');

Page({
  data: {
    avatar: '',
    nickname: ''
  },

  onLoad() {
    const u = store.getUser() || {};
    this.setData({ avatar: u.avatar || '', nickname: u.nickname || '' });
  },

  onShow() {
    // 昵称可能在「更改昵称」页已保存，回到本页时刷新
    const u = store.getUser() || {};
    if (u.nickname && u.nickname !== this.data.nickname) {
      this.setData({ nickname: u.nickname });
    }
  },

  onChooseAvatar(e) {
    const url = e.detail && e.detail.avatarUrl;
    if (url) this.setData({ avatar: url });
  },

  onEditNickname() {
    wx.navigateTo({ url: '/pages/nickname/nickname' });
  },

  onUnload() {
    // 返回时自动保存：头像若为本地临时路径说明有改动
    const avatar = this.data.avatar || '';
    if (avatar && avatar.indexOf('cloud://') !== 0) {
      store.saveProfile({ avatarTempPath: avatar }).catch((e) => {
        console.warn('[profile] 自动保存头像失败:', e && e.message);
      });
    }
  }
});
