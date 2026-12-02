// 登录：云函数自动换取 openid，写入/更新 user 集合；
// updateProfile：更新头像 / 昵称，写入前调用微信内容安全 API 自动审核（无需人工审核）
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

// 内容安全审核违规错误码
const RISK_ERRCODE = 87014;

// 更新用户资料：先审核再写库；违规 → 拦截并删除已上传的违规头像
async function updateProfile(OPENID, payload) {
  payload = payload || {};
  const data = {};
  if (payload.skip) {
    // 用户选择跳过：打标后不再提示完善资料
    data.profilePromptedAt = Date.now();
  } else {
    ['avatar', 'nickname'].forEach((k) => {
      if (payload[k] !== undefined && payload[k] !== null && payload[k] !== '') data[k] = payload[k];
    });
  }
  if (!Object.keys(data).length) {
    return { code: 400, message: '没有可更新的字段' };
  }

  // 内容安全自动审核：87014 = 内容违规；其余错误码按服务异常处理
  try {
    if (data.nickname) {
      const r = await cloud.openapi.security.msgSecCheck({ content: String(data.nickname) });
      if (r && r.errCode === RISK_ERRCODE) {
        return { code: 422, message: '昵称包含违规内容，请修改后重试' };
      }
    }
    if (data.avatar) {
      // 头像已由客户端上传到云存储，下载二进制后送审
      const dl = await cloud.downloadFile({ fileID: data.avatar });
      const r = await cloud.openapi.security.imgSecCheck({
        media: { contentType: payload.avatarType || 'image/jpeg', value: dl.fileContent }
      });
      if (r && r.errCode === RISK_ERRCODE) {
        // 违规头像不留存：从云存储删除
        await cloud.deleteFile({ fileList: [data.avatar] }).catch(() => {});
        return { code: 422, message: '头像包含违规内容，请更换后重试' };
      }
    }
  } catch (e) {
    if (e && e.errCode === RISK_ERRCODE) {
      if (data.avatar) await cloud.deleteFile({ fileList: [data.avatar] }).catch(() => {});
      return { code: 422, message: '内容包含违规信息，请修改后重试' };
    }
    // 审核服务异常（权限/网络）：不写入，返回明确提示
    return { code: 500, message: '内容审核服务异常，请稍后重试' };
  }

  data.updatedAt = Date.now();
  await db.collection('user').where({ _openid: OPENID }).update({ data });
  const user = await db.collection('user').where({ _openid: OPENID }).limit(1).get();
  return { code: 0, message: 'ok', data: user.data[0] };
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  const action = (event && event.action) || 'login';
  const payload = (event && event.payload) || {};
  if (!OPENID) {
    return { code: 1001, message: '未登录' };
  }

  if (action === 'updateProfile') {
    return updateProfile(OPENID, payload);
  }

  // 默认 login
  try {
    const users = db.collection('user');
    const exist = await users.where({ _openid: OPENID }).count();
    let isNewUser = false;
    if (exist.total === 0) {
      await users.add({ data: { _openid: OPENID, createdAt: Date.now(), lastSyncAt: Date.now() } });
      isNewUser = true;
    } else {
      await users.where({ _openid: OPENID }).update({ data: { lastSyncAt: Date.now() } });
    }
    const user = await users.where({ _openid: OPENID }).limit(1).get();
    return { code: 0, message: 'ok', data: { openid: OPENID, isNewUser, user: user.data[0] || null } };
  } catch (e) {
    return { code: 3001, message: '服务异常: ' + e.message };
  }
};
