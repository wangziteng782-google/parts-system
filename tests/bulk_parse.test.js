const test = require('node:test');
const assert = require('node:assert');
const { parseRows, parseRow } = require('../static/js/bulk-parse.js');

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
