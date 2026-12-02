// 登录接口：云函数自动换取 openid
const { callCloud } = require('./core');

function login() {
  return callCloud('login', {});
}

// 更新用户资料（头像 / 昵称），云函数端会做内容安全自动审核
function updateProfile(payload) {
  return callCloud('login', { action: 'updateProfile', payload: payload || {} });
}

module.exports = { login, updateProfile };
