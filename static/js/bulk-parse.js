/* ========== 型号识别（独立文件，页面和单测共用） ========== */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.BulkParse = api;
})(typeof self !== 'undefined' ? self : this, function () {
  // 越像型号分越高：字母+数字 > 字母 > 纯中文产品名 > 纯数字（序号/数量列，不是型号）
  function modelScore(value) {
    const text = String(value == null ? '' : value).trim();
    if (!text) return 0;
    if (/^\d+$/.test(text)) return 0;
    const hasLetter = /[A-Za-z]/.test(text);
    const hasDigit = /\d/.test(text);
    if (hasLetter && hasDigit) return 3;
    if (hasLetter) return 2;
    return 1;
  }

  // 一行原始文本 → 型号所在列；表格复制过来是 Tab 分列，型号不一定在第一列
  function parseRow(raw, rowIndex) {
    const line = String(raw == null ? '' : raw).trim();
    if (!line) return null;
    const tabMode = line.indexOf('\t') >= 0;
    const parts = line.split(/\t|,|，/).map(part => part.trim());
    const filled = parts.map((value, index) => ({ value, index })).filter(cell => cell.value);
    if (!filled.length) return null;
    // 型号：取最像型号的那一列
    let modelCell = null;
    let bestScore = 0;
    filled.forEach(cell => {
      const score = modelScore(cell.value);
      if (score > bestScore) {
        bestScore = score;
        modelCell = cell;
      }
    });
    // 规格描述 / 备注：逗号模式取型号后紧跟的两列，Tab 模式不猜
    const modelIndex = modelCell ? modelCell.index : -1;
    const specText = !tabMode && modelIndex >= 0 ? (parts[modelIndex + 1] || '') : '';
    const remarkText = !tabMode && modelIndex >= 0 ? (parts[modelIndex + 2] || '') : '';
    return {
      row_index: rowIndex,
      raw_text: line,
      model_text: modelCell ? modelCell.value : '',
      spec_text: specText,
      remark: remarkText
    };
  }

  function parseRows(text) {
    const rows = [];
    String(text == null ? '' : text).split(/\r\n|\r|\n/).forEach((line, idx) => {
      const row = parseRow(line, idx + 1);
      if (row) rows.push(row);
    });
    return rows;
  }

  return { modelScore, parseRow, parseRows };
});
