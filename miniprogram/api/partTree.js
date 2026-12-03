// 自定义部位分类树接口
const { callCloud } = require('./core');

function get() {
  return callCloud('partTree', { type: 'get' });
}

// tree 传 null 表示恢复默认（删除云端自定义）
function save(tree) {
  return callCloud('partTree', { type: 'save', tree: tree || null });
}

module.exports = { get, save };
