// app.js 全局入口：云开发初始化、登录、未登录拦截、离线同步监听
const store = require('./store/store');

const LOGIN_PAGE = 'pages/login/login';
// 未登录也允许访问的页面：登录页本身 + 协议/隐私页
const PUBLIC_PAGES = [LOGIN_PAGE, 'pages/terms/terms', 'pages/privacy/privacy'];

App({
  onLaunch() {
    if (!wx.cloud) {
      console.error('请使用 2.2.3 或以上的基础库以使用云能力');
      return;
    }
    wx.cloud.init({
      traceUser: true
    });
    this.readyPromise = store.init().catch((err) => console.error('store.init 异常:', err));
    this.readyPromise.then(() => this.guardLogin());
    wx.onNetworkStatusChange((res) => {
      if (!res.isConnected || !store.isReady()) return;
      if (store.isLoggedIn()) {
        store.retryAll('network');
      } else {
        // 登录失败后恢复网络，自动补登录
        store.relogin().then(() => this.guardLogin());
      }
    });
  },

  onShow(options) {
    const path = options && options.path;
    if (this.readyPromise) this.readyPromise.then(() => this.guardLogin(path));
  },

  // 未登录不允许使用：统一跳转登录页
  guardLogin(path) {
    if (store.isLoggedIn()) return;
    let route = path || '';
    if (!route) {
      const pages = getCurrentPages();
      route = pages.length ? pages[pages.length - 1].route : '';
    }
    if (PUBLIC_PAGES.indexOf(route) >= 0) return;
    wx.reLaunch({ url: '/' + LOGIN_PAGE });
  }
});
