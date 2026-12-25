const test = require('node:test');
const assert = require('node:assert');
const {
  parseRows, parseRow, isHeaderRow, detectBomHeader, parseBomRows,
  normalizeModel, filterSpecItems, mergeSpecItems
} = require('../static/js/bulk-parse.js');

// 型号识别：从表格或文本里判断哪一列才是型号
test('Tab 分列：型号在中间列，产品名不算型号', () => {
  const rows = parseRows('抱闸接触器\t\tGSC1-0901DT 110V50Hz\t\t\t5');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].model_text, 'GSC1-0901DT 110V50Hz');
});

test('Tab 分列：序号列在前也不会被当成型号', () => {
  const rows = parseRows('1\tGSC1-4011DT 110V50Hz\t3');
  assert.equal(rows[0].model_text, 'GSC1-4011DT 110V50Hz');
});

test('中文逗号分列：型号是第一列，规格描述取第二列', () => {
  const rows = parseRows('EPJ8-150，电压：AC110，备注');
  assert.equal(rows[0].model_text, 'EPJ8-150');
  assert.equal(rows[0].spec_text, '电压：AC110');
  assert.equal(rows[0].remark, '备注');
});

test('英文逗号分列同样识别型号', () => {
  const rows = parseRows('SFJ3-10, 2, 物料编码01');
  assert.equal(rows[0].model_text, 'SFJ3-10');
  assert.equal(rows[0].spec_text, '2');
});

test('纯数字行没有型号，交给后端判无效行', () => {
  const rows = parseRows('12\t\t34');
  assert.equal(rows[0].model_text, '');
});

test('空行跳过但行号保留原始位置', () => {
  const rows = parseRows('EPJ8-150\n\nJY12-A1Z');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].row_index, 1);
  assert.equal(rows[1].row_index, 3);
});

test('型号带空格时整串保留，后端会退回首段检索', () => {
  const row = parseRow('ECN 113 2048 16S15-58', 1);
  assert.equal(row.model_text, 'ECN 113 2048 16S15-58');
});

test('只有中文产品名时不算型号', () => {
  const row = parseRow('抱闸接触器', 1);
  assert.equal(row.model_text, '抱闸接触器');
  assert.equal(row.spec_text, '');
});

test('Tab 分列：单元格里的逗号不拆列，含电压的产品名不抢占型号', () => {
  const rows = parseRows('接触器, 110V\tGSC1-0901DT\t2');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].model_text, 'GSC1-0901DT');
});

test('Tab 分列：型号单元格自身含逗号时整串保留', () => {
  const rows = parseRows('GSC1,110V\t2');
  assert.equal(rows[0].model_text, 'GSC1,110V');
});

test('中文型号与其他非型号列同行时仍能识别', () => {
  const rows = parseRows('门机A1\t2');
  assert.equal(rows[0].model_text, '门机A1');
});

test('无表头：中英混排名称与英文型号同分时优先英文型号', () => {
  const rows = parseRows('5G精英版主机\tYT-D-100');
  assert.equal(rows[0].model_text, 'YT-D-100');
});

test('表头行：常见中英文表头多列全部命中', () => {
  const row = parseRow('零件号\t规格描述\t数量', 1);
  assert.equal(isHeaderRow(row), true);
  assert.equal(isHeaderRow(parseRow('型号(必填)\t规格', 1)), true);
  assert.equal(isHeaderRow(parseRow('Model No.\tQty', 1)), true);
});

test('表头行：合并单元格空格和未收录的附加列仍能识别', () => {
  assert.equal(isHeaderRow(parseRow('名称\t\t型号\t\t\t数量', 1)), true);
  assert.equal(isHeaderRow(parseRow('名称\t型号\t数量\t联系人\t采购日期', 1)), true);
});

test('表头行：第一行真实型号不被误判，表头判断不受数字干扰', () => {
  assert.equal(isHeaderRow(parseRow('NAME-1001\t2', 1)), false);
  assert.equal(isHeaderRow(parseRow('SPEC-100', 1)), false);
  assert.equal(isHeaderRow(parseRow('QTY-5', 1)), false);
  assert.equal(isHeaderRow(parseRow('接触器, 110V\tGSC1-0901DT\t2', 1)), false);
  assert.equal(isHeaderRow(parseRow('型号\t2024版', 1)), false);
});

test('BOM 解析：跳过前置标题和表头，并按表头型号列取值', () => {
  const text = [
    '易梯产品库报价单',
    '序号\t名称\t型号\t数量',
    '1\t5G精英版主机\tYT-D-100\t1',
    '2\t接触器\tGSC1-3201/W W AC220V 50/60Hz\t2',
    '3\t急停按钮\tLA42\t1',
    '4\t地址宁夏固原\t\t'
  ].join('\n');
  const rows = parseBomRows(text);
  assert.equal(rows.length, 4);
  assert.equal(rows[0].row_index, 3);
  assert.equal(rows[0].model_text, 'YT-D-100');
  assert.equal(rows[1].model_text, 'GSC1-3201/W W AC220V 50/60Hz');
  assert.equal(rows[2].model_text, 'LA42');
  assert.equal(rows[3].model_text, '');
});

test('BOM 解析：无表头时保留原始行；表头无型号列时退回自动识别', () => {
  const noHeader = parseBomRows('NAME-1001\nGSC1-0901DT\t2');
  assert.equal(noHeader.length, 2);
  assert.equal(noHeader[0].row_index, 1);
  assert.equal(noHeader[0].model_text, 'NAME-1001');

  const withHeader = parseBomRows('零件号\t规格描述\t数量\nEPJ8-150\t150mm\t2\n型号\t备注');
  assert.equal(withHeader.length, 2);
  assert.equal(withHeader[0].model_text, 'EPJ8-150');
  assert.equal(withHeader[0].row_index, 2);
  assert.equal(withHeader[1].model_text, '型号');

  assert.equal(parseBomRows('名称\t型号\t数量').length, 0);
  assert.notEqual(detectBomHeader(parseRows('名称\t型号\t数量\n1\tYT-D-100\t1')), null);
});

test('型号标准化：去掉首尾空格，空值返回空串', () => {
  assert.equal(normalizeModel(' XAA25140AHX999 '), 'XAA25140AHX999');
  assert.equal(normalizeModel(' DO3000 Easy-Con-T '), 'DO3000 Easy-Con-T');
  assert.equal(normalizeModel('GSC1-3201/W W AC220V 50/60Hz'), 'GSC1-3201/W W AC220V 50/60Hz');
  assert.equal(normalizeModel(null), '');
  assert.equal(normalizeModel(undefined), '');
});

test('规格筛选：空格分隔多关键词全部命中，忽略大小写与首尾空格', () => {
  const items = [
    { specification: '品牌：正昌；发货仓：天津仓' },
    { specification: '品牌：正昌；发货仓：重庆仓' },
    { specification: '品牌：神王；发货仓：天津仓' },
    { specification: 'Ac220V 50/60Hz' }
  ];
  assert.equal(filterSpecItems(items, '正昌 天津').length, 1);
  assert.equal(filterSpecItems(items, '正昌 天津')[0].specification, '品牌：正昌；发货仓：天津仓');
  assert.equal(filterSpecItems(items, '  正昌   天津 ').length, 1);
  assert.equal(filterSpecItems(items, 'ac220v').length, 1);
  assert.equal(filterSpecItems(items, '正昌 上海').length, 0);
  assert.equal(filterSpecItems(items, '').length, 4);
  assert.equal(filterSpecItems(items, '   ').length, 4);
  assert.equal(filterSpecItems(null, '正昌').length, 0);
});

test('规格筛选：空规格按默认规格展示并可匹配', () => {
  const items = [{ specification: '' }, { specification: null }, { specification: '性质：原厂' }];
  assert.equal(filterSpecItems(items, '默认').length, 2);
  assert.equal(filterSpecItems(items, '原厂').length, 1);
});

test('规格合并：无报价规格用规格组合补齐，有报价的保留原对象', () => {
  const quotes = [{ variant_group_id: 'g1', specification: '规格1', no_tax_price: '12.00' }];
  const combinations = [
    { variant_group_id: 'g1', specification: '规格1-组合', is_discontinued: false },
    { variant_group_id: 'g2', specification: '规格2', is_discontinued: false },
    { variant_group_id: 'g3', specification: '已停产', is_discontinued: true }
  ];
  const merged = mergeSpecItems(quotes, combinations);
  assert.equal(merged.length, 2);
  assert.strictEqual(merged[0], quotes[0]);
  assert.equal(merged[0].no_tax_price, '12.00');
  assert.equal(merged[1].variant_group_id, 'g2');
  assert.equal(merged[1].specification, '规格2');
  assert.equal(merged[1].no_tax_price, undefined);
});

test('规格合并：无报价时返回全部有效规格，无组合时沿用报价列表', () => {
  const combinations = [
    { variant_group_id: 'g1', specification: '规格1' },
    { variant_group_id: 'g2', specification: '规格2' },
    { variant_group_id: 'g3', specification: '停用', is_discontinued: true }
  ];
  const merged = mergeSpecItems([], combinations);
  assert.deepEqual(merged.map(item => item.variant_group_id), ['g1', 'g2']);
  const quotes = [{ variant_group_id: 'q1', specification: '报价规格' }];
  assert.deepEqual(mergeSpecItems(quotes, []), quotes);
  assert.deepEqual(mergeSpecItems(null, null), []);
});
