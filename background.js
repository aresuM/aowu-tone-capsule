// TONE_ITEMS 统一来自 tone-items.js（见文件顶部 importScripts）
importScripts('tone-items.js');

const TARGET_URL_PATTERNS = [
  'https://workshop.wuheaowu.top/*',
  'https://personal.wuheaowu.top/*',
  'https://www.gstudios.com.cn/editor*'
];

// 初始化右键菜单
function setupContextMenus() {
  chrome.contextMenus.removeAll(() => {
    // 创建父级菜单（仅在特定网站的可编辑元素上显示）
    chrome.contextMenus.create({
      id: 'tone_capsule_parent',
      title: '语气胶囊 🎙️',
      contexts: ['editable'],
      documentUrlPatterns: TARGET_URL_PATTERNS
    });

    // 创建 19 个子菜单项
    TONE_ITEMS.forEach((item, index) => {
      chrome.contextMenus.create({
        id: `tone_${index}_${encodeURIComponent(item.value)}`,
        parentId: 'tone_capsule_parent',
        title: `${item.label}  ${item.value}`,
        contexts: ['editable'],
        documentUrlPatterns: TARGET_URL_PATTERNS
      });
    });
  });
}

// 扩展安装或更新时注册菜单
chrome.runtime.onInstalled.addListener(() => {
  setupContextMenus();
  // 默认启用悬浮窗
  chrome.storage.sync.get(['floatingEnabled'], (res) => {
    if (res.floatingEnabled === undefined) {
      chrome.storage.sync.set({ floatingEnabled: true });
    }
  });
});

// 处理右键菜单点击
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab || !tab.id) return;
  
  if (info.menuItemId.startsWith('tone_')) {
    const rawVal = info.menuItemId.split('_').slice(2).join('_');
    const textToInsert = decodeURIComponent(rawVal);
    
    // 注入执行插入脚本
    chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: (text) => {
        // 先尝试通过自定义事件或直接向当前 activeElement 插入
        const target = document.activeElement;
        if (!target) return;

        // 尝试现代 execCommand 插入（保持撤销栈与受控组件同步）
        const success = document.execCommand('insertText', false, text);
        if (!success && ('selectionStart' in target)) {
          const start = target.selectionStart;
          const end = target.selectionEnd;
          const val = target.value;
          target.value = val.substring(0, start) + text + val.substring(end);
          target.selectionStart = target.selectionEnd = start + text.length;
          target.dispatchEvent(new Event('input', { bubbles: true }));
          target.dispatchEvent(new Event('change', { bubbles: true }));
        }
      },
      args: [textToInsert]
    });
  }
});
