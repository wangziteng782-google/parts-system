  /* ========== 统一轻提示：委托公共组件 UIToast ========== */
  function showToast(message, type = 'success') {
    UIToast.show(message, type);
  }

  /* ========== 视图切换 ========== */
  function setStep(activeStep) {
    document.querySelectorAll('.step').forEach(step => {
      step.classList.toggle('active', Number(step.dataset.step) === activeStep);
    });
  }
  function showView(id) {
    document.getElementById('view-method').hidden = id !== 'method';
    document.getElementById('view-entry').hidden = id !== 'entry';
    document.getElementById('view-result').hidden = id !== 'result';
    setStep(id === 'result' ? 3 : 1);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
  function goEntry(tab) {
    showView('entry');
    switchTab(tab);
  }
  // 页签切换：三种录入方式共用第二步之后的型号匹配流程
  function switchTab(tab) {
    document.querySelectorAll('.tab').forEach(btn => {
      const active = btn.dataset.tab === tab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });
    document.querySelectorAll('.pane').forEach(pane => {
      pane.classList.toggle('active', pane.id === 'pane-' + tab);
    });
    if (tab === 'paste') updateLineCount();
  }
  document.querySelectorAll('[data-entry]').forEach(btn => {
    btn.addEventListener('click', () => goEntry(btn.dataset.entry));
  });
  document.querySelectorAll('.tab').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });
  document.getElementById('crumbBulk').addEventListener('click', () => showView('method'));

  /* ========== 复制粘贴 ========== */
  const MAX_LINES = 250;
  const pasteInput = document.getElementById('pasteInput');
  const lineCountEl = document.getElementById('lineCount');
  const matchBtn = document.getElementById('matchBtn');
  const gutterEl = document.getElementById('gutter');
  const resultBody = document.getElementById('resultBody');
  const resultSummary = document.getElementById('resultSummary');
  let matchResult = { items: [] };
  const quoteCache = new Map();
  const quoteRequests = new Map();
  // 正在编辑型号的行索引，-1 表示没有
  let editingIndex = -1;
  let modelSearchTimer = null;

  // 按商品 ID 取规格报价：同一商品只请求一次，并发请求复用
  async function fetchVariantQuotes(productId) {
    if (!quoteCache.has(productId)) {
      let pending = quoteRequests.get(productId);
      if (!pending) {
        pending = fetch('/api/sales/parts/' + productId + '/variant-quotes').then(response => {
          if (!response.ok) throw new Error('规格报价查询失败');
          return response.json();
        }).finally(() => quoteRequests.delete(productId));
        quoteRequests.set(productId, pending);
      }
      quoteCache.set(productId, await pending);
    }
    return quoteCache.get(productId);
  }

  function updateLineCount() {
    const value = pasteInput.value;
    const lines = value === '' ? 0 : value.split(/\r\n|\r|\n/).length;
    const over = lines > MAX_LINES;
    lineCountEl.textContent = over
      ? lines + '/' + MAX_LINES + '行（超出限制）'
      : lines + '/' + MAX_LINES + '行';
    lineCountEl.classList.toggle('over', over);
    const gutterLines = Math.max(1, lines);
    gutterEl.textContent = Array.from({ length: gutterLines }, (_, i) => i + 1).join('\n');
    gutterEl.scrollTop = pasteInput.scrollTop;
    const enabled = lines > 0 && !over;
    matchBtn.disabled = !enabled;
  }
  pasteInput.addEventListener('input', updateLineCount);
  pasteInput.addEventListener('scroll', () => { gutterEl.scrollTop = pasteInput.scrollTop; });
  // 型号识别逻辑放在 bulk-parse.js，页面和单测共用同一份实现
  function parsePasteRows() {
    return BulkParse.parseRows(pasteInput.value);
  }

  // 粘贴 / 上传 BOM / 手动输入统一走这里：提交型号查询并切到结果视图
  async function submitBulkRows(rows, button, busyText) {
    if (!rows.length) {
      showToast('请先输入询价信息', 'error');
      return;
    }
    if (rows.length > MAX_LINES) {
      showToast('单次最多支持 ' + MAX_LINES + ' 行', 'error');
      return;
    }
    const originalText = button ? button.textContent : '';
    if (button) {
      button.disabled = true;
      if (busyText) button.textContent = busyText;
    }
    try {
      const response = await fetch('/api/sales/bulk/match', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rows })
      });
      if (!response.ok) {
        const detail = await response.json().catch(() => ({}));
        throw new Error(detail.detail || '型号查询失败');
      }
      renderMatchResult(await response.json());
      showView('result');
    } catch (err) {
      showToast(err.message || '型号查询失败', 'error');
    } finally {
      if (button) {
        button.disabled = false;
        if (busyText) button.textContent = originalText;
      }
    }
  }

  matchBtn.addEventListener('click', async () => {
    if (matchBtn.disabled) return;
    const rows = parsePasteRows();
    await submitBulkRows(rows, matchBtn, '查询中...');
    updateLineCount();
  });

  /* ========== 上传 BOM 文件 ========== */
  // 文件校验与解析交给后端 util.bulk_bom，这里只负责上传和复用第一种的型号匹配流程
  const dropzone = document.getElementById('dropzone');
  const uploadBtn = document.getElementById('uploadBtn');
  const uploadBtnText = document.getElementById('uploadBtnText');
  const fileInput = document.getElementById('fileInput');
  const uploadedFile = document.getElementById('uploadedFile');
  const uploadedName = document.getElementById('uploadedName');
  const clearFileBtn = document.getElementById('clearFileBtn');
  const tplLink = document.getElementById('tplLink');
  let bomSubmitting = false;

  function updateUploadBtnState() {
    if (uploadBtn) uploadBtn.disabled = bomSubmitting;
    if (uploadBtnText) uploadBtnText.textContent = bomSubmitting ? '识别中...' : '点击上传';
  }

  function setBomFileDisplay(name) {
    if (uploadedName) uploadedName.textContent = name || '';
    if (uploadedFile) uploadedFile.hidden = !name;
  }

  function resetBomFile() {
    if (fileInput) fileInput.value = '';
    setBomFileDisplay('');
    updateUploadBtnState();
  }

  // 解析结果复用第一种的 BulkParse；上传 BOM 会跳过前置标题/表头并按型号列取值
  function parseBomLines(lines) {
    const text = (lines || []).join('\n').replace(/^\uFEFF/, '');
    return BulkParse.parseBomRows(text);
  }

  async function requestBomParse(file) {
    const form = new FormData();
    form.append('file', file);
    const response = await fetch('/api/sales/bulk/parse-file', { method: 'POST', body: form });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.detail || '文件解析失败');
    return parseBomLines(data.lines || []);
  }

  async function handleBomFile(file) {
    if (!file || bomSubmitting) return;
    bomSubmitting = true;
    updateUploadBtnState();
    setBomFileDisplay(file.name || '');
    try {
      const rows = await requestBomParse(file);
      if (!rows.length) throw new Error('未识别到有效的型号数据，请检查文件内容');
      await submitBulkRows(rows);
    } catch (err) {
      showToast(err.message || '文件解析失败', 'error');
      resetBomFile();
    } finally {
      bomSubmitting = false;
      updateUploadBtnState();
      if (fileInput) fileInput.value = '';
    }
  }

  if (uploadBtn) {
    uploadBtn.addEventListener('click', () => {
      if (!bomSubmitting && fileInput) fileInput.click();
    });
  }
  if (fileInput) {
    fileInput.addEventListener('change', () => {
      const file = fileInput.files && fileInput.files[0];
      if (file) handleBomFile(file);
    });
  }
  if (clearFileBtn) {
    clearFileBtn.addEventListener('click', event => {
      event.stopPropagation();
      if (bomSubmitting) return;
      resetBomFile();
    });
  }
  if (dropzone) {
    ['dragenter', 'dragover'].forEach(type => {
      dropzone.addEventListener(type, event => {
        event.preventDefault();
        if (!bomSubmitting) dropzone.classList.add('dragover');
      });
    });
    ['dragleave', 'drop'].forEach(type => {
      dropzone.addEventListener(type, event => {
        event.preventDefault();
        dropzone.classList.remove('dragover');
      });
    });
    dropzone.addEventListener('drop', event => {
      const file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
      if (file) handleBomFile(file);
    });
  }
  if (tplLink) {
    tplLink.addEventListener('click', event => {
      event.preventDefault();
      const lines = [
        '型号,规格描述',
        'YT-D-100,5G精英版主机',
        'GSC1-3201/W W AC220V 50/60Hz,接触器',
        'LA42,急停按钮'
      ];
      const blob = new Blob(['\uFEFF' + lines.join('\r\n') + '\r\n'], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = '批量询价导入模板.csv';
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    });
  }

  /* ========== 手动输入型号 ========== */
  const MANUAL_ROW_COUNT = 10;
  const MANUAL_MAX_ROWS = MAX_LINES;
  const rowList = document.getElementById('rowList');
  const addBtn = document.getElementById('addBtn');
  const addRowBtn = document.getElementById('addRowBtn');
  let manualSubmitting = false;
  let manualRowCount = 0;
  let manualSearchTimer = null;
  // 每行已确认的候选商品：rowIndex -> 候选商品对象
  const manualSelected = new Map();
  // 每行已加载的规格报价状态：rowIndex -> { status, items, open, keyword, activeIndex }
  const manualQuotes = new Map();
  // 每行已选规格：rowIndex -> 规格报价对象
  const manualSpecSelected = new Map();
  // 规格请求序号，切换商品或清除时丢弃过期响应
  const manualQuoteTokens = new Map();
  const MANUAL_SPEC_CHIP_LIMIT = 5;
  // 下拉候选按行索引缓存，点击时取出完整商品信息
  const modelOptionsCache = new Map();

  function manualRowHtml(index) {
    return '<div class="mrow">'
      + '<span class="label">型号' + index + '</span>'
      + '<div class="manual-input-wrap">'
      + '<input type="text" class="manual-model-input" data-row-index="' + index + '"'
      + ' placeholder="请输入零件型号" autocomplete="off">'
      + '<ul class="model-edit-dropdown manual-model-dropdown" data-index="' + index + '" hidden></ul>'
      + '<div class="manual-selected" data-index="' + index + '" hidden></div>'
      + '</div>'
      + '</div>';
  }

  function renderManualRows() {
    manualRowCount = MANUAL_ROW_COUNT;
    rowList.innerHTML = Array.from({ length: MANUAL_ROW_COUNT }, (_, index) => manualRowHtml(index + 1)).join('');
  }

  function resetManualSpec(rowIndex) {
    manualQuoteTokens.set(rowIndex, (manualQuoteTokens.get(rowIndex) || 0) + 1);
    manualQuotes.delete(rowIndex);
    manualSpecSelected.delete(rowIndex);
  }

  function clearManualSelected(rowIndex) {
    resetManualSpec(rowIndex);
    manualSelected.delete(rowIndex);
    const box = rowList.querySelector('.manual-selected[data-index="' + rowIndex + '"]');
    if (box) {
      box.innerHTML = '';
      box.hidden = true;
    }
  }

  function manualSpecFiltered(state) {
    return BulkParse.filterSpecItems(state.items, state.keyword);
  }

  // 规格加载成功后渲染：单规格自动选中，少规格用快捷标签，多规格用可搜索面板
  // 手动输入阶段只选规格，不展示价格
  function renderManualSpec(rowIndex) {
    const wrap = rowList.querySelector('.ms-spec[data-index="' + rowIndex + '"]');
    if (!wrap) return;
    const state = manualQuotes.get(rowIndex);
    const selected = manualSpecSelected.get(rowIndex);
    if (!state || state.status === 'loading') {
      wrap.innerHTML = '<span class="ms-spec-label">规格</span><span class="ms-spec-hint">规格加载中...</span>';
      return;
    }
    if (state.status === 'error') {
      wrap.innerHTML = '<span class="ms-spec-label">规格</span>'
        + '<span class="ms-spec-hint is-error">规格加载失败</span>'
        + '<button type="button" class="ms-spec-retry" data-spec-retry="' + rowIndex + '">重试</button>';
      return;
    }
    const items = state.items;
    if (!items.length) {
      wrap.innerHTML = '<span class="ms-spec-label">规格</span>'
        + '<span class="ms-spec-hint">该商品暂无可用规格</span>';
      return;
    }
    if (items.length === 1) {
      const specText = items[0].specification || '默认规格';
      wrap.innerHTML = '<span class="ms-spec-label">规格</span>'
        + '<span class="ms-spec-text" title="' + escapeHtml(specText) + '">' + escapeHtml(specText) + '</span>';
      return;
    }
    if (items.length <= MANUAL_SPEC_CHIP_LIMIT) {
      wrap.innerHTML = '<span class="ms-spec-label">规格</span><div class="ms-spec-chips">'
        + items.map(quote => {
          const isSel = selected
            && String(selected.variant_group_id) === String(quote.variant_group_id);
          const specText = quote.specification || '默认规格';
          return '<button type="button" class="ms-spec-chip' + (isSel ? ' selected' : '') + '"'
            + ' data-spec-pick="' + escapeHtml(quote.variant_group_id) + '"'
            + ' data-spec-row="' + rowIndex + '"'
            + ' title="' + escapeHtml(specText) + '">'
            + '<span class="ms-spec-chip-text">' + escapeHtml(specText) + '</span>'
            + '</button>';
        }).join('') + '</div>';
      return;
    }
    // 规格较多：触发按钮 + 可搜索面板，支持空格分隔多关键词筛选
    const selectedText = selected ? (selected.specification || '默认规格') : '';
    const triggerLabel = selectedText || ('选择规格（共 ' + items.length + ' 个）');
    let html = '<span class="ms-spec-label">规格</span>'
      + '<button type="button" class="ms-spec-trigger' + (selected ? ' selected' : '') + '"'
      + ' data-spec-toggle="' + rowIndex + '" aria-expanded="' + (state.open ? 'true' : 'false') + '">'
      + '<span class="ms-spec-trigger-text" title="' + escapeHtml(triggerLabel) + '">'
      + escapeHtml(triggerLabel) + '</span>'
      + '<span class="ms-spec-caret" aria-hidden="true">▾</span>'
      + '</button>';
    if (state.open) {
      html += '<div class="ms-spec-panel">'
        + '<input type="text" class="ms-spec-search" data-spec-search="' + rowIndex + '"'
        + ' value="' + escapeHtml(state.keyword) + '"'
        + ' placeholder="搜索规格，空格分隔多个条件，如：正昌 天津" autocomplete="off">'
        + '<div class="ms-spec-count" data-index="' + rowIndex + '"></div>'
        + '<ul class="ms-spec-list" data-index="' + rowIndex + '"></ul>'
        + '</div>';
    }
    wrap.innerHTML = html;
    if (state.open) renderManualSpecList(rowIndex);
  }

  // 只刷新规格列表，不重建搜索框，避免输入时丢焦点
  function renderManualSpecList(rowIndex) {
    const state = manualQuotes.get(rowIndex);
    const listEl = rowList.querySelector('.ms-spec-list[data-index="' + rowIndex + '"]');
    if (!state || !listEl) return;
    const selected = manualSpecSelected.get(rowIndex);
    const filtered = manualSpecFiltered(state);
    const countEl = rowList.querySelector('.ms-spec-count[data-index="' + rowIndex + '"]');
    if (countEl) {
      countEl.textContent = '匹配 ' + filtered.length + ' / 共 ' + state.items.length + ' 个规格';
    }
    if (!filtered.length) {
      listEl.innerHTML = '<li class="ms-spec-empty">无匹配规格</li>';
      return;
    }
    if (state.activeIndex >= filtered.length) state.activeIndex = filtered.length - 1;
    listEl.innerHTML = filtered.map((quote, optionIndex) => {
      const isSel = selected
        && String(selected.variant_group_id) === String(quote.variant_group_id);
      const isActive = optionIndex === state.activeIndex;
      return '<li class="ms-spec-option' + (isSel ? ' selected' : '')
        + (isActive ? ' active' : '') + '"'
        + ' data-spec-pick="' + escapeHtml(quote.variant_group_id) + '"'
        + ' data-spec-row="' + rowIndex + '">'
        + '<span class="ms-spec-opt-text">' + escapeHtml(quote.specification || '默认规格') + '</span>'
        + '</li>';
    }).join('');
  }

  function selectManualSpec(rowIndex, quote) {
    if (!quote) return;
    manualSpecSelected.set(rowIndex, quote);
    const state = manualQuotes.get(rowIndex);
    if (state) {
      state.open = false;
      state.activeIndex = 0;
    }
    renderManualSpec(rowIndex);
  }

  function loadManualQuotes(rowIndex, candidate) {
    const productId = candidate ? manualCandidateId(candidate) : null;
    if (!productId) return;
    const combinations = candidate.variant_combinations;
    resetManualSpec(rowIndex);
    const token = manualQuoteTokens.get(rowIndex);
    manualQuotes.set(rowIndex, { status: 'loading', items: [], open: false, keyword: '', activeIndex: 0 });
    renderManualSpec(rowIndex);
    fetchVariantQuotes(productId)
      .then(data => {
        if (manualQuoteTokens.get(rowIndex) !== token || !manualSelected.has(rowIndex)) return;
        const quoteItems = data && Array.isArray(data.items) ? data.items : [];
        // 没有报价行的规格也要能选中，用规格组合补齐
        const items = BulkParse.mergeSpecItems(quoteItems, combinations);
        manualQuotes.set(rowIndex, { status: 'ready', items, open: false, keyword: '', activeIndex: 0 });
        // 只有一个规格时自动选中，少一次点击
        if (items.length === 1) manualSpecSelected.set(rowIndex, items[0]);
        renderManualSpec(rowIndex);
      })
      .catch(() => {
        if (manualQuoteTokens.get(rowIndex) !== token || !manualSelected.has(rowIndex)) return;
        manualQuotes.set(rowIndex, { status: 'error', items: [], open: false, keyword: '', activeIndex: 0 });
        renderManualSpec(rowIndex);
      });
  }

  // 选中候选后在行内展示已确认商品卡片，便于核对再提交
  function renderManualSelected(rowIndex) {
    const box = rowList.querySelector('.manual-selected[data-index="' + rowIndex + '"]');
    if (!box) return;
    const candidate = manualSelected.get(rowIndex);
    if (!candidate) {
      box.innerHTML = '';
      box.hidden = true;
      return;
    }
    const image = candidate.image || '/static/img/site-logo.png';
    const brand = candidate.product_brand || '';
    const model = candidate.model || '';
    box.innerHTML = '<button type="button" class="ms-thumb" data-manual-detail="' + rowIndex + '" title="查看商品详情">'
      + '<img src="' + escapeHtml(image) + '" alt="" loading="lazy"'
      + ' onerror="this.src=\'/static/img/site-logo.png\';this.onerror=null">'
      + '</button>'
      + '<div class="ms-info">'
      + '<div class="ms-head">'
      + '<span class="ms-check">已确认</span>'
      + '<button type="button" class="ms-name" data-manual-detail="' + rowIndex + '"'
      + ' title="' + escapeHtml(candidate.product_name || '') + '">'
      + escapeHtml(candidate.product_name || '未命名商品') + '</button>'
      + '</div>'
      + '<div class="ms-meta">'
      + (model ? '<span class="ms-model">型号：' + escapeHtml(model) + '</span>' : '')
      + (brand ? '<span class="ms-brand">' + escapeHtml(brand) + '</span>' : '')
      + '</div>'
      + '<div class="ms-spec" data-index="' + rowIndex + '"></div>'
      + '</div>'
      + '<button type="button" class="ms-clear" data-manual-clear="' + rowIndex + '"'
      + ' title="清除所选商品" aria-label="清除所选商品">×</button>';
    box.hidden = false;
    if (manualQuotes.has(rowIndex)) renderManualSpec(rowIndex);
  }

  function manualCandidateId(candidate) {
    return candidate.product_id ?? candidate.id;
  }

  function openManualDetail(rowIndex) {
    const candidate = manualSelected.get(rowIndex);
    if (!candidate) return;
    const keyword = encodeURIComponent(candidate.model || candidate.product_name || '');
    window.open('/sales?keyword=' + keyword + '&open_id=' + manualCandidateId(candidate), '_blank', 'noopener');
  }

  function collectManualRows() {
    const rows = [];
    rowList.querySelectorAll('.manual-model-input').forEach(input => {
      const model = input.value.trim();
      if (!model) return;
      const rowIndex = Number(input.dataset.rowIndex);
      const selected = manualSelected.get(rowIndex);
      const productId = selected && BulkParse.normalizeModel(selected.model) === model
        ? (manualCandidateId(selected) ?? null) : null;
      const selectedSpec = manualSpecSelected.get(rowIndex);
      rows.push({
        row_index: rowIndex,
        raw_text: model,
        model_text: model,
        spec_text: '',
        selected_product_id: productId,
        selected_variant_group_id: productId && selectedSpec
          ? selectedSpec.variant_group_id : null
      });
    });
    return rows;
  }

  function closeManualDropdowns() {
    rowList.querySelectorAll('.manual-model-dropdown').forEach(list => { list.hidden = true; });
  }

  function updateManualSubmitState() {
    if (addRowBtn) addRowBtn.disabled = manualSubmitting;
    if (manualSubmitting) return;
    addBtn.disabled = collectManualRows().length === 0;
  }

  // 输入关键字后联想候选型号，交互与结果页编辑型号一致
  async function searchManualModelOptions(input) {
    const index = input.dataset.rowIndex;
    const list = rowList.querySelector('.manual-model-dropdown[data-index="' + index + '"]');
    if (!list) return;
    const word = input.value.trim();
    if (!word) {
      list.innerHTML = '';
      list.hidden = true;
      return;
    }
    try {
      const options = await fetchModelCandidates(word);
      if (!input.isConnected || input.value.trim() !== word) return;
      fillModelDropdown(list, options, index);
    } catch (err) {
      if (!input.isConnected || input.value.trim() !== word) return;
      list.innerHTML = '<li class="model-edit-empty">搜索失败</li>';
    }
    positionDropdownBelow(list, input);
    list.hidden = false;
  }

  renderManualRows();
  updateManualSubmitState();
  rowList.addEventListener('input', event => {
    const specSearch = event.target.closest('.ms-spec-search');
    if (specSearch) {
      const rowIndex = Number(specSearch.dataset.specSearch);
      const state = manualQuotes.get(rowIndex);
      if (state) {
        state.keyword = specSearch.value;
        state.activeIndex = 0;
        renderManualSpecList(rowIndex);
      }
      return;
    }
    updateManualSubmitState();
    const input = event.target.closest('.manual-model-input');
    if (!input) return;
    const rowIndex = Number(input.dataset.rowIndex);
    const selected = manualSelected.get(rowIndex);
    // 手动改动型号后取消旧的已确认商品，避免卡片与输入不一致
    if (selected && input.value.trim() !== BulkParse.normalizeModel(selected.model)) {
      clearManualSelected(rowIndex);
    }
    clearTimeout(manualSearchTimer);
    manualSearchTimer = setTimeout(() => searchManualModelOptions(input), 180);
  });
  rowList.addEventListener('focusout', event => {
    const input = event.target.closest('.manual-model-input');
    if (!input) return;
    const rowIndex = input.dataset.rowIndex;
    setTimeout(() => {
      if (document.activeElement === input) return;
      const list = rowList.querySelector('.manual-model-dropdown[data-index="' + rowIndex + '"]');
      if (list) list.hidden = true;
    }, 180);
  });
  rowList.addEventListener('mousedown', event => {
    if (event.target.closest('.model-edit-option')) event.preventDefault();
  });
  rowList.addEventListener('click', event => {
    const clear = event.target.closest('[data-manual-clear]');
    if (clear) {
      const rowIndex = Number(clear.dataset.manualClear);
      clearManualSelected(rowIndex);
      const input = rowList.querySelector('.manual-model-input[data-row-index="' + rowIndex + '"]');
      if (input) {
        input.focus();
        searchManualModelOptions(input);
      }
      updateManualSubmitState();
      return;
    }
    const detail = event.target.closest('[data-manual-detail]');
    if (detail) {
      openManualDetail(Number(detail.dataset.manualDetail));
      return;
    }
    const specRetry = event.target.closest('[data-spec-retry]');
    if (specRetry) {
      const rowIndex = Number(specRetry.dataset.specRetry);
      const candidate = manualSelected.get(rowIndex);
      if (candidate) loadManualQuotes(rowIndex, candidate);
      return;
    }
    const specPick = event.target.closest('[data-spec-pick]');
    if (specPick) {
      const rowIndex = Number(specPick.dataset.specRow);
      const state = manualQuotes.get(rowIndex);
      if (!state) return;
      const quote = state.items.find(item => (
        String(item.variant_group_id) === String(specPick.dataset.specPick)
      ));
      selectManualSpec(rowIndex, quote);
      return;
    }
    const specToggle = event.target.closest('[data-spec-toggle]');
    if (specToggle) {
      const rowIndex = Number(specToggle.dataset.specToggle);
      const state = manualQuotes.get(rowIndex);
      if (!state) return;
      const willOpen = !state.open;
      // 同一时间只展开一行的规格面板，避免多行同时撑开
      manualQuotes.forEach((other, otherIndex) => {
        if (otherIndex !== rowIndex && other && other.open) {
          other.open = false;
          renderManualSpec(otherIndex);
        }
      });
      state.open = willOpen;
      if (willOpen) {
        state.keyword = '';
        state.activeIndex = 0;
      }
      renderManualSpec(rowIndex);
      if (willOpen) {
        const search = rowList.querySelector('.ms-spec-search[data-spec-search="' + rowIndex + '"]');
        if (search) search.focus();
        const panel = rowList.querySelector('.ms-spec-panel');
        if (panel && panel.scrollIntoView) panel.scrollIntoView({ block: 'nearest' });
      }
      return;
    }
    const option = event.target.closest('.model-edit-option');
    if (!option) return;
    const rowIndex = Number(option.dataset.index);
    const input = rowList.querySelector('.manual-model-input[data-row-index="' + rowIndex + '"]');
    const options = modelOptionsCache.get(option.dataset.index) || [];
    const candidate = options[Number(option.dataset.option)] || null;
    if (input) {
      input.value = (candidate && candidate.model) || option.dataset.model || '';
      if (candidate) {
        manualSelected.set(rowIndex, candidate);
        renderManualSelected(rowIndex);
        loadManualQuotes(rowIndex, candidate);
      } else {
        clearManualSelected(rowIndex);
      }
      updateManualSubmitState();
    }
    closeManualDropdowns();
  });
  rowList.addEventListener('scroll', closeManualDropdowns);
  rowList.addEventListener('keydown', event => {
    // 输入法确认候选字时会带 isComposing，不能当成选择/提交按键
    if (event.isComposing || event.keyCode === 229) return;
    const specSearch = event.target.closest('.ms-spec-search');
    if (specSearch) {
      const rowIndex = Number(specSearch.dataset.specSearch);
      const state = manualQuotes.get(rowIndex);
      if (!state) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        state.open = false;
        renderManualSpec(rowIndex);
        return;
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const filtered = manualSpecFiltered(state);
        if (!filtered.length) return;
        const step = event.key === 'ArrowDown' ? 1 : -1;
        state.activeIndex = (state.activeIndex + step + filtered.length) % filtered.length;
        renderManualSpecList(rowIndex);
        const active = rowList.querySelector('.ms-spec-list[data-index="' + rowIndex
          + '"] .ms-spec-option.active');
        if (active && active.scrollIntoView) active.scrollIntoView({ block: 'nearest' });
        return;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        const filtered = manualSpecFiltered(state);
        if (!filtered.length) return;
        const quote = filtered[state.activeIndex] || filtered[0];
        selectManualSpec(rowIndex, quote);
        // 回车确认规格后直接跳到下一行输入型号，便于连续录入
        const nextInput = rowList.querySelector('.manual-model-input[data-row-index="'
          + (rowIndex + 1) + '"]');
        if (nextInput) nextInput.focus();
        return;
      }
      return;
    }
    if (event.key === 'Escape') {
      closeManualDropdowns();
      return;
    }
    if (event.key !== 'Enter') return;
    if (!event.target.closest('.manual-model-input')) return;
    event.preventDefault();
    closeManualDropdowns();
    if (!addBtn.disabled) addBtn.click();
  });
  if (addRowBtn) {
    addRowBtn.addEventListener('click', () => {
      if (manualSubmitting) return;
      if (manualRowCount >= MANUAL_MAX_ROWS) {
        showToast('单次最多支持 ' + MANUAL_MAX_ROWS + ' 行', 'error');
        return;
      }
      manualRowCount += 1;
      closeManualDropdowns();
      rowList.insertAdjacentHTML('beforeend', manualRowHtml(manualRowCount));
      rowList.scrollTop = rowList.scrollHeight;
      const input = rowList.querySelector('.manual-model-input[data-row-index="' + manualRowCount + '"]');
      if (input) input.focus();
    });
  }
  addBtn.addEventListener('click', async () => {
    if (manualSubmitting) return;
    const rows = collectManualRows();
    if (!rows.length) {
      showToast('请至少输入一个型号', 'error');
      return;
    }
    manualSubmitting = true;
    closeManualDropdowns();
    updateManualSubmitState();
    await submitBulkRows(rows, addBtn, '查询中...');
    manualSubmitting = false;
    updateManualSubmitState();
  });

  function escapeHtml(value) {
    const text = value == null ? '' : String(value);
    return text.replace(/[&<>'"]/g, ch => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;'
    }[ch]));
  }

  function updateResultSummary() {
    const total = matchResult.items.length;
    const matched = matchResult.items.filter(item => ['exact', 'multi_exact', 'fuzzy'].includes(item.status)).length;
    resultSummary.textContent = '共 ' + total + ' 行，匹配上 ' + matched + ' 行；勾选核对无误的行后点「导出Excel」。';
  }

  // 只有已选定商品的行才允许勾选导出，避免未匹配行异常导出
  function isExportable(item) {
    return Boolean(item.selected_product_id && currentCandidate(item));
  }

  function updateCheckAll() {
    const checkAll = document.getElementById('checkAll');
    if (!checkAll) return;
    const exportable = matchResult.items.filter(isExportable);
    const checked = exportable.filter(item => item.export_checked).length;
    checkAll.disabled = exportable.length === 0;
    checkAll.checked = exportable.length > 0 && checked === exportable.length;
    checkAll.indeterminate = checked > 0 && checked < exportable.length;
  }

  function renderResultBody() {
    resultBody.innerHTML = matchResult.items.map(renderRow).join('');
    updateCheckAll();
  }

  function renderMatchResult(data) {
    matchResult = data;
    quoteCache.clear();
    quoteRequests.clear();
    editingIndex = -1;
    updateResultSummary();
    renderResultBody();
    loadAllQuotes();
  }

  function renderRowCheck(item, index) {
    return isExportable(item)
      ? '<input type="checkbox" class="row-check" data-check-index="' + index + '"'
        + (item.export_checked ? ' checked' : '') + ' aria-label="选择第' + item.row_index + '行">'
      : '';
  }

  function renderRow(item, index) {
    const unmatched = item.status === 'none' || item.status === 'invalid';
    let html = '<tr class="result-row' + (unmatched ? ' is-unmatched' : '') + '">'
      + '<td class="check-col">' + renderRowCheck(item, index) + '</td>'
      + '<td>' + item.row_index + '</td>'
      + '<td class="goods-cell-wrap">' + renderGoodsCell(item, index) + '</td>'
      + '<td class="spec-cell" data-index="' + index + '">' + renderSpecCell(item, index) + '</td>'
      + '<td class="price-cell" data-index="' + index + '">' + renderPriceCell(item, index) + '</td>'
      + '<td class="action-cell">' + renderActionCell(item, index) + '</td>'
      + '</tr>';
    if (unmatched) {
      html += '<tr class="row-warning"><td colspan="6"><div class="row-warning-box">'
        + '<span class="row-warning-text">该型号没有匹配到商品，请确认型号是否正确</span>'
        + '<button type="button" class="btn-fix-model" data-edit-model="' + index + '">修改型号</button>'
        + '</div></td></tr>';
    }
    return html;
  }

  // 当前选中的候选商品；没选时取第一个
  function currentCandidate(item) {
    const candidates = item.candidates || [];
    if (!candidates.length) return null;
    return candidates.find(c => Number(c.product_id) === Number(item.selected_product_id)) || candidates[0];
  }

  function sourceBadge(candidate) {
    const isSubstitute = candidate.record_source_label === '替代品';
    return '<span class="source-badge ' + (isSubstitute ? 'substitute' : 'parts') + '">'
      + (isSubstitute ? '替代品' : '来自产品库') + '</span>';
  }

  /* ========== 编辑型号：改完重新匹配该行 ========== */
  function renderModelEditor(item, index) {
    return '<div class="model-edit">'
      + '<input class="model-edit-input" data-edit-index="' + index + '" value="'
      + escapeHtml(item.model_text || '') + '" placeholder="输入型号搜索" autocomplete="off">'
      + '<ul class="model-edit-dropdown" data-index="' + index + '" hidden></ul>'
      + '<div class="edit-actions">'
      + '<button type="button" class="btn-confirm" data-confirm-model="' + index + '">确定</button>'
      + '<button type="button" class="btn-cancel" data-cancel-model="' + index + '">取消</button>'
      + '</div>'
      + '</div>';
  }

  function closeModelDropdown() {
    resultBody.querySelectorAll('.model-edit-dropdown').forEach(list => { list.hidden = true; });
  }

  // 按关键词模糊搜索候选型号（复用销售商品查询接口）
  async function fetchModelCandidates(keyword) {
    const response = await fetch('/api/sales/products?keyword=' + encodeURIComponent(keyword) + '&page_size=8');
    if (!response.ok) throw new Error('搜索失败');
    const data = await response.json();
    const seen = new Set();
    return (data.items || [])
      // 网页字段可能带首尾空格（生产库有此类型号），统一去空格后再用于匹配和提交
      .map(item => Object.assign({}, item, { model: BulkParse.normalizeModel(item.model) }))
      .filter(item => {
        if (!item.model || seen.has(item.model)) return false;
        seen.add(item.model);
        return true;
      }).slice(0, 8);
  }

  function fillModelDropdown(list, options, index) {
    modelOptionsCache.set(index, options);
    if (!options.length) {
      list.innerHTML = '<li class="model-edit-empty">无匹配型号</li>';
      return;
    }
    list.innerHTML = options.map((item, optionIndex) => {
      const label = (item.model || '') + '｜' + (item.product_name || '未命名商品');
      return '<li class="model-edit-option" data-index="' + index + '" data-option="' + optionIndex
        + '" data-model="' + escapeHtml(item.model) + '">' + escapeHtml(label) + '</li>';
    }).join('');
  }

  // 下拉用固定定位贴在输入框下方，避免被滚动容器裁掉
  function positionDropdownBelow(list, input) {
    if (!input) return;
    const rect = input.getBoundingClientRect();
    list.style.position = 'fixed';
    list.style.right = 'auto';
    list.style.left = rect.left + 'px';
    list.style.top = (rect.bottom + 2) + 'px';
    list.style.width = rect.width + 'px';
  }

  async function searchModelOptions(index, keyword) {
    const list = resultBody.querySelector('.model-edit-dropdown[data-index="' + index + '"]');
    if (!list) return;
    const word = (keyword || '').trim();
    if (!word) {
      list.innerHTML = '';
      list.hidden = true;
      return;
    }
    const input = resultBody.querySelector('.model-edit-input[data-edit-index="' + index + '"]');
    try {
      const options = await fetchModelCandidates(word);
      fillModelDropdown(list, options, index);
    } catch (err) {
      list.innerHTML = '<li class="model-edit-empty">搜索失败</li>';
    }
    positionDropdownBelow(list, input);
    list.hidden = false;
  }

  function startEditModel(index) {
    editingIndex = index;
    renderResultBody();
    const input = resultBody.querySelector('.model-edit-input[data-edit-index="' + index + '"]');
    if (input) {
      input.focus();
      input.select();
    }
  }

  function cancelEditModel() {
    editingIndex = -1;
    renderResultBody();
  }

  // 用新的型号重新匹配这一行，只替换该行数据，不影响其它行
  async function confirmEditModel(index) {
    const item = matchResult.items[index];
    if (!item) return;
    const input = resultBody.querySelector('.model-edit-input[data-edit-index="' + index + '"]');
    if (!input) return;
    const modelText = input.value.trim();
    if (!modelText) {
      showToast('请输入型号', 'error');
      return;
    }
    if (modelText === (item.model_text || '')) {
      cancelEditModel();
      return;
    }
    const btn = resultBody.querySelector('.btn-confirm[data-confirm-model="' + index + '"]');
    if (btn) {
      btn.disabled = true;
      btn.textContent = '匹配中...';
    }
    try {
      const response = await fetch('/api/sales/bulk/match', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rows: [{
            row_index: item.row_index,
            raw_text: item.raw_text || '',
            model_text: modelText,
            spec_text: item.spec_text || ''
          }]
        })
      });
      if (!response.ok) {
        const detail = await response.json().catch(() => ({}));
        throw new Error(detail.detail || '型号查询失败');
      }
      const data = await response.json();
      const updated = (data.items || [])[0];
      if (!updated) throw new Error('型号查询失败');
      // 换型号后原来的报价作废，需要重新查规格/报价
      updated.quotes = null;
      updated.selected_variant_group_id = null;
      matchResult.items[index] = updated;
      editingIndex = -1;
      updateResultSummary();
      renderResultBody();
      ensureQuotes(index);
      showToast('已按新型号重新匹配');
    } catch (err) {
      showToast(err.message || '型号查询失败', 'error');
      if (btn) {
        btn.disabled = false;
        btn.textContent = '确定';
      }
    }
  }

  function renderGoodsCell(item, index) {
    const candidate = currentCandidate(item);
    if (editingIndex === index) {
      return '<div class="goods-info">' + renderModelEditor(item, index) + '</div>';
    }
    if (!candidate) {
      return '<div class="goods-info">'
        + '<div class="goods-model plain">型号：' + escapeHtml(item.model_text || '—') + '</div>'
        + (item.error ? '<div class="goods-tags"><span class="muted">' + escapeHtml(item.error) + '</span></div>' : '')
        + '</div>';
    }
    const image = candidate.image || '/static/img/site-logo.png';
    const brand = candidate.product_brand || '';
    let html = '<div class="goods-cell">'
      + '<button type="button" class="goods-thumb" data-detail-index="' + index + '" title="查看商品详情">'
      + '<img src="' + escapeHtml(image) + '" alt="' + escapeHtml(candidate.product_name || '商品图片')
      + '" loading="lazy" onerror="this.src=\'/static/img/site-logo.png\';this.onerror=null">'
      + '</button>'
      + '<div class="goods-info">'
      + '<button type="button" class="goods-model" data-detail-index="' + index + '" title="查看商品详情">型号：'
      + escapeHtml(candidate.model || '—') + '</button>'
      + '<div class="goods-tags">'
      + '<button type="button" class="goods-name" data-detail-index="' + index + '" title="查看商品详情">'
      + escapeHtml(candidate.product_name || '') + '</button>'
      + sourceBadge(candidate)
      + (brand ? '<span class="goods-brand">' + escapeHtml(brand) + '</span>' : '')
      + '</div>'
      // 多个候选时才给切换下拉，精确匹配只展示一个商品
      + ((item.candidates || []).length > 1
        ? '<div class="candidate-switch">' + renderCandidates(item, index) + '</div>' : '')
      + '</div>'
      + '</div>';
    return html;
  }

  function renderActionCell(item, index) {
    return '<button type="button" class="btn-edit-model" data-edit-model="' + index + '">编辑</button>'
      + '<br><button type="button" class="btn-delete-row" data-delete-row="' + index + '">删除</button>';
  }

  function removeResultRow(index) {
    if (index < 0 || !matchResult.items[index]) return;
    matchResult.items.splice(index, 1);
    // 删除后行索引会前移，编辑中的行跟着移动；被删的就是编辑行则直接退出编辑
    if (editingIndex === index) editingIndex = -1;
    else if (editingIndex > index) editingIndex -= 1;
    updateResultSummary();
    renderResultBody();
    showToast('已移除该行');
  }

  function renderCandidates(item, index) {
    const candidates = item.candidates || [];
    if (!candidates.length) return '<span class="muted">无候选商品</span>';
    const placeholder = item.selected_product_id
      ? ''
      : '<option value="">请选择商品</option>';
    const options = candidates.map(candidate => {
      const label = (candidate.product_name || '未命名商品') + '｜' + (candidate.model || '无型号');
      const selected = Number(item.selected_product_id) === Number(candidate.product_id) ? ' selected' : '';
      return '<option value="' + candidate.product_id + '"' + selected + '>' + escapeHtml(label) + '</option>';
    }).join('');
    return '<select class="candidate-select" data-index="' + index + '" aria-label="第'
      + item.row_index + '行候选商品">' + placeholder + options + '</select>';
  }

  // 规格列的下拉选项
  function skuOptions(item) {
    const quotes = item.quotes && item.quotes.items ? item.quotes.items : [];
    return '<option value="">选择规格</option>'
      + quotes.map(quote => {
        const isSel = String(quote.variant_group_id) === String(item.selected_variant_group_id) ? ' selected' : '';
        return '<option value="' + escapeHtml(quote.variant_group_id) + '"' + isSel + '>'
          + escapeHtml(quote.specification || '默认规格') + '</option>';
      }).join('');
  }

  // 价格列：展示三种维度的价格（不含税 / 含专票 / 含普票）
  function priceRows(quote) {
    if (!quote) return '<span class="muted">-</span>';
    const rows = [
      ['不含税', quote.no_tax_price],
      ['含专票', quote.special_invoice_price],
      ['含普票', quote.general_invoice_price]
    ];
    return rows.map(([label, value]) => '<div class="price-row">'
      + '<span class="price-label">' + label + '</span>'
      + '<span class="price-value">' + (value ? '¥' + value : '-') + '</span>'
      + '</div>').join('');
  }

  // 规格列：选规格后由价格列展示对应价格
  function renderSpecCell(item, index) {
    if (!item.selected_product_id) {
      return '<span class="muted">-</span>';
    }
    if (item.quotes && item.quotes.items && item.quotes.items.length) {
      return '<select class="sku-select" data-index="' + index + '" aria-label="第'
        + item.row_index + '行规格">' + skuOptions(item) + '</select>';
    }
    // 规格还没查，点开下拉时按需加载
    return '<select class="sku-select" data-index="' + index + '" aria-label="第'
      + item.row_index + '行规格"><option value="">选择规格</option></select>';
  }

  function renderPriceCell(item, index) {
    const quotes = item.quotes && item.quotes.items ? item.quotes.items : [];
    const selected = quotes.find(q => String(q.variant_group_id) === String(item.selected_variant_group_id));
    return priceRows(selected);
  }

  // 按需加载该行商品的规格报价（同一商品只查一次，并发请求复用）
  async function ensureQuotes(index) {
    const item = matchResult.items[index];
    if (!item || !item.selected_product_id || item.quotes) return;
    const productId = item.selected_product_id;
    try {
      const quotesData = await fetchVariantQuotes(productId);
      // 请求期间该行可能已被替换，避免写回过期数据
      if (matchResult.items[index] !== item) return;
      const candidate = currentCandidate(item);
      const quoteItems = quotesData && Array.isArray(quotesData.items) ? quotesData.items : [];
      // 没有报价行的规格同样保留在下拉里，保证已选规格和可选规格一致
      const items = BulkParse.mergeSpecItems(quoteItems, candidate && candidate.variant_combinations);
      item.quotes = Object.assign({}, quotesData || {}, { items });
      // 默认选中已指定的规格；未指定或已失效时回退到第一条
      const quotes = item.quotes && item.quotes.items ? item.quotes.items : [];
      const hasSelectedSpec = quotes.some(quote => (
        String(quote.variant_group_id) === String(item.selected_variant_group_id)
      ));
      if (!hasSelectedSpec) {
        item.selected_variant_group_id = quotes.length ? quotes[0].variant_group_id : null;
      }
      // 只更新下拉选项，不重建单元格，避免已展开的下拉被关闭
      const select = resultBody.querySelector('.sku-select[data-index="' + index + '"]');
      if (select) select.innerHTML = skuOptions(item);
      const priceCell = resultBody.querySelector('.price-cell[data-index="' + index + '"]');
      if (priceCell) priceCell.innerHTML = renderPriceCell(item, index);
    } catch (err) {
      if (matchResult.items[index] !== item) return;
      showToast(err.message || '规格报价查询失败', 'error');
    }
  }

  // 结果渲染后为所有已匹配行加载报价，并默认选中第一条规格
  function loadAllQuotes() {
    matchResult.items.forEach((item, index) => {
      if (item.selected_product_id) ensureQuotes(index);
    });
  }

  function exportPriceNumber(value) {
    if (value === null || value === undefined || value === '') return null;
    const num = Number(value);
    return Number.isFinite(num) ? num : null;
  }

  // 按勾选的行组装导出行；未勾选或未选定商品的行不导出
  function buildExportRows() {
    const rows = [];
    matchResult.items.forEach(item => {
      if (!item.export_checked || !isExportable(item)) return;
      const candidate = currentCandidate(item);
      const quotes = item.quotes && item.quotes.items ? item.quotes.items : [];
      const quote = quotes.find(q => String(q.variant_group_id) === String(item.selected_variant_group_id)) || null;
      rows.push({
        row_index: item.row_index,
        product_name: candidate.product_name || '',
        model: candidate.model || '',
        specification: (quote && quote.specification) || candidate.specification || '',
        product_brand: candidate.product_brand || '',
        no_tax_price: exportPriceNumber(quote && quote.no_tax_price),
        special_invoice_price: exportPriceNumber(quote && quote.special_invoice_price),
        general_invoice_price: exportPriceNumber(quote && quote.general_invoice_price),
        shipping_origin: (quote && quote.shipping_origin) || '',
        technical_params: candidate.technical_params || '',
        warranty_time: (quote && quote.warranty_time) || '',
        remark: candidate.remark || '',
        expire_date: (quote && quote.expire_date) || '',
        freight_remark: [quote && quote.freight_remark, quote && quote.freight_note]
          .filter(Boolean).join('；')
      });
    });
    return rows;
  }

  async function exportExcel() {
    const btn = document.getElementById('exportExcelBtn');
    if (!btn || btn.disabled) return;
    // 未勾选任何行时给出提示，避免把未核对/未匹配的商品整表导出
    if (!matchResult.items.some(item => item.export_checked && isExportable(item))) {
      showToast('请先勾选需要导出的商品', 'error');
      return;
    }
    btn.disabled = true;
    const originalText = btn.textContent;
    btn.textContent = '导出中...';
    try {
      // 勾选行里报价尚未加载完的先补查，保证导出带出默认规格和发货信息
      await Promise.all(matchResult.items.map((item, index) => (
        item.export_checked && isExportable(item) && !item.quotes
          ? ensureQuotes(index) : Promise.resolve()
      )));
      const rows = buildExportRows();
      if (!rows.length) {
        showToast('没有可导出的匹配商品', 'error');
        return;
      }
      const response = await fetch('/api/sales/bulk/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rows })
      });
      if (!response.ok) {
        const detail = await response.json().catch(() => ({}));
        throw new Error(detail.detail || '导出失败');
      }
      const blob = await response.blob();
      const disposition = response.headers.get('Content-Disposition') || '';
      const nameMatch = disposition.match(/filename\*=UTF-8''([^;]+)/i);
      const filename = nameMatch ? decodeURIComponent(nameMatch[1]) : '批量询价报价单.xlsx';
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      showToast('Excel 已导出');
    } catch (err) {
      showToast(err.message || '导出失败', 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = originalText;
    }
  }

  /* ========== 商品详情：复用销售页的详情弹窗 ========== */
  // 详情只在销售页实现，这里直接带着型号和商品 ID 打开销售页对应商品
  function openSalesDetail(index) {
    const item = matchResult.items[index];
    const candidate = currentCandidate(item);
    if (!candidate) {
      showToast('该型号没有匹配到商品', 'error');
      return;
    }
    const keyword = encodeURIComponent(candidate.model || candidate.product_name || '');
    const url = '/sales?keyword=' + keyword + '&open_id=' + candidate.product_id;
    window.open(url, '_blank', 'noopener');
  }

  resultBody.addEventListener('change', event => {
    const target = event.target;
    if (target.matches('.row-check')) {
      const index = Number(target.dataset.checkIndex);
      const item = matchResult.items[index];
      if (item) item.export_checked = target.checked;
      updateCheckAll();
      return;
    }
    if (target.matches('.candidate-select')) {
      const index = Number(target.dataset.index);
      const item = matchResult.items[index];
      item.selected_product_id = target.value ? Number(target.value) : null;
      item.quotes = null;
      item.selected_variant_group_id = null;
      if (!isExportable(item)) item.export_checked = false;
      const checkCol = target.closest('tr').querySelector('.check-col');
      if (checkCol) checkCol.innerHTML = renderRowCheck(item, index);
      updateCheckAll();
      const specCell = resultBody.querySelector('.spec-cell[data-index="' + index + '"]');
      if (specCell) specCell.innerHTML = renderSpecCell(item, index);
      const priceCell = resultBody.querySelector('.price-cell[data-index="' + index + '"]');
      if (priceCell) priceCell.innerHTML = renderPriceCell(item, index);
      ensureQuotes(index);
      return;
    }
    if (target.matches('.sku-select')) {
      const index = Number(target.dataset.index);
      const item = matchResult.items[index];
      item.selected_variant_group_id = target.value || null;
      const priceCell = resultBody.querySelector('.price-cell[data-index="' + index + '"]');
      if (priceCell) priceCell.innerHTML = renderPriceCell(item, index);
    }
  });
  // 下拉展开时按需加载该行商品的规格报价
  resultBody.addEventListener('mousedown', event => {
    const select = event.target.closest('.sku-select');
    if (!select) return;
    const index = Number(select.dataset.index);
    const item = matchResult.items[index];
    if (item && !item.quotes) ensureQuotes(index);
  });
  // 点击候选型号时不让输入框失焦，避免下拉提前关闭
  resultBody.addEventListener('mousedown', event => {
    if (event.target.closest('.model-edit-option')) event.preventDefault();
  });
  // 输入型号时防抖模糊搜索候选
  resultBody.addEventListener('input', event => {
    if (!event.target.closest('.model-edit-input')) return;
    const index = Number(event.target.dataset.editIndex);
    clearTimeout(modelSearchTimer);
    modelSearchTimer = setTimeout(() => searchModelOptions(index, event.target.value), 180);
  });
  // 输入框失焦后收起下拉
  resultBody.addEventListener('focusout', event => {
    if (!event.target.closest('.model-edit-input')) return;
    setTimeout(() => { if (editingIndex >= 0) closeModelDropdown(); }, 180);
  });
  resultBody.addEventListener('click', event => {
    const del = event.target.closest('[data-delete-row]');
    if (del) {
      removeResultRow(Number(del.dataset.deleteRow));
      return;
    }
    const edit = event.target.closest('[data-edit-model]');
    if (edit) {
      startEditModel(Number(edit.dataset.editModel));
      return;
    }
    const confirm = event.target.closest('[data-confirm-model]');
    if (confirm) {
      confirmEditModel(Number(confirm.dataset.confirmModel));
      return;
    }
    const cancel = event.target.closest('[data-cancel-model]');
    if (cancel) {
      cancelEditModel();
      return;
    }
    const option = event.target.closest('.model-edit-option');
    if (option) {
      const input = resultBody.querySelector('.model-edit-input[data-edit-index="' + option.dataset.index + '"]');
      if (input) input.value = option.dataset.model || '';
      closeModelDropdown();
      return;
    }
    const detail = event.target.closest('[data-detail-index]');
    if (detail) {
      openSalesDetail(Number(detail.dataset.detailIndex));
    }
  });
  // 编辑框里回车提交，Esc 取消
  resultBody.addEventListener('keydown', event => {
    const input = event.target.closest('.model-edit-input');
    if (!input) return;
    const index = Number(input.dataset.editIndex);
    if (event.key === 'Enter') {
      event.preventDefault();
      closeModelDropdown();
      confirmEditModel(index);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      closeModelDropdown();
      cancelEditModel();
    }
  });
  document.getElementById('checkAll').addEventListener('change', event => {
    const checked = event.target.checked;
    matchResult.items.forEach(item => {
      if (isExportable(item)) item.export_checked = checked;
    });
    resultBody.querySelectorAll('.row-check').forEach(cb => { cb.checked = checked; });
    updateCheckAll();
  });
  document.getElementById('exportExcelBtn').addEventListener('click', exportExcel);
  document.getElementById('backToPasteBtn').addEventListener('click', () => showView('entry'));

  /* ========== 顶部搜索：跳到销售查询页并带上关键词 ========== */
  document.getElementById('siteSearchForm').addEventListener('submit', event => {
    event.preventDefault();
    const keyword = document.getElementById('siteSearchInput').value.trim();
    if (!keyword) {
      showToast('请输入搜索关键词', 'error');
      return;
    }
    location.href = '/sales?keyword=' + encodeURIComponent(keyword);
  });
