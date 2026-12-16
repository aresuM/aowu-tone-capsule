// TONE_ITEMS 统一来自 tone-items.js（popup.html 中先于本文件加载）

document.addEventListener('DOMContentLoaded', () => {
  const toggle = document.getElementById('floatingToggle');
  const listEl = document.getElementById('itemsList');
  const unitInput = document.getElementById('chapterUnit');
  const prefixInput = document.getElementById('chapterPrefix');
  const keepSubtitleEl = document.getElementById('keepSubtitle');

  // 读取当前开关配置
  chrome.storage.sync.get(['floatingEnabled'], (res) => {
    toggle.checked = res.floatingEnabled !== false;
  });

  // 开关切换
  toggle.addEventListener('change', () => {
    chrome.storage.sync.set({ floatingEnabled: toggle.checked });
  });

  // ===== 章节格式配置（前缀 + 单位） =====
  const DEFAULT_PREFIX = '第';
  const DEFAULT_UNIT = '集';

  // 前缀与单位都允许留空：留空表示该部分不输出
  function bindFormatInput(input, storageKey) {
    function commit() {
      const value = input.value.trim();
      input.value = value;
      chrome.storage.sync.set({ [storageKey]: value });
    }
    input.addEventListener('input', commit);
    input.addEventListener('blur', commit);
  }

  chrome.storage.sync.get(['chapterPrefix', 'chapterUnit'], (res) => {
    prefixInput.value = res.chapterPrefix !== undefined ? res.chapterPrefix : DEFAULT_PREFIX;
    unitInput.value = res.chapterUnit !== undefined ? res.chapterUnit : DEFAULT_UNIT;
  });

  bindFormatInput(prefixInput, 'chapterPrefix');
  bindFormatInput(unitInput, 'chapterUnit');

  // ===== 保留副标题开关 =====
  chrome.storage.sync.get(['keepSubtitle'], (res) => {
    keepSubtitleEl.checked = res.keepSubtitle === true;
  });

  keepSubtitleEl.addEventListener('change', () => {
    chrome.storage.sync.set({ keepSubtitle: keepSubtitleEl.checked });
  });

  // 渲染列表
  TONE_ITEMS.forEach((item) => {
    const row = document.createElement('div');
    row.className = 'item';
    row.innerHTML = `
      <span class="item-label">${item.label}</span>
      <span class="item-val">${item.value}</span>
    `;

    // 点击复制到剪贴板
    row.addEventListener('click', () => {
      navigator.clipboard.writeText(item.value).then(() => {
        const origVal = row.querySelector('.item-val').textContent;
        row.querySelector('.item-val').textContent = '已复制 ✓';
        row.querySelector('.item-val').style.color = '#10b981';
        setTimeout(() => {
          row.querySelector('.item-val').textContent = origVal;
          row.querySelector('.item-val').style.color = '#64748b';
        }, 800);
      });
    });

    listEl.appendChild(row);
  });
});
