(function () {
    'use strict';

    var state = {
        items: [],
        productTypes: [],
        scope: 'category',
        editingId: null,
        defaultRuleId: null,
        pickedPart: null,
        pickedSku: null,
        partSkus: [],
        specFilters: {},
        searchTimer: null,
        valueOptions: [],
        pickedValue: '',
    };

    function $(id) { return document.getElementById(id); }

    function esc(value) {
        return String(value === null || value === undefined ? '' : value)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    async function api(url, options) {
        var response = await fetch(url, Object.assign({
            headers: { 'Content-Type': 'application/json' },
        }, options || {}));
        var data = null;
        try { data = await response.json(); } catch (e) { data = null; }
        if (!response.ok) {
            throw new Error((data && data.detail) || ('请求失败（' + response.status + '）'));
        }
        return data;
    }

    var toastTimer = null;
    function toast(message, type) {
        var box = $('mxToast');
        if (!box) {
            box = document.createElement('div');
            box.id = 'mxToast';
            box.className = 'toast';
            document.body.appendChild(box);
        }
        box.textContent = message;
        box.className = 'toast show' + (type === 'error' ? ' error' : '');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(function () { box.className = 'toast'; }, 2600);
    }

    function scopeTag(scope, label) {
        return '<span class="mx-scope mx-scope-' + esc(scope) + '">' + esc(label) + '</span>';
    }

    // 历史数据里有人被写成「未知」，那是取不到用户时的兜底值，不该当真名显示
    function realUser(value) {
        var name = String(value == null ? '' : value).trim();
        return (!name || name === '未知') ? '' : name;
    }

    // 和日志页一致：日期/时间两行，去掉多余的秒，表格里更好读
    function formatTime(value) {
        var raw = String(value == null ? '' : value).trim();
        if (!raw) return '<span class="mx-muted">—</span>';
        var date = new Date(raw.replace(' ', 'T'));
        if (Number.isNaN(date.getTime())) return esc(raw);
        var pad = function (n) { return String(n).padStart(2, '0'); };
        return pad(date.getMonth() + 1) + '-' + pad(date.getDate()) +
            ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
    }

    // ---------- 列表 ----------

    function renderRows() {
        var keyword = $('mxSearch').value.trim().toLowerCase();
        var scopeFilter = $('mxScopeFilter').value;
        var body = $('mxTableBody');

        var rows = state.items.filter(function (item) {
            if (scopeFilter && item.scope !== scopeFilter) return false;
            if (!keyword) return true;
            var haystack = [item.scope_value, item.scope_label_text, item.remark]
                .join(' ').toLowerCase();
            return haystack.indexOf(keyword) >= 0;
        });

        $('mxCount').textContent = String(rows.length);

        if (!rows.length) {
            body.innerHTML = '<tr><td colspan="7" class="mx-empty">' +
                (state.items.length ? '没有匹配的配置' : '还没有配置，用上面「新增系数配置」加一条') +
                '</td></tr>';
            return;
        }

        body.innerHTML = rows.map(function (item) {
            var valueText;
            if (item.scope === 'part') {
                valueText = item.scope_label_text
                    ? esc(item.scope_label_text)
                    : '<span class="mx-muted">商品已删除</span>';
            } else if (item.scope === 'sku') {
                valueText = item.scope_label_text
                    ? esc(item.scope_label_text)
                    : '<span class="mx-muted">规格已删除</span>';
            } else {
                valueText = esc(item.scope_value);
            }
            return '<tr data-id="' + item.id + '">' +
                '<td>' + scopeTag(item.scope, item.scope_label) + '</td>' +
                '<td class="mx-value-text">' + valueText + '</td>' +
                '<td class="mx-multiplier">' + esc(item.multiplier) + '</td>' +
                '<td class="mx-remark">' + (item.remark ? esc(item.remark) : '<span class="mx-muted">—</span>') + '</td>' +
                '<td>' + (item.is_enabled
                    ? '<span class="mx-on">启用</span>'
                    : '<span class="mx-off">停用</span>') + '</td>' +
                '<td class="mx-time">' + formatTime(item.update_time) +
                    (realUser(item.update_user)
                        ? '<span class="mx-time-user">' + esc(realUser(item.update_user)) + '</span>'
                        : '') +
                '</td>' +
                '<td class="mx-ops">' + (item.scope === 'default'
                    ? '<span class="mx-muted">在顶部修改</span>'
                    : '<button class="mx-link" data-act="edit" data-id="' + item.id + '">编辑</button>' +
                      '<button class="mx-link" data-act="toggle" data-id="' + item.id + '">' +
                          (item.is_enabled ? '停用' : '启用') + '</button>' +
                      '<button class="mx-link mx-link-danger" data-act="del" data-id="' + item.id + '">删除</button>') +
                '</td>' +
            '</tr>';
        }).join('');
    }

    async function load() {
        try {
            var data = await api('/api/sales-multipliers');
            state.items = data.items || [];
            state.productTypes = data.product_types || [];
            var def = state.items.find(function (i) { return i.scope === 'default'; });
            if (def) {
                state.defaultRuleId = def.id;
                $('defaultValue').textContent = def.multiplier;
                $('defaultInput').value = def.multiplier;
            }
            renderRows();
            fillValueSelect();
        } catch (error) {
            $('mxTableBody').innerHTML =
                '<tr><td colspan="7" class="mx-empty">加载失败：' + esc(error.message) + '</td></tr>';
        }
    }

    // ---------- 新增表单 ----------

    function setScope(scope) {
        state.scope = scope;
        state.pickedPart = null;
        state.pickedSku = null;
        state.partSkus = [];
        state.editingId = null;
        $('mxFormTitle').textContent = '新增系数配置';
        $('mxSubmit').textContent = '保存配置';

        Array.prototype.forEach.call($('mxScopeTabs').children, function (tab) {
            tab.classList.toggle('is-active', tab.dataset.scope === scope);
        });

        $('mxPartSelected').style.display = 'none';
        $('mxPartSelected').innerHTML = '';
        $('mxPartResults').innerHTML = '';
        $('mxPartSearch').value = '';
        $('mxPartSearch').style.display = '';
        $('mxSkuWrap').style.display = 'none';
        $('mxSpecPicker').innerHTML = '';
        $('mxSkuList').innerHTML = '';
        state.specFilters = {};
        $('mxMultiplier').value = '';
        $('mxRemark').value = '';

        var valuePicker = $('mxValuePicker');
        var picker = $('mxPartPicker');

        if (scope === 'part' || scope === 'sku') {
            valuePicker.style.display = 'none';
            picker.style.display = '';
            $('mxValueLabel').textContent = scope === 'sku' ? '选择商品与规格' : '选择商品';
            $('mxPartSearch').placeholder = scope === 'sku'
                ? '先按名称 / 型号 / 品牌找到商品，再选它的规格'
                : '按名称 / 型号 / 品牌搜索';
            $('mxValueHint').textContent = '';
            $('mxPartSearch').focus();
        } else {
            picker.style.display = 'none';
            valuePicker.style.display = '';
            $('mxValueLabel').textContent = '范围取值';
            fillValueSelect();
            $('mxValueHint').textContent = '';
        }
    }

    function fillValueSelect() {
        // 只有分类维度需要候选值；产品名称维度已不支持新增（历史规则仍可编辑）
        if (state.scope !== 'category') return;
        // 分类维度只列产品分类树的第三级（小类），与配件维护页用的同一份标准
        var seen = {};
        var options = [];
        state.productTypes.forEach(function (entry) {
            var value = typeof entry === 'string' ? entry : entry.value;
            if (!value || seen[value]) return;
            seen[value] = 1;
            options.push({
                value: value,
                count: typeof entry === 'string' ? null : entry.count,
            });
        });
        state.valueOptions = options;
        state.pickedValue = '';
        $('mxValueInput').value = '';
        $('mxValueResults').style.display = 'none';
        $('mxValueResults').innerHTML = '';
    }

    function renderValueResults(keyword) {
        var box = $('mxValueResults');
        var kw = (keyword || '').trim().toLowerCase();
        var list = state.valueOptions.filter(function (opt) {
            return !kw || opt.value.toLowerCase().indexOf(kw) >= 0;
        }).slice(0, 50);
        if (!list.length) {
            box.innerHTML = '<div class="mx-part-empty">' +
                (state.valueOptions.length ? '没有匹配项，可直接输入作为取值' : '暂无可选项') + '</div>';
            box.style.display = '';
            return;
        }
        box.innerHTML = list.map(function (opt) {
            return '<button type="button" class="mx-value-item' +
                (opt.value === state.pickedValue ? ' is-active' : '') + '" data-value="' + esc(opt.value) + '">' +
                '<span>' + esc(opt.value) + '</span>' +
                (opt.count !== null ? '<span class="mx-value-count">' + opt.count + ' 个</span>' : '') +
                '</button>';
        }).join('');
        box.style.display = '';
    }

    function pickValue(value) {
        state.pickedValue = value;
        $('mxValueInput').value = value;
        $('mxValueResults').style.display = 'none';
    }

    function renderPartResults(items) {
        var box = $('mxPartResults');
        if (!items.length) {
            box.innerHTML = '<div class="mx-part-empty">没找到匹配的商品</div>';
            return;
        }
        box.innerHTML = items.map(function (item) {
            var sub = [];
            if (item.model) sub.push('<span class="mx-part-model">' + esc(item.model) + '</span>');
            if (item.product_brand) sub.push('<span class="mx-part-subtext">' + esc(item.product_brand) + '</span>');
            if (item.product_type) sub.push('<span class="mx-part-subtext">' + esc(item.product_type) + '</span>');
            return '<button type="button" class="mx-part-item" data-part="' +
                esc(JSON.stringify(item)) + '">' +
                '<span class="mx-part-main">' +
                    '<span class="mx-part-name">' + esc(item.product_name || item.label || '—') + '</span>' +
                    '<span class="mx-part-sub">' + sub.join('') + '</span>' +
                '</span>' +
            '</button>';
        }).join('');
    }

    function searchParts() {
        var keyword = $('mxPartSearch').value.trim();
        if (!keyword) { $('mxPartResults').innerHTML = ''; return; }
        clearTimeout(state.searchTimer);
        state.searchTimer = setTimeout(async function () {
            try {
                var data = await api('/api/sales-multipliers/parts?q=' + encodeURIComponent(keyword));
                renderPartResults(data.items || []);
            } catch (error) {
                $('mxPartResults').innerHTML =
                    '<div class="mx-part-empty">搜索失败：' + esc(error.message) + '</div>';
            }
        }, 250);
    }

    function resetPartHint() {
        $('mxValueHint').textContent = '';
    }

    async function pickPart(item) {
        state.pickedPart = item;
        state.pickedSku = null;
        resetPartHint();
        $('mxPartResults').innerHTML = '';
        $('mxPartSearch').value = '';
        $('mxPartSearch').style.display = 'none';

        var box = $('mxPartSelected');
        box.style.display = '';
        box.innerHTML = '已选商品：<strong>' + esc(item.label || item.product_name) + '</strong>' +
            ' <button type="button" class="mx-link" id="mxPartClear">重新选择</button>';
        $('mxPartClear').addEventListener('click', function () {
            state.pickedPart = null;
            state.pickedSku = null;
            state.partSkus = [];
            box.style.display = 'none';
            box.innerHTML = '';
            $('mxSkuWrap').style.display = 'none';
            $('mxSpecPicker').innerHTML = '';
            $('mxSkuList').innerHTML = '';
            state.specFilters = {};
            resetPartHint();
            $('mxPartSearch').style.display = '';
            $('mxPartSearch').focus();
        });

        if (state.scope === 'sku') await loadSkus(item.id);
    }

    function specValue(sku, name) {
        var hit = (sku.specs_list || []).find(function (s) { return s.name === name; });
        return hit ? hit.value : '';
    }

    function specColumns() {
        var names = [];
        state.partSkus.forEach(function (sku) {
            (sku.specs_list || []).forEach(function (s) {
                if (s.name && names.indexOf(s.name) < 0) names.push(s.name);
            });
        });
        return names;
    }

    function specOptions(name) {
        var values = [];
        state.partSkus.forEach(function (sku) {
            var v = specValue(sku, name);
            if (v && values.indexOf(v) < 0) values.push(v);
        });
        return values;
    }

    function matchedSkus() {
        var active = Object.keys(state.specFilters).filter(function (n) { return !!state.specFilters[n]; });
        if (!active.length) return state.partSkus.slice();
        return state.partSkus.filter(function (sku) {
            return active.every(function (n) { return specValue(sku, n) === state.specFilters[n]; });
        });
    }

    // 选了某值后，是否还能凑出至少一个 SKU
    function specAvailable(name, value) {
        if (state.specFilters[name] === value) return true;
        return state.partSkus.some(function (sku) {
            if (specValue(sku, name) !== value) return false;
            return Object.keys(state.specFilters).every(function (other) {
                return other === name || specValue(sku, other) === state.specFilters[other];
            });
        });
    }

    async function loadSkus(partId) {
        $('mxSkuWrap').style.display = '';
        $('mxSpecPicker').innerHTML = '<div class="mx-part-empty">加载规格...</div>';
        $('mxSkuList').innerHTML = '';
        state.specFilters = {};
        state.pickedSku = null;
        try {
            var data = await api('/api/sales-multipliers/skus?part_id=' + encodeURIComponent(partId));
            state.partSkus = data.items || [];
            if (!state.partSkus.length) {
                $('mxSkuWrap').style.display = 'none';
                return;
            }
            renderSpecPicker();
            renderSkus();
        } catch (error) {
            $('mxSpecPicker').innerHTML = '<div class="mx-part-empty">加载失败：' + esc(error.message) + '</div>';
        }
    }

    function renderSpecPicker() {
        var columns = specColumns();
        var box = $('mxSpecPicker');
        if (!columns.length) {
            box.innerHTML = '';
            return;
        }
        var groups = columns.map(function (name) {
            var opts = specOptions(name).map(function (value) {
                var selected = state.specFilters[name] === value;
                var disabled = !selected && !specAvailable(name, value);
                return '<button type="button" class="sku-spec-option' + (selected ? ' active' : '') +
                    (disabled ? ' is-disabled' : '') + '"' + (disabled ? ' disabled aria-disabled="true"' : '') +
                    ' data-spec-name="' + esc(name) + '" data-spec-value="' + esc(value) + '">' +
                    esc(value) + '</button>';
            }).join('');
            return '<div class="sku-spec-group"><span class="sku-spec-label" title="' + esc(name) + '">' +
                esc(name) + '</span><div class="sku-spec-values">' + opts + '</div></div>';
        }).join('');
        box.innerHTML = '<div class="sku-spec-picker"><div class="sku-spec-groups">' + groups + '</div></div>';
    }

    function renderSkus() {
        var list = $('mxSkuList');
        var matched = matchedSkus();
        if (!matched.length) {
            list.innerHTML = '<div class="mx-part-empty">没有匹配的规格组合</div>';
            state.pickedSku = null;
            return;
        }
        // 只在唯一命中时自动选中
        if (matched.length === 1) {
            state.pickedSku = matched[0];
        } else {
            state.pickedSku = null;
        }
        list.innerHTML = matched.map(function (sku) {
            var flags = [];
            if (sku.has_quote) flags.push('有报价');
            if (sku.is_discontinued) flags.push('已停产');
            var active = state.pickedSku && state.pickedSku.variant_group_id === sku.variant_group_id;
            return '<button type="button" class="mx-sku-item' + (active ? ' is-active' : '') +
                '" data-vid="' + esc(sku.variant_group_id) + '">' +
                '<span class="mx-sku-specs">' + esc(sku.specs || '（无规格值）') + '</span>' +
                (flags.length ? '<span class="mx-sku-flags">' + esc(flags.join(' ｜ ')) + '</span>' : '') +
            '</button>';
        }).join('');
        if (state.pickedSku) {
            $('mxValueHint').textContent = '已定位 SKU：' + (state.pickedSku.specs || state.pickedSku.variant_group_id);
        } else {
            $('mxValueHint').textContent = '还有 ' + matched.length + ' 个规格组合，继续点选直到只剩 1 个';
        }
    }

    function toggleSpec(name, value) {
        if (state.specFilters[name] === value) {
            delete state.specFilters[name];
        } else {
            state.specFilters[name] = value;
        }
        renderSpecPicker();
        renderSkus();
    }

    async function submitForm() {
        var multiplier = $('mxMultiplier').value.trim();
        var remark = $('mxRemark').value.trim();
        var scope = state.scope;
        var value = '';

        if (!multiplier) { toast('请填写系数', 'error'); return; }

        if (scope === 'category' || scope === 'product_name') {
            value = $('mxValueInput').value.trim();
            if (!value) { toast('请填写或选择范围取值', 'error'); return; }
        } else if (scope === 'part') {
            if (!state.pickedPart) { toast('请先搜索并选择商品', 'error'); return; }
            value = String(state.pickedPart.id);
        } else if (scope === 'sku') {
            if (!state.pickedPart) { toast('请先选择商品', 'error'); return; }
            if (!state.pickedSku) { toast('请选择要单独定价的规格', 'error'); return; }
            value = state.pickedSku.variant_group_id;
        }

        try {
            var payload = {
                scope: scope,
                scope_value: value,
                multiplier: Number(multiplier),
                remark: remark || null,
            };
            if (scope === 'sku' && state.pickedPart) payload.part_id = state.pickedPart.id;
            await api('/api/sales-multipliers', {
                method: 'POST',
                body: JSON.stringify(payload),
            });
            toast('已新增');
            setScope(state.scope);
            await load();
        } catch (error) {
            toast(error.message, 'error');
        }
    }

    // ---------- 编辑弹窗（只改系数和备注，范围不可变） ----------

    function openEditDialog(item) {
        state.editingId = item.id;
        $('mxEditScope').textContent = item.scope_label + ' ｜ ' +
            (item.scope_label_text || item.scope_value);
        $('mxEditTarget').innerHTML = scopeTag(item.scope, item.scope_label) +
            '<span class="mx-edit-target-value">' +
            esc(item.scope_label_text || item.scope_value) + '</span>';
        $('mxEditMultiplier').value = item.multiplier;
        $('mxEditRemark').value = item.remark || '';
        $('mxEditOverlay').style.display = 'flex';
        $('mxEditMultiplier').focus();
    }

    function closeEditDialog() {
        $('mxEditOverlay').style.display = 'none';
        state.editingId = null;
    }

    function startEdit(id) {
        var item = state.items.find(function (i) { return i.id === id; });
        if (item) openEditDialog(item);
    }

    async function saveEdit() {
        if (!state.editingId) return;
        var multiplier = $('mxEditMultiplier').value.trim();
        if (!multiplier) { toast('请填写系数', 'error'); return; }
        try {
            await api('/api/sales-multipliers/' + state.editingId, {
                method: 'PUT',
                body: JSON.stringify({
                    multiplier: Number(multiplier),
                    remark: $('mxEditRemark').value.trim() || null,
                    is_enabled: true,
                }),
            });
            toast('已保存');
            closeEditDialog();
            await load();
        } catch (error) {
            toast(error.message, 'error');
        }
    }

    async function toggleRule(id) {
        var item = state.items.find(function (i) { return i.id === id; });
        if (!item) return;
        try {
            await api('/api/sales-multipliers/' + id, {
                method: 'PUT',
                body: JSON.stringify({
                    multiplier: Number(item.multiplier),
                    remark: item.remark || null,
                    is_enabled: !item.is_enabled,
                }),
            });
            toast(item.is_enabled ? '已停用' : '已启用');
            await load();
        } catch (error) {
            toast(error.message, 'error');
        }
    }

    async function removeRule(id) {
        var item = state.items.find(function (i) { return i.id === id; });
        if (!item) return;
        var name = item.scope_label_text || item.scope_value;
        if (!confirm('删除这条系数配置？\n' + item.scope_label + '：' + name)) return;
        try {
            await api('/api/sales-multipliers/' + id, { method: 'DELETE' });
            toast('已删除');
            await load();
        } catch (error) {
            toast(error.message, 'error');
        }
    }

    async function saveDefault() {
        var value = $('defaultInput').value.trim();
        if (!value) { toast('请填写默认系数', 'error'); return; }
        if (!state.defaultRuleId) { toast('默认系数配置缺失，请刷新页面', 'error'); return; }
        try {
            await api('/api/sales-multipliers/' + state.defaultRuleId, {
                method: 'PUT',
                body: JSON.stringify({ multiplier: Number(value), remark: null, is_enabled: true }),
            });
            toast('默认系数已保存');
            await load();
        } catch (error) {
            toast(error.message, 'error');
        }
    }

    function bind() {
        $('mxScopeTabs').addEventListener('click', function (event) {
            var tab = event.target.closest('.mx-tab');
            if (!tab || tab.disabled) return;
            Array.prototype.forEach.call($('mxScopeTabs').children, function (t) { t.disabled = false; });
            setScope(tab.dataset.scope);
        });

        $('mxValueInput').addEventListener('input', function () {
            state.pickedValue = '';
            renderValueResults($('mxValueInput').value);
        });
        $('mxValueInput').addEventListener('focus', function () {
            renderValueResults($('mxValueInput').value);
        });
        $('mxValueResults').addEventListener('click', function (event) {
            var button = event.target.closest('button[data-value]');
            if (!button) return;
            pickValue(button.dataset.value);
        });

        $('mxSpecPicker').addEventListener('click', function (event) {
            var button = event.target.closest('button[data-spec-name]');
            if (!button || button.disabled) return;
            toggleSpec(button.dataset.specName, button.dataset.specValue);
        });

        $('mxPartSearch').addEventListener('input', searchParts);

        $('mxPartResults').addEventListener('click', function (event) {
            var button = event.target.closest('button[data-part]');
            if (!button) return;
            try { pickPart(JSON.parse(button.dataset.part)); } catch (e) { /* 解析失败忽略 */ }
        });

        $('mxSkuList').addEventListener('click', function (event) {
            var button = event.target.closest('.mx-sku-item');
            if (!button) return;
            var sku = state.partSkus.find(function (s) {
                return s.variant_group_id === button.dataset.vid;
            });
            if (sku) {
                state.pickedSku = sku;
                renderSkus();
            }
        });

        $('mxSubmit').addEventListener('click', submitForm);
        $('defaultSave').addEventListener('click', saveDefault);

        $('mxEditSave').addEventListener('click', saveEdit);
        $('mxEditCancel').addEventListener('click', closeEditDialog);
        $('mxEditClose').addEventListener('click', closeEditDialog);
        $('mxEditOverlay').addEventListener('click', function (event) {
            if (event.target === $('mxEditOverlay')) closeEditDialog();
        });
        document.addEventListener('keydown', function (event) {
            if (event.key === 'Escape' && $('mxEditOverlay').style.display === 'flex') closeEditDialog();
        });

        document.addEventListener('click', function (event) {
            if (!$('mxValuePicker').contains(event.target)) {
                $('mxValueResults').style.display = 'none';
            }
        });

        $('mxSearch').addEventListener('input', renderRows);
        $('mxScopeFilter').addEventListener('change', renderRows);

        $('mxTableBody').addEventListener('click', function (event) {
            var button = event.target.closest('button[data-act]');
            if (!button) return;
            var id = Number(button.dataset.id);
            var act = button.dataset.act;
            if (act === 'edit') startEdit(id);
            else if (act === 'toggle') toggleRule(id);
            else if (act === 'del') removeRule(id);
        });
    }

    bind();
    setScope('category');
    load();
})();
