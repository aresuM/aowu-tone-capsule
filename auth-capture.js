// 在页面主世界（MAIN world）运行，两个职责：
// 1. 捕获站点请求的 Auth-Token 头，写入 documentElement 的 data 属性，供隔离世界的内容脚本读取。
// 2. 自动抓包：把站点所有 API 请求（方法/URL/请求体/响应摘要）以 [TC抓包] 前缀打印到控制台。
//    配合 DevTools Console 的「Preserve log」可跨页面保留，用户正常操作即可收集接口证据。
(() => {
  const KEY = 'tcAuthToken';
  const setToken = (t) => { if (t) document.documentElement.dataset[KEY] = String(t); };

  // 审听任务章节清单：自动统计状态组合（每种组合的数量 + 一条完整示例记录）
  const analyzeAuditChapters = (u, text) => {
    try {
      if (!/\/audit-tasks\/[0-9a-f]{8,}\/chapters(\?|$)/.test(u)) return;
      const j = JSON.parse(text);
      const recs = (j.data && j.data.records) || [];
      if (!recs.length) return;
      const combos = new Map();
      recs.forEach((r) => {
        const k = `listenAuditStatus=${r.listenAuditStatus} | 审听复核=${r.listenReviewStatusLabel || r.listenReviewStatus} | 工作室审核=${r.studioAuditStatusLabel || r.studioAuditStatus}`;
        if (!combos.has(k)) combos.set(k, { count: 0, sample: r });
        combos.get(k).count++;
      });
      console.log(`[TC状态分析] 审听章节清单共 ${recs.length} 条，状态组合：`);
      combos.forEach((v, k) => {
        console.log(`[TC状态分析] 组合【${k}】× ${v.count}`, '示例记录:', JSON.stringify(v.sample).slice(0, 900));
      });
    } catch (e) {}
  };

  // ---- XHR ----
  const oh = XMLHttpRequest.prototype.setRequestHeader;
  XMLHttpRequest.prototype.setRequestHeader = function (k, v) {
    try { if (String(k).toLowerCase() === 'auth-token') setToken(v); } catch (e) {}
    return oh.apply(this, arguments);
  };
  const oo = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (m, u) {
    this.__tcM = (m || 'GET').toUpperCase();
    this.__tcU = String(u);
    return oo.apply(this, arguments);
  };
  const os = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (body) {
    const xhr = this;
    const m = xhr.__tcM || 'GET';
    const u = xhr.__tcU || '';
    xhr.addEventListener('load', () => {
      try {
        let resp;
        if (xhr.responseType === 'text' || !xhr.responseType) resp = String(xhr.responseText || '');
        else resp = null;
        analyzeAuditChapters(u, resp || '');
        console.log(`[TC抓包] ${m} ${u}`, body ? '请求:' + String(body).slice(0, 600) : '', '响应:' + (resp ? resp.slice(0, 300) : '(' + xhr.responseType + ')'));
      } catch (e) {}
    });
    return os.apply(this, arguments);
  };

  // ---- fetch ----
  const of = window.fetch;
  if (typeof of === 'function') {
    window.fetch = function (input, init) {
      const p = of.apply(this, arguments);
      try {
        const url = typeof input === 'string' ? input : (input && input.url) || '';
        const method = ((init && init.method) || (input && input.method) || 'GET').toUpperCase();
        const h = init && init.headers;
        let tok = null;
        if (h instanceof Headers) tok = h.get('Auth-Token') || h.get('auth-token');
        else if (h && typeof h === 'object') tok = h['Auth-Token'] || h['auth-token'];
        if (tok) setToken(tok);
        let req = init && init.body;
        if (req && typeof req !== 'string') { try { req = JSON.stringify(req); } catch (e) { req = String(req); } }
        p.then((r) => {
          try {
            r.clone().text().then((t) => {
              analyzeAuditChapters(url, t);
              console.log(`[TC抓包] ${method} ${url}`, req ? '请求:' + String(req).slice(0, 600) : '', '响应:' + String(t).slice(0, 300));
            });
          } catch (e) {}
        }).catch(() => {});
      } catch (e) {}
      return p;
    };
  }
})();
