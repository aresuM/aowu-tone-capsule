(() => {
  // 防止重复注入
  if (document.getElementById('tone-capsule-extension-root')) return;

  // TONE_ITEMS 统一来自 tone-items.js（manifest content_scripts 中先于本文件注入，隔离世界共享作用域）

  // 用户自定义的章节量词（popup 中配置，默认“集”）
  let chapterUnit = '集';
  // 是否保留副标题：true 保留「第XX集 副标题」，false 只留「第XX集」
  let keepSubtitle = false;

  // 章节标题匹配：第 + 数字 + 章（允许数字前后含空格，如 “第 1102 章”）
  const chapterPattern = () => /第\s*(\d+)\s*章/g;

  // 记录最后一次获得焦点的可编辑元素
  let lastActiveElement = null;

  function isEditable(el) {
    if (!el) return false;
    const tagName = el.tagName ? el.tagName.toLowerCase() : '';
    if (tagName === 'textarea') return true;
    if (tagName === 'input') {
      const type = (el.type || 'text').toLowerCase();
      return ['text', 'search', 'url', 'email', 'password', 'tel', ''].includes(type);
    }
    return el.isContentEditable || el.getAttribute?.('contenteditable') === 'true';
  }

  // 全局捕获输入框焦点
  document.addEventListener('focusin', (e) => {
    if (isEditable(e.target)) {
      lastActiveElement = e.target;
    }
  }, true);

  // 插入文本核心函数
  function insertToneText(text) {
    let target = document.activeElement;

    // 若当前无激活元素或非可编辑元素，唤回最后记录的输入框
    if (!isEditable(target)) {
      if (isEditable(lastActiveElement)) {
        target = lastActiveElement;
        target.focus();
      }
    }

    if (!target || !isEditable(target)) {
      showToast('请先在网页输入框点一下以获得光标', 'warning');
      return;
    }

    // 优先使用 execCommand，保持撤销栈与 React/Vue/Angular 受控状态同步
    const success = document.execCommand('insertText', false, text);
    if (!success) {
      if ('selectionStart' in target && typeof target.selectionStart === 'number') {
        const start = target.selectionStart;
        const end = target.selectionEnd;
        const val = target.value;
        target.value = val.slice(0, start) + text + val.slice(end);
        target.selectionStart = target.selectionEnd = start + text.length;
        target.dispatchEvent(new Event('input', { bubbles: true }));
        target.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }

    showToast(`已插入 ${text}`);
  }

  // ===== 章节编号转换：把光标处的章节标记改为「前缀 + 数字 + 单位」 =====

  // 用户自定义的章节前缀（默认「第」）
  let chapterPrefix = '第';

  // 收集文本中所有章节标记候选，支持三种形态：
  //   A) 第1102章 —— 前缀 + 数字 + 「章」
  //   B) 第1102   —— 前缀 + 数字，且后面不紧跟汉字/字母数字
  //   C) 1102     —— 行首裸数字（无前缀、无「章」），后面不紧跟汉字/字母数字
  //
  // B、C 的后缀守卫：数字后紧跟汉字/字母数字时，视为该处已有独立单位或文字
  // （如「第1102回」「第1102节」「1102章」），不作转换，避免误伤与半截拆分。
  const AFTER_NUM_GUARD = '(?![A-Za-z0-9\\u4e00-\\u9fa5])';

  function collectChapterMarkers(text) {
    const markers = [];
    let m;

    // A) 完整形态：明确以「章」结尾
    const reA = /第\s*(\d+)\s*章/g;
    while ((m = reA.exec(text)) !== null) {
      markers.push({ start: m.index, end: m.index + m[0].length, num: m[1] });
    }

    // B) 有前缀无「章」
    const reB = new RegExp('第\\s*(\\d+)' + AFTER_NUM_GUARD, 'g');
    while ((m = reB.exec(text)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      if (markers.some((x) => start < x.end && end > x.start)) continue;
      markers.push({ start, end, num: m[1] });
    }

    // C) 行首裸数字
    const reC = new RegExp('(?:^|\\n)[ \\t]*(\\d+)' + AFTER_NUM_GUARD, 'g');
    while ((m = reC.exec(text)) !== null) {
      const start = m.index + m[0].indexOf(m[1]);
      const end = start + m[1].length;
      if (markers.some((x) => start < x.end && end > x.start)) continue;
      markers.push({ start, end, num: m[1] });
    }

    markers.sort((a, b) => a.start - b.start);
    return markers;
  }

  // 在一段文本中查找离光标最近的一处章节标记
  function findNearestChapter(text, caret) {
    const markers = collectChapterMarkers(text);
    let best = null;
    for (const mk of markers) {
      const dist = caret >= mk.start && caret <= mk.end
        ? 0
        : Math.min(Math.abs(caret - mk.start), Math.abs(caret - mk.end));
      if (!best || dist < best.dist) best = { ...mk, dist };
    }
    return best;
  }

  // 计算副标题的结束下标：章节标记之后的剩余文本（去掉尾部空白）
  // 边界：行尾 或 下一个章节标记，两者取先到者，避免误删后续章节
  function findSubtitleEnd(text, hit, markers) {
    let limit = text.length;

    const nl = text.indexOf('\n', hit.end);
    if (nl !== -1) limit = nl;

    for (const mk of markers) {
      if (mk.start >= hit.end && mk.start < limit) {
        limit = mk.start;
        break;
      }
    }

    const rest = text.slice(hit.end, limit).replace(/\s+$/, '');
    return hit.end + rest.length;
  }

  // 规划替换：返回需被替换的区间 [start, end) 与替换后的文本
  //   保留副标题：只替换章节标记本身，其余原样不动
  //   不保留副标题：连同后面的副标题一并抹掉，只留下「前缀 + 数字 + 单位」
  function planChapterReplace(text, hit, markers) {
    const replacement = `${chapterPrefix}${hit.num}${chapterUnit}`;
    if (keepSubtitle) {
      return { start: hit.start, end: hit.end, text: replacement };
    }
    const end = findSubtitleEnd(text, hit, markers);
    return { start: hit.start, end, text: replacement };
  }

  // 解析当前应操作的可编辑目标：当前焦点优先，否则回退到最后聚焦过的输入框
  function resolveEditableTarget() {
    let target = document.activeElement;
    if (!isEditable(target) && isEditable(lastActiveElement)) {
      target = lastActiveElement;
      target.focus();
    }
    return isEditable(target) ? target : null;
  }

  // input / textarea：把命中的章节标记替换为「前缀 + 数字 + 单位」
  function convertChapterInInput(target) {
    const text = target.value || '';
    const caret = typeof target.selectionStart === 'number' ? target.selectionStart : 0;
    const markers = collectChapterMarkers(text);
    const hit = findNearestChapter(text, caret);
    if (!hit) return null;

    const plan = planChapterReplace(text, hit, markers);
    target.focus();
    target.setSelectionRange(plan.start, plan.end);

    // 优先 execCommand，兼容 React/Vue 受控组件并保留撤销栈
    let ok = false;
    try {
      ok = document.execCommand('insertText', false, plan.text);
    } catch (err) {
      ok = false;
    }

    if (!ok) {
      const proto = target instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value');
      const next = text.slice(0, plan.start) + plan.text + text.slice(plan.end);
      if (setter && setter.set) setter.set.call(target, next);
      else target.value = next;
      const caretPos = plan.start + plan.text.length;
      try {
        target.setSelectionRange(caretPos, caretPos);
      } catch (err) {}
      target.dispatchEvent(new Event('input', { bubbles: true }));
      target.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return { num: hit.num, removedSubtitle: plan.end > hit.end };
  }

  const EDITABLE_BLOCK_TAGS = new Set([
    'P', 'DIV', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
    'SECTION', 'ARTICLE', 'TD', 'BLOCKQUOTE'
  ]);

  // contenteditable：定位光标所在块级元素，收集其中的文本节点与纯文本
  function collectEditableScope(root) {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return null;
    const range = sel.getRangeAt(0);
    const container = range.startContainer;
    if (!root.contains(container)) return null;

    // 作用域限定在光标所在块级元素内，避免跨段落误匹配
    let block = container.nodeType === Node.TEXT_NODE ? container.parentElement : container;
    while (block && block !== root && !EDITABLE_BLOCK_TAGS.has(block.tagName)) {
      block = block.parentElement;
    }
    if (!block) block = root;

    const nodes = [];
    let full = '';
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const n = walker.currentNode;
      nodes.push({ node: n, start: full.length, len: n.nodeValue.length });
      full += n.nodeValue;
    }
    if (!nodes.length) return null;

    let caretIndex = 0;
    if (container.nodeType === Node.TEXT_NODE) {
      const item = nodes.find((x) => x.node === container);
      if (!item) return null;
      caretIndex = item.start + Math.min(range.startOffset, item.len);
    } else {
      caretIndex = nodes[0].start;
    }
    return { block, nodes, full, caretIndex };
  }

  // 将纯文本的全局下标映射回 DOM 位置
  function locateInNodes(nodes, index) {
    for (const item of nodes) {
      if (index >= item.start && index < item.start + item.len) {
        return { node: item.node, offset: index - item.start };
      }
    }
    const last = nodes[nodes.length - 1];
    return { node: last.node, offset: last.len };
  }

  // contenteditable：执行替换
  function convertChapterInEditable(target) {
    const scope = collectEditableScope(target);
    if (!scope) return null;

    const markers = collectChapterMarkers(scope.full);
    const hit = findNearestChapter(scope.full, scope.caretIndex);
    if (!hit) return null;

    const plan = planChapterReplace(scope.full, hit, markers);
    const startPos = locateInNodes(scope.nodes, plan.start);
    const endPos = locateInNodes(scope.nodes, plan.end);

    const range = document.createRange();
    range.setStart(startPos.node, startPos.offset);
    range.setEnd(endPos.node, endPos.offset);

    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);

    let ok = false;
    try {
      ok = document.execCommand('insertText', false, plan.text);
    } catch (err) {
      ok = false;
    }

    if (!ok) {
      range.deleteContents();
      range.insertNode(document.createTextNode(plan.text));
      target.dispatchEvent(new InputEvent('input', {
        bubbles: true,
        inputType: 'insertText',
        data: plan.text
      }));
    }
    return { num: hit.num, removedSubtitle: plan.end > hit.end };
  }

  // ===== 自动模式：无需先点进段落，直接扫描页面上以章节编号开头的可编辑行 =====

  const AUTO_SCAN_SELECTOR = [
    '.script-text',
    '[contenteditable="true"]',
    'textarea',
    'input[type="text"]'
  ].join(',');

  function getEditableText(el) {
    const tag = el.tagName ? el.tagName.toLowerCase() : '';
    if (tag === 'textarea' || tag === 'input') return el.value || '';
    return el.textContent || '';
  }

  // 仅当章节标记位于文本开头（允许前导空白）且带「第」前缀才判定为标题行，
  // 避免把台词中出现的「第X章」或以数字开头的台词误当标题改掉。
  function findLeadingChapter(text) {
    const markers = collectChapterMarkers(text);
    if (!markers.length) return null;
    const lead = text.length - text.replace(/^\s+/, '').length;
    const hit = markers.find((mk) => mk.start === lead && text[mk.start] === '第');
    return hit ? { hit, markers } : null;
  }

  // 把替换方案写入元素。
  // 关键：必须走「聚焦 → 选区 → execCommand(insertText) → 失焦」的原生链路，
  // 与用户手动输入完全一致。目标站（Vue 3）依赖真实 input 事件写 state，
  // 并在 blur 时才登记修改历史与脏状态；只改 DOM + 合成事件不会触发其保存机制。
  function applyPlanToElement(el, text, plan) {
    const tag = el.tagName ? el.tagName.toLowerCase() : '';
    const isField = tag === 'textarea' || tag === 'input';
    const prevActive = document.activeElement;

    el.focus({ preventScroll: true });

    let ok = false;

    if (isField) {
      try {
        el.setSelectionRange(plan.start, plan.end);
      } catch (err) {}
      try {
        ok = document.execCommand('insertText', false, plan.text);
      } catch (err) {
        ok = false;
      }
      if (!ok) {
        const proto = tag === 'textarea'
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value');
        const next = text.slice(0, plan.start) + plan.text + text.slice(plan.end);
        if (setter && setter.set) setter.set.call(el, next);
        else el.value = next;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
    } else {
      const nodes = [];
      let full = '';
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const n = walker.currentNode;
        nodes.push({ node: n, start: full.length, len: n.nodeValue.length });
        full += n.nodeValue;
      }
      if (!nodes.length || full !== text) {
        el.blur();
        return false;
      }

      const startPos = locateInNodes(nodes, plan.start);
      const endPos = locateInNodes(nodes, plan.end);
      const range = document.createRange();
      range.setStart(startPos.node, startPos.offset);
      range.setEnd(endPos.node, endPos.offset);

      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);

      try {
        ok = document.execCommand('insertText', false, plan.text);
      } catch (err) {
        ok = false;
      }

      if (!ok) {
        range.deleteContents();
        range.insertNode(document.createTextNode(plan.text));
        el.dispatchEvent(new InputEvent('input', {
          bubbles: true,
          inputType: 'insertText',
          data: plan.text
        }));
      }
    }

    // 失焦：触发页面 onBlur → endEdit，登记历史与脏状态，「保存」才会带上这次修改
    el.blur();

    // 若此前焦点在别处，礼貌归还
    if (prevActive && prevActive !== el && isEditable(prevActive)) {
      try {
        prevActive.focus({ preventScroll: true });
      } catch (err) {}
    }

    return true;
  }

  // 按 DOM 顺序找到第一个标题行并修改，只改一处（章节标题通常只有 1 个且在首行）
  function convertChaptersInPage() {
    const elements = document.querySelectorAll(AUTO_SCAN_SELECTOR);

    for (const el of elements) {
      if (!isEditable(el)) continue;
      if (el.getClientRects().length === 0) continue; // 跳过不可见元素

      const text = getEditableText(el);
      const found = findLeadingChapter(text);
      if (!found) continue;

      const plan = planChapterReplace(text, found.hit, found.markers);
      if (plan.text === text.slice(plan.start, plan.end)) continue;
      if (!applyPlanToElement(el, text, plan)) continue;

      return { num: found.hit.num, removedSubtitle: plan.end > found.hit.end };
    }

    return null;
  }

  // 转换入口
  function convertChapterUnit() {
    let result = null;

    // 优先：光标所在（或最近聚焦）的输入框内就近匹配章节标记
    const target = resolveEditableTarget();
    if (target) {
      const isRich = target.isContentEditable || target.getAttribute?.('contenteditable') === 'true';
      result = isRich ? convertChapterInEditable(target) : convertChapterInInput(target);
    }

    // 回退：未点进段落，或光标处没有章节标记 → 自动定位页面首个标题行
    if (!result) result = convertChaptersInPage();

    if (!result) {
      showToast('未找到章节标题（需以「第X章」开头）', 'warning');
      return;
    }

    const label = `${chapterPrefix}${result.num}${chapterUnit}`;
    showToast(result.removedSubtitle
      ? `已改为 ${label}（副标题已移除）`
      : `已改为 ${label}`);
  }

  // ===== 批量标题：勾选章节列表行后，不进章节直接转换首条旁白标题 =====
  // 依赖 workshop 站已确认的接口形态（2026-12 探测）：
  //   GET  /workshop/scripts/{sid}/chapters/list?size=N        → { success, data: [{ id, chapterNumber, chapterTitle }] }
  //   GET  /workshop/scripts/{sid}/chapters/{cid}/editor       → { success, data: { editRevision, dialogues: [...] } }
  //   POST /workshop/scripts/{sid}/editor/saves                → 需 editRevision + upserts(完整台词对象) + orderedDialogueIds
  // 章节标题 = 章节内第一条内容为「第X章 …」的台词（探测中为 dialogueType=ASIDE, sortOrder=1）。

  function getScriptId() {
    let m = location.pathname.match(/\/workshop\/scripts\/([0-9a-f]+)/);
    if (m) return m[1];
    // 列表/详情页把 id 放在查询参数：scriptId= 或 id=（32位hex）
    m = location.search.match(/[?&](?:scriptId|id)=([0-9a-f]{32})/);
    return m ? m[1] : null;
  }

  // 读取 auth-capture.js（MAIN world）捕获的网站登录令牌
  function getAuthToken() {
    return document.documentElement.dataset.tcAuthToken || null;
  }

  async function apiJson(url, options) {
    const headers = Object.assign({}, (options && options.headers) || {});
    const token = getAuthToken();
    if (token) headers['Auth-Token'] = token;
    const res = await fetch(url, Object.assign({ credentials: 'include' }, options || {}, { headers }));
    return res.json();
  }

  // 收集章节列表表格（Element Plus el-table）中勾选行的标题文本
  function collectCheckedRowTitles() {
    const titles = [];
    document.querySelectorAll('tr.el-table__row input[type="checkbox"]:checked').forEach((cb) => {
      const row = cb.closest('tr.el-table__row');
      if (!row) return;
      const el = row.querySelector('.chapter-title-text');
      const t = (el ? el.textContent : row.textContent || '').trim();
      if (t) titles.push(t);
    });
    return [...new Set(titles)];
  }

  // 拉取全部章节（data 兼容数组或 {list/records/rows} 分页对象）
  async function fetchAllChapters(scriptId) {
    const j = await apiJson(`/workshop/scripts/${scriptId}/chapters/list?size=1000`);
    if (!j || !j.success) throw new Error((j && j.message) || '接口返回失败');
    const data = j.data;
    return Array.isArray(data) ? data : (data && (data.list || data.records || data.rows)) || [];
  }

  // 标题文本转换：仅当「第X章」位于文本开头才处理，复用既有匹配/替换逻辑
  function convertTitleText(text) {
    const markers = collectChapterMarkers(text);
    if (!markers.length) return null;
    const lead = text.length - text.replace(/^\s+/, '').length;
    const hit = markers.find((mk) => mk.start === lead && text[mk.start] === '第');
    if (!hit) return null;
    const plan = planChapterReplace(text, hit, markers);
    return plan.text;
  }

  let batchBusy = false;

  async function batchConvertTitles() {
    if (batchBusy) return;
    batchBusy = true;
    btnBusy(batchBtn, '扫描中…');
    try {
      const scriptId = getScriptId();
      console.log('[语气胶囊] 批量标题: scriptId=', scriptId);
      if (!scriptId) {
        showToast('批量标题仅在 workshop 站可用', 'warning');
        btnReset(batchBtn, BATCH_IDLE_HTML);
        return;
      }

      const rowTitles = collectCheckedRowTitles();
      console.log('[语气胶囊] 批量标题: 勾选行数=', rowTitles.length, rowTitles.slice(0, 3));
      if (!rowTitles.length) {
        showToast('请先在章节列表中勾选要修改的章节', 'warning');
        btnReset(batchBtn, BATCH_IDLE_HTML);
        return;
      }

      showToast(`正在处理 ${rowTitles.length} 个章节…`);

      if (!getAuthToken()) {
        showToast('未捕获到登录令牌，请刷新页面后再试', 'warning');
        btnReset(batchBtn, BATCH_IDLE_HTML);
        return;
      }

      let chapters;
      try {
        chapters = await fetchAllChapters(scriptId);
      } catch (err) {
        console.error('[语气胶囊] 章节列表获取失败:', err);
        showToast('章节列表获取失败: ' + err.message);
        btnDone(batchBtn, BATCH_IDLE_HTML, '⚠️ 获取失败');
        return;
      }
      console.log('[语气胶囊] 批量标题: 章节列表条数=', chapters.length);

      const byTitle = new Map();
      chapters.forEach((c) => {
        if (c && c.chapterTitle) byTitle.set(String(c.chapterTitle).trim(), c);
      });

      const targets = [];
      let unmatched = 0;
      for (const t of rowTitles) {
        const c = byTitle.get(t);
        if (c) targets.push(c); else unmatched++;
      }
      console.log('[语气胶囊] 批量标题: 匹配到=', targets.length, '未匹配=', unmatched);
      if (!targets.length) {
        showToast('勾选行与章节列表不匹配，请刷新页面后重试');
        btnDone(batchBtn, BATCH_IDLE_HTML, '⚠️ 未匹配');
        return;
      }

      let ok = 0, skip = 0, fail = 0, done = 0;
      for (const c of targets) {
        try {
          const ed = await apiJson(`/workshop/scripts/${scriptId}/chapters/${c.id}/editor`);
          if (!ed || !ed.success || !ed.data) {
            console.error('[语气胶囊] editor 获取失败:', c.chapterTitle, ed && (ed.errCode !== undefined ? ed.errCode + ' ' + ed.message : ed));
            fail++;
            continue;
          }
          const edData = ed.data;
          const dialogues = (edData.dialogues || []).slice()
            .sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));

          // 标题台词只认「该章第一条台词」：章节标题固定为第一条 ASIDE 旁白（sortOrder=1）。
          // 后续任何台词（含旁白正文）即使整句以「第X章」开头也永不参与识别，杜绝误改。
          let head = null, next = null;
          const first = dialogues[0];
          if (first && typeof first.content === 'string' && first.dialogueType === 'ASIDE') {
            const converted = convertTitleText(first.content);
            if (converted) { head = first; next = converted; }
          }
          if (!head || next === head.content) { skip++; continue; }

          // upsert 严格对齐网站原生请求的字段白名单（多带字段会被 70000 校验拒绝）
          const upsert = {
            id: head.id,
            roleId: head.roleId,
            dialogueType: head.dialogueType,
            content: next,
            performNote: typeof head.performNote === 'string' ? head.performNote : '',
            environmentEffect: head.environmentEffect || 'NONE',
            reference: head.reference === true,
            referenceRanges: Array.isArray(head.referenceRanges) ? head.referenceRanges : [],
            silenceIntervalSeconds: typeof head.silenceIntervalSeconds === 'number' ? head.silenceIntervalSeconds : 0.5,
            gainDb: head.gainDb === undefined ? null : head.gainDb
          };
          const body = {
            requestId: 'save-' + Math.random().toString(36).slice(2, 12),
            chapters: [{
              chapterId: c.id,
              editRevision: edData.editRevision,
              upserts: [upsert],
              deletedDialogueIds: [],
              orderedDialogueIds: dialogues.map((x) => x.id)
            }]
          };
          const sv = await apiJson(`/workshop/scripts/${scriptId}/editor/saves`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
          });
          if (sv && sv.success) {
            ok++;
          } else {
            console.error('[语气胶囊] 保存失败:', c.chapterTitle, sv && (sv.errCode !== undefined ? sv.errCode + ' ' + sv.message : sv));
            fail++;
          }
        } catch (err) {
          console.error('[语气胶囊] 章节处理异常:', c.chapterTitle, err);
          fail++;
        }
        done++;
        btnBusy(batchBtn, `${done}/${targets.length}`);
        showToast(`批量标题 ${done}/${targets.length}（成功 ${ok} 失败 ${fail}）`, 1500);
      }

      const parts = [`成功 ${ok}`];
      if (skip) parts.push(`跳过 ${skip}`);
      if (fail) parts.push(`失败 ${fail}`);
      if (unmatched) parts.push(`未匹配 ${unmatched}`);
      showToast(parts.join(' / ') + (ok ? '，刷新页面可见' : ''), 6000);
      console.log('[语气胶囊] 批量标题完成:', parts.join(' / '));
      btnDone(batchBtn, BATCH_IDLE_HTML, fail ? `⚠️ 成功${ok}/败${fail}` : `✔ 改${ok}章`);
    } finally {
      batchBusy = false;
    }
  }

  // ===== 按钮状态反馈：执行进度/结果直接显示在按钮上，配合 toast 双通道 =====
  const SUBMIT_IDLE_HTML = '<span>📨</span><span>提交工单</span>';
  const AUDIT_IDLE_HTML = '<span>✅</span><span>提交审听</span>';
  const BATCH_IDLE_HTML = '<span>⚡</span><span>批量标题</span>';
  const btnRevertTimers = {};

  function btnBusy(btn, text) {
    btn.innerHTML = '⏳ ' + text;
    btn.classList.add('tc-btn-running');
    clearTimeout(btnRevertTimers[btn.id]);
  }

  function btnDone(btn, idleHtml, text) {
    btn.innerHTML = text;
    btn.classList.remove('tc-btn-running');
    clearTimeout(btnRevertTimers[btn.id]);
    btnRevertTimers[btn.id] = setTimeout(() => { btn.innerHTML = idleHtml; }, 6000);
  }

  function btnReset(btn, idleHtml) {
    btn.classList.remove('tc-btn-running');
    clearTimeout(btnRevertTimers[btn.id]);
    btn.innerHTML = idleHtml;
  }

  // ===== 一键提交工单：扫描全剧本待提交章节，逐章 POST ticket-editor/close-all =====
  // 接口（2026-12 探测）：
  //   GET  /workshop/scripts/{sid}/tickets?pageNo=&pageSize=50 → 每章一条：
  //        { chapterId, chapterNumber, chapterTitle, totalTickets, closedTickets, ticketStatus, ... }
  //   POST /workshop/scripts/{sid}/chapters/{cid}/ticket-editor/close-all（空请求体+Auth-Token）
  //        → data = 本次关闭的工单数
  let ticketBusy = false;

  async function batchSubmitTickets() {
    if (ticketBusy) return;
    ticketBusy = true;
    btnBusy(submitBtn, '扫描中…');
    try {
      const scriptId = getScriptId();
      console.log('[语气胶囊] 提交工单: scriptId=', scriptId);
      if (!scriptId) {
        showToast('提交工单仅在 workshop 站可用', 'warning');
        btnReset(submitBtn, SUBMIT_IDLE_HTML);
        return;
      }
      if (!getAuthToken()) {
        showToast('未捕获到登录令牌，请刷新页面后再试', 'warning');
        btnReset(submitBtn, SUBMIT_IDLE_HTML);
        return;
      }

      showToast('正在扫描待提交工单…', 3000);

      // 分页拉取工单状态（网站原生 pageSize=50，静默截断风险用小页循环规避）
      const pending = [];
      let page = 1;
      const PAGE_SIZE = 50;
      while (page <= 200) {
        let j;
        try {
          j = await apiJson(`/workshop/scripts/${scriptId}/tickets?pageNo=${page}&pageSize=${PAGE_SIZE}`);
        } catch (err) {
          console.error('[语气胶囊] 工单列表获取失败:', err);
          showToast('工单列表获取失败: ' + err.message);
          btnDone(submitBtn, SUBMIT_IDLE_HTML, '⚠️ 获取失败');
          return;
        }
        if (!j || !j.success) {
          showToast('工单列表获取失败: ' + ((j && j.message) || '接口返回失败'));
          btnDone(submitBtn, SUBMIT_IDLE_HTML, '⚠️ 获取失败');
          return;
        }
        const recs = (j.data && j.data.records) || [];
        recs.forEach((r) => {
          if (r && r.chapterId && Number(r.totalTickets) > Number(r.closedTickets)) pending.push(r);
        });
        if (recs.length < PAGE_SIZE) break;
        page++;
      }
      console.log('[语气胶囊] 提交工单: 待提交章节数=', pending.length,
        pending.length ? ('章节号: ' + pending.map((r) => r.chapterNumber).join(',')) : '');

      if (!pending.length) {
        showToast('没有待提交的工单', 3000);
        btnDone(submitBtn, SUBMIT_IDLE_HTML, '✅ 无待交');
        return;
      }

      showToast(`发现 ${pending.length} 个未提交章节，开始提交…`, 3000);

      let ok = 0, fail = 0, closed = 0, done = 0;
      for (const r of pending) {
        try {
          const sv = await apiJson(`/workshop/scripts/${scriptId}/chapters/${r.chapterId}/ticket-editor/close-all`, { method: 'POST' });
          if (sv && sv.success) {
            ok++;
            closed += Number(sv.data) || 0;
          } else {
            console.error('[语气胶囊] 提交失败:', r.chapterTitle, sv && (sv.errCode !== undefined ? sv.errCode + ' ' + sv.message : sv));
            fail++;
          }
        } catch (err) {
          console.error('[语气胶囊] 提交异常:', r.chapterTitle, err);
          fail++;
        }
        done++;
        btnBusy(submitBtn, `${done}/${pending.length}`);
        showToast(`提交工单 ${done}/${pending.length}（成功 ${ok}，关闭工单 ${closed}）`, 1500);
      }

      showToast(`提交完成：章节 成功 ${ok}${fail ? ' / 失败 ' + fail : ''}，共关闭工单 ${closed} 条`, 6000);
      console.log('[语气胶囊] 提交工单完成:', `成功章节 ${ok}, 失败 ${fail}, 关闭工单 ${closed}`);
      btnDone(submitBtn, SUBMIT_IDLE_HTML, fail ? `⚠️ 成功${ok}/败${fail}` : `✅ 关闭${closed}单`);
    } finally {
      ticketBusy = false;
    }
  }

  // ===== 一键提交审听：扫描审听任务内 PENDING 章节，逐章 POST ticket/submit =====
  // 接口（2026-12 探测）：
  //   GET  /personal/audit-tasks/{taskAuditId}/chapters?pageNo=1&pageSize=9999
  //        → records: { id, chapterNumber, chapterTitle, listenAuditStatus(PENDING/SUBMITTED/ACCEPTED), ... }
  //   POST /personal/audit-tasks/{taskAuditId}/chapters/{chapterId}/ticket/submit（空请求体）
  function getTaskAuditId() {
    const m = location.search.match(/[?&]taskAuditId=([0-9a-f]{32})/);
    return m ? m[1] : null;
  }

  let auditBusy = false;

  async function batchSubmitAudits() {
    if (auditBusy) return;
    auditBusy = true;
    btnBusy(auditBtn, '扫描中…');
    try {
      const taskAuditId = getTaskAuditId();
      console.log('[语气胶囊] 提交审听: taskAuditId=', taskAuditId);
      if (!taskAuditId) {
        showToast('提交审听请在审听任务页面使用', 'warning');
        btnReset(auditBtn, AUDIT_IDLE_HTML);
        return;
      }
      if (!getAuthToken()) {
        showToast('未捕获到登录令牌，请刷新页面后再试', 'warning');
        btnReset(auditBtn, AUDIT_IDLE_HTML);
        return;
      }

      showToast('正在扫描待提交审听章节…', 3000);

      let j;
      try {
        j = await apiJson(`/personal/audit-tasks/${taskAuditId}/chapters?pageNo=1&pageSize=9999`);
      } catch (err) {
        console.error('[语气胶囊] 审听清单获取失败:', err);
        showToast('审听清单获取失败: ' + err.message);
        btnDone(auditBtn, AUDIT_IDLE_HTML, '⚠️ 获取失败');
        return;
      }
      if (!j || !j.success) {
        showToast('审听清单获取失败: ' + ((j && j.message) || '接口返回失败'));
        btnDone(auditBtn, AUDIT_IDLE_HTML, '⚠️ 获取失败');
        return;
      }
      const recs = (j.data && j.data.records) || [];
      const pending = recs.filter((r) => r && r.id && r.listenAuditStatus === 'PENDING');
      console.log('[语气胶囊] 提交审听: 总章节=', recs.length, '待提交=', pending.length,
        pending.length ? ('章节号: ' + pending.map((r) => r.chapterNumber).join(',')) : '');

      if (!pending.length) {
        showToast('没有待提交的审听章节', 3000);
        btnDone(auditBtn, AUDIT_IDLE_HTML, '✅ 无待交');
        return;
      }

      showToast(`发现 ${pending.length} 个待提交审听章节，开始提交…`, 3000);

      let ok = 0, fail = 0, done = 0;
      for (const r of pending) {
        try {
          const sv = await apiJson(`/personal/audit-tasks/${taskAuditId}/chapters/${r.id}/ticket/submit`, { method: 'POST' });
          if (sv && sv.success) ok++;
          else {
            console.error('[语气胶囊] 审听提交失败:', r.chapterTitle, sv && (sv.errCode !== undefined ? sv.errCode + ' ' + sv.message : sv));
            fail++;
          }
        } catch (err) {
          console.error('[语气胶囊] 审听提交异常:', r.chapterTitle, err);
          fail++;
        }
        done++;
        btnBusy(auditBtn, `${done}/${pending.length}`);
        showToast(`提交审听 ${done}/${pending.length}（成功 ${ok} 失败 ${fail}）`, 1500);
      }

      showToast(`审听提交完成：成功 ${ok}${fail ? ' / 失败 ' + fail : ''}（共 ${pending.length} 章）`, 6000);
      console.log('[语气胶囊] 提交审听完成:', `成功 ${ok}, 失败 ${fail}, 共 ${pending.length}`);
      btnDone(auditBtn, AUDIT_IDLE_HTML, fail ? `⚠️ 成功${ok}/败${fail}` : `✔ 提交${ok}章`);
    } finally {
      auditBusy = false;
    }
  }

  // ===== 拼音转换：选中编辑器文字 → 替换为 (xing2) 标签，多音字弹出候选 =====
  // 依赖 pinyin-pro.umd.js（MAIN? 否：隔离世界 content script，全局变量 pinyinPro）
  const PY_CJK = /[\u4e00-\u9fa5]/;
  // 平台轻声记作 5，pinyin-pro 记作 0（de0/le0），输出前统一转成 5
  const pyTone5 = (s) => String(s).replace(/0$/, '5');
  let pinyinPending = null;

  function hasPinyinLib() {
    return typeof pinyinPro !== 'undefined' && pinyinPro && typeof pinyinPro.pinyin === 'function';
  }

  // 获取当前编辑器里的选区：input/textarea 或 contenteditable
  function getSelectionInfo() {
    const el = document.activeElement;
    const sel = window.getSelection();
    const dbg = {
      active: el ? el.tagName + (el.isContentEditable ? '[可编辑]' : '') : 'null',
      selCount: sel ? sel.rangeCount : 0,
      collapsed: (sel && sel.rangeCount) ? sel.getRangeAt(0).collapsed : null,
      selText: (sel && sel.rangeCount) ? sel.toString().slice(0, 20) : ''
    };
    if (el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT')
      && typeof el.selectionStart === 'number' && el.selectionEnd > el.selectionStart) {
      console.log('[语气胶囊] 拼音选区: input/textarea 分支', JSON.stringify(dbg));
      return { el, text: el.value.slice(el.selectionStart, el.selectionEnd), start: el.selectionStart, end: el.selectionEnd };
    }
    if (sel && sel.rangeCount > 0 && !sel.getRangeAt(0).collapsed) {
      const range = sel.getRangeAt(0);
      let root = range.commonAncestorContainer;
      if (root.nodeType === Node.TEXT_NODE) root = root.parentElement;
      const editable = root && (root.isContentEditable || (root.closest && root.closest('[contenteditable="true"],[contenteditable="plaintext-only"]')));
      if (editable) {
        console.log('[语气胶囊] 拼音选区: contenteditable 分支', JSON.stringify(dbg));
        return { range: range.cloneRange(), el2: editable, text: sel.toString() };
      }
      console.log('[语气胶囊] 拼音选区: 选中了但不在可编辑元素内', JSON.stringify(dbg),
        'root=', root && root.tagName, 'rootCls=', root && (root.className || '').toString().slice(0, 80));
      return null;
    }
    console.log('[语气胶囊] 拼音选区: 未捕获到选区', JSON.stringify(dbg));
    return null;
  }

  // 恢复选区并以受控组件兼容方式替换为 text
  function replaceSelectionText(info, text) {
    if (info.el) {
      const el = info.el;
      el.focus({ preventScroll: true });
      let ok = false;
      try { el.setSelectionRange(info.start, info.end); } catch (e) {}
      try { ok = document.execCommand('insertText', false, text); } catch (e) { ok = false; }
      if (!ok) {
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value');
        const next = el.value.slice(0, info.start) + text + el.value.slice(info.end);
        if (setter && setter.set) setter.set.call(el, next); else el.value = next;
        try { el.setSelectionRange(info.start + text.length, info.start + text.length); } catch (e) {}
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
      return true;
    }
    if (info.range) {
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(info.range);
      let ok = false;
      try { ok = document.execCommand('insertText', false, text); } catch (e) { ok = false; }
      if (!ok) {
        info.range.deleteContents();
        info.range.insertNode(document.createTextNode(text));
        if (info.el2) {
          info.el2.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
        }
      }
      return true;
    }
    return false;
  }

  function hidePinyinPicker() {
    pinyinPicker.classList.remove('show');
    pinyinPending = null;
  }

  function doInsertPinyin(p) {
    const info = pinyinPending;
    pinyinPicker.classList.remove('show');
    if (!info) {
      console.log('[语气胶囊] 拼音插入: 无待处理选区');
      return;
    }
    const ok = replaceSelectionText(info, `(${p})`);
    console.log('[语气胶囊] 拼音插入:', ok ? '已执行' : '执行失败', `(${p})`);
    if (ok) {
      showToast(`已插入 (${p})`, 2000);
    } else {
      showToast('插入失败：请重新选中文字后再试', 2500);
    }
    pinyinPending = null;
  }

  function showPinyinPicker(charText, candidates) {
    pinyinPicker.innerHTML = '';
    const title = document.createElement('div');
    title.className = 'tc-pinyin-title';
    title.textContent = `「${charText}」多音字，选择读音：`;
    pinyinPicker.appendChild(title);
    candidates.forEach((c) => {
      const pill = document.createElement('div');
      pill.className = 'tc-pill';
      pill.textContent = c;
      pill.title = `插入 (${c})`;
      pill.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); });
      pill.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); doInsertPinyin(c); });
      pinyinPicker.appendChild(pill);
    });
    const cancel = document.createElement('div');
    cancel.className = 'tc-pill';
    cancel.textContent = '取消';
    cancel.style.color = '#94a3b8';
    cancel.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); });
    cancel.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); hidePinyinPicker(); });
    pinyinPicker.appendChild(cancel);
    pinyinPicker.classList.add('show');
  }

  function handlePinyinClick() {
    const info = getSelectionInfo();
    const text = info ? (info.text || '').trim() : '';
    if (!info || !text) {
      showToast('请先在编辑器中选中要标注拼音的文字', 2500);
      return;
    }
    if (!hasPinyinLib()) {
      showToast('拼音数据未加载，请重新加载扩展', 2500);
      return;
    }
    if (!PY_CJK.test(text)) {
      showToast('未选中汉字', 2500);
      return;
    }

    pinyinPending = info;

    if (text.length === 1) {
      let candidates = [];
      try {
        candidates = pinyinPro.pinyin(text, { toneType: 'num', type: 'array', multiple: true }) || [];
      } catch (err) { candidates = []; }
      candidates = [...new Set(candidates)].filter(Boolean).map(pyTone5);
      if (!candidates.length) {
        showToast('未找到该字读音', 2500);
        hidePinyinPicker();
        return;
      }
      if (candidates.length === 1) {
        console.log('[语气胶囊] 拼音: 单读音直接插入', candidates[0]);
        doInsertPinyin(candidates[0]);
      } else {
        console.log('[语气胶囊] 拼音: 多音字弹候选', candidates);
        showPinyinPicker(text, candidates);
      }
      return;
    }

    // 多字：整段转换（词组上下文自动消歧多音字）后作为一个标签插入
    let p = '';
    try {
      const arr = pinyinPro.pinyin(text, { toneType: 'num', type: 'array' }) || [];
      p = arr.map(pyTone5).join('');
    } catch (err) { p = ''; }
    if (!p) {
      showToast('拼音转换失败', 2500);
      hidePinyinPicker();
      return;
    }
    doInsertPinyin(p);
  }

  // 创建宿主节点
  const host = document.createElement('div');
  host.id = 'tone-capsule-extension-root';
  document.documentElement.appendChild(host);

  // 采用 Shadow DOM 确保样式不受宿主页面任何 CSS 污染
  const shadow = host.attachShadow({ mode: 'open' });

  // 构造内嵌样式
  const style = document.createElement('style');
  style.textContent = `
    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      user-select: none;
    }

    .tc-container {
      position: fixed;
      right: 20px;
      top: 100px;
      z-index: 2147483647;
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      filter: drop-shadow(0 10px 25px rgba(0, 0, 0, 0.15));
      transition: opacity 0.2s ease;
    }

    .tc-container.hidden {
      display: none !important;
    }

    /* 非目标路由（如 gstudios 的非 /editor 页面）时隐藏 */
    .tc-container.route-off {
      display: none !important;
    }

    /* 迷你触发胶囊（折叠状态） */
    .tc-toggle-btn {
      display: flex;
      align-items: center;
      gap: 6px;
      background: linear-gradient(135deg, #4f46e5 0%, #7c3aed 100%);
      color: #ffffff;
      padding: 7px 13px;
      border-radius: 9999px;
      cursor: grab;
      font-size: 13px;
      font-weight: 600;
      box-shadow: 0 4px 12px rgba(99, 102, 241, 0.4);
      transition: box-shadow 0.2s ease;
      touch-action: none;
    }
    .tc-toggle-btn:hover {
      box-shadow: 0 6px 16px rgba(99, 102, 241, 0.5);
    }
    .tc-toggle-btn:active {
      cursor: grabbing;
    }

    /* 胶囊面板主体 */
    .tc-panel {
      width: 236px;
      background: #ffffff;
      border: 1px solid rgba(226, 232, 240, 0.9);
      border-radius: 16px;
      box-shadow: 0 20px 30px -10px rgba(0, 0, 0, 0.12), 0 0 0 1px rgba(0, 0, 0, 0.04);
      overflow: hidden;
      display: flex;
      flex-direction: column;
      backdrop-filter: blur(16px);
      animation: tcFadeIn 0.22s cubic-bezier(0.16, 1, 0.3, 1);
    }

    @keyframes tcFadeIn {
      from { opacity: 0; transform: translateY(-8px) scale(0.97); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }

    /* 面板顶部把手与标题（支持自由拖拽） */
    .tc-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 10px 14px;
      background: #f8fafc;
      border-bottom: 1px solid #edf2f7;
      cursor: grab;
    }
    .tc-header:active {
      cursor: grabbing;
    }
    .tc-title {
      font-size: 13px;
      font-weight: 700;
      color: #1e293b;
      display: flex;
      align-items: center;
      gap: 6px;
      pointer-events: none;
    }
    .tc-title span.tc-badge {
      font-size: 10px;
      font-weight: 600;
      color: #4f46e5;
      background: #e0e7ff;
      padding: 2px 6px;
      border-radius: 9999px;
    }
    .tc-close-btn {
      width: 24px;
      height: 24px;
      display: flex;
      align-items: center;
      justify-content: center;
      border-radius: 6px;
      cursor: pointer;
      color: #64748b;
      transition: background 0.15s, color 0.15s;
    }
    .tc-close-btn:hover {
      background: #e2e8f0;
      color: #0f172a;
    }

    /* 胶囊列表区域 - 自然撑开，无多余滚动条 */
    .tc-body {
      padding: 10px;
      max-height: 85vh;
      overflow-y: visible;
    }

    .tc-grid {
      display: grid;
      grid-template-columns: repeat(2, 1fr);
      gap: 5px;
    }

    /* 单个中文胶囊按钮 - 胶囊更小，文字放大一号更清晰 */
    .tc-pill {
      background: #f1f5f9;
      color: #1e293b;
      border: 1px solid #e2e8f0;
      border-radius: 9999px;
      padding: 4px 6px;
      font-size: 13.5px;
      font-weight: 600;
      text-align: center;
      cursor: pointer;
      transition: all 0.16s ease;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      position: relative;
    }
    .tc-pill:hover {
      background: #e0e7ff;
      color: #4338ca;
      border-color: #c7d2fe;
      transform: translateY(-1px);
      box-shadow: 0 2px 5px rgba(99, 102, 241, 0.15);
    }
    .tc-pill:active {
      transform: scale(0.94);
      background: #c7d2fe;
    }

    /* 章节编号转换工具条 */
    .tc-chapter-wrap {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-bottom: 8px;
      padding-bottom: 8px;
      border-bottom: 1px dashed #e2e8f0;
      flex-wrap: wrap;
    }
    .tc-chapter-btn {
      flex: 1 1 45%;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      background: #ecfdf5;
      color: #047857;
      border: 1px solid #a7f3d0;
      border-radius: 9999px;
      padding: 6px 10px;
      font-size: 13px;
      font-weight: 700;
      text-align: center;
      cursor: pointer;
      transition: all 0.16s ease;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .tc-chapter-btn:hover {
      background: #d1fae5;
      border-color: #6ee7b7;
      transform: translateY(-1px);
      box-shadow: 0 2px 5px rgba(4, 120, 87, 0.18);
    }
    .tc-chapter-btn:active {
      transform: scale(0.94);
      background: #a7f3d0;
    }

    /* 批量标题按钮（蓝色变体） */
    .tc-batch-btn {
      background: #eff6ff;
      color: #1d4ed8;
      border-color: #bfdbfe;
    }
    .tc-batch-btn:hover {
      background: #dbeafe;
      border-color: #93c5fd;
      box-shadow: 0 2px 5px rgba(29, 78, 216, 0.18);
    }
    .tc-batch-btn:active {
      transform: scale(0.94);
      background: #bfdbfe;
    }

    /* 提交工单按钮（琥珀色变体） */
    .tc-submit-btn {
      background: #fffbeb;
      color: #b45309;
      border-color: #fde68a;
    }
    .tc-submit-btn:hover {
      background: #fef3c7;
      border-color: #fcd34d;
      box-shadow: 0 2px 5px rgba(180, 83, 9, 0.18);
    }
    .tc-submit-btn:active {
      transform: scale(0.94);
      background: #fde68a;
    }

    /* 提交审听按钮（天蓝变体） */
    .tc-audit-btn {
      background: #f0f9ff;
      color: #0369a1;
      border-color: #bae6fd;
    }
    .tc-audit-btn:hover {
      background: #e0f2fe;
      border-color: #7dd3fc;
      box-shadow: 0 2px 5px rgba(3, 105, 161, 0.18);
    }
    .tc-audit-btn:active {
      transform: scale(0.94);
      background: #bae6fd;
    }

    /* 按钮执行中状态：禁止重复点击并降低透明度 */
    .tc-btn-running {
      pointer-events: none;
      opacity: 0.75;
    }

    /* 拼音多音字候选选择器 */
    .tc-pinyin-picker {
      display: none;
      flex-wrap: wrap;
      align-items: center;
      gap: 5px;
      margin-bottom: 8px;
      padding: 8px;
      background: #fefce8;
      border: 1px solid #fde68a;
      border-radius: 10px;
    }
    .tc-pinyin-picker.show {
      display: flex;
    }
    .tc-pinyin-title {
      width: 100%;
      font-size: 11px;
      font-weight: 600;
      color: #854d0e;
    }

    /* 快捷提示 Toast */
    .tc-toast {
      position: absolute;
      bottom: -36px;
      right: 0;
      background: rgba(15, 23, 42, 0.88);
      color: #ffffff;
      font-size: 11px;
      padding: 4px 10px;
      border-radius: 6px;
      pointer-events: none;
      opacity: 0;
      transform: translateY(4px);
      transition: all 0.2s ease;
      white-space: nowrap;
    }
    .tc-toast.show {
      opacity: 1;
      transform: translateY(0);
    }
  `;
  shadow.appendChild(style);

  // 面板容器
  const container = document.createElement('div');
  container.className = 'tc-container';

  // 迷你收起状态图标
  const toggleBtn = document.createElement('div');
  toggleBtn.className = 'tc-toggle-btn';
  toggleBtn.style.display = 'none';
  toggleBtn.innerHTML = `🎙️ <span>语气胶囊</span>`;

  // 面板结构
  const panel = document.createElement('div');
  panel.className = 'tc-panel';

  // 面板头部
  const header = document.createElement('div');
  header.className = 'tc-header';
  header.title = '按住可自由拖拽移动到屏幕任意位置';
  header.innerHTML = `
    <div class="tc-title">
      🎙️ 语气胶囊
      <span class="tc-badge">${TONE_ITEMS.length}项</span>
    </div>
    <div class="tc-close-btn" title="收起为小胶囊">✕</div>
  `;

  // 胶囊列表容器
  const body = document.createElement('div');
  body.className = 'tc-body';

  // 拼音多音字候选选择器（隐藏，选中多音字后显示）
  const pinyinPicker = document.createElement('div');
  pinyinPicker.className = 'tc-pinyin-picker';
  body.appendChild(pinyinPicker);

  // 章节编号转换工具条（修改标题格式）
  const chapterWrap = document.createElement('div');
  chapterWrap.className = 'tc-chapter-wrap';

  const chapterBtn = document.createElement('div');
  chapterBtn.className = 'tc-chapter-btn';
  chapterBtn.innerHTML = `<span class="tc-chapter-icon">📖</span><span class="tc-chapter-text">修改标题</span>`;

  // mousedown preventDefault 防止点击按钮时输入框丢失焦点
  chapterBtn.addEventListener('mousedown', (e) => {
    e.preventDefault();
    e.stopPropagation();
  });
  chapterBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    convertChapterUnit();
  });

  chapterWrap.appendChild(chapterBtn);

  const batchBtn = document.createElement('div');
  batchBtn.className = 'tc-chapter-btn tc-batch-btn';
  batchBtn.id = 'tc-batch-btn';
  batchBtn.innerHTML = `<span>⚡</span><span>批量标题</span>`;
  batchBtn.title = '在章节列表勾选章节后点击：不进章节直接批量把「第X章 xxx」转为设定格式';
  batchBtn.addEventListener('mousedown', (e) => {
    e.preventDefault();
    e.stopPropagation();
  });
  batchBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    console.log('[语气胶囊] 批量标题触发(按钮直连)');
    batchConvertTitles();
  });
  chapterWrap.appendChild(batchBtn);

  const submitBtn = document.createElement('div');
  submitBtn.className = 'tc-chapter-btn tc-submit-btn';
  submitBtn.id = 'tc-submit-btn';
  submitBtn.innerHTML = `<span>📨</span><span>提交工单</span>`;
  submitBtn.title = '一键提交：自动扫描本剧本所有未提交工单的章节并逐章提交';
  submitBtn.addEventListener('mousedown', (e) => {
    e.preventDefault();
    e.stopPropagation();
  });
  submitBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    console.log('[语气胶囊] 提交工单触发(按钮直连)');
    batchSubmitTickets();
  });
  chapterWrap.appendChild(submitBtn);

  const auditBtn = document.createElement('div');
  auditBtn.className = 'tc-chapter-btn tc-audit-btn';
  auditBtn.id = 'tc-audit-btn';
  auditBtn.innerHTML = `<span>✅</span><span>提交审听</span>`;
  auditBtn.title = '一键提交：自动扫描审听任务内待提交（审听中）的章节并逐章提交';
  auditBtn.addEventListener('mousedown', (e) => {
    e.preventDefault();
    e.stopPropagation();
  });
  auditBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    console.log('[语气胶囊] 提交审听触发(按钮直连)');
    batchSubmitAudits();
  });
  chapterWrap.appendChild(auditBtn);

  const pinyinBtn = document.createElement('div');
  pinyinBtn.className = 'tc-chapter-btn tc-batch-btn';
  pinyinBtn.id = 'tc-pinyin-btn';
  pinyinBtn.innerHTML = `<span>🔤</span><span>拼音</span>`;
  pinyinBtn.title = '选中编辑器中的字词后点击：替换为 (xing2) 拼音标注，多音字会弹出候选';
  pinyinBtn.addEventListener('mousedown', (e) => {
    e.preventDefault();
    e.stopPropagation();
  });
  pinyinBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    console.log('[语气胶囊] 拼音触发(按钮直连)');
    handlePinyinClick();
  });
  chapterWrap.appendChild(pinyinBtn);

  // 兜底触发：挂在 window 捕获层。
  // 注意 Shadow DOM 重定向：事件到达 window/document 层时 e.target 已被
  // 重定向为宿主元素，必须用 composedPath()[0] 才能拿到面板内真实目标。
  window.addEventListener('click', (e) => {
    if (!e.isTrusted) return;
    const inner = e.composedPath && e.composedPath()[0];
    if (!inner || !inner.closest) return;
    if (inner.closest('#tc-batch-btn')) {
      e.preventDefault();
      e.stopPropagation();
      console.log('[语气胶囊] 批量标题触发(window捕获)');
      batchConvertTitles();
      return;
    }
    if (inner.closest('#tc-submit-btn')) {
      e.preventDefault();
      e.stopPropagation();
      console.log('[语气胶囊] 提交工单触发(window捕获)');
      batchSubmitTickets();
      return;
    }
    if (inner.closest('#tc-audit-btn')) {
      e.preventDefault();
      e.stopPropagation();
      console.log('[语气胶囊] 提交审听触发(window捕获)');
      batchSubmitAudits();
      return;
    }
    if (inner.closest('#tc-pinyin-btn')) {
      e.preventDefault();
      e.stopPropagation();
      console.log('[语气胶囊] 拼音触发(window捕获)');
      handlePinyinClick();
    }
  }, true);

  body.appendChild(chapterWrap);

  const grid = document.createElement('div');
  grid.className = 'tc-grid';

  // 渲染每一个中文胶囊
  TONE_ITEMS.forEach((item) => {
    const pill = document.createElement('div');
    pill.className = 'tc-pill';
    pill.textContent = item.label;
    pill.title = `点击输入：${item.value}`;

    // 重点：使用 mousedown preventDefault 阻止输入框丢失焦点
    pill.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      insertToneText(item.value);
    });

    grid.appendChild(pill);
  });

  body.appendChild(grid);
  panel.appendChild(header);
  panel.appendChild(body);

  // Toast 提示
  const toast = document.createElement('div');
  toast.className = 'tc-toast';
  panel.appendChild(toast);

  let toastTimer = null;
  function showToast(msg, duration) {
    const d = (typeof duration === 'number' && duration > 0) ? duration : 1200;
    toast.textContent = msg;
    toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.classList.remove('show');
    }, d);
  }

  container.appendChild(toggleBtn);
  container.appendChild(panel);
  shadow.appendChild(container);

  // 折叠 / 展开交互
  const closeBtn = header.querySelector('.tc-close-btn');
  closeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    panel.style.display = 'none';
    toggleBtn.style.display = 'flex';
    localStorage.setItem('tc_collapsed', '1');
  });

  function expandPanel() {
    toggleBtn.style.display = 'none';
    panel.style.display = 'flex';
    localStorage.setItem('tc_collapsed', '0');

    // 展开时边界防溢出保护：若当前位置过于贴近右侧，自动往左微移，确保大面板完全可见
    const currentLeft = container.offsetLeft;
    const panelWidth = 240;
    if (currentLeft + panelWidth > window.innerWidth) {
      const safeLeft = Math.max(10, window.innerWidth - panelWidth - 10);
      container.style.left = `${safeLeft}px`;
      localStorage.setItem('tc_pos_left', `${safeLeft}px`);
    }
  }

  // 迷你收起状态胶囊：既支持点击展开，又支持自由拖拽移动
  let toggleDrag = false;
  let toggleMoved = false;
  let toggleStartX = 0;
  let toggleStartY = 0;
  let toggleInitLeft = 0;
  let toggleInitTop = 0;

  toggleBtn.addEventListener('pointerdown', (e) => {
    toggleDrag = true;
    toggleMoved = false;
    toggleStartX = e.clientX;
    toggleStartY = e.clientY;

    const rect = container.getBoundingClientRect();
    toggleInitLeft = rect.left;
    toggleInitTop = rect.top;

    container.style.right = 'auto';
    container.style.left = `${toggleInitLeft}px`;
    container.style.top = `${toggleInitTop}px`;

    toggleBtn.setPointerCapture(e.pointerId);
    e.preventDefault();
  });

  toggleBtn.addEventListener('pointermove', (e) => {
    if (!toggleDrag) return;
    const dx = e.clientX - toggleStartX;
    const dy = e.clientY - toggleStartY;

    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
      toggleMoved = true;
    }

    if (toggleMoved) {
      let newLeft = toggleInitLeft + dx;
      let newTop = toggleInitTop + dy;

      const maxLeft = window.innerWidth - toggleBtn.offsetWidth - 8;
      const maxTop = window.innerHeight - 40;

      if (newLeft < 8) newLeft = 8;
      if (newLeft > maxLeft) newLeft = maxLeft;
      if (newTop < 8) newTop = 8;
      if (newTop > maxTop) newTop = maxTop;

      container.style.left = `${newLeft}px`;
      container.style.top = `${newTop}px`;
    }
  });

  function stopToggleDrag(e) {
    if (!toggleDrag) return;
    toggleDrag = false;
    try {
      if (toggleBtn.hasPointerCapture(e.pointerId)) {
        toggleBtn.releasePointerCapture(e.pointerId);
      }
    } catch (err) {}

    if (toggleMoved) {
      // 若发生拖动，保存新位置，不展开
      localStorage.setItem('tc_pos_left', container.style.left);
      localStorage.setItem('tc_pos_top', container.style.top);
    } else {
      // 纯粹轻点，展开面板
      expandPanel();
    }
  }

  toggleBtn.addEventListener('pointerup', stopToggleDrag);
  toggleBtn.addEventListener('pointercancel', stopToggleDrag);

  // 读取上次折叠记忆
  if (localStorage.getItem('tc_collapsed') === '1') {
    panel.style.display = 'none';
    toggleBtn.style.display = 'flex';
  }

  // 全向自由拖拽移动（采用标准 PointerCapture API，彻底杜绝吸附脱离不了的现象）
  let isDragging = false;
  let startX = 0;
  let startY = 0;
  let startLeft = 0;
  let startTop = 0;

  header.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.tc-close-btn')) return;
    isDragging = true;
    startX = e.clientX;
    startY = e.clientY;

    const rect = container.getBoundingClientRect();
    startLeft = rect.left;
    startTop = rect.top;

    container.style.right = 'auto';
    container.style.left = `${startLeft}px`;
    container.style.top = `${startTop}px`;

    header.setPointerCapture(e.pointerId);
    e.preventDefault();
  });

  header.addEventListener('pointermove', (e) => {
    if (!isDragging) return;
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;

    let newLeft = startLeft + dx;
    let newTop = startTop + dy;

    const maxLeft = window.innerWidth - container.offsetWidth - 8;
    const maxTop = window.innerHeight - 50;

    if (newLeft < 8) newLeft = 8;
    if (newLeft > maxLeft) newLeft = maxLeft;
    if (newTop < 8) newTop = 8;
    if (newTop > maxTop) newTop = maxTop;

    container.style.left = `${newLeft}px`;
    container.style.top = `${newTop}px`;
  });

  function stopDragging(e) {
    if (isDragging) {
      isDragging = false;
      try {
        if (header.hasPointerCapture(e.pointerId)) {
          header.releasePointerCapture(e.pointerId);
        }
      } catch (err) {}
      localStorage.setItem('tc_pos_left', container.style.left);
      localStorage.setItem('tc_pos_top', container.style.top);
    }
  }

  header.addEventListener('pointerup', stopDragging);
  header.addEventListener('pointercancel', stopDragging);

  // 恢复上次拖拽摆放的位置
  const savedLeft = localStorage.getItem('tc_pos_left');
  const savedTop = localStorage.getItem('tc_pos_top');
  if (savedLeft && savedTop) {
    container.style.right = 'auto';
    container.style.left = savedLeft;
    container.style.top = savedTop;
  }

  // 读取用户自定义的章节前缀/单位与副标题开关
  function applyChapterUnit(unit) {
    chapterUnit = unit === undefined ? '集' : unit;
  }

  function applyChapterPrefix(prefix) {
    chapterPrefix = prefix === undefined ? '第' : prefix;
  }

  function applyKeepSubtitle(value) {
    keepSubtitle = value === true;
  }

  chrome.storage.sync.get(['chapterPrefix', 'chapterUnit', 'keepSubtitle'], (res) => {
    applyChapterPrefix(res.chapterPrefix);
    applyChapterUnit(res.chapterUnit);
    applyKeepSubtitle(res.keepSubtitle);
  });

  // 监听来自扩展存储的状态变化（如 Popup 里的全局开关）
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync' && changes.floatingEnabled) {
      if (changes.floatingEnabled.newValue === false) {
        container.classList.add('hidden');
      } else {
        container.classList.remove('hidden');
      }
    }
    if (area === 'sync' && changes.chapterUnit) {
      applyChapterUnit(changes.chapterUnit.newValue);
    }
    if (area === 'sync' && changes.chapterPrefix) {
      applyChapterPrefix(changes.chapterPrefix.newValue);
    }
    if (area === 'sync' && changes.keepSubtitle) {
      applyKeepSubtitle(changes.keepSubtitle.newValue);
    }
  });

  // ===== Shift 范围多选：章节列表表格（Element Plus el-table） =====
  // 记录上次点击行的勾选框；Shift+点击时把两行区间内所有行补齐为本次点击后的状态。
  // 全部走 input 元素原生 .click()，Element Plus/Vue 状态正常同步；表头全选框不参与。
  // 稳健性：只认 isTrusted 事件作锚点（程序化 .click() 派生的合成事件会被忽略）；
  // 补齐后经 rAF 复核最多两次——Vue 重渲染可能替换节点或回写状态，未达成的行自动重试。
  (function setupShiftMultiSelect() {
    const ROW_SEL = 'tr.el-table__row';
    let lastInput = null;

    // Shift+按下时阻止拖选文本（不影响 click 触发）
    document.addEventListener('mousedown', (e) => {
      if (!e.shiftKey) return;
      const label = e.target.closest && e.target.closest('label.el-checkbox');
      if (label && label.closest(ROW_SEL)) e.preventDefault();
    }, true);

    // 每次都用新鲜的 DOM 查询取区间内的勾选框，避免持有已被替换的节点
    function rangeInputs(tbody, lo, hi, except) {
      const rows = Array.from(tbody.querySelectorAll(':scope > ' + ROW_SEL));
      const out = [];
      for (let i = lo; i <= hi; i++) {
        const cb = rows[i] && rows[i].querySelector('input[type="checkbox"]');
        if (cb && cb !== except) out.push(cb);
      }
      return out;
    }

    document.addEventListener('click', (e) => {
      if (!e.isTrusted) return;
      const label = e.target.closest && e.target.closest('label.el-checkbox');
      if (!label) return;
      const row = label.closest(ROW_SEL);
      const input = row ? row.querySelector('input[type="checkbox"]') : null;
      if (!row || !input) return;

      if (!e.shiftKey || !lastInput || !lastInput.isConnected) {
        lastInput = input;
        return;
      }

      const tbody = row.parentElement;
      const rowsNow = Array.from(tbody.querySelectorAll(':scope > ' + ROW_SEL));
      const a = rowsNow.indexOf(lastInput.closest(ROW_SEL));
      const b = rowsNow.indexOf(row);
      lastInput = input;
      if (a === -1 || b === -1 || a === b) return;

      // 本次点击行由原生切换完成，目标状态 = 其切换后的状态
      const targetState = !input.checked;
      const lo = Math.min(a, b);
      const hi = Math.max(a, b);

      const apply = () => {
        let pending = 0;
        for (const cb of rangeInputs(tbody, lo, hi, input)) {
          if (cb.checked !== targetState) {
            cb.click();
            pending++;
          }
        }
        return pending;
      };

      apply();
      requestAnimationFrame(() => {
        if (apply()) requestAnimationFrame(apply);
      });

      if (window.getSelection) {
        const s = window.getSelection();
        if (s) s.removeAllRanges();
      }
      showToast(`已${targetState ? '选' : '取消'}区间 ${hi - lo + 1} 行`);
    }, true);
  })();

  // ===== 目标路由判定 =====
  // gstudios 是 Nuxt 单页应用（history 路由），站内跳转不会重新加载文档，
  // 因此内容脚本需整站常驻，在切到 /editor 时再动态显示胶囊。
  function isTargetRoute() {
    if (location.hostname === 'www.gstudios.com.cn') {
      return location.pathname === '/editor' || location.pathname.startsWith('/editor/');
    }
    if (location.hostname === 'personal.wuheaowu.top') {
      const p = location.pathname;
      return p === '/books/chapter/detail' || p.startsWith('/books/chapter/detail/')
        || p === '/books/audit/detail' || p.startsWith('/books/audit/detail/')
        || p === '/books/audit/chapter-list' || p.startsWith('/books/audit/chapter-list/');
    }
    return true;
  }

  function applyRouteVisibility() {
    container.classList.toggle('route-off', !isTargetRoute());
  }

  applyRouteVisibility();

  // 内容脚本运行在隔离世界，给 history.pushState 打补丁看不到页面自身的调用，
  // 因此用轮询 + popstate 感知路由变化。
  let lastPath = location.pathname;
  setInterval(() => {
    if (location.pathname !== lastPath) {
      lastPath = location.pathname;
      applyRouteVisibility();
    }
  }, 300);

  window.addEventListener('popstate', applyRouteVisibility);
})();
