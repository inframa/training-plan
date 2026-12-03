// 训练计划模板云函数：list / save(幂等 upsert) / delete
// 数据按 openid 强制隔离；云函数写库不会自动注入 _openid，必须显式写入
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

function ok(data) {
  return { code: 0, message: 'ok', data };
}
function err(code, message) {
  return { code, message };
}

// 白名单字段（与客户端模板结构一致）
function pickFields(src) {
  const keys = ['name', 'dayActions', 'createdAt', 'lastUsedAt'];
  const out = {};
  keys.forEach((k) => {
    if (src[k] !== undefined) out[k] = src[k];
  });
  return out;
}

function validate(tpl) {
  if (!tpl || !Array.isArray(tpl.dayActions)) return '模板内容不合法';
  return null;
}

// 云端文档 → 客户端模板（_id → id）
function shape(doc) {
  return {
    id: doc._id,
    name: doc.name,
    dayActions: doc.dayActions || [],
    createdAt: doc.createdAt || 0,
    lastUsedAt: doc.lastUsedAt || 0,
    updatedAt: doc.updatedAt || 0
  };
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return err(1001, '未登录');
  const col = db.collection('planTemplate');
  const { type } = event;

  try {
    // ---- 列表：当前用户全部模板 ----
    if (type === 'list') {
      const res = await col.where({ _openid: OPENID }).limit(200).get();
      return ok({ list: res.data.map(shape) });
    }

    // ---- 保存：按 _id 幂等 upsert（客户端生成 id，保证离线创建幂等）----
    if (type === 'save') {
      const tpl = event.template || {};
      const invalid = validate(tpl);
      if (invalid) return err(2001, invalid);
      const _id = tpl.id;
      if (!_id) return err(2001, '缺少模板 id');
      const now = Date.now();
      const fields = pickFields(tpl);
      fields.name = (tpl.name || '').trim() || '未命名模板';

      const exist = await col.where({ _id, _openid: OPENID }).count();
      if (exist.total > 0) {
        await col.where({ _id, _openid: OPENID }).update({
          data: { ...fields, updatedAt: now }
        });
      } else {
        await col.add({
          data: {
            _id,
            _openid: OPENID, // 必须显式写入，否则 list 的 _openid 过滤命中不到
            ...fields,
            createdAt: tpl.createdAt || now,
            lastUsedAt: tpl.lastUsedAt || 0,
            updatedAt: now
          }
        });
      }
      return ok({ id: _id });
    }

    // ---- 删除 ----
    if (type === 'delete') {
      if (!event.id) return err(2001, '参数错误');
      await col.where({ _id: event.id, _openid: OPENID }).remove();
      return ok({ id: event.id });
    }

    return err(2001, '未知接口');
  } catch (e) {
    return err(3001, '服务异常: ' + e.message);
  }
};
