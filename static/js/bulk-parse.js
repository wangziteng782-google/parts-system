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
    // 中文+英文/数字混排且带分隔符（如“接触器, 110V”）更像产品名/规格，不当型号优先
    if (/[\u4e00-\u9fff]/.test(text) && /[A-Za-z0-9]/.test(text) && /[\s,，、;；:：]/.test(text)) return 1;
    if (hasLetter && hasDigit) return 3;
    if (hasLetter) return 2;
    return 1;
  }

  // 表格首行表头：任一单元格命中表头词且整行不含数字（表头可能带未收录的附加列）
  const HEADER_CELL_PATTERN = /^(?:产品名称|物料名称|零件名称|客户名称|规格型号|规格描述|零件型号|产品型号|需求数量|采购数量|物料编码|地址|联系人|电话|供应商|客户|备注|品牌|单位|单价|日期|零件号|物料号|图号|品名|名称|型号|规格|数量|序号|编码|料号|model(?:\s*no\.?)?|part\s*no\.?|spec(?:ification)?|name|qty|quantity|code|brand|unit|price|remark|no\.?)(?:[\s:：()（）/.#].*)?$/i;
  // 表头里明确标注型号的列，命中后直接按该列取型号
  const MODEL_HEADER_PATTERN = /^(?:规格型号|零件型号|产品型号|型号|model(?:\s*no\.?)?)(?:[\s:：()（）/.#].*)?$/i;
  const HEADER_SCAN_LIMIT = 3;

  function rowCells(row) {
    return String(row && row.raw_text != null ? row.raw_text : '')
      .split('\t').map(cell => cell.trim());
  }

  function isHeaderRow(row) {
    if (!row) return false;
    const cells = rowCells(row).filter(Boolean);
    if (!cells.length) return false;
    if (cells.some(cell => /\d/.test(cell))) return false;
    return cells.some(cell => HEADER_CELL_PATTERN.test(cell));
  }

  // 在开头找表头行：表头前允许单格标题行（如“易梯产品库报价单”），同时定位型号列
  function detectBomHeader(rows) {
    const list = Array.isArray(rows) ? rows : [];
    const limit = Math.min(list.length, HEADER_SCAN_LIMIT);
    for (let index = 0; index < limit; index += 1) {
      const row = list[index];
      if (!row) continue;
      if (isHeaderRow(row)) {
        const cells = rowCells(row);
        let modelColumn = -1;
        cells.forEach((cell, cellIndex) => {
          if (modelColumn < 0 && cell && MODEL_HEADER_PATTERN.test(cell)) modelColumn = cellIndex;
        });
        return { headerIndex: index, modelColumn };
      }
      // 表头前只允许单格标题行，遇到多列数据行说明没有表头
      if (rowCells(row).filter(Boolean).length !== 1) return null;
    }
    return null;
  }

  // BOM 文本解析：跳过前置标题/表头，有型号列时按表头列取型号，避免把产品名当型号
  function parseBomRows(text) {
    const rows = parseRows(text);
    const header = detectBomHeader(rows);
    if (!header) return rows;
    const dataRows = rows.slice(header.headerIndex + 1);
    if (header.modelColumn < 0) return dataRows;
    return dataRows.map(row => {
      const cells = rowCells(row);
      return Object.assign({}, row, { model_text: cells[header.modelColumn] || '' });
    });
  }

  // 一行原始文本 → 型号所在列；表格复制过来是 Tab 分列，型号不一定在第一列
  function parseRow(raw, rowIndex) {
    const line = String(raw == null ? '' : raw).trim();
    if (!line) return null;
    const tabMode = line.indexOf('\t') >= 0;
    // 有 Tab 时列边界已明确，单元格里的逗号原样保留
    const parts = (tabMode ? line.split('\t') : line.split(/[,，]/)).map(part => part.trim());
    const filled = parts.map((value, index) => ({ value, index })).filter(cell => cell.value);
    if (!filled.length) return null;
    // 型号：取最像型号的那一列，同分时纯英文/数字型号优先于中英混排的产品名
    let modelCell = null;
    let bestScore = 0;
    filled.forEach(cell => {
      const score = modelScore(cell.value);
      if (!score) return;
      const priority = score * 2 + (/[\u4e00-\u9fff]/.test(cell.value) ? 0 : 1);
      if (priority > bestScore) {
        bestScore = priority;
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

  // 型号去首尾空格，避免接口返回带空格的型号与输入框 trim 后不一致
  function normalizeModel(value) {
    return String(value == null ? '' : value).trim();
  }

  // 规格筛选：空格分隔多个关键词，全部命中才算匹配（如「正昌 天津」）
  function filterSpecItems(items, keyword) {
    const list = Array.isArray(items) ? items : [];
    const tokens = String(keyword == null ? '' : keyword).trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!tokens.length) return list;
    return list.filter(item => {
      const text = String((item && item.specification) || '默认规格').toLowerCase();
      return tokens.every(token => text.includes(token));
    });
  }

  // 合并规格列表：有报价的规格保留报价数据，无报价的规格用规格组合补齐
  function mergeSpecItems(quotes, combinations) {
    const quoteList = Array.isArray(quotes) ? quotes : [];
    const comboList = Array.isArray(combinations) ? combinations : [];
    const result = [];
    const seen = new Set();
    quoteList.forEach(item => {
      if (!item) return;
      const key = String(item.variant_group_id || '');
      if (key && seen.has(key)) return;
      if (key) seen.add(key);
      result.push(item);
    });
    comboList.forEach(combo => {
      const key = String((combo && combo.variant_group_id) || '');
      if (!key || seen.has(key) || combo.is_discontinued) return;
      seen.add(key);
      result.push({
        variant_group_id: combo.variant_group_id,
        specification: combo.specification || '',
        is_discontinued: false
      });
    });
    return result;
  }

  return {
    modelScore, isHeaderRow, detectBomHeader, parseBomRows, parseRow, parseRows,
    normalizeModel, filterSpecItems, mergeSpecItems
  };
});
