// 在页面主世界（MAIN world）运行：拦截站点自身请求的 Auth-Token 头，
// 写入 documentElement 的 data 属性，供隔离世界的内容脚本读取。
// 与 token 的实际存储位置（内存/cookie/localStorage）解耦，站点自身发请求即自动捕获。
(() => {
  const KEY = 'tcAuthToken';
  const setToken = (t) => { if (t) document.documentElement.dataset[KEY] = String(t); };

  // ---- XHR ----
  const oh = XMLHttpRequest.prototype.setRequestHeader;
  XMLHttpRequest.prototype.setRequestHeader = function (k, v) {
    try { if (String(k).toLowerCase() === 'auth-token') setToken(v); } catch (e) {}
    return oh.apply(this, arguments);
  };

  // ---- fetch ----
  const of = window.fetch;
  if (typeof of === 'function') {
    window.fetch = function (input, init) {
      try {
        const h = init && init.headers;
        let tok = null;
        if (h instanceof Headers) tok = h.get('Auth-Token') || h.get('auth-token');
        else if (h && typeof h === 'object') tok = h['Auth-Token'] || h['auth-token'];
        if (tok) setToken(tok);
      } catch (e) {}
      return of.apply(this, arguments);
    };
  }
})();
