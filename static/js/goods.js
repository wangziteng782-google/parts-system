/* /goods-sku 右侧：按最新商品详情/SKU 组合图片实现，数据走现有接口 */
(function () {
    'use strict';

    const state = {
        productId: null,
        product: null,
        specs: [],
        combos: [],
        originalCombos: [],
        selectedGroupId: null,
        dirty: {},
        specFilters: {},
        newGroups: {},
        imageIndex: 0,
        relationsLoaded: null,
    };
    let localSeq = 0;

    function deepCopy(value) {
        return JSON.parse(JSON.stringify(value));
    }

    function esc(value) {
        return String(value ?? '').replace(/[&<>"']/g, function (ch) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
        });
    }

    function numValue(value) {
        if (value === null || value === undefined || value === '') return '';
        return Number(value).toFixed(2);
    }

    function toNumber(raw) {
        if (raw === null || raw === undefined || String(raw).trim() === '') return null;
        const num = Number(raw);
        if (isNaN(num) || num < 0) throw new Error('请输入不小于 0 的数字');
        return Math.round(num * 100) / 100;
    }

    function isManualPricing() {
        return Number(state.product && state.product.pricing_mode) === 2;
    }

    // 「外」标记跟商品详情供应商面板保持一致：商品库导入商品/EXT 商品不标采购价
    function isExternalBadgeSuppressed() {
        const product = state.product || {};
        return Number(product.pricing_mode) === 2
            || String(product.sku_code || '').startsWith('EXT-');
    }

    function isSaleRow(row) {
        return !!row.__sale || !String(row.supplier || '').trim();
    }

    function extFields(row) {
        return String((row && row.external_price_fields) || '').split(',').filter(Boolean);
    }

    // 该行对外展示哪几档价
    // 正常看 external_price_fields；历史数据里存在只勾了总开关、没勾具体票种的行，
    // 这种兜底为三档全部展示，避免价格盒漏掉金额
    function extTiers(row) {
        const fields = extFields(row);
        if (fields.length) return fields;
        if (row && Number(row.is_external_visible) === 1) return ['no_tax', 'special', 'general'];
        return [];
    }

    // 只用于「外」标记：不沿用旧 is_external_visible 兜底，且跟商品详情一样抑制商品库/EXT 商品
    function badgeTiers(row) {
        if (isExternalBadgeSuppressed()) return [];
        return extFields(row);
    }

    function rowKey(row) {
        if (row.__localId) return 'n:' + row.__localId;
        if (row.__sale) return 'sale:' + row.variant_group_id;
        return 'p:' + row.id;
    }

    function findRow(key) {
        for (const combo of state.combos) {
            for (const row of combo.prices || []) {
                if (rowKey(row) === key) return { combo: combo, row: row };
            }
        }
        return null;
    }

    function specText(combo) {
        if (!combo) return '默认规格';
        return (combo.specs || []).map(function (item) {
            return item.value || item.name;
        }).join(' / ') || '默认规格';
    }

    function specColumns() {
        const names = [];
        (state.specs || []).forEach(function (spec) {
            const name = spec && spec.spec_name;
            if (name && !names.includes(name)) names.push(name);
        });
        state.combos.forEach(function (combo) {
            (combo.specs || []).forEach(function (item) {
                if (item.name && !names.includes(item.name)) names.push(item.name);
            });
        });
        return names.filter(function (name) {
            return state.combos.some(function (combo) {
                return specValue(combo, name) !== '';
            });
        });
    }
    function specValue(combo, name) {
        const hit = (combo.specs || []).find(function (item) { return item.name === name; });
        return hit ? String(hit.value ?? '') : '';
    }

    function specFilterOptions(name) {
        const values = [];
        state.combos.forEach(function (combo) {
            const value = specValue(combo, name);
            if (value && !values.includes(value)) values.push(value);
        });
        return values.sort(function (a, b) {
            return String(a).localeCompare(String(b), 'zh-CN', { numeric: true });
        });
    }

    function activeSpecFilters() {
        return Object.keys(state.specFilters).filter(function (name) {
            return !!state.specFilters[name];
        });
    }

    function visibleCombos() {
        const active = activeSpecFilters();
        if (!active.length) return state.combos;
        return state.combos.filter(function (combo) {
            return active.every(function (name) {
                return specValue(combo, name) === state.specFilters[name];
            });
        });
    }

    // 已选其它维度后，这个规格值还能不能凑出组合；选中值始终可再点一次取消
    function specValueAvailable(name, value) {
        if (state.specFilters[name] === value) return true;
        return state.combos.some(function (combo) {
            if (specValue(combo, name) !== value) return false;
            return activeSpecFilters().every(function (other) {
                return other === name || specValue(combo, other) === state.specFilters[other];
            });
        });
    }

    // 只有点选后唯一命中一个组合，才给出可编辑的价格/供应商卡片
    function pickedCombo() {
        if (!specColumns().length) {
            return state.combos.find(function (combo) {
                return String(combo.variant_group_id) === String(state.selectedGroupId);
            }) || null;
        }
        const matched = visibleCombos();
        return matched.length === 1 ? matched[0] : null;
    }

    function saleRowFor(combo) {
        return (combo.prices || []).find(isSaleRow) || null;
    }

    // 0 视为未填，避免卡片上出现「¥0.00～¥xxx」这种无意义区间
    function rangeText(values) {
        const usable = values.filter(function (value) { return value > 0; });
        if (!usable.length) return '';
        const min = Math.min.apply(null, usable);
        const max = Math.max.apply(null, usable);
        return '¥' + min.toFixed(2) + (max > min ? '～¥' + max.toFixed(2) : '');
    }

    function priceRangeText(field) {
        const values = [];
        state.combos.forEach(function (combo) {
            (combo.prices || []).forEach(function (row) {
                if (isSaleRow(row) || row.__deleted) return;
                const value = row[field];
                if (value === null || value === undefined || value === '') return;
                values.push(Number(value));
            });
        });
        return rangeText(values);
    }

    // 只统计勾了「对外展示」的价格
    function extRangeText(tier) {
        const values = [];
        state.combos.forEach(function (combo) {
            (combo.prices || []).forEach(function (row) {
                if (isSaleRow(row) || row.__deleted) return;
                if (extTiers(row).indexOf(tier.key) < 0) return;
                const value = row[tier.field];
                if (value === null || value === undefined || value === '') return;
                values.push(Number(value));
            });
        });
        return rangeText(values);
    }

    // 销售价：人工定价取手填值，成本推算取系数算出的展示价
    function retailRangeText() {
        const values = [];
        state.combos.forEach(function (combo) {
            const value = retailInfo(combo).value;
            if (value === null || value === undefined || value === '') return;
            values.push(Number(value));
        });
        return rangeText(values);
    }

    function moneyText(value) {
        const number = Number(value);
        return value === null || value === undefined || value === '' || !(number > 0) ? '' : '¥' + number.toFixed(2);
    }

    // 三个基础价固定占位，值只取「勾选对外展示」的；没勾的显示横杠
    // 定价模式=1（采购成本推算销售价）不展示销售价
    function priceBoxHtml() {
        const combo = pickedCombo();
        // 三个票种的可选档位，key 对应 external_price_fields 里的取值
        const TIERS = [
            { key: 'no_tax', label: '不含票价', labelRange: '不含票价区间', field: 'no_tax_price' },
            { key: 'special', label: '含专票', labelRange: '专票价区间', field: 'purchase_special_invoice' },
            { key: 'general', label: '含普票', labelRange: '普票价区间', field: 'purchase_general_invoice' },
        ];
        let slots = [];
        if (combo) {
            // 单组合：逐个供应商看它勾了哪些票种，命中就取该行价格
            const rows = (combo.prices || []).filter(function (item) {
                return !isSaleRow(item) && !item.__deleted;
            });
            TIERS.forEach(function (tier) {
                const row = rows.find(function (item) {
                    return extTiers(item).indexOf(tier.key) >= 0;
                });
                // 三个基础价固定占位，没勾的显示横杠；勾了且还没价的也可以点开填
                // 带上价格行 id + 票种字段，点一下就能定位到这一档直接改
                slots.push({
                    label: tier.label,
                    value: row ? moneyText(row[tier.field]) : '',
                    editable: !!(row && row.id),
                    priceId: row ? row.id : null,
                    field: tier.field,
                    tierKey: tier.key,
                });
            });
            if (isManualPricing()) slots.push({ label: '销售价', value: moneyText(retailInfo(combo).value) });
        } else {
            // 未选中组合：按对外展示口径定位价格行；若该票种各组合的值相同，
            // 显示的就不是区间而是确定价，直接改这一行（不用先点选规格）
            TIERS.forEach(function (tier) {
                const rows = [];
                state.combos.forEach(function (one) {
                    (one.prices || []).forEach(function (row) {
                        if (isSaleRow(row) || row.__deleted || !row.id) return;
                        if (extTiers(row).indexOf(tier.key) < 0) return;
                        if (row[tier.field] === null || row[tier.field] === undefined || row[tier.field] === '') return;
                        rows.push(row);
                    });
                });
                const first = Number(rows[0] && rows[0][tier.field]);
                const same = rows.length && rows.every(function (row) { return Number(row[tier.field]) === first; });
                slots.push({
                    label: tier.labelRange,
                    value: extRangeText(tier),
                    editable: !!same,
                    priceId: same ? rows[0].id : null,
                    field: tier.field,
                    tierKey: tier.key,
                });
            });
            if (isManualPricing()) {
                const text = retailRangeText();
                if (text) slots.push({ label: '销售价', value: text });
            }
        }
        // 三个基础价 + 可选销售价平铺一行；没有值就显示占位横杠，保持格子对齐
        const cellsHtml = slots.map(function (slot, index) {
            // 可编辑的格子加 field-value，直接复用产品详情里型号/品牌那套 hover 效果
            const valueCls = 'sku-price-value' + (slot.value ? '' : ' is-empty') + (slot.editable ? ' field-value' : '');
            const attrs = slot.editable
                ? ' data-price-id="' + esc(slot.priceId) + '" data-field="' + esc(slot.field) + '"'
                : '';
            return '<div class="sku-price-cell' + (index === 0 ? ' first' : '') + '">' +
                '<span class="sku-price-label">' + esc(slot.label) + '</span>' +
                '<strong class="' + valueCls + '"' + attrs + '>' +
                esc(slot.value || '—') + '</strong>' +
                // 有价格才给历史入口；图标放 strong 外面，点它不会误进编辑态
                (slot.value && slot.tierKey
                    ? '<span class="price-history" data-history-tier="' + esc(slot.tierKey) + '" title="历史价格">ⓘ</span>'
                    : '') +
                '</div>';
        }).join('');
        return '<div class="sku-price-box">' + cellsHtml + '</div>';
    }

    // 对外展示的价格就地改：点价格格 → 出输入框，回车/对号保存，Esc 取消。
    // 保存时把整行读出只替换改的一档，其余字段原样带回，避免冲掉对外展示勾选和其他票种价。
    function findPriceRow(priceId) {
        for (const combo of state.combos) {
            const row = (combo.prices || []).find(function (item) {
                return String(item.id) === String(priceId);
            });
            if (row) return row;
        }
        return null;
    }

    // 价格历史悬浮框：hover 图标拉一次该票种的改价记录，离开即隐藏
    function bindPriceHistory(icon) {
        let pop = null;
        let timer = null;

        function hide() {
            if (pop) { pop.remove(); pop = null; }
        }

        function show() {
            clearTimeout(timer);
            hide();
            const tier = icon.getAttribute('data-history-tier');
            pop = document.createElement('div');
            pop.className = 'price-history-pop';
            pop.innerHTML = '<div class="price-history-loading">加载中...</div>';
            document.body.appendChild(pop);
            const rect = icon.getBoundingClientRect();
            pop.style.left = Math.max(8, rect.left - 120) + 'px';
            pop.style.top = (rect.bottom + window.scrollY + 6) + 'px';

            fetch('/api/products/' + state.productId + '/price-history?tier=' + encodeURIComponent(tier))
                .then(function (res) { return res.ok ? res.json() : { items: [] }; })
                .then(function (data) {
                    if (!pop) return;
                    const items = data.items || [];
                    if (!items.length) {
                        pop.innerHTML = '<div class="price-history-empty">还没有改价记录</div>';
                        return;
                    }
                    pop.innerHTML = '<div class="price-history-title">历史价格</div>' + items.map(function (item) {
                        const down = item.text.indexOf('↓') >= 0;
                        const tag = down ? '下降' : '上涨';
                        return '<div class="price-history-row">' +
                            '<div class="price-history-time">' + esc(String(item.created_at).slice(0, 16)) + '</div>' +
                            (item.context ? '<div class="price-history-ctx">' + esc(item.context) + '</div>' : '') +
                            '<div class="price-history-text"><span class="price-history-tag ' +
                            (down ? 'down' : 'up') + '">' + tag + '</span>' + esc(item.text) + '</div></div>';
                    }).join('');
                })
                .catch(function () {
                    if (pop) pop.innerHTML = '<div class="price-history-empty">加载失败</div>';
                });
        }

        icon.addEventListener('mouseenter', show);
        icon.addEventListener('mouseleave', function () {
            timer = setTimeout(hide, 150);
        });
        if (pop) pop.addEventListener('mouseenter', function () { clearTimeout(timer); });
    }

    function editPriceCell(el) {
        if (el.querySelector('.field-edit')) return;
        const priceId = el.getAttribute('data-price-id');
        const field = el.getAttribute('data-field');
        const row = findPriceRow(priceId);
        if (!row || !field) return;
        const raw = row[field];
        const current = raw === null || raw === undefined ? '' : String(raw);
        const originalHtml = el.innerHTML;
        el.innerHTML = '<span class="field-edit" id="edit-wrapper-price">' +
            '<input type="text" id="edit-input-price" value="' + esc(current) + '" ' +
            'placeholder="输入价格" onclick="event.stopPropagation()">' +
            '<span class="edit-actions">' +
            '<button class="btn-confirm" data-price-confirm title="保存">&#10003;</button>' +
            '<button class="btn-cancel" data-price-cancel title="取消">&#10005;</button>' +
            '</span></span>';
        el.classList.add('editing');
        const input = el.querySelector('#edit-input-price');
        if (!input) return;
        input.focus();
        input.select();
        const finish = function (save) {
            const value = input.value.trim();
            if (save) {
                if (value !== '' && !(Number(value) >= 0)) {
                    toast('请输入有效价格', 'error');
                    input.focus();
                    return;
                }
                el.classList.remove('editing');
                savePriceCell(row, field, value, el, originalHtml);
            } else {
                el.classList.remove('editing');
                el.innerHTML = originalHtml;
            }
        };
        input.addEventListener('keydown', function (e) {
            if (e.key === 'Enter') { e.stopPropagation(); finish(true); }
            else if (e.key === 'Escape') { e.stopPropagation(); finish(false); }
        });
        el.querySelector('[data-price-confirm]').addEventListener('click', function (e) {
            e.stopPropagation(); finish(true);
        });
        el.querySelector('[data-price-cancel]').addEventListener('click', function (e) {
            e.stopPropagation(); finish(false);
        });
    }

    async function savePriceCell(row, field, value, el, originalHtml) {
        const payload = {
            supplier: row.supplier || '',
            oa_supplier_id: row.oa_supplier_id || null,
            no_tax_price: row.no_tax_price ?? null,
            purchase_special_invoice: row.purchase_special_invoice ?? null,
            purchase_general_invoice: row.purchase_general_invoice ?? null,
            freight_remark: row.freight_remark || null,
            freight_note: row.freight_note || null,
            retail_price: row.retail_price ?? null,
            shipping_origin: row.shipping_origin || null,
            shipping_time: row.shipping_time || null,
            warranty_time: row.warranty_time || null,
            daily_order_time: row.daily_order_time || null,
            quote_time: row.quote_time || null,
            expire_date: row.expire_date || null,
            external_price_fields: row.external_price_fields || null,
            remark: row.remark || null,
        };
        payload[field] = value === '' ? null : Number(value);
        try {
            await requestJson('/api/products/' + state.productId + '/variant-prices/' + row.id, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            });
            toast('修改成功，对外展示价已同步', 'success');
            await loadWorkbench(state.productId, true);
        } catch (error) {
            el.innerHTML = originalHtml;
            toast('修改失败: ' + error.message, 'error');
        }
    }

    function retailInfo(combo) {
        const sale = saleRowFor(combo);
        let field = 'retail_no_tax_price';
        if (sale) {
            const hit = ['retail_no_tax_price', 'retail_special_price', 'retail_general_price'].find(function (key) {
                return sale[key] !== null && sale[key] !== undefined && sale[key] !== '';
            });
            if (hit) field = hit;
        }
        let value = sale ? sale[field] : null;
        if ((value === null || value === undefined || value === '') && !isManualPricing()) {
            value = state.product && state.product.display_price_min;
        }
        return {
            row: sale,
            field: field,
            value: value,
            editable: isManualPricing() && !!sale && !sale.__derived,
        };
    }

    function normalizeCombos(combos) {
        return (combos || []).map(function (combo) {
            const prices = (combo.prices || []).map(function (row) {
                const copy = Object.assign({}, row);
                copy.__supplier = String(copy.supplier || '').trim();
                return copy;
            });
            if (!prices.some(isSaleRow)) {
                prices.push({
                    id: null,
                    variant_group_id: combo.variant_group_id,
                    supplier: '',
                    retail_no_tax_price: isManualPricing() ? null : (state.product && state.product.display_price_min),
                    retail_special_price: null,
                    retail_general_price: null,
                    external_price_fields: null,
                    __sale: true,
                    __derived: !isManualPricing(),
                    __localId: 'sale-' + (++localSeq),
                });
            }
            return Object.assign({}, combo, { prices: prices });
        });
    }

    function markDirty(row) {
        state.dirty[rowKey(row)] = true;
    }

    function toast(message, type) {
        // 统一使用页面全局的模块弹窗提示，避免 goods 页单独出现红色小 toast。
        if (typeof showToast === 'function') {
            showToast(message, type === 'warn' ? 'warning' : (type || 'success'));
            return;
        }
        const main = document.getElementById('mainContent');
        if (!main) return;
        let wrap = main.querySelector('.sku-toast-wrap');
        if (!wrap) {
            wrap = document.createElement('div');
            wrap.className = 'sku-toast-wrap';
            main.appendChild(wrap);
        }
        const item = document.createElement('div');
        item.className = 'sku-toast' + (type ? ' ' + type : '');
        item.textContent = message;
        wrap.appendChild(item);
        setTimeout(function () { item.remove(); }, 2600);
    }

    function parseLocalImages(value) {
        if (!value) return [];
        if (Array.isArray(value)) {
            return value.map(function (item) {
                return typeof item === 'string' ? item : (item.url || item.src || '');
            }).filter(Boolean);
        }
        const text = String(value).trim();
        try {
            const parsed = JSON.parse(text);
            if (Array.isArray(parsed)) return parsed.map(String).filter(Boolean);
            if (typeof parsed === 'string' && parsed.trim()) return [parsed.trim()];
        } catch (error) { /* 兼容逗号/换行分隔 */ }
        return text.split(/[\r\n,]+/).map(function (item) { return item.trim(); }).filter(Boolean);
    }

    function productImages() {
        if (!state.product) return [];
        // 实物图和商品详情图全部展示：按字段顺序合并并去重，不再取第一个非空字段。
        const fields = ['actual_photos', 'product_detail_images'];
        const result = [];
        const seen = new Set();
        fields.forEach(function (field) {
            const urls = typeof parseImageUrls === 'function'
                ? parseImageUrls(state.product[field])
                : parseLocalImages(state.product[field]);
            (urls || []).forEach(function (url) {
                const value = String(url || '').trim();
                if (value && !seen.has(value)) {
                    seen.add(value);
                    result.push(value);
                }
            });
        });
        return result;
    }

    function galleryHtml(images) {
        if (!images.length) {
            return '<div class="gallery-section sku-gallery">' +
                '<div class="gallery-thumbs-col"><div class="gallery-thumbs-scroll" id="skuGalleryThumbs"></div></div>' +
                '<div class="gallery-main-col"><div class="gallery-main"><span class="no-img">暂无图片</span></div></div>' +
                '</div>';
        }
        const current = images[state.imageIndex] || images[0];
        const navable = images.length > 1;
        const prevBtn = navable
            ? '<button type="button" class="gallery-nav-btn gallery-nav-left" data-gallery-nav="-1">&#10094;</button>'
            : '';
        const nextBtn = navable
            ? '<button type="button" class="gallery-nav-btn gallery-nav-right" data-gallery-nav="1">&#10095;</button>'
            : '';
        let thumbs = '';
        images.forEach(function (url, index) {
            thumbs += '<div class="gallery-thumb' + (index === state.imageIndex ? ' active' : '') +
                '" data-image-index="' + index + '" title="' + esc(url) + '">' +
                '<img src="' + esc(url) + '" alt="图片' + (index + 1) + '"></div>';
        });
        return '<div class="gallery-section sku-gallery">' +
            '<div class="gallery-thumbs-col"><div class="gallery-thumbs-scroll" id="skuGalleryThumbs">' + thumbs + '</div></div>' +
            '<div class="gallery-main-col"><div class="gallery-main"><div class="gallery-img-wrap">' +
            prevBtn + '<img src="' + esc(current) + '" alt="商品图" id="skuGalleryMainImg" class="gallery-zoomable">' + nextBtn +
            '</div></div></div>' +
            '</div>';
    }

    // 头部元信息沿用首页产品详情的写法与取值口径，空值显示"无"而不是"—"
    function metaText(value, empty) {
        const text = value === null || value === undefined ? '' : String(value).trim();
        return text ? text : (empty || '无');
    }

    function productCardHtml() {
        const product = state.product;
        const images = productImages();
        if (state.imageIndex >= images.length) state.imageIndex = 0;
        let html = '<div class="product-card">';
        html += '<div class="product-images">' + galleryHtml(images) + '</div>';
        html += '<div class="product-info">';
        html += '<div class="sku-head-row">' +
            '<span class="sku-warn-bar"><span class="icon">&#9888;</span>' +
            '<span class="sku-warn-label">注意事项：</span>' +
            '<span class="sku-warn-text">' +
            editableCell('precautions', esc(metaText(product.precautions, '暂无'))) +
            '</span></span>' +
            '<span class="sku-head-actions">' +
            '<button type="button" class="product-completion-button" onclick="copyProduct()">一键复制</button>' +
            '<button type="button" id="productStatusButton" class="product-completion-button' +
            (Number(product.status) === 0 ? ' delisted' : '') + '" onclick="goodsToggleStatus()">' +
            (Number(product.status) === 0 ? '已下架' : '已上架') + '</button>' +
            '<button type="button" id="productCompletionButton" class="product-completion-button' +
            (product.modification_completed ? ' completed' : '') + '" onclick="goodsMarkComplete()">' +
            (product.modification_completed ? '✓ 已标记修改完成' : '标记修改完成') + '</button>' +
            '</span>' +
            '</div>';
        html += '<div class="sku-name-row"><span>产品名称：</span>' +
            '<h3>' + editableCell('product_name', esc(metaText(product.product_name, '未命名商品'))) + '</h3></div>';
        html += '<div class="product-meta">' +
            '<span><span class="meta-label">型号：</span>' +
            editableCell('model', esc(metaText(product.model))) + '</span>' +
            '<span><span class="meta-label">产品品牌：</span>' +
            editableCell('product_brand', esc(metaText(product.product_brand))) + '</span>' +
            '<span><span class="meta-label">适用电梯品牌：</span>' +
            editableCell('applicable_elevator_brand', esc(metaText(product.applicable_elevator_brand))) +
            '</span>' +
            '</div>';
        html += '<div class="product-tags">' +
            '<span class="tag tag-primary"><span class="tag-dim">产品分类：</span>' +
            editableCell('product_type', esc(metaText(product.product_type, '点击设置三级分类'))) + '</span>' +
            '</div>';
        html += priceBoxHtml();
        html += specPickerHtml();
        html += '</div>';
        return html + '</div>';
    }

    // 规格点选移进右栏价格盒下方（对齐销售详情），这里只留工具条和改价卡片
    function mainPanelHtml() {
        return '<div class="main-panel active" id="main-panel-sku">' + toolbarHtml() +
            selectedEditorHtml() + shippingListHtml() + detailTabsHtml() + '</div>';
    }

    function toolbarHtml() {
        const total = state.combos.length;
        const matched = visibleCombos().length;
        const filtering = activeSpecFilters().length > 0;
        return '<div class="sku-toolbar"><span class="tip">ⓘ</span>' +
            '<span>共 ' + total + ' 个规格组合' +
            (filtering ? '；已点选 ' + activeSpecFilters().length + ' 项，匹配 ' + matched + ' 组' : '') + '</span>' +
            '<span class="right">' +
            '<button type="button" class="table-btn primary" data-action="add-sku">+ 管理 SKU</button>' +
            '</span></div>';
    }

    // 发货地输入框靠这个 datalist 做候选提示；原先挂在大表格里，表格删掉后要单独渲染
    function shippingListHtml() {
        return '<datalist id="skuShippingList">' + shippingOptions().filter(function (value) {
            return value !== '—';
        }).map(function (value) {
            return '<option value="' + esc(value) + '"></option>';
        }).join('') + '</datalist>';
    }

    function optionHtml(options, current) {
        return options.map(function (item) {
            return '<option value="' + esc(item) + '"' + (item === current ? ' selected' : '') + '>' +
                esc(item || '—') + '</option>';
        }).join('');
    }

    // 文本型字段：其余一律按数值处理，避免字符串被 toNumber 写成 NaN
    const TEXT_FIELDS = ['supplier', 'shipping_origin', 'shipping_time', 'warranty_time',
        'daily_order_time', 'quote_time', 'expire_date', 'freight_remark', 'freight_note', 'remark'];

    function supplierOptions() {
        const values = ['阿卡宋'];
        state.combos.forEach(function (combo) {
            (combo.prices || []).forEach(function (row) {
                if (isSaleRow(row) || !row.supplier) return;
                if (!values.includes(row.supplier)) values.push(row.supplier);
            });
        });
        return values;
    }

    function shippingOptions() {
        const values = ['—'];
        state.combos.forEach(function (combo) {
            (combo.prices || []).forEach(function (row) {
                if (isSaleRow(row) || !row.shipping_origin) return;
                if (!values.includes(row.shipping_origin)) values.push(row.shipping_origin);
            });
        });
        return values;
    }

    // 参考销售详情：按规格维度排按钮，点选后只保留命中的那个组合
    // 规格名和规格值一律以 state.specs 为准，跟「规格配置」弹窗同源，
    // 这样在弹窗里删掉的规格/规格值，回到这里也会一起消失。
    function specRows() {
        const rows = [];
        (state.specs || []).forEach(function (spec) {
            const name = spec && spec.spec_name;
            if (!name) return;
            let target = rows.find(function (row) { return row.name === name; });
            if (!target) {
                target = { name: name, is_locked: !!spec.is_locked, values: [] };
                rows.push(target);
            }
            (spec.values || []).forEach(function (item) {
                const value = String(item && item.value != null ? item.value : '');
                if (!value || target.values.some(function (v) { return v.value === value; })) return;
                target.values.push({ id: item.id, value: value });
            });
        });
        return rows;
    }

    function specPickerHtml() {
        const rows = specRows();
        let html = '<div class="sku-spec-picker"><div class="sku-spec-groups">';
        if (!rows.length) {
            html += '<div class="sku-spec-group"><span class="sku-spec-label">规格组合</span>' +
                '<div class="sku-spec-values">' + state.combos.map(function (combo) {
                    const picked = String(state.selectedGroupId || '') === String(combo.variant_group_id);
                    return '<button type="button" class="sku-spec-option' + (picked ? ' active' : '') +
                        '" data-group="' + esc(combo.variant_group_id) + '">' + esc(specText(combo)) + '</button>';
                }).join('') + '</div></div>';
        } else {
            rows.forEach(function (row) {
                // 值按钮只做点选筛选；删除规格值请去「规格配置」表单
                const chips = row.values.map(function (item) {
                    const selected = state.specFilters[row.name] === item.value;
                    const disabled = !selected && !specValueAvailable(row.name, item.value);
                    return '<button type="button" class="sku-spec-option' + (selected ? ' active' : '') +
                        (disabled ? ' is-disabled' : '') + '"' + (disabled ? ' disabled aria-disabled="true"' : '') +
                        ' data-spec-key="' + esc(row.name) + '" data-spec-value="' + esc(item.value) + '">' +
                        esc(item.value) + '</button>';
                }).join('');
                html += '<div class="sku-spec-group"><span class="sku-spec-label" title="' + esc(row.name) + '">' +
                    esc(row.name) + '</span><div class="sku-spec-values">' + chips +
                    '<span class="sku-spec-addslot" data-spec-key="' + esc(row.name) + '">' +
                    '<button type="button" class="sku-spec-add" data-action="add-spec-value" data-spec-key="' +
                    esc(row.name) + '" title="给「' + esc(row.name) + '」新增规格值">+</button></span>' +
                    '</div></div>';
            });
        }
        // 规格名列底部「+ 规格」+ 右侧规格值输入位，就地录入，回车写库
        html += '<div class="sku-spec-group sku-spec-addrow">' +
            '<span class="sku-spec-label" id="specNewNameSlot">' +
            '<button type="button" class="sku-spec-add-name" data-action="add-spec-name">+ 规格</button>' +
            '</span>' +
            '<div class="sku-spec-values" id="specNewValueSlot">' +
            '<input type="text" class="sku-spec-newinput" id="specNewValueInput" ' +
            'placeholder="先填规格名" disabled>' +
            '</div></div>';
        return html + '</div></div>';
    }

    // 顶部规格标题前的箱体图标，纯装饰
    const ICON_BOX = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M12 12l8-4.5"/><path d="M12 12v9"/><path d="M12 12L4 7.5"/></svg>';

    function selectedEditorHtml() {
        const combo = pickedCombo();
        // 没唯一命中一个组合就整块不渲染：不显示空提示条，选中了才出供应商报价
        if (!combo) return '';
        let html = '<div class="sku-picked-editor">';
        html += '<div class="sku-editor-head"><span class="sku-editor-icon">' + ICON_BOX + '</span>' +
            '<b>' + esc(specText(combo)) + '</b>' +
            '<span class="status-badge' + (combo.is_discontinued ? ' off' : '') + '">' +
            (combo.is_discontinued ? '停用' : '在售') + '</span>' +
            '<button type="button" class="table-btn" data-action="add-supplier" data-group="' +
            esc(combo.variant_group_id) + '">+ 添加供应商</button></div>';
        const suppliers = (combo.prices || []).filter(function (row) {
            return !isSaleRow(row) && !row.__deleted;
        });
        if (!suppliers.length) {
            html += '<div class="sku-editor-hint">该组合还没有供应商价格行，点「添加供应商」开始配置。</div>';
        }
        // 平铺摘要卡：只读展示各供应商三档报价，点卡片开弹窗编辑
        html += '<div class="skv-list">';
        // 销售价单独一张绿卡，跟供应商蓝卡并排；点卡开「销售价维护」弹窗
        // 定价模式=1（采购成本推算销售价）时销售价由系数生成，这里不展示
        if (isManualPricing()) {
            const retail = retailInfo(combo);
            const raw = retail.value;
            const empty = raw === null || raw === undefined || String(raw).trim() === '';
            html += '<div class="skv-card skv-sale" data-action="edit-sale" data-group="' +
                esc(combo.variant_group_id) + '" title="点击维护销售价">' +
                '<div class="skv-head"><span class="skv-name">销售价</span></div>' +
                '<div class="skv-rows"><div class="skv-row"><span class="skv-label">销售价</span>' +
                '<span class="skv-val' + (empty ? ' na' : '') + '">' +
                (empty ? '未配置' : '¥' + esc(String(raw))) + '</span></div></div></div>';
        }
        suppliers.forEach(function (row) {
            const key = rowKey(row);
            const dirty = state.dirty[key] ? '<span class="sku-flag changed">已改</span>' : '';
            const cap = row.oa_cap || null;
            // 供应商不支持某票种时显示「不支持」，而不是留空
            const tiers = [
                { key: 'no_tax', label: '不含票单价', field: 'no_tax_price', supported: cap ? cap.is_no_tax : true, money: true },
                { key: 'special', label: '含专票', field: 'purchase_special_invoice', supported: cap ? cap.is_special : true, money: true },
                { key: 'general', label: '含普票', field: 'purchase_general_invoice', supported: cap ? cap.is_normal : true, money: true },
            ];
            const ext = badgeTiers(row);
            const rows = tiers.map(function (t) {
                const raw = row[t.field];
                const has = raw !== null && raw !== undefined && String(raw).trim() !== '';
                let cls = 'skv-val';
                let text;
                if (!t.supported) {
                    cls += ' na';
                    text = '不支持';
                } else if (!has) {
                    cls += ' na';
                    text = '未报价';
                } else {
                    // 对外展示的档位跟着金额标一个「外」，和供应商弹窗里的标记一致
                    text = '¥' + esc(String(raw)) +
                        (ext.indexOf(t.key) >= 0 ? '<span class="skv-ext-badge">外</span>' : '');
                }
                return '<div class="skv-row"><span class="skv-label">' + t.label +
                    '</span><span class="' + cls + '">' + text + '</span></div>';
            }).join('');
            html += '<div class="skv-card" data-action="edit-supplier" data-row-key="' + esc(key) +
                '" data-group="' + esc(combo.variant_group_id) + '">' +
                '<div class="skv-head"><span class="skv-name">' +
                esc(row.supplier || '未命名') + '</span>' + dirty + '</div>' +
                '<div class="skv-rows">' + rows + '</div></div>';
        });
        html += '</div>';
        return html + '</div>';
    }

    // 「+ 添加供应商」直接开弹窗的新增模式，不再先插一行空卡
    async function addSupplierRow(groupId) {
        const combo = state.combos.find(function (item) {
            return String(item.variant_group_id) === String(groupId);
        });
        if (!combo) return;
        if (typeof openSupplierPanel !== 'function') {
            toast('供应商配置弹窗未加载，请刷新页面', 'error');
            return;
        }
        const specs = combo.specs || [];
        (combo.prices || []).forEach(function (row) {
            if (!row.specs) row.specs = specs;
        });
        syncGlobals();
        await openSupplierPanel(JSON.stringify(specs));
        if (typeof addPanelSupplier === 'function') await addPanelSupplier();
    }

    // ===== 规格就地新增（不弹窗，直接在这里录入并写库）=====

    // 某个维度末尾的「+」→ 就地把按钮换成输入框，回车提交，Esc 收起
    function startAddSpecValue(name, addButton) {
        if (!addButton || addButton.dataset.editing === '1') return;
        const slot = addButton.parentElement;
        if (!slot) return;
        addButton.dataset.editing = '1';
        addButton.style.display = 'none';
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'sku-spec-newinput';
        input.placeholder = '回车保存';
        slot.appendChild(input);
        input.focus();
        let done = false;
        const finish = function (submit) {
            if (done) return;
            done = true;
            const value = input.value.trim();
            input.remove();
            addButton.style.display = '';
            delete addButton.dataset.editing;
            if (submit && value) submitSpec(name, value);
        };
        input.addEventListener('keydown', function (event) {
            if (event.key === 'Enter') { event.preventDefault(); finish(true); }
            else if (event.key === 'Escape') { event.preventDefault(); finish(false); }
        });
        input.addEventListener('blur', function () { finish(false); });
    }

    // 底部「+ 规格」→ 规格名列变输入框，回车后再填第一个规格值
    function startAddSpecName(button) {
        if (!button || button.dataset.editing === '1') return;
        const nameSlot = document.getElementById('specNewNameSlot');
        if (!nameSlot) return;
        button.dataset.editing = '1';
        button.style.display = 'none';
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'sku-spec-newinput';
        input.id = 'specNewNameInput';
        input.placeholder = '规格名';
        nameSlot.appendChild(input);
        input.focus();
        let done = false;
        const finish = function (submit) {
            if (done) return;
            done = true;
            const value = input.value.trim();
            input.remove();
            button.style.display = '';
            delete button.dataset.editing;
            if (submit && value) armNewSpecValue(value);
        };
        input.addEventListener('keydown', function (event) {
            if (event.key === 'Enter') { event.preventDefault(); finish(true); }
            // Tab / 回车都直接落到右边规格值输入框，别让焦点跑去「新增 SKU」
            else if (event.key === 'Tab' && !event.shiftKey) { event.preventDefault(); finish(true); }
            else if (event.key === 'Escape') { event.preventDefault(); finish(false); }
        });
        // 移除输入框本身会触发 blur，那时已经收尾过，别让延迟的 finish(false) 再把值框disable掉
        input.addEventListener('blur', function () {
            setTimeout(function () { if (!input.isConnected) return; finish(false); }, 120);
        });
    }

    // 规格名确定后，把右侧输入框解锁，接着填第一个规格值
    let pendingSpecName = '';
    function armNewSpecValue(name) {
        pendingSpecName = name;
        const input = document.getElementById('specNewValueInput');
        if (!input) return;
        input.disabled = false;
        input.placeholder = '「' + name + '」的第一个规格值，回车保存';
        input.value = '';
        input.focus();
    }

    // 回车提交：POST /variant-specs，成功后重拉工作台
    async function submitSpec(name, value) {
        if (!state.productId) return;
        try {
            await requestJson('/api/products/' + state.productId + '/variant-specs', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ spec_name: name, spec_value: value }),
            });
            toast('已添加 ' + name + '：' + value, 'success');
            await loadWorkbench(state.productId, true);
        } catch (error) {
            toast(error.message, 'error');
        }
    }

    // 删规格值放在「规格配置」表单里做，goods 页不提供删除入口

    // 点销售价绿卡 → 打开「销售价维护」弹窗（openSupplierPanel 的 saleMode）
    // 弹窗保存后直接写库，这里监听关闭时机再拉一次数据，否则页面还是旧价
    async function openSaleEditor(groupId) {
        const combo = state.combos.find(function (item) {
            return String(item.variant_group_id) === String(groupId);
        });
        if (!combo) return;
        if (typeof openSupplierPanel !== 'function') {
            toast('销售价弹窗未加载，请刷新页面', 'error');
            return;
        }
        const specs = combo.specs || [];
        (combo.prices || []).forEach(function (row) {
            if (!row.specs) row.specs = specs;
        });
        syncGlobals();
        await openSupplierPanel(JSON.stringify(specs), true);
        watchPanelClose();
    }

    // 弹窗关掉就重拉当前商品，销售价/供应商都可能被改过
    function watchPanelClose() {
        const panel = document.getElementById('supplierPanel');
        if (!panel || panel.__watched) return;
        panel.__watched = true;
        const observer = new MutationObserver(function () {
            if (panel.classList.contains('open')) return;
            panel.__watched = false;
            observer.disconnect();
            if (state.productId) loadWorkbench(state.productId, true);
        });
        observer.observe(panel, { attributes: true, attributeFilter: ['class'] });
    }

    // 点平铺卡 → 打开 goods 的供应商配置弹窗，并选中对应那一条
    async function openSupplierEditor(groupId, targetKey) {
        const combo = state.combos.find(function (item) {
            return String(item.variant_group_id) === String(groupId);
        });
        if (!combo) return;
        if (typeof openSupplierPanel !== 'function') {
            toast('供应商配置弹窗未加载，请刷新页面', 'error');
            return;
        }
        // 弹窗靠 price.specs 匹配组合，组合里的价格行没有该字段，先补齐
        const specs = combo.specs || [];
        (combo.prices || []).forEach(function (row) {
            if (!row.specs) row.specs = specs;
        });
        syncGlobals();
        await openSupplierPanel(JSON.stringify(specs));
        // 面板渲染完再定位到该供应商，否则详情区会停在空状态
        const target = (combo.prices || []).find(function (row) {
            return rowKey(row) === targetKey;
        });
        if (target && target.id) await selectPanelSupplier(target.id);
        else if (typeof addPanelSupplier === 'function') await addPanelSupplier();
        // 供应商管理里改价保存后，关掉弹窗要重拉，不然页面还是旧价
        watchPanelClose();
    }

    function renderWorkbench() {
        const main = document.getElementById('mainContent');
        if (!main) return;
        if (!state.product) {
            main.innerHTML = '';
            return;
        }

        let html = '<div class="sku-page">';
        html += '<div class="detail-head">' +
            '<span class="crumb">商品详情 / SKU 维护 / ' + esc(state.product.product_type || '未分类') + '</span>' +
            '</div>';
        html += '<div class="detail-scroll">';
        // 恢复旧详情页的待改正反馈卡片：待改正模式下有待处理反馈时展示并支持标记完成/忽略
        if (showCorrection && currentProductFeedback.length) {
            html += '<section class="product-feedback-list">' +
                currentProductFeedback.map(function (feedback) {
                    var typeText = (feedback.issue_type_labels || []).map(function (label) {
                        return '【' + escapeHtml(label) + '】';
                    }).join('');
                    return '<article class="product-feedback-card" data-feedback-id="' + feedback.id + '">' +
                        '<div class="product-feedback-content">' +
                        '<strong>' + escapeHtml(formatUpdateTime(feedback.created_at)) + ' ' + escapeHtml(feedback.feedback_user_name || '未知用户') + '：</strong>' +
                        '<span class="product-feedback-types">' + typeText + '</span>' +
                        '<span>' + escapeHtml(feedback.description || '') + '</span>' +
                        '</div>' +
                        '<div class="product-feedback-actions">' +
                        '<button type="button" class="complete" onclick="updateProductFeedbackStatus(' + feedback.id + ', \'completed\')">标记完成</button>' +
                        '<button type="button" class="ignore" onclick="updateProductFeedbackStatus(' + feedback.id + ', \'ignored\')">标记忽略</button>' +
                        '</div></article>';
                }).join('') +
                '</section>';
        }
        html += productCardHtml();
        html += mainPanelHtml();
        html += '</div></div>';
        main.innerHTML = html;
        bindWorkbench();
    }

    // 卡片图片区的点击/翻页，首屏渲染和图片改动后重绘共用
    function bindGalleryEvents(scope) {
        scope.querySelectorAll('.gallery-thumbs-scroll .gallery-thumb').forEach(function (thumb) {
            thumb.addEventListener('click', function () {
                showImage(Number(thumb.getAttribute('data-image-index')));
            });
        });
        scope.querySelectorAll('[data-gallery-nav]').forEach(function (button) {
            button.addEventListener('click', function () {
                const total = productImages().length;
                if (total < 2) return;
                showImage((state.imageIndex + Number(button.getAttribute('data-gallery-nav')) + total) % total);
            });
        });
        // 点大图放大，复用 images.js 里旧版那个带旋转的弹窗
        const mainImg = scope.querySelector('#skuGalleryMainImg');
        if (mainImg && typeof showModal === 'function') {
            mainImg.addEventListener('click', function () {
                const images = productImages();
                const url = images[state.imageIndex] || images[0];
                if (url) showModal(url);
            });
        }
    }

    function bindWorkbench() {
        const main = document.getElementById('mainContent');
        bindGalleryEvents(main);
        main.querySelectorAll('.sku-spec-option[data-spec-key]').forEach(function (button) {
            button.addEventListener('click', function () {
                const name = button.getAttribute('data-spec-key');
                const value = button.getAttribute('data-spec-value');
                if (state.specFilters[name] === value) delete state.specFilters[name];
                else state.specFilters[name] = value;
                renderWorkbench();
            });
        });
        main.querySelectorAll('.sku-spec-option[data-group]').forEach(function (button) {
            button.addEventListener('click', function () {
                state.selectedGroupId = button.getAttribute('data-group');
                renderWorkbench();
            });
        });
        // 对外展示的价格格：只在实际取到价格行的格子上可就地改
        main.querySelectorAll('.sku-price-value[data-price-id]').forEach(function (cell) {
            cell.addEventListener('click', function () { editPriceCell(cell); });
        });
        // 价格历史：悬浮弹提示框，事件绑在图标上（图标在 strong 外，不会触发改价）
        main.querySelectorAll('.price-history[data-history-tier]').forEach(function (icon) {
            bindPriceHistory(icon);
        });
        main.querySelectorAll('[data-action]').forEach(function (button) {
            button.addEventListener('click', function () {
                const action = button.getAttribute('data-action');
                if (action === 'add-sku') openSpecManager();
                else if (action === 'add-relation') {
                    openRelationModal(state.productId, state.product.substitute_model || '');
                }
                else if (action === 'add-supplier') addSupplierRow(button.getAttribute('data-group'));
                else if (action === 'edit-supplier') {
                    openSupplierEditor(button.getAttribute('data-group'),
                        button.getAttribute('data-row-key'));
                }
                else if (action === 'edit-sale') openSaleEditor(button.getAttribute('data-group'));
                else if (action === 'add-spec-name') startAddSpecName(button);
                else if (action === 'add-spec-value') {
                    startAddSpecValue(button.getAttribute('data-spec-key'), button);
                }
            });
        });
        main.querySelectorAll('.sku-tabs .tab[data-sku-tab]').forEach(function (tab) {
            tab.addEventListener('click', function () {
                main.querySelectorAll('.sku-tabs .tab').forEach(function (item) {
                    item.classList.toggle('active', item === tab);
                });
                main.querySelectorAll('.sku-tabs .tab-pane').forEach(function (pane) {
                    pane.classList.toggle('active', pane.id === tab.getAttribute('data-sku-tab'));
                });
            });
        });
        // 底部新增行里填完规格值后回车，直接写库
        const newValueInput = main.querySelector('#specNewValueInput');
        if (newValueInput) {
            newValueInput.addEventListener('keydown', function (event) {
                if (event.key === 'Enter' || (event.key === 'Tab' && !event.shiftKey)) {
                    event.preventDefault();
                    const value = newValueInput.value.trim();
                    if (!pendingSpecName) { toast('请先填写规格名', 'warn'); return; }
                    if (!value) return;
                    newValueInput.value = '';
                    submitSpec(pendingSpecName, value);
                } else if (event.key === 'Escape') {
                    event.preventDefault();
                    pendingSpecName = '';
                    newValueInput.value = '';
                    newValueInput.disabled = true;
                    newValueInput.placeholder = '先填规格名';
                }
            });
        }
        // 关联列表只在标签页里渲染，列表容器存在才去拉；
        // 同一产品只拉一次，点规格/重绘不重复请求（新增/删除关联会重置标记）
        if (main.querySelector('#relationList') && state.relationsLoaded !== state.productId) {
            state.relationsLoaded = state.productId;
            loadRelations(state.productId);
        }
        // 图片维护方格：复用 images.js 的本地上传 / 图库选择 / 删除 / 拖拽
        if (main.querySelector('#imageGrid') && typeof renderImageGrid === 'function') {
            renderImageGrid(state.product);
        }
    }

    // 图片在「产品信息」里改动后，只重绘卡片左侧图片区，别整页重建
    window.refreshGoodsGallery = function () {
        const box = document.querySelector('.product-card .product-images');
        if (!box || !state.product) return;
        state.imageIndex = 0;
        box.innerHTML = galleryHtml(productImages());
        bindGalleryEvents(box);
    };

    function showImage(index) {        const images = productImages();
        if (index < 0 || index >= images.length) return;
        state.imageIndex = index;
        const mainImg = document.getElementById('skuGalleryMainImg');
        if (mainImg) mainImg.src = images[index];
        document.querySelectorAll('#skuGalleryThumbs .gallery-thumb').forEach(function (thumb, i) {
            thumb.classList.toggle('active', i === index);
        });
        const active = document.querySelector('#skuGalleryThumbs .gallery-thumb.active');
        if (active && typeof active.scrollIntoView === 'function') {
            active.scrollIntoView({ block: 'nearest' });
        }
    }

    // 技术参数/替代型号/备注/关联产品从原来的平铺改成标签页，样式和切换都复用首页产品详情
    // 每个字段都挂回 editField，点一下就地出输入框；技术参数/替代型号是 textarea，回车换行
    function detailTabsHtml() {
        const product = state.product;
        return '<div class="tabs-section sku-tabs">' +
            '<div class="tabs">' +
            '<div class="tab active" data-sku-tab="sku-tab-fields">产品信息</div>' +
            '<div class="tab" data-sku-tab="sku-tab-relations">关联产品</div>' +
            '<div class="tab" data-sku-tab="sku-tab-images">商品图片</div>' +
            '<div class="tab" data-sku-tab="sku-tab-corrections">改正日志</div>' +
            '</div>' +
            '<div class="tab-content">' +
            '<div class="tab-pane active" id="sku-tab-fields">' +
            '<table class="spec-table">' +
            '<tr><td>技术参数</td><td>' + editableCell('technical_params', renderTechnicalParams(product.technical_params)) + '</td></tr>' +
            '<tr><td>替代型号</td><td>' + editableCell('substitute_model', renderSubstituteModel(product.substitute_model)) + '</td></tr>' +
            '<tr><td>商品备注</td><td>' + editableCell('remark', renderVal(product.remark)) + '</td></tr>' +
            '<tr><td>补充备注</td><td>' + editableCell('remark_2', renderVal(product.remark_2)) + '</td></tr>' +
            '</table>' +
            '</div>' +
            '<div class="tab-pane" id="sku-tab-relations">' +
            '<div class="sku-relation-head">' +
            '<span>关联产品</span>' +
            '<button type="button" class="product-completion-button" data-action="add-relation">+ 关联</button>' +
            '</div>' +
            '<div id="relationList" class="relation-list"></div>' +
            '</div>' +
            // 商品图片和产品信息、关联产品并列，单独一个标签页
            '<div class="tab-pane" id="sku-tab-images">' +
            '<div class="sku-image-grid" id="imageGrid"></div>' +
            '</div>' +
            '<div class="tab-pane" id="sku-tab-corrections">' +
            renderProductCorrectionLogs() +
            '</div>' +
            '</div></div>';
    }

    function editableCell(field, html) {
        return '<span class="field-value" id="fv-' + field + '" onclick="editField(\'' + field + '\')">' +
            html + '</span>';
    }

    // 新增组合默认带一条供应商价格行，点保存即落库
    function markNewGroup(groupId) {
        const combo = state.combos.find(function (item) { return item.variant_group_id === groupId; });
        if (!combo) return;
        const row = {
            id: null,
            variant_group_id: groupId,
            supplier: supplierOptions()[0] || '',
            no_tax_price: null,
            purchase_special_invoice: null,
            purchase_general_invoice: null,
            shipping_origin: null,
            __localId: 'new-' + (++localSeq),
            __newGroup: true,
        };
        combo.prices = (combo.prices || []).concat([row]);
        state.newGroups[groupId] = true;
        markDirty(row);
        renderWorkbench();
        highlightCombo(combo);
    }

    // 表格删掉后没有行可高亮：改成把这个组合设为当前点选，再滚到编辑卡片
    function highlightCombo(combo) {
        state.specFilters = {};
        state.selectedGroupId = combo.variant_group_id;
        renderWorkbench();
        const card = document.querySelector('#mainContent .sku-picked-editor');
        if (!card) return;
        if (typeof card.scrollIntoView === 'function') card.scrollIntoView({ block: 'center', behavior: 'smooth' });
        card.classList.add('sku-row-flash');
        setTimeout(function () { card.classList.remove('sku-row-flash'); }, 1600);
    }

    async function requestJson(url, options) {
        const res = await fetch(url, options);
        const data = await res.json().catch(function () { return {}; });
        if (!res.ok) throw new Error(data.detail || '保存失败');
        return data;
    }

    function syncGlobals() {
        currentVariantSpecs = state.specs || [];
        currentVariantPrices = state.combos.reduce(function (all, combo) {
            return all.concat(combo.prices || []);
        }, []);
        currentVariantCombinations = state.combos;
        currentData = state.product;
    }

    async function loadWorkbench(productId, keepSelection) {
        if (!productId) return;
        const main = document.getElementById('mainContent');
        if (main) main.innerHTML = '<div style="padding:28px;color:#909399;font-size:15px;">加载中...</div>';
        // 销售价弹窗关掉后只重拉价格，规格点选要留着，不然用户得重新点一遍
        const keptFilters = keepSelection ? state.specFilters : {};
        const keptGroupId = keepSelection ? state.selectedGroupId : null;
        try {
            const [productRes, specsRes, combosRes, feedbackRes, feedbackHistoryRes] = await Promise.all([
                fetch('/api/products/' + productId),
                fetch('/api/products/' + productId + '/variant-specs'),
                fetch('/api/products/' + productId + '/variant-combinations'),
                fetch('/api/products/' + productId + '/feedback?status=pending'),
                fetch('/api/products/' + productId + '/feedback'),
            ]);
            if (!productRes.ok) throw new Error('商品信息加载失败');
            if (!combosRes.ok) throw new Error('SKU 列表加载失败');
            state.product = await productRes.json();
            state.specs = specsRes.ok ? await specsRes.json() : [];
            state.combos = normalizeCombos(await combosRes.json());
            currentProductFeedback = feedbackRes.ok ? await feedbackRes.json() : [];
            currentProductFeedbackHistory = feedbackHistoryRes.ok ? await feedbackHistoryRes.json() : [];
            state.originalCombos = deepCopy(state.combos);
            state.productId = Number(productId);
            state.dirty = {};
            state.specFilters = keptFilters;
            state.newGroups = {};
            state.selectedGroupId = keptGroupId;
            state.imageIndex = 0;
            syncGlobals();
            renderWorkbench();
        } catch (error) {
            state.product = null;
            renderWorkbench();
            toast(error.message, 'error');
        }
    }

    window.selectProduct = async function (id, sourceElement) {
        const productId = Number(id);
        currentProductId = productId;
        document.querySelectorAll('.product-item').forEach(function (item) {
            item.classList.toggle('active', item === sourceElement || Number(item.dataset.productId) === productId);
        });
        await loadWorkbench(productId);
    };

    async function autoSelectFirstProduct() {
        const params = new URLSearchParams(window.location.search);
        if (params.get('product_id') || params.get('model') || params.get('create')) return;
        for (let i = 0; i < 40; i += 1) {
            const item = document.querySelector('.product-item');
            if (item) {
                item.click();
                return;
            }
            await new Promise(function (resolve) { setTimeout(resolve, 100); });
        }
    }
    setTimeout(autoSelectFirstProduct, 0);

    window.renderDetail = function (data) {
        if (data && data.id && Number(data.id) !== state.productId) {
            return window.selectProduct(data.id);
        }
        renderWorkbench();
    };
    // 规格配置弹窗关闭后由 variants.js 调，重新拉数据并保留当前点选
    window.refreshWorkbenchAfterSpecChange = function () {
        if (state.productId) return loadWorkbench(state.productId, true);
    };
    // 头部三个操作按钮：复用 products.js 的全局函数，结束后同步本页 state 并重绘，
    // 避免关弹窗/切 Tab 重绘时按钮文本被旧数据盖回去
    window.goodsToggleStatus = async function () {
        await window.toggleProductStatus();
        if (state.product) state.product.status = currentData ? currentData.status : state.product.status;
        renderWorkbench();
    };
    window.goodsMarkComplete = async function () {
        await window.markProductModificationComplete();
        if (state.product) state.product.modification_completed = currentData ? currentData.modification_completed : state.product.modification_completed;
        renderWorkbench();
    };
})();
