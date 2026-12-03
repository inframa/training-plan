// 自定义部位分类树云函数：get / save
// 每个用户一条文档 { _openid, tree, updatedAt }；tree 为空表示恢复默认
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

function ok(data) {
  return { code: 0, message: 'ok', data };
}
function err(code, message) {
  return { code, message };
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return err(1001, '未登录');
  const col = db.collection('partTree');
  const { type } = event;

  try {
    // ---- 读取：无文档 → tree 为 null（使用默认）----
    if (type === 'get') {
      const res = await col.where({ _openid: OPENID }).limit(1).get();
      const doc = res.data[0];
      return ok({ tree: doc && Array.isArray(doc.tree) && doc.tree.length ? doc.tree : null });
    }

    // ---- 保存：tree 为空 → 删除文档（恢复默认）；否则 upsert ----
    if (type === 'save') {
      const tree = Array.isArray(event.tree) && event.tree.length ? event.tree : null;
      const exist = await col.where({ _openid: OPENID }).count();
      if (!tree) {
        if (exist.total > 0) await col.where({ _openid: OPENID }).remove();
        return ok({ tree: null });
      }
      if (exist.total > 0) {
        await col.where({ _openid: OPENID }).update({ data: { tree, updatedAt: Date.now() } });
      } else {
        // 云函数写库不会自动注入 _openid，必须显式写入
        await col.add({ data: { _openid: OPENID, tree, updatedAt: Date.now() } });
      }
      return ok({ tree });
    }

    return err(2001, '未知接口');
  } catch (e) {
    return err(3001, '服务异常: ' + e.message);
  }
};
