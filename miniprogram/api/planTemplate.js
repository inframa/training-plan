// 训练计划模板接口
const { callCloud } = require('./core');

function list() {
  return callCloud('planTemplate', { type: 'list' });
}

// 新建/更新（按 id 幂等 upsert）
function save(template) {
  return callCloud('planTemplate', { type: 'save', template });
}

function remove(id) {
  return callCloud('planTemplate', { type: 'delete', id });
}

module.exports = { list, save, remove };
