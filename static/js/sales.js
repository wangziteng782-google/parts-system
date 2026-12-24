// 门户（特殊用户）与内部共用这一份脚本，靠 body 上的 data-* 区分。
// 门户不加载 sales-inquiry.js，询价/反馈元素在模板里也不会渲染，
// 所以下面所有取元素的地方都要能容忍 null。
const salesView = {
    mode: document.body.dataset.viewMode || 'internal',
    apiBase: document.body.dataset.apiBase || '/api/sales',
    logoutApi: document.body.dataset.logoutApi || '',
};
salesView.isPortal = salesView.mode === 'portal';

const salesState = {
    keyword: '',
    sort: 'default',
    page: 1,
    pageSize: 20,
    total: 0,
    items: [],
    view: localStorage.getItem('sales_view') === 'list' ? 'list' : 'grid',
};

// 上次成功拉列表的时间，供「切回页面」判断数据是否过期（加载完成即赋值）
let salesLoadedAt = 0;

const salesEls = {
    form: document.getElementById('salesSearchForm'),
    input: document.getElementById('salesSearchInput'),
    totalTop: document.getElementById('salesTotalTop'),
    resultTitle: document.getElementById('salesResultTitle'),
    resultRange: document.getElementById('salesResultRange'),
    loading: document.getElementById('salesLoading'),
    empty: document.getElementById('salesEmpty'),
    grid: document.getElementById('salesGoodsGrid'),
    list: document.getElementById('salesGoodsList'),
    listWrap: document.getElementById('salesGoodsListWrap'),
    pagination: document.getElementById('salesPagination'),
    gridButton: document.getElementById('salesGridButton'),
    listButton: document.getElementById('salesListButton'),
    imageOverlay: document.getElementById('salesImageOverlay'),
    previewImage: document.getElementById('salesPreviewImage'),
    galleryPrev: document.getElementById('salesGalleryPrev'),
    galleryNext: document.getElementById('salesGalleryNext'),
    imageCounter: document.getElementById('salesImageCounter'),
    detailOverlay: document.getElementById('salesDetailOverlay'),
    detailChat: document.getElementById('salesDetailChat'),
    detailChatCount: document.getElementById('salesDetailChatCount'),
    detailChatBody: document.getElementById('salesDetailChatBody'),
    detailInfoGrid: document.getElementById('salesDetailInfoGrid'),
    detailInfoTitle: document.getElementById('salesDetailInfoTitle'),
    detailPartsPrices: document.getElementById('salesDetailPartsPrices'),
    detailPriceMultiplier: document.getElementById('salesDetailPriceMultiplier'),
    detailPartsPriceContent: document.getElementById('salesDetailPartsPriceContent'),
    feedbackOverlay: document.getElementById('salesFeedbackOverlay'),
    feedbackForm: document.getElementById('salesFeedbackForm'),
    feedbackProductName: document.getElementById('salesFeedbackProductName'),
    feedbackProductModel: document.getElementById('salesFeedbackProductModel'),
    feedbackSource: document.getElementById('salesFeedbackSource'),
    feedbackDescription: document.getElementById('salesFeedbackDescription'),
    feedbackDescriptionCount: document.getElementById('salesFeedbackDescriptionCount'),
    feedbackTypeError: document.getElementById('salesFeedbackTypeError'),
    feedbackDescriptionError: document.getElementById('salesFeedbackDescriptionError'),
    feedbackSubmit: document.getElementById('salesFeedbackSubmitButton'),
};

let activeSalesDetailOrderGoodsId = null;
let activeSalesDetailPartId = null;
let activeSalesDetailItem = null;
let activeSalesIqItems = [];
let activeSalesIqKeyword = '';
let activeSalesVariantQuotes = [];
// 全量规格组合（含库里没报价的），用来判断「选了但没这个组合」
let activeSalesVariantPool = [];
// 当前选中的规格组合，一键询价时用它把询价和 SKU 绑上
let activeSalesVariantGroupId = '';
// 规格组合是否已加载完：加载完才知道「有没有规格」，加载中一律不放询价按钮
let activeSalesVariantLoaded = false;
// 规格选择状态：incomplete 未选满 / matched 命中且有报价 / missing 选满但拿不到报价
let activeSalesSpecState = 'incomplete';
// 规格组合多、默认选中容易误导销售的商品，只在这些商品上关闭默认选中
const SALES_NO_DEFAULT_VARIANT_IDS = [7492];
// 详情页点选的价格档位：no_tax / special / general，空串表示没点选
let activeSalesSelectedPriceType = '';

function escapeSalesHtml(value) {
    return String(value ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#039;');
}

function salesText(value, fallback = '—') {
    const text = String(value ?? '').trim();
    return text || fallback;
}

function safeSalesImage(url) {
    const value = String(url ?? '').trim();
    if (!value) return '/static/img/site-logo.png';
    try {
        const parsed = new URL(value, window.location.origin);
        if (!['http:', 'https:'].includes(parsed.protocol)) return '/static/img/site-logo.png';
        return parsed.href;
    } catch (_) {
        return '/static/img/site-logo.png';
    }
}

function formatSalesPrice(value, compact = false, maxValue = null) {
    if (value === null || value === undefined || value === '') {
        return compact
            ? '<span class="list-price pending">价格待完善</span>'
            : '<div class="goods-price pending">价格待完善</div>';
    }
    const formatAmount = amount => {
        const numeric = Number(amount);
        return Number.isFinite(numeric)
            ? numeric.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
            : escapeSalesHtml(amount);
    };
    const formatted = formatAmount(value);
    const hasRange = maxValue !== null && maxValue !== undefined && maxValue !== ''
        && Number(maxValue) !== Number(value);
    const priceText = hasRange ? `¥${formatted}～¥${formatAmount(maxValue)}` : `¥${formatted}`;
    return compact
        ? `<span class="list-price">${priceText}</span>`
        : `<div class="goods-price">${priceText}<small>${hasRange ? '销售参考价区间' : '销售参考价'}</small></div>`;
}

function formatSalesDate(value) {
    if (!value) return '暂无报价时间';
    return String(value).replace('T', ' ').slice(0, 16);
}

function formatExpiryDeadline(expireDate, updateTime) {
    if (!expireDate) return '';
    const daysMatch = String(expireDate).match(/^(\d+)\s*天$/);
    if (daysMatch && updateTime) {
        const d = new Date(updateTime);
        if (!isNaN(d)) {
            d.setDate(d.getDate() + parseInt(daysMatch[1], 10));
            return `<div class="list-expiry-deadline">有效期至 ${d.toISOString().slice(0, 10)}</div>`;
        }
    }
    return `<div class="list-expiry-deadline">${escapeSalesHtml(expireDate)}</div>`;
}

async function salesRequest(url, options = {}) {
    const response = await fetch(url, {
        credentials: 'same-origin',
        ...options,
        headers: {
            ...(options.headers || {}),
        },
    });
    if (!response.ok) {
        // 门户会话过期：接口会带 portal_login，直接回登录页，别让用户对着报错发呆
        let message = '请求失败，请稍后重试';
        try {
            const error = await response.json();
            message = error.detail || message;
            if (error.portal_login && salesView.isPortal) {
                location.href = '/portal/login';
                return new Promise(() => {});
            }
        } catch (_) {}
        throw new Error(message);
    }
    return response.json();
}

// 统一轻提示：委托公共组件 UIToast，样式/内容/时长见 ui-toast.css 与规范文档
function showSalesToast(message, type = 'success') {
    UIToast.show(message, type);
}

async function loadSalesProducts() {
    salesEls.loading.style.display = 'flex';
    salesEls.empty.hidden = true;
    salesEls.grid.innerHTML = '';
    salesEls.list.innerHTML = '';
    salesEls.pagination.innerHTML = '';

    const params = new URLSearchParams({
        keyword: salesState.keyword,
        sort: salesState.sort,
        page: String(salesState.page),
        page_size: String(salesState.pageSize),
    });
    try {
        const data = await salesRequest(`${salesView.apiBase}/products?${params}`);
        salesState.items = data.items || [];
        salesState.total = Number(data.total || 0);
        salesState.page = Number(data.page || 1);
        salesLoadedAt = Date.now();
        renderSalesProducts();
        if (data.oa_available === false) {
            showSalesToast('OA询价记录暂时无法读取，当前仅展示配件库数据', 'error');
        }
    } catch (error) {
        salesState.items = [];
        salesState.total = 0;
        salesEls.empty.hidden = false;
        salesEls.empty.querySelector('strong').textContent = '商品查询失败';
        salesEls.empty.querySelector('span').textContent = error.message;
        showSalesToast(error.message, 'error');
    } finally {
        salesEls.loading.style.display = 'none';
    }
}

function salesResultName() {
    if (salesState.keyword) return `“${salesState.keyword}” 搜索结果`;
    return '全部产品';
}

function renderSalesProducts() {
    const resultName = salesResultName();
    salesEls.totalTop.textContent = salesState.total.toLocaleString('zh-CN');
    salesEls.resultTitle.textContent = resultName;
    const start = salesState.total ? (salesState.page - 1) * salesState.pageSize + 1 : 0;
    const end = Math.min(salesState.page * salesState.pageSize, salesState.total);
    salesEls.resultRange.textContent = `显示 ${start}-${end} / 共 ${salesState.total.toLocaleString('zh-CN')} 条`;

    const isEmpty = !salesState.items.length;
    // 空状态里的询价入口也要跟着草稿状态变文案
    window.syncInquiryEntryLabel?.();
    salesEls.empty.hidden = !isEmpty;
    salesEls.grid.hidden = isEmpty;
    salesEls.listWrap.hidden = isEmpty;
    if (isEmpty) return;
    salesEls.grid.innerHTML = salesState.items.map(renderSalesCard).join('');
    salesEls.list.innerHTML = salesState.items.map(renderSalesListRow).join('');
    salesEls.list.querySelectorAll('[data-sales-preview-index]').forEach(button => {
        button.addEventListener('click', () => {
            const idx = Number(button.dataset.salesPreviewIndex);
            const item = salesState.items[idx];
            const images = (item && item.images && item.images.length) ? item.images : [item?.image || '/static/img/site-logo.png'];
            openSalesImagePreview(images);
        });
    });
    document.querySelectorAll('[data-sales-detail-index]').forEach(button => {
        button.addEventListener('click', () => openSalesProductDetail(Number(button.dataset.salesDetailIndex)));
    });
    renderSalesPagination();
}

function isSalesItemDiscontinued(item) {
    return item.has_any_price && !item.has_nonzero_price;
}

function isEmptyPrice(v) {
    return v === null || v === undefined || v === '' || Number(v) === 0;
}

function isPricePending(item) {
    // 无任何报价记录时返回 false，交给 formatSalesPrice 展示「价格待完善」
    if (!item.has_any_price) return false;
    if (!item.has_nonzero_price) return false;
    if (item.display_type === 'multi_variant') {
        return isEmptyPrice(item.display_price_min) && isEmptyPrice(item.display_price_max);
    }
    return isEmptyPrice(item.display_price);
}

function renderSalesCard(item, index) {
    const image = escapeSalesHtml(safeSalesImage(item.image));
    const isSubstitute = item.record_source_label === '替代品';
    const source = item.record_source === 'inquiry' ? 'inquiry' : 'parts';
    const sourceLabel = source === 'inquiry' ? '来自询价记录' : '来自产品库';
    const badges = `<span class="source-badge ${source}">${sourceLabel}</span>${isSubstitute ? '<span class="source-badge substitute">替代品</span>' : ''}`;
    const isDiscontinued = isSalesItemDiscontinued(item);
    const isPending = isPricePending(item);
    const priceHtml = isDiscontinued
        ? '<div class="goods-price discontinued">已停产</div>'
        : isPending
            ? '<div class="goods-price pending">价格待定</div>'
            : formatSalesPrice(item.display_price_min ?? item.display_price, false, item.display_price_max);
    return `
        <article class="goods-card">
            <div class="goods-picture">
                <img src="${image}" alt="${escapeSalesHtml(salesText(item.product_name, '商品图片'))}"
                     loading="lazy" onerror="this.src='/static/img/site-logo.png';this.onerror=null">
            </div>
            <div class="goods-body">
                ${salesView.isPortal ? '' : (item.modification_completed ? '<span class="sales-completed-badge">已完成</span>' : '')}
                ${priceHtml}
                <div class="goods-name" title="${escapeSalesHtml(item.product_name)}">${escapeSalesHtml(salesText(item.product_name))}${badges}</div>
                <div class="goods-meta">
                    <div><label>品牌</label><span>${escapeSalesHtml(salesText(item.product_brand))}</span></div>
                    <div><label>型号</label><span title="${escapeSalesHtml(item.model)}">${escapeSalesHtml(salesText(item.model))}</span></div>
                    <div><label>更新</label><span>${escapeSalesHtml(formatSalesDate(item.quote_updated_at))}</span></div>
                </div>
                <button class="sales-card-detail-button" type="button" data-sales-detail-index="${index}">查看详情</button>
            </div>
        </article>`;
}

function salesPriceRangeText(minValue, maxValue) {
    if (!detailValue(minValue)) return '';
    const minText = detailAmountText(minValue);
    return detailValue(maxValue) && Number(maxValue) !== Number(minValue)
        ? `${minText}～${detailAmountText(maxValue)}`
        : minText;
}

function renderPartsInvoiceInfo(item) {
    if (item.record_source !== 'parts') return '';
    const special = item.special_price;
    const general = item.general_price;
    return [['含专票', special], ['含普票', general]]
        .filter(([, value]) => detailValue(value))
        .map(([label, value]) => `<div><label>${label}</label><span>${escapeSalesHtml(value)}</span></div>`)
        .join('');
}

function renderSalesListRow(item, index) {
    const image = escapeSalesHtml(safeSalesImage(item.image));
    const isSubstitute = item.record_source_label === '替代品';
    const source = item.record_source === 'inquiry' ? 'inquiry' : 'parts';
    const sourceLabel = source === 'inquiry' ? '来自询价记录' : '来自产品库';
    const badges = `<span class="source-badge ${source}">${sourceLabel}</span>${isSubstitute ? '<span class="source-badge substitute">替代品</span>' : ''}`;
    const isDiscontinued = isSalesItemDiscontinued(item);
    const isPending = isPricePending(item);
    const priceHtml = isDiscontinued
        ? '<span class="list-price discontinued">已停产</span>'
        : isPending
            ? '<span class="list-price pending">价格待定</span>'
            : formatSalesPrice(item.display_price_min ?? item.display_price, true, item.display_price_max);
    return `<tr>
        <td><div class="list-product"><button class="list-image-button" type="button" data-sales-preview-index="${index}" title="点击查看大图"><img src="${image}" alt="商品图片" loading="lazy" onerror="this.src='/static/img/site-logo.png';this.onerror=null"></button><div><strong>${escapeSalesHtml(salesText(item.product_name))}</strong>${badges}</div></div></td>
        <td>${escapeSalesHtml(salesText(item.product_brand))}</td>
        <td>${escapeSalesHtml(salesText(item.model))}</td>
        <td class="list-specification">${source === 'inquiry' ? escapeSalesHtml(salesText(item.specification)) : renderVariantCombinations(item.variant_combinations)}</td>
        <td>${priceHtml}${formatExpiryDeadline(item.expire_date, item.quote_updated_at)}</td>
        <td><div class="sales-list-extra">${renderPartsInvoiceInfo(item)}</div></td>
        <td>${escapeSalesHtml(formatSalesDate(item.quote_updated_at))}</td>
        ${salesView.isPortal ? '' : `<td>${item.modification_completed ? '<span class="sales-completed-badge">已完成</span>' : ''}</td>`}
        <td><button class="sales-detail-button" type="button" data-sales-detail-index="${index}">详情</button></td>
    </tr>`;
}

function renderVariantCombinations(combinations) {
    if (!combinations || !combinations.length) {
        return '<span class="list-spec-empty">—</span>';
    }
    // 列表只展示详情默认选中的那一条：每个规格维度取第一个值
    const picked = [];
    collectSpecDimensions(combinations).forEach((values, key) => {
        picked.push(`${key}：${values[0]}`);
    });
    // 解析不出维度时退回第一条原文
    const text = picked.length ? picked.join('；') : (combinations[0].specification || '未命名组合');
    return `<div class="variant-combo-row">${escapeSalesHtml(text)}</div>`;
}

function detailPriceText(value) {
    if (value === null || value === undefined || value === '') return '';
    const amount = Number(value);
    return Number.isFinite(amount)
        ? `¥${amount.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
        : salesText(value);
}

function detailValue(value) {
    return String(value ?? '').trim();
}

function detailAmountText(value) {
    return detailValue(value) ? detailPriceText(value) : '';
}

function quotationTypeText(value) {
    const type = detailValue(value);
    if (type === '0') return '无税报价';
    if (type === '1') return '含税报价';
    return type;
}

// 门户不展示的字段：成本侧（采购运费/开票单位/税率）与内部运营信息（更新人/更新时间）。
// 真正的防线在服务端 portal_policy 白名单，这里只是不让界面出现空白行。
const PORTAL_HIDDEN_DETAIL_LABELS = new Set([
    '采购运费',
    '开票类型及单位',
    '税率',
    '更新人',
]);

function renderSalesDetailInfo(item, source, sourceLabel, quote = null) {
    const fields = source === 'parts'
        ? [
            ['商品品牌', item.product_brand],
            ['产品分类', item.product_type],
            // 质保、发货、有效期这些一律以选中 SKU 的报价行为准，不再回落商品主表
            ['质保期限', quote?.warranty_time],
            ['适用电梯品牌', item.applicable_elevator_brand],
            ['替代型号', item.substitute_model],
            ['发货地', quote?.shipping_origin],
            ['发货时间', quote?.shipping_time],
            ['报价有效期', quote?.expire_date],
            ['每日截单时间', quote?.daily_order_time],
            ['报价时间', quote?.quote_time],
            ['开票类型及单位', quote?.invoice_company],
            ['税率', quote?.tax_rate],
            ['更新人', item.updater || item.filler],
            ['更新时间', quote?.update_time ? formatSalesDate(quote.update_time) : (item.quote_updated_at ? formatSalesDate(item.quote_updated_at) : '')],
            ['运费备注', [quote?.freight_remark, quote?.freight_note].filter(Boolean).join('；'), 'full'],
            ['商品备注', item.remark, 'full'],
            ['补充备注', item.remark_2, 'full'],
            ['注意事项', item.precautions, 'full'],
            ['技术参数', item.technical_params, 'full'],
        ]
        : [
            ['售价：', detailAmountText(item.display_price)],
            ['商品品牌/厂家：', item.product_brand],
            ['商品税率：', item.tax_rate],
            ['商品税费：', detailAmountText(item.tax_fee)],
            ['含税售价：', detailAmountText(item.goods_price_tax)],
            ['运费：', detailAmountText(item.post_fee)],
            ['运费税率：', item.post_fee_tax_rate],
            ['运费税费：', detailAmountText(item.post_fee_tax_fee)],
            ['含税运费：', detailAmountText(item.post_fee_has_tax)],
            ['数量：', item.goods_num],
            ['单位：', item.goods_unit],
            ['应收总额：', detailAmountText(item.total_amount)],
            ['电梯场景：', item.ele_scene],
            ['询价日期：', item.inquiry_time ? formatSalesDate(item.inquiry_time) : ''],
            ['创建时间：', item.create_time ? formatSalesDate(item.create_time) : ''],
            ['询价描述：', item.goods_describe, 'wide'],
            ['询运描述：', item.post_fee_describe, 'wide'],
            ['商品备注：', item.remark, 'wide'],
            ['收货地址：', item.address, 'full'],
            ['数据来源：', sourceLabel],
        ];
    // 配件库详情使用固定字段模板，空值也保留对应位置，避免有无标准规格时布局不一致。
    // 询价记录沿用原有行为，只展示实际存在的业务字段。
    const visibleFields = (source === 'parts'
        ? fields
        : fields.filter(([, value]) => detailValue(value)))
        // 门户模式再过滤掉成本侧和内部信息字段，避免留一堆「—」的空行
        .filter(([label]) => !(salesView.isPortal && PORTAL_HIDDEN_DETAIL_LABELS.has(label)));
    if (salesEls.detailInfoTitle) {
        salesEls.detailInfoTitle.textContent = source === 'parts' ? '配件信息' : '询价信息';
    }
    const infoTabButton = document.querySelector('[data-sales-tab="info"]');
    if (infoTabButton) infoTabButton.textContent = source === 'parts' ? '配件信息' : '询价信息';
    salesEls.detailInfoGrid.innerHTML = visibleFields.map(([label, value, width = '']) => {
        const text = detailValue(value);
        return `
        <div class="${width ? `sales-detail-${width}` : ''}">
            <label>${escapeSalesHtml(label)}</label>
            <span class="${text ? '' : 'sales-detail-info-empty'}">${escapeSalesHtml(text || '—')}</span>
        </div>`;
    }).join('');
}

function setSalesDetailText(id, value) {
    const element = document.getElementById(id);
    if (element) element.textContent = String(value ?? '').trim();
}

// 顶部信息项：没有值就整块隐藏
function setSalesDetailMeta(itemId, valueId, value) {
    const wrap = document.getElementById(itemId);
    const target = document.getElementById(valueId);
    const text = detailValue(value);
    if (target) target.textContent = text;
    if (wrap) wrap.hidden = !text;
}

function safeSalesAttachmentUrl(url) {
    const value = String(url ?? '').trim();
    if (!value) return '';
    try {
        const parsed = new URL(value, window.location.origin);
        return ['http:', 'https:'].includes(parsed.protocol) ? parsed.href : '';
    } catch (_) {
        return '';
    }
}

function renderSalesCommunicationRows(items) {
    if (!items.length) {
        return '<tr><td colspan="6" class="sales-detail-empty">暂无沟通记录</td></tr>';
    }
    return items.map((item, index) => {
        const attachments = (item.attachments || [])
            .map(safeSalesAttachmentUrl)
            .filter(Boolean)
            .map((url, attachmentIndex) => `<a href="${escapeSalesHtml(url)}" target="_blank" rel="noopener noreferrer">附件${attachmentIndex + 1}</a>`)
            .join('、');
        return `<tr>
            <td>${index + 1}</td>
            <td class="sales-detail-content">${escapeSalesHtml(salesText(item.content, ''))}</td>
            <td>${attachments || ''}</td>
            <td>${escapeSalesHtml(salesText(item.creator, ''))}</td>
            <td>${escapeSalesHtml(formatSalesDate(item.create_time))}</td>
            <td></td>
        </tr>`;
    }).join('');
}

// 沟通记录要同时写新版和新版之外的旧版表格
function setSalesChatContent(countText, rowsHtml) {
    if (salesEls.detailChatCount) salesEls.detailChatCount.textContent = countText;
    if (salesEls.detailChatBody) salesEls.detailChatBody.innerHTML = rowsHtml;
    const legacyCount = document.getElementById('salesDetailChatCountLegacy');
    if (legacyCount) legacyCount.textContent = countText;
    const legacyBody = document.getElementById('salesDetailChatBodyLegacy');
    if (legacyBody) legacyBody.innerHTML = rowsHtml;
}

async function loadSalesCommunications(orderGoodsId) {
    // 沟通记录属于 OA 询价数据，门户没有这个入口
    if (salesView.isPortal) return;
    activeSalesDetailOrderGoodsId = orderGoodsId;
    setSalesChatContent('加载中', '<tr><td colspan="6" class="sales-detail-empty">正在加载沟通记录...</td></tr>');
    try {
        const data = await salesRequest(`/api/sales/inquiry-communications?order_goods_id=${encodeURIComponent(orderGoodsId)}`);
        if (activeSalesDetailOrderGoodsId !== orderGoodsId) return;
        const items = data.items || [];
        setSalesChatContent(`${items.length} 条`, renderSalesCommunicationRows(items));
    } catch (error) {
        if (activeSalesDetailOrderGoodsId !== orderGoodsId) return;
        setSalesChatContent('加载失败', `<tr><td colspan="6" class="sales-detail-empty">${escapeSalesHtml(error.message)}</td></tr>`);
    }
}

// 销售详情「询价记录」：按 part_id 取历史询价，列表显示沟通摘要，展开看报价快照与完整沟通
async function loadSalesInquiryRecords(partId) {
    const box = document.getElementById('salesDetailInquiryRecords');
    const list = document.getElementById('salesIqList');
    const chatWrap = document.querySelector('#salesDetailChat .sales-detail-table-wrap');
    if (!box || !list) return;
    if (salesView.isPortal) { box.hidden = true; if (chatWrap) chatWrap.hidden = false; return; }
    if (chatWrap) chatWrap.hidden = true;
    box.hidden = false;
    list.innerHTML = '<div class="iq-empty">正在加载询价记录...</div>';
    try {
        const data = await salesRequest(`/api/sales/parts/${encodeURIComponent(partId)}/inquiry-records`);
        if (activeSalesDetailPartId !== partId) return;
        activeSalesIqItems = data.items || [];
        activeSalesIqKeyword = '';
        const search = document.getElementById('salesIqSearch');
        if (search) search.value = '';
        renderSalesInquiryRecords(list, activeSalesIqItems);
        const countEl = document.getElementById('salesDetailChatCount');
        if (countEl) countEl.textContent = `${activeSalesIqItems.length} 条`;
    } catch (error) {
        if (activeSalesDetailPartId !== partId) return;
        list.innerHTML = `<div class="iq-empty">${escapeSalesHtml(error.message)}</div>`;
    }
}

function salesIqMoney(value) {
    if (value === null || value === undefined || String(value).trim() === '') return '—';
    const num = Number(value);
    return Number.isFinite(num)
        ? '¥' + num.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
        : '—';
}

function salesIqEsc(value) {
    return escapeSalesHtml(salesText(value, ''));
}

function salesIqField(label, value, required) {
    const star = required ? '<i>*</i>' : '';
    const empty = value ? '' : ' empty';
    return `<div class="iq-quote-field"><label>${star}${label}</label><div class="val${empty}">${salesIqEsc(value || '—')}</div></div>`;
}

function toggleSalesInquiryRow(idx) {
    const row = document.querySelector(`.iq-row[data-row="${idx}"]`);
    const detail = document.querySelector(`.iq-detailrow[data-detail="${idx}"]`);
    if (!row || !detail) return;
    const open = !row.classList.contains('open');
    row.classList.toggle('open', open);
    detail.classList.toggle('open', open);
}

function renderSalesInquiryRecords(box, items) {
    const kw = activeSalesIqKeyword.trim().toLowerCase();
    const rows = kw
        ? items.filter(it => [it.date, it.title, it.sub, it.snapshot && it.snapshot.spec,
            ...(it.chats || []).map(m => m.content)].join(' ').toLowerCase().includes(kw))
        : items;
    const countEl = document.getElementById('salesIqCount');
    if (countEl) countEl.textContent = String(rows.length);
    if (!rows.length) {
        box.innerHTML = `<div class="iq-empty">${items.length ? '没有匹配的询价记录' : '该配件暂无关联的询价记录'}</div>`;
        return;
    }
    box.innerHTML = '<table class="iq-list"><thead><tr>' +
        '<th style="width:12%;">询价时间</th><th>沟通摘要</th>' +
        '<th style="width:16%;">报价</th><th style="width:9%;">沟通</th><th style="width:44px;"></th>' +
        '</tr></thead><tbody>' + rows.map((it, idx) => {
            const snap = it.snapshot || {};
            const chatsHtml = it.chats.length
                ? '<div class="iq-chat"><table><thead><tr><th>序号</th><th>沟通内容</th><th>创建人</th><th>时间</th></tr></thead><tbody>' +
                  it.chats.map((m, i) =>
                      `<tr><td class="iq-seq">${i + 1}</td>` +
                      `<td class="iq-content">${salesIqEsc(m.content)}</td>` +
                      `<td class="iq-who">${salesIqEsc(m.creator)}</td>` +
                      `<td class="iq-time">${salesIqEsc(m.create_time)}</td></tr>`
                  ).join('') + '</tbody></table></div>'
                : '<div class="iq-none">该条询价无沟通记录</div>';
            // 列表只显示报价，不再带「快照」小字；cost 仍在展开的快照卡片里
            const quoteHtml = it.quote
                ? `<span class="iq-price">${salesIqMoney(it.quote)}</span>`
                : '<span class="iq-price pending">—</span>';
            const click = `onclick="toggleSalesInquiryRow(${idx})"`;
            const hasSnapshot = !!(snap.brand || snap.ele_brand ||
                snap.spec || snap.warehouse || snap.reminder || it.quote);
            const snapshotHtml = hasSnapshot
                ? '<div class="iq-detail-col"><div class="blk-t">商品快照</div><div class="iq-quote">' +
                  '<div class="iq-quote-head"><span class="iq-quote-radio"></span><span class="iq-quote-title">报价 #1</span></div>' +
                  '<div class="iq-quote-body">' +
                  salesIqField('商品品牌', snap.brand, 0) + salesIqField('电梯品牌', snap.ele_brand, 0) +
                  `<div class="iq-quote-field wide"><label>规格型号</label><div class="val${snap.spec ? '' : ' empty'}">${salesIqEsc(snap.spec || '—')}</div></div>` +
                  salesIqField('发货仓库', snap.warehouse, 0) + salesIqField('销售提点', snap.reminder, 0) +
                  '</div>' +
                  `<div class="iq-quote-foot"><span class="total">${salesIqMoney(it.quote)}</span></div>` +
                  '</div></div>'
                : '';
            // 悬停显示完整原文：有沟通看末条，无沟通看询价描述
            const fullTitle = it.chats.length ? it.chats[it.chats.length - 1].content : (it.sub || it.title);
            return `<tr class="iq-row" data-row="${idx}">` +
                `<td class="iq-line" ${click}><span class="iq-date">${salesIqEsc(it.date)}</span></td>` +
                `<td class="iq-line" ${click}><span class="iq-title" title="${salesIqEsc(fullTitle)}">${salesIqEsc(it.title)}</span>` +
                (snap.spec ? `<span class="iq-sub" title="${salesIqEsc(snap.spec)}">规格型号：${salesIqEsc(snap.spec)}</span>` : '') + '</td>' +
                `<td class="iq-line" ${click}>${quoteHtml}</td>` +
                `<td class="iq-line" ${click}><span class="iq-chats${it.chats.length ? ' has' : ''}">${it.chats.length ? `<b>${it.chats.length}</b> 条` : '—'}</span></td>` +
                `<td class="iq-line iq-arrow" ${click}><i class="iq-arrow-icon">▶</i></td>` +
                '</tr>' +
                `<tr class="iq-detailrow" data-detail="${idx}"><td colspan="5"><div class="iq-detail"><div class="iq-detail-grid${hasSnapshot ? '' : ' one-col'}">` +
                snapshotHtml +
                `<div class="iq-detail-col"><div class="blk-t">沟通记录 · ${it.chats.length} 条</div>${chatsHtml}</div>` +
                '</div></div></td></tr>';
        }).join('') + '</tbody></table>';
}

// 「性质：原厂；颜色：黑屏」→ [{ key: '性质', value: '原厂' }, ...]
function parseSalesSpecs(label) {
    return String(label || '')
        .split(/[;；]/)
        .map(part => {
            const index = part.search(/[:：]/);
            if (index < 0) return null;
            const key = part.slice(0, index).trim();
            const value = part.slice(index + 1).trim();
            return key && value ? { key, value } : null;
        })
        .filter(Boolean);
}

let activeSalesSpecMap = {};

function specsToMap(specs) {
    return Object.fromEntries(specs.map(spec => [spec.key, spec.value]));
}

// 所有规格组合按属性维度归并，收集每个维度出现过的值
function collectSpecDimensions(items) {
    const dimensions = new Map();
    items.forEach(item => {
        parseSalesSpecs(item.specification).forEach(({ key, value }) => {
            if (!dimensions.has(key)) dimensions.set(key, []);
            const values = dimensions.get(key);
            if (!values.includes(value)) values.push(value);
        });
    });
    return dimensions;
}

// 全量组合（variant_combinations）打底，有报价的组合（variant-quotes）挂上 quote
function buildSalesVariantPool(item, quotes) {
    const quoteByGroup = new Map();
    for (const quote of quotes) {
        const key = String(quote.variant_group_id || '');
        if (key) quoteByGroup.set(key, quote);
    }
    const pool = [];
    const seen = new Set();
    for (const combo of (item?.variant_combinations || [])) {
        const key = String(combo.variant_group_id || '');
        if (!key || seen.has(key)) continue;
        seen.add(key);
        // 停产组合不在销售端展示，避免选中后带出价格或用于询价
        if (combo.is_discontinued) continue;
        pool.push({
            variant_group_id: key,
            specification: combo.specification || '',
            quote: quoteByGroup.get(key) || null,
        });
    }
    // 列表接口没带全量组合时，退回只渲染有报价的组合
    for (const quote of quotes) {
        const key = String(quote.variant_group_id || '');
        if (!key || seen.has(key)) continue;
        seen.add(key);
        if (quote.is_discontinued) continue;
        pool.push({
            variant_group_id: key,
            specification: quote.specification || '',
            quote,
        });
    }
    return pool;
}

// 规格按属性维度归并，每个维度一行值按钮，全部可点（不置灰）
function renderSalesVariantPrices(pool) {
    if (!pool.length) {
        return '<div class="sales-detail-price-empty">该产品暂无规格</div>';
    }
    const dimensions = collectSpecDimensions(pool);
    if (!dimensions.size) {
        // 规格串解析不出属性时，退化成一条一行
        return pool.map((entry, index) => `
            <div class="sales-detail-spec-group">
                <span class="sales-detail-spec-group-label">规格${index + 1}</span>
                <div class="sales-detail-spec-values">
                    <button type="button" class="sales-detail-spec-option${activeSalesVariantGroupId === entry.variant_group_id ? ' active' : ''}"
                            onclick="selectSalesVariantQuote(${index})">${escapeSalesHtml(detailValue(entry.specification))}</button>
                </div>
            </div>`).join('');
    }
    return [...dimensions.entries()].map(([key, values]) => `
        <div class="sales-detail-spec-group">
            <span class="sales-detail-spec-group-label">${escapeSalesHtml(key)}</span>
            <div class="sales-detail-spec-values">
                ${values.map(value => {
                    const selected = activeSalesSpecMap[key] === value;
                    // 凑不出组合的值置灰不可点，和产品关联页的 SKU 选择保持一致
                    const disabled = !selected && !salesValueAvailable(key, value);
                    return `<button type="button" class="sales-detail-spec-option${selected ? ' active' : ''}${disabled ? ' is-disabled' : ''}"
                                data-spec-key="${escapeSalesHtml(key)}" data-spec-value="${escapeSalesHtml(value)}"
                                ${disabled ? 'disabled aria-disabled="true"' : ''}
                                onclick="selectSalesSpecValue(this)">${escapeSalesHtml(value)}</button>`;
                }).join('')}
            </div>
        </div>`).join('');
}

// 当前已选条件下还能凑出真实组合的规格值才可点
function salesValueAvailable(key, value) {
    const pool = activeSalesVariantPool;
    if (!pool.length) return true;
    const specsOf = entry => parseSalesSpecs(entry.specification);
    // 该规格名没进任何组合（刚加还没配组合）时不做限制
    if (!pool.some(entry => specsOf(entry).some(spec => spec.key === key))) return true;
    return pool.some(entry => {
        const map = specsToMap(specsOf(entry));
        if (map[key] !== value) return false;
        return Object.entries(activeSalesSpecMap).every(([k, v]) =>
            !detailValue(v) || k === key || map[k] === v);
    });
}

// 点规格值只切换这一维：再点一次取消选中，不联动、不预选其它维度
function selectSalesSpecValue(button) {
    const key = button.dataset.specKey;
    const value = button.dataset.specValue;
    if (!key || !value) return;
    const next = {...activeSalesSpecMap};
    if (next[key] === value) delete next[key];
    else next[key] = value;
    activeSalesSpecMap = next;
    applySalesSpecSelection();
    // 没选满就没有组合价，清掉上一个组合留下的数字
    if (activeSalesSpecState === 'incomplete') {
        setSalesDetailPrices('', '', '', true);
    }
}

// 当前已选的值，按维度顺序返回
function selectedSpecValues() {
    const dimensions = collectSpecDimensions(activeSalesVariantPool);
    const keys = dimensions.size ? [...dimensions.keys()] : Object.keys(activeSalesSpecMap);
    return keys.map(key => detailValue(activeSalesSpecMap[key])).filter(Boolean);
}

// 按当前选择找组合，找不到说明库里没有这个组合
function findSalesSpecEntry() {
    const picks = Object.entries(activeSalesSpecMap).filter(([, value]) => detailValue(value));
    if (!picks.length) return null;
    return activeSalesVariantPool.find(entry => {
        const specs = parseSalesSpecs(entry.specification);
        return picks.every(([key, value]) => specs.some(spec => spec.key === key && spec.value === value));
    }) || null;
}

// 有价格记录但三项价格全空时销售看不到价，同样要转采购
function hasUsableVariantPrice(quote) {
    if (!quote) return false;
    return !isEmptyPrice(quote.no_tax_price)
        || !isEmptyPrice(quote.special_invoice_price)
        || !isEmptyPrice(quote.general_invoice_price);
}

// 规格选中后的统一判定：命中且有报价 → 可询价；选满但拿不到报价 → 引导创建询价单
function applySalesSpecSelection(forcedEntry = null) {
    const dimensions = collectSpecDimensions(activeSalesVariantPool);
    const picked = Object.entries(activeSalesSpecMap).filter(([, value]) => detailValue(value));
    const complete = Boolean(forcedEntry)
        || (dimensions.size ? picked.length >= dimensions.size : false);
    const entry = forcedEntry || (complete ? findSalesSpecEntry() : null);
    const quote = entry?.quote || null;
    const usable = hasUsableVariantPrice(quote);

    activeSalesVariantGroupId = usable ? String(entry.variant_group_id) : '';
    // 一键询价要根据当前组合有哪些票预选发票类型，专票/普票/没票由这一条报价判断
    window.activeSalesVariantInvoiceHint = usable ? quote : null;
    // 换了规格后原来点的那档没价了，就当没点选，别把旧价带进询价
    if (activeSalesSelectedPriceType && !currentSalesPriceValue(activeSalesSelectedPriceType)) {
        activeSalesSelectedPriceType = '';
    }
    activeSalesSpecState = !complete ? 'incomplete' : (usable ? 'matched' : 'missing');

    salesEls.detailPartsPriceContent.innerHTML = renderSalesVariantPrices(activeSalesVariantPool);
    if (usable) {
        setSalesDetailPrices(quote.no_tax_price, quote.special_invoice_price, quote.general_invoice_price, true);
        if (!activeSalesSelectedPriceType) pickDefaultSalesPriceType();
        renderSalesDetailInfo(activeSalesDetailItem, 'parts', '来自产品库', quote);
    } else if (complete) {
        // 没报价就把价格清空、取消默认选中，别留着上一个组合的数字或选中框
        setSalesDetailPrices('', '', '', true);
        activeSalesSelectedPriceType = '';
        syncSalesPriceSelection();
        renderSalesDetailInfo(activeSalesDetailItem, 'parts', '来自产品库');
    }
    syncSalesDetailInquiryButton();
}

function selectSalesVariantQuote(index) {
    const entry = activeSalesVariantPool[index];
    if (!entry || !activeSalesDetailItem) return;
    activeSalesSpecMap = specsToMap(parseSalesSpecs(entry.specification));
    applySalesSpecSelection(entry);
}

// 一键询价按钮 + 询价单提示条：按钮看规格状态，提示条只要有规格就常驻
function syncSalesDetailInquiryButton() {
    const button = document.getElementById('salesDetailInquiryButton');
    const notice = document.getElementById('salesDetailSpecNotice');
    if (!button) return;
    const isParts = activeSalesDetailItem?.record_source !== 'inquiry';
    const hasSpec = activeSalesVariantPool.length > 0;
    const hasDraft = typeof window.inquiryHasDraft === 'function' && window.inquiryHasDraft();
    // 没有规格或已有草稿可直接加入；新建询价仍要求有规格就命中一条有报价的组合
    const ready = activeSalesVariantLoaded && (!hasSpec || activeSalesSpecState === 'matched' || hasDraft);
    // 询价来源不显示；配件库来源常驻，规格没选好且没草稿就置灰
    button.hidden = !isParts;
    button.disabled = !ready;
    // 已有询价草稿时按钮改成「加入询价单」，点一下是追加而不是新建
    window.syncInquiryEntryLabel?.();
    if (!notice) return;
    // 提示条是表单的一部分，不跟着选规格才出现，销售扫一眼就能直接建单
    const showNotice = isParts && activeSalesVariantLoaded && hasSpec;
    notice.hidden = !showNotice;
}
window.syncSalesDetailInquiryButton = syncSalesDetailInquiryButton;

let activeSalesDetailImages = [];
let activeSalesDetailImageIndex = 0;

// 当前已选规格的报价优先；有规格但没选中组合时界面价格是空的，不回落商品主表价
function currentSalesPriceValue(type) {
    const quote = window.activeSalesVariantInvoiceHint;
    const item = (activeSalesVariantLoaded && activeSalesVariantPool.length)
        ? null : activeSalesDetailItem;
    if (type === 'no_tax') {
        return detailValue(quote?.no_tax_price)
            || (item ? detailValue(item.no_tax_price) || detailValue(item.display_price) : '');
    }
    if (type === 'special') {
        return detailValue(quote?.special_invoice_price)
            || (item ? detailValue(item.special_price) : '');
    }
    if (type === 'general') {
        return detailValue(quote?.general_invoice_price)
            || (item ? detailValue(item.general_price) : '');
    }
    return '';
}

function syncSalesPriceSelection() {
    document.querySelector('.sales-detail-price-main')
        ?.classList.toggle('is-picked', activeSalesSelectedPriceType === 'no_tax');
    document.getElementById('salesDetailSpecialWrap')
        ?.classList.toggle('is-picked', activeSalesSelectedPriceType === 'special');
    document.getElementById('salesDetailGeneralWrap')
        ?.classList.toggle('is-picked', activeSalesSelectedPriceType === 'general');
}

// 点价格档位选中，再点一次取消；空档位不能选
function selectSalesPriceType(type) {
    if (salesView.isPortal || !['no_tax', 'special', 'general'].includes(type)) return;
    if (!currentSalesPriceValue(type)) return;
    activeSalesSelectedPriceType = activeSalesSelectedPriceType === type ? '' : type;
    syncSalesPriceSelection();
}

// 界面上某档是否显示了价格（"—"或空视为无价），默认选中只看界面值，不用回落价
function salesPriceShown(type) {
    const id = type === 'no_tax' ? 'salesDetailPrice'
        : type === 'special' ? 'salesDetailSpecialPrice' : 'salesDetailGeneralPrice';
    const text = detailValue(document.getElementById(id)?.textContent);
    return text && text !== '—' && text !== '价格待定' && !document.getElementById(id)?.classList.contains('is-empty');
}

// 替代型号卡片：related_ids 指向 salesState.items 里追加的替代品，点按钮直接打开它的详情
// 超过 3 个默认折叠，避免撑高详情头部、把配件信息挤到首屏外
const SALES_SUBSTITUTE_VISIBLE_LIMIT = 3;
function renderSalesDetailSubstitutes(item) {
    const box = document.getElementById('salesDetailSubstitutes');
    const list = document.getElementById('salesDetailSubstitutesList');
    const toggle = document.getElementById('salesDetailSubstitutesToggle');
    if (!box || !list) return;
    const related = (item.related_ids || [])
        .map(id => salesState.items.findIndex(row => row.id === id))
        .filter(index => index >= 0);
    box.hidden = related.length === 0;
    if (!related.length) {
        list.innerHTML = '';
        if (toggle) {
            toggle.hidden = true;
            delete toggle.dataset.total;
        }
        return;
    }
    const count = document.getElementById('salesDetailSubstituteCount');
    if (count) count.textContent = `共 ${related.length} 个替代型号`;
    const collapsible = related.length > SALES_SUBSTITUTE_VISIBLE_LIMIT;
    box.classList.toggle('is-collapsed', collapsible);
    if (toggle) {
        toggle.hidden = !collapsible;
        toggle.dataset.total = String(related.length);
        toggle.textContent = collapsible ? `展开全部 ${related.length} 个替代型号` : '';
    }
    const cell = (label, value, primary = false) => {
        const raw = detailValue(value);
        const tag = primary ? 'strong' : 'b';
        return `<div class="sales-detail-substitute-cell"><span>${label}</span>`
            + `<${tag}${raw ? '' : ' class="sales-detail-info-empty"'} title="${escapeSalesHtml(raw || '—')}">${escapeSalesHtml(raw || '—')}</${tag}></div>`;
    };
    list.innerHTML = related.map(index => {
        const sub = salesState.items[index];
        return `<div class="sales-detail-substitute-item">
            ${cell('替代型号', sub.model || sub.product_name, true)}
            ${cell('品牌', sub.product_brand)}
            ${cell('适用范围', sub.applicable_elevator_brand)}
            <button type="button" class="sales-detail-substitute-open" onclick="openSalesProductDetail(${index})">查看替代型号详情</button>
        </div>`;
    }).join('');
}

function toggleSalesDetailSubstitutes() {
    const box = document.getElementById('salesDetailSubstitutes');
    const toggle = document.getElementById('salesDetailSubstitutesToggle');
    if (!box || !toggle || toggle.hidden) return;
    const collapsed = box.classList.toggle('is-collapsed');
    toggle.textContent = collapsed ? `展开全部 ${toggle.dataset.total || ''} 个替代型号` : '收起';
}

// 一键询价要带价，默认选中第一个界面有价的档位：不含票→专票→普票；全空则不选
function pickDefaultSalesPriceType() {
    activeSalesSelectedPriceType = ['no_tax', 'special', 'general']
        .find(type => salesPriceShown(type)) || '';
    syncSalesPriceSelection();
}

// 价格盒：不含票价用大字，含专票、含普票跟在后面
// showAll（配件库来源）：固定展示三种价格，缺的留「—」，不再用含票价兜底主价
function setSalesDetailPrices(noTax, special, general, showAll = false) {
    const label = document.getElementById('salesDetailPriceLabel');
    const priceEl = document.getElementById('salesDetailPrice');
    const noTaxText = detailPriceText(noTax);
    const specialText = detailAmountText(special);
    const generalText = detailAmountText(general);
    if (showAll) {
        setSalesDetailText('salesDetailPrice', noTaxText || '—');
        if (priceEl) priceEl.classList.toggle('is-empty', !noTaxText);
        if (label) label.textContent = '不含票价';
        setSalesPriceExtra('salesDetailSpecialWrap', 'salesDetailSpecialPrice', specialText, '');
        setSalesPriceExtra('salesDetailGeneralWrap', 'salesDetailGeneralPrice', generalText, '');
        return;
    }
    if (priceEl) priceEl.classList.remove('is-empty');
    // 询价来源：有的组合只录了含票价，这时用含票兜底并改标签，否则「价格待定」和旁边的 ¥230 自相矛盾
    const fallback = specialText || generalText;
    setSalesDetailText('salesDetailPrice', noTaxText || fallback || '价格待定');
    if (label) {
        label.textContent = noTaxText ? '不含票价'
            : specialText ? '含专票价'
            : generalText ? '含普票价' : '不含票价';
    }
    // 主价已经拿含票价兜底时，右侧不再重复同一个数字
    const duplicated = noTaxText ? '' : fallback;
    setSalesPriceExtra('salesDetailSpecialWrap', 'salesDetailSpecialPrice', specialText, duplicated);
    setSalesPriceExtra('salesDetailGeneralWrap', 'salesDetailGeneralPrice', generalText, duplicated);
}

function setSalesPriceExtra(wrapId, valueId, text, duplicated) {
    const wrap = document.getElementById(wrapId);
    const target = document.getElementById(valueId);
    if (!wrap || !target) return;
    if (text && text === duplicated) {
        wrap.hidden = true;
        target.textContent = '';
        return;
    }
    wrap.hidden = false;
    wrap.classList.toggle('is-empty', !text);
    target.textContent = text || '—';
}

function switchSalesDetailTab(name) {
    document.querySelectorAll('.sales-detail-tab').forEach(tab => {
        tab.classList.toggle('active', tab.dataset.salesTab === name);
    });
    document.querySelectorAll('.sales-detail-panel').forEach(panel => {
        panel.hidden = panel.dataset.salesPanel !== name;
    });
}

// 询价来源沿用改版前的排版，配件库才用新结构
function switchSalesDetailBody(mode, item) {
    const partsBody = document.querySelector('[data-sales-body="parts"]');
    const inquiryBody = document.querySelector('[data-sales-body="inquiry"]');
    if (!partsBody || !inquiryBody) return;
    const isInquiry = mode === 'inquiry';
    partsBody.hidden = isInquiry;
    inquiryBody.hidden = !isInquiry;
    // 配件来源也展示询价记录页签；没有关联记录时由接口返回空列表
    if (!isInquiry) switchSalesDetailTab('info');
    if (!isInquiry || !item) return;

    const setText = (id, text) => {
        const el = document.getElementById(id);
        if (el) el.textContent = text || '';
    };
    setText('salesDetailNameLegacy', item.product_name);
    setText('salesDetailModelLegacy', salesText(item.model));
    setText('salesDetailSpecificationLegacy', salesText(item.specification));
    setText('salesDetailPriceLegacy', detailPriceText(item.display_price) || '价格待完善');
    setText('salesDetailQuotationTypeLegacy', quotationTypeText(item.quotation_type));
    setText('salesDetailPostFeePurchaseLegacy', detailAmountText(item.post_fee_purchase));
    setText('salesDetailPostFeeHasTaxPurchaseLegacy', detailAmountText(item.post_fee_has_tax_purchase));

    const legacyImage = document.getElementById('salesDetailImageLegacy');
    if (legacyImage) legacyImage.src = safeSalesImage(item.image);

    // 字段渲染不复制一份，直接搬新版那棵子树
    const legacyGrid = document.getElementById('salesDetailInfoGridLegacy');
    if (legacyGrid) legacyGrid.innerHTML = salesEls.detailInfoGrid.innerHTML;
}

function renderSalesDetailThumbs(images) {
    activeSalesDetailImages = images;
    activeSalesDetailImageIndex = 0;
    const multiple = images.length > 1;
    const prev = document.getElementById('salesDetailImagePrev');
    const next = document.getElementById('salesDetailImageNext');
    if (prev) prev.hidden = !multiple;
    if (next) next.hidden = !multiple;
    const wrap = document.getElementById('salesDetailThumbs');
    if (!wrap) return;
    // 单图不占位置，和原型一致
    if (!multiple) {
        wrap.innerHTML = '';
        return;
    }
    wrap.innerHTML = images.map((url, index) => `
        <button type="button" class="sales-detail-thumb${index === 0 ? ' active' : ''}"
                onclick="selectSalesDetailImage(${index})" aria-label="第 ${index + 1} 张图片">
            <img src="${escapeSalesHtml(safeSalesImage(url))}" alt="商品图片 ${index + 1}" loading="lazy"
                 onerror="this.src='/static/img/site-logo.png';this.onerror=null">
        </button>`).join('');
}

function selectSalesDetailImage(index) {
    const url = activeSalesDetailImages[index];
    if (!url) return;
    activeSalesDetailImageIndex = index;
    const image = document.getElementById('salesDetailImage');
    if (image) image.src = safeSalesImage(url);
    document.querySelectorAll('.sales-detail-thumb').forEach((thumb, i) => {
        thumb.classList.toggle('active', i === index);
    });
}

// 主图左右切换，缩略图列跟着滚动到可见位置
function stepSalesDetailImage(delta) {
    const count = activeSalesDetailImages.length;
    if (count < 2) return;
    selectSalesDetailImage((activeSalesDetailImageIndex + delta + count) % count);
    const active = document.querySelector('.sales-detail-thumb.active');
    if (active && active.scrollIntoView) active.scrollIntoView({ block: 'nearest' });
}

async function loadSalesPartVariantQuotes(partId, item) {
    activeSalesDetailPartId = partId;
    window.activeSalesVariantInvoiceHint = null;
    salesEls.detailPartsPrices.hidden = false;
    salesEls.detailPartsPriceContent.innerHTML = '<div class="sales-detail-price-loading">正在加载价格信息...</div>';
    try {
        const data = await salesRequest(`${salesView.apiBase}/parts/${encodeURIComponent(partId)}/variant-quotes`);
        if (activeSalesDetailPartId !== partId) return;
        const items = data.items || [];
        activeSalesVariantQuotes = items;
        activeSalesVariantPool = buildSalesVariantPool(item, items);
        activeSalesVariantLoaded = true;
        if (!activeSalesVariantPool.length) {
            activeSalesSpecMap = {};
            activeSalesVariantGroupId = '';
            activeSalesSpecState = 'incomplete';
            syncSalesDetailInquiryButton();
            salesEls.detailPartsPriceContent.innerHTML =
                '<div class="sales-detail-price-empty">该产品暂无规格</div>';
            return;
        }
        // 规格太多时默认选中容易让销售误以为只有一个组合价，指定商品不预选
        if (SALES_NO_DEFAULT_VARIANT_IDS.includes(Number(partId))) {
            activeSalesSpecMap = {};
            activeSalesVariantGroupId = '';
            activeSalesSpecState = 'incomplete';
            salesEls.detailPartsPriceContent.innerHTML = renderSalesVariantPrices(activeSalesVariantPool);
            setSalesDetailPrices('', '', '', true);
            renderSalesDetailInfo(activeSalesDetailItem, 'parts', '来自产品库');
            syncSalesDetailInquiryButton();
            return;
        }
        // 打开详情默认选中一条组合：优先有报价的那条，保证一进来就能看到价格
        const defaultIndex = activeSalesVariantPool.findIndex(
            entry => hasUsableVariantPrice(entry.quote)
        );
        selectSalesVariantQuote(defaultIndex >= 0 ? defaultIndex : 0);
    } catch (error) {
        if (activeSalesDetailPartId !== partId) return;
        // 拉不到规格就清空选中，别把上一个商品的 SKU 带进询价
        activeSalesVariantQuotes = [];
        activeSalesVariantPool = [];
        activeSalesSpecMap = {};
        activeSalesVariantGroupId = '';
        activeSalesSpecState = 'incomplete';
        activeSalesVariantLoaded = false;
        syncSalesDetailInquiryButton();
        salesEls.detailPriceMultiplier.textContent = '加载失败';
        salesEls.detailPartsPriceContent.innerHTML = `<div class="sales-detail-price-loading">${escapeSalesHtml(error.message)}</div>`;
    }
}

function openSalesProductDetail(index) {
    const item = salesState.items[index];
    if (!item) return;
    const isSubstitute = item.record_source_label === '替代品';
    const source = item.record_source === 'inquiry' ? 'inquiry' : 'parts';
    const sourceLabel = source === 'inquiry' ? '来自询价记录' : '来自产品库';
    activeSalesDetailItem = item;
    const detailModal = document.getElementById('salesDetailModal');
    detailModal.classList.toggle('inquiry-detail', source === 'inquiry');
    detailModal.classList.toggle('parts-detail', source === 'parts');
    const sourceBadgeWrap = document.getElementById('salesDetailSource');
    sourceBadgeWrap.innerHTML = `<span class="source-badge ${source}">${sourceLabel}</span>${isSubstitute ? '<span class="source-badge substitute">替代品</span>' : ''}`;
    // 一键询价只对配件库来源有意义，且要等规格加载完、命中组合才放出来
    activeSalesVariantQuotes = [];
    activeSalesVariantPool = [];
    activeSalesSpecMap = {};
    activeSalesVariantGroupId = '';
    activeSalesSpecState = 'incomplete';
    activeSalesVariantLoaded = false;
    activeSalesSelectedPriceType = '';
    syncSalesPriceSelection();
    syncSalesDetailInquiryButton();
    setSalesDetailText('salesDetailTitle', source === 'inquiry' ? '询价商品详情' : '配件商品详情');
    setSalesDetailText('salesDetailName', item.product_name);
    setSalesDetailText('salesDetailCrumbName', salesText(item.product_name));
    const isInquiry = source === 'inquiry';
    // 基础信息：值为空就隐藏整项，不要摆一排「—」
    setSalesDetailMeta('salesDetailModelItem', 'salesDetailModel', item.model);
    setSalesDetailMeta('salesDetailBrandItem', 'salesDetailBrand', item.product_brand);
    setSalesDetailMeta('salesDetailCategoryItem', 'salesDetailCategory', item.product_type);
    // 配件库三种价格各取各的原始值：不含票用 no_tax_price，避免拿含票价兜底后标签对不上
    const noTaxForDetail = isInquiry ? item.display_price
        : (Object.prototype.hasOwnProperty.call(item, 'no_tax_price') ? item.no_tax_price : item.display_price);
    setSalesDetailPrices(noTaxForDetail, item.special_price, item.general_price, !isInquiry);
    // 无规格组合（询价来源/配件库没规格）也要默认选中第一个有值的档位，一键询价才带价
    if (!activeSalesVariantPool.length && !activeSalesSelectedPriceType) pickDefaultSalesPriceType();
    setSalesDetailText('salesDetailQuotationType', isInquiry ? quotationTypeText(item.quotation_type) : '');
    setSalesDetailText('salesDetailPostFeePurchase', isInquiry ? detailAmountText(item.post_fee_purchase) : '');
    setSalesDetailText(
        'salesDetailPostFeeHasTaxPurchase',
        isInquiry ? detailAmountText(item.post_fee_has_tax_purchase) : '',
    );
    // 配件库的价格标签由 setSalesDetailPrices 按实际兜底情况决定，这里只处理询价来源
    if (isInquiry) setSalesDetailText('salesDetailPriceLabel', '销售参考价');
    document.getElementById('salesDetailQuotationWrap').hidden = !isInquiry;
    document.getElementById('salesDetailPostFeeWrap').hidden = !isInquiry;
    document.getElementById('salesDetailPostFeeTaxWrap').hidden = !isInquiry;
    renderSalesDetailInfo(item, source, sourceLabel);
    renderSalesDetailSubstitutes(item);
    switchSalesDetailTab('info');
    switchSalesDetailBody(source, item);
    const detailImage = document.getElementById('salesDetailImage');
    detailImage.src = safeSalesImage(item.image);
    const images = (item.images && item.images.length) ? item.images : [item.image || '/static/img/site-logo.png'];
    renderSalesDetailThumbs(images);
    detailImage.onclick = () => openSalesImagePreview(images, activeSalesDetailImageIndex);
    detailImage.style.cursor = 'zoom-in';
    const legacyImage = document.getElementById('salesDetailImageLegacy');
    if (legacyImage) {
        legacyImage.onclick = () => openSalesImagePreview(images, activeSalesDetailImageIndex);
        legacyImage.style.cursor = 'zoom-in';
    }
    const orderGoodsId = Number(item.order_goods_id);
    const showCommunications = source === 'inquiry' && Number.isInteger(orderGoodsId) && orderGoodsId > 0;
    activeSalesDetailOrderGoodsId = showCommunications ? orderGoodsId : null;
    if (showCommunications) {
        loadSalesCommunications(orderGoodsId);
    } else {
        setSalesChatContent('0 条', '<tr><td colspan="6" class="sales-detail-empty">这笔询价没有沟通记录</td></tr>');
    }
    // 询价来源沿用旧沟通表，配件来源用询价记录列表，两者互斥
    const iqRecordsBox = document.getElementById('salesDetailInquiryRecords');
    const chatTableWrap = document.querySelector('#salesDetailChat .sales-detail-table-wrap');
    if (iqRecordsBox) iqRecordsBox.hidden = true;
    if (chatTableWrap) chatTableWrap.hidden = false;
    const partId = Number(item.id);
    const loadVariantQuotes = source === 'parts' && Number.isInteger(partId) && partId > 0;
    activeSalesDetailPartId = loadVariantQuotes ? partId : null;
    salesEls.detailPartsPrices.hidden = !loadVariantQuotes;
    if (loadVariantQuotes) {
        loadSalesPartVariantQuotes(partId, item);
        loadSalesInquiryRecords(partId);
    }
    salesEls.detailOverlay.classList.add('show');
    salesEls.detailOverlay.setAttribute('aria-hidden', 'false');
    document.body.style.overflow = 'hidden';
}

function closeSalesProductDetail() {
    closeSalesFeedback();
    activeSalesDetailOrderGoodsId = null;
    activeSalesDetailPartId = null;
    activeSalesDetailItem = null;
    activeSalesVariantQuotes = [];
    activeSalesVariantPool = [];
    activeSalesSpecMap = {};
    activeSalesVariantGroupId = '';
    activeSalesSpecState = 'incomplete';
    activeSalesVariantLoaded = false;
    activeSalesSelectedPriceType = '';
    syncSalesPriceSelection();
    document.getElementById('salesDetailImage').onclick = null;
    salesEls.detailOverlay.classList.remove('show');
    salesEls.detailOverlay.setAttribute('aria-hidden', 'true');
    document.body.style.overflow = '';
}

function clearSalesFeedbackErrors() {
    salesEls.feedbackTypeError.textContent = '';
    salesEls.feedbackDescriptionError.textContent = '';
    salesEls.feedbackDescription.classList.remove('invalid');
}

function openSalesFeedback() {
    const item = activeSalesDetailItem;
    if (!item) {
        showSalesToast('请先选择需要反馈的商品', 'error');
        return;
    }
    const source = item.record_source === 'inquiry' ? 'inquiry' : 'parts';
    salesEls.feedbackForm.reset();
    clearSalesFeedbackErrors();
    salesEls.feedbackDescriptionCount.textContent = '0';
    salesEls.feedbackProductName.textContent = salesText(item.product_name, '未命名商品');
    salesEls.feedbackProductModel.textContent = `型号：${salesText(item.model, '暂无型号')}`;
    salesEls.feedbackSource.textContent = source === 'inquiry' ? '来自询价记录' : '来自产品库';
    salesEls.feedbackSource.className = `source-badge ${source}`;
    salesEls.feedbackOverlay.classList.add('show');
    salesEls.feedbackOverlay.setAttribute('aria-hidden', 'false');
    document.body.style.overflow = 'hidden';
}

function closeSalesFeedback() {
    // 门户不渲染反馈弹窗，元素是 null。这里不能直接读 classList，
    // 否则 closeSalesProductDetail 第一行就抛错，× 和 ESC 一起失灵。
    if (!salesEls.feedbackOverlay) return;
    if (!salesEls.feedbackOverlay.classList.contains('show')) return;
    salesEls.feedbackOverlay.classList.remove('show');
    salesEls.feedbackOverlay.setAttribute('aria-hidden', 'true');
    if (salesEls.feedbackSubmit) {
        salesEls.feedbackSubmit.disabled = false;
        salesEls.feedbackSubmit.querySelector('span').textContent = '提交反馈';
    }
    if (!salesEls.detailOverlay.classList.contains('show')) {
        document.body.style.overflow = '';
    }
}

async function submitSalesFeedback(event) {
    event.preventDefault();
    const item = activeSalesDetailItem;
    if (!item) return;
    clearSalesFeedbackErrors();
    const problemTypes = [...salesEls.feedbackForm.querySelectorAll('input[name="salesFeedbackProblem"]:checked')]
        .map(input => input.value);
    const description = salesEls.feedbackDescription.value.trim();
    let valid = true;
    if (!problemTypes.length) {
        salesEls.feedbackTypeError.textContent = '请至少选择一项问题类型';
        valid = false;
    }
    if (!description) {
        salesEls.feedbackDescriptionError.textContent = '请输入具体错误描述';
        salesEls.feedbackDescription.classList.add('invalid');
        valid = false;
    }
    if (!valid) return;

    const source = item.record_source === 'inquiry' ? 'inquiry' : 'parts';
    salesEls.feedbackSubmit.disabled = true;
    salesEls.feedbackSubmit.querySelector('span').textContent = '正在提交…';
    try {
        await salesRequest('/api/sales/feedback', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({
                record_source: source,
                parts_id: source === 'parts' ? (Number(item.id) || null) : null,
                inquiry_mission_id: source === 'inquiry' ? (Number(item.inquiry_mission_id || item.id) || null) : null,
                inquiry_goods_id: source === 'inquiry' ? (Number(item.order_goods_id) || null) : null,
                problem_types: problemTypes,
                description,
            }),
        });
        showSalesToast('反馈提交成功，感谢你的帮助', 'success');
        closeSalesFeedback();
    } catch (error) {
        showSalesToast(error.message || '反馈提交失败，请稍后重试', 'error');
        salesEls.feedbackSubmit.disabled = false;
        salesEls.feedbackSubmit.querySelector('span').textContent = '提交反馈';
    }
}

function renderSalesPagination() {
    const pages = Math.ceil(salesState.total / salesState.pageSize);
    if (pages <= 1) return;
    const pageNumbers = new Set([1, pages, salesState.page - 1, salesState.page, salesState.page + 1]);
    const validPages = [...pageNumbers].filter(page => page >= 1 && page <= pages).sort((a, b) => a - b);
    let buttons = `<span>第 ${salesState.page} / ${pages} 页</span>`;
    buttons += `<button type="button" ${salesState.page === 1 ? 'disabled' : ''} onclick="goSalesPage(${salesState.page - 1})">上一页</button>`;
    let previous = 0;
    validPages.forEach(page => {
        if (previous && page - previous > 1) buttons += '<i>…</i>';
        buttons += `<button type="button" class="${page === salesState.page ? 'active' : ''}" onclick="goSalesPage(${page})">${page}</button>`;
        previous = page;
    });
    buttons += `<button type="button" ${salesState.page === pages ? 'disabled' : ''} onclick="goSalesPage(${salesState.page + 1})">下一页</button>`;
    salesEls.pagination.innerHTML = buttons;
}

function goSalesPage(page) {
    const pages = Math.ceil(salesState.total / salesState.pageSize);
    if (page < 1 || page > pages || page === salesState.page) return;
    salesState.page = page;
    loadSalesProducts();
    document.querySelector('.sales-result-panel').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function setSalesView(view) {
    salesState.view = view === 'list' ? 'list' : 'grid';
    document.body.classList.toggle('sales-list-view', salesState.view === 'list');
    salesEls.gridButton.classList.toggle('active', salesState.view === 'grid');
    salesEls.listButton.classList.toggle('active', salesState.view === 'list');
    localStorage.setItem('sales_view', salesState.view);
}

let salesImageGallery = { images: [], index: 0 };
// 大图预览缩放状态：scale=1 时不拖拽，位移只在放大后生效
let salesImageZoom = { scale: 1, x: 0, y: 0 };
let salesImageRotation = 0;
let salesImageDrag = null;
const SALES_IMAGE_MAX_SCALE = 4;

function _applySalesImageZoom() {
    const img = salesEls.previewImage;
    if (!img) return;
    const { scale, x, y } = salesImageZoom;
    img.style.transform = (scale === 1 && !salesImageRotation)
        ? ''
        : `translate(${x}px, ${y}px) scale(${scale}) rotate(${salesImageRotation}deg)`;
    img.classList.toggle('is-zoomed', scale > 1);
    const value = document.getElementById('salesImageZoomValue');
    if (value) value.textContent = `${Math.round(scale * 100)}%`;
}

function resetSalesImageZoom() {
    salesImageZoom = { scale: 1, x: 0, y: 0 };
    salesImageDrag = null;
    _applySalesImageZoom();
}

function _setSalesImageScale(next) {
    const scale = Math.min(SALES_IMAGE_MAX_SCALE, Math.max(1, next));
    // 缩回原始比例时位移一并归零，避免图片停在偏移位置
    salesImageZoom = scale === 1
        ? { scale: 1, x: 0, y: 0 }
        : { scale, x: salesImageZoom.x, y: salesImageZoom.y };
    _applySalesImageZoom();
}

function zoomSalesImage(direction) {
    _setSalesImageScale(salesImageZoom.scale * (direction > 0 ? 1.25 : 0.8));
}

function rotateSalesImage() {
    salesImageRotation += 90;
    _applySalesImageZoom();
}

function toggleSalesImageZoom() {
    if (salesImageZoom.scale > 1) resetSalesImageZoom();
    else _setSalesImageScale(2);
}

function openSalesImagePreview(imageUrl, startIndex = 0) {
    const images = Array.isArray(imageUrl) ? imageUrl : [imageUrl];
    const index = Number.isInteger(startIndex) && startIndex >= 0 && startIndex < images.length ? startIndex : 0;
    salesImageGallery = { images, index };
    salesImageRotation = 0;
    _renderSalesImageGallery();
    salesEls.imageOverlay.classList.add('show');
    document.body.style.overflow = 'hidden';
}

function _renderSalesImageGallery() {
    const { images, index } = salesImageGallery;
    salesEls.previewImage.src = safeSalesImage(images[index]);
    // 切图后回到原始比例和角度，不要带着上一张的缩放
    salesImageRotation = 0;
    resetSalesImageZoom();
    const counter = salesEls.imageCounter;
    if (counter) counter.textContent = images.length > 1 ? `${index + 1} / ${images.length}` : '';
    const prevBtn = salesEls.galleryPrev;
    const nextBtn = salesEls.galleryNext;
    if (prevBtn) prevBtn.style.visibility = images.length > 1 && index > 0 ? 'visible' : 'hidden';
    if (nextBtn) nextBtn.style.visibility = images.length > 1 && index < images.length - 1 ? 'visible' : 'hidden';
}

function salesImageGalleryPrev() {
    if (salesImageGallery.index > 0) {
        salesImageGallery.index--;
        _renderSalesImageGallery();
    }
}

function salesImageGalleryNext() {
    if (salesImageGallery.index < salesImageGallery.images.length - 1) {
        salesImageGallery.index++;
        _renderSalesImageGallery();
    }
}

function closeSalesImagePreview() {
    salesEls.imageOverlay.classList.remove('show');
    salesEls.previewImage.src = '';
    salesImageGallery = { images: [], index: 0 };
    salesImageRotation = 0;
    resetSalesImageZoom();
    document.body.style.overflow = '';
}

function bindSalesEvents() {
    // 价格档位点选：门户只读，不挂询价相关事件
    if (!salesView.isPortal) {
        document.querySelector('.sales-detail-price-main')
            ?.addEventListener('click', () => selectSalesPriceType('no_tax'));
        document.getElementById('salesDetailSpecialWrap')
            ?.addEventListener('click', () => selectSalesPriceType('special'));
        document.getElementById('salesDetailGeneralWrap')
            ?.addEventListener('click', () => selectSalesPriceType('general'));
    }
    // 大图预览：滚轮/双击缩放，放大后可按住拖拽移动
    const previewImg = salesEls.previewImage;
    if (previewImg) {
        previewImg.addEventListener('dblclick', event => {
            event.preventDefault();
            toggleSalesImageZoom();
        });
        previewImg.addEventListener('wheel', event => {
            event.preventDefault();
            _setSalesImageScale(salesImageZoom.scale * (event.deltaY < 0 ? 1.15 : 0.87));
        }, { passive: false });
        previewImg.addEventListener('mousedown', event => {
            if (salesImageZoom.scale <= 1) return;
            event.preventDefault();
            salesImageDrag = {
                startX: event.clientX,
                startY: event.clientY,
                originX: salesImageZoom.x,
                originY: salesImageZoom.y,
            };
            previewImg.classList.add('is-dragging');
        });
        window.addEventListener('mousemove', event => {
            if (!salesImageDrag) return;
            salesImageZoom.x = salesImageDrag.originX + (event.clientX - salesImageDrag.startX);
            salesImageZoom.y = salesImageDrag.originY + (event.clientY - salesImageDrag.startY);
            _applySalesImageZoom();
        });
        window.addEventListener('mouseup', () => {
            if (!salesImageDrag) return;
            salesImageDrag = null;
            previewImg.classList.remove('is-dragging');
        });
    }

    salesEls.form.addEventListener('submit', event => {
        event.preventDefault();
        salesState.keyword = salesEls.input.value.trim();
        salesState.page = 1;
        loadSalesProducts();
    });
    document.querySelectorAll('.sort-button').forEach(button => {
        button.addEventListener('click', () => {
            if (salesState.sort === button.dataset.sort) return;
            salesState.sort = button.dataset.sort;
            salesState.page = 1;
            document.querySelectorAll('.sort-button').forEach(item => item.classList.toggle('active', item === button));
            loadSalesProducts();
        });
    });
    salesEls.gridButton.addEventListener('click', () => setSalesView('grid'));
    salesEls.listButton.addEventListener('click', () => setSalesView('list'));
    // 门户不渲染反馈弹窗与询价入口，这里全部用可选链，缺元素不抛错
    document.getElementById('salesFeedbackOpenButton')?.addEventListener('click', openSalesFeedback);
    document.getElementById('salesFeedbackCloseButton')?.addEventListener('click', closeSalesFeedback);
    document.getElementById('salesIqSearch')?.addEventListener('input', event => {
        activeSalesIqKeyword = event.target.value.trim().toLowerCase();
        const list = document.getElementById('salesIqList');
        if (list) renderSalesInquiryRecords(list, activeSalesIqItems);
    });
    salesEls.feedbackDescription?.addEventListener('input', () => {
        salesEls.feedbackDescriptionCount.textContent = String(salesEls.feedbackDescription.value.length);
        if (salesEls.feedbackDescription.value.trim()) {
            salesEls.feedbackDescriptionError.textContent = '';
            salesEls.feedbackDescription.classList.remove('invalid');
        }
    });
    salesEls.feedbackForm?.querySelectorAll('input[name="salesFeedbackProblem"]').forEach(input => {
        input.addEventListener('change', () => {
            if (salesEls.feedbackForm.querySelector('input[name="salesFeedbackProblem"]:checked')) {
                salesEls.feedbackTypeError.textContent = '';
            }
        });
    });
    salesEls.feedbackForm?.addEventListener('submit', submitSalesFeedback);
    // 缺规格时走询价单：来源采购，规格组合当型号传过去，配件库图片一起带
    document.getElementById('salesDetailSpecCreate')?.addEventListener('click', () => {
        if (!activeSalesDetailItem) return;
        // 门户不加载 sales-inquiry.js，没有 openInquiry
        if (typeof openInquiry !== 'function') return;
        openInquiry(activeSalesDetailItem, {
            specText: selectedSpecValues().join('/'),
            goodsSource: '采购',
            missSpec: true,
        });
    });
    // 门户退出登录：顶栏名称右边的「退出」按钮
    document.getElementById('portalLogoutButton')?.addEventListener('click', async () => {
        if (!salesView.logoutApi) return;
        try {
            const data = await salesRequest(salesView.logoutApi, { method: 'POST' });
            location.href = data.redirect || '/portal/login';
        } catch (_) {
            location.href = '/portal/login';
        }
    });
    // 询价流程的弹窗叠在详情页上层，ESC 一次只关最上面那层，不能连详情页一起关
    const inquiryOverlaySelector = [
        '#salesInquiryClientOverlay.show',
        '#salesInquiryOverlay.show',
        '.sales-inquiry-overlay.address.show',
        '.inquiry-viewer.show',
    ].join(',');
    document.addEventListener('keydown', event => {
        if (salesEls.feedbackOverlay?.classList.contains('show')) return;
        if (salesEls.imageOverlay.classList.contains('show')) {
            if (event.key === 'Escape') closeSalesImagePreview();
            else if (event.key === 'ArrowLeft') salesImageGalleryPrev();
            else if (event.key === 'ArrowRight') salesImageGalleryNext();
            return;
        }
        if (event.key !== 'Escape') return;
        if (document.querySelector(inquiryOverlaySelector)) return;
        if (salesEls.detailOverlay.classList.contains('show')) {
            closeSalesProductDetail();
        }
    });
}

// ---- 切回页面时刷新：采购改了报价/系数，销售挂着旧页面看到的价格就过期了 ----
// 只在页面重新可见且距上次加载超过 60 秒时重拉，不轮询。
const SALES_STALE_MS = 60000;

document.addEventListener('visibilitychange', () => {
    // 门户端价格来自同一套接口，同样需要刷新
    if (document.visibilityState !== 'visible') return;
    if (Date.now() - salesLoadedAt < SALES_STALE_MS) return;
    loadSalesProducts();
});

// 从批量页等入口带关键词跳过来时，直接还原搜索框和首次查询条件
const initialKeyword = new URLSearchParams(location.search).get('keyword');
if (initialKeyword) {
    salesState.keyword = initialKeyword.trim();
    if (salesEls.input) salesEls.input.value = salesState.keyword;
}

bindSalesEvents();
setSalesView(salesState.view);
// 从批量页带 open_id 跳过来时，列表加载完直接打开该商品详情
const initialOpenId = Number(new URLSearchParams(location.search).get('open_id'));
loadSalesProducts().then(() => {
    if (!initialOpenId) return;
    const index = salesState.items.findIndex(item => Number(item.id) === initialOpenId);
    if (index < 0) return;
    openSalesProductDetail(index);
    // 打开后去掉地址栏参数，刷新页面不会重复弹出
    const url = new URL(location.href);
    url.searchParams.delete('open_id');
    history.replaceState(null, '', url);
});

// 门户登录成功：复用销售页全局 toast，登录后跳过来只提示一次
try {
    if (salesView.isPortal && sessionStorage.getItem('partsPortalLoginSuccess') === '1') {
        sessionStorage.removeItem('partsPortalLoginSuccess');
        showSalesToast('登录成功', 'success');
    }
} catch (_) {}
