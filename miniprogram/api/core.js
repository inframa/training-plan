// 云函数调用基础封装
// 统一响应结构 { code, message, data }，code=0 成功
// 网络异常统一映射为 code=4001，由上层进入离线缓存重试

// 未登录（未同意协议 / 登录失败）时禁止业务云函数调用，保证不产生任何云端数据
let cloudEnabled = false;

function setCloudEnabled(v) {
  cloudEnabled = !!v;
}

function callCloud(name, data) {
  return new Promise((resolve, reject) => {
    // login 云函数是登录入口，始终放行；其余接口必须登录后才能调用
    if (!cloudEnabled && name !== 'login') {
      reject({ code: 4001, message: '未登录' });
      return;
    }
    wx.cloud
      .callFunction({ name, data })
      .then((r) => {
        const res = r && r.result;
        if (res && res.code === 0) {
          resolve(res.data);
        } else {
          reject({
            code: (res && res.code) || 3001,
            message: (res && res.message) || '服务异常'
          });
        }
      })
      .catch((err) => {
        reject({ code: 4001, message: '网络异常', detail: err });
      });
  });
}

module.exports = { callCloud, setCloudEnabled };
