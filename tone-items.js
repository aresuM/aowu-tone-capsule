// 预设拟声与语气词列表（唯一数据源：background.js / popup.js / content.js 共用）
// content.js：经 manifest content_scripts 注入；background.js：经 importScripts 引入；popup.js：经 popup.html <script> 引入。
const TONE_ITEMS = [
  { label: '大笑', value: '(laughs)' },
  { label: '轻笑', value: '(chuckle)' },
  { label: '咳嗽', value: '(coughs)' },
  { label: '清嗓', value: '(clear-throat)' },
  { label: '呻吟', value: '(groans)' },
  { label: '呼吸', value: '(breath)' },
  { label: '喘息', value: '(pant)' },
  { label: '吸气', value: '(inhale)' },
  { label: '呼气', value: '(exhale)' },
  { label: '倒抽气', value: '(gasps)' },
  { label: '抽鼻', value: '(sniffs)' },
  { label: '叹气', value: '(sighs)' },
  { label: '哼鼻', value: '(snorts)' },
  { label: '打嗝', value: '(burps)' },
  { label: '吧唧嘴', value: '(lip-smacking)' },
  { label: '哼唱', value: '(humming)' },
  { label: '嘶嘶声', value: '(hissing)' },
  { label: '嗯...', value: '(emm)' },
  { label: '打喷嚏', value: '(sneezes)' }
];
