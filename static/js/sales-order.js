/**
 * 销售详情「一键下单」：只下当前商品，沿用一键询价的前端直连 OA 方式。
 * 链路：沟通记录(create_query_order=1) -> 询价商品 -> 订单详情 -> getChangeInfo -> edit_order_change。
 * 业务校验交给 OA；这里只保证表单必填项完整。
 */
const OA_ORDER_CHAT = '/admin/CommunicationRecords/createOrEdit';
const OA_ORDER_GOODS = '/admin/QueryOrderGoods/createOrEdit';
const OA_ORDER_INFO = '/admin/QueryOrderGoods/orderInfo';
const OA_ORDER_CHANGE_INFO = '/admin/QueryOrderGoods/getChangeInfo';
const OA_ORDER_CHANGE_SAVE = '/admin/QueryOrderGoods/edit_order_change';
const OA_ORDER_ADDRESS = '/admin/Client/client_address';
const ORDER_CLIENT_PAGE_SIZE = 20;
const ORDER_ADDRESS_PAGE_SIZE = 50;
const ORDER_DRAFT_KEY = 'parts_order_draft';

const ORDER_FACTORIES = [
    '互联创对讲', '5G精英对讲', '优旭对讲', '二代对讲', '佑达梯控', '奥盟梯控', '司创梯控', '夏为梯控',
    '烨程补偿链', '富美达补偿链', '天津仓钢丝绳', '长沙仓钢丝绳', '重庆仓钢丝绳', '西安仓钢丝绳',
    '工厂仓钢丝绳', '蓝光钢带', '晴瑞钢带', '布鲁格钢带', '艾艾精工钢带', '麦斯特', '粤菱', '格久',
    '互联创车禁', '鑫豪', '门科', '佳格', '赛福特', '美的', '菱润', '寰宇', '博士空调', '西奥多',
    '卡扣', '佑达导轨油', '施耐德', '富士', '三菱', '宁波申菱', '沪宁', '东方', '博士应急电源',
    '金盟基', '全品',
];
const ORDER_SOURCES = [
    '老客户', '客户介绍', '保险转入', '易梯APP', '易梯内部转入', '电商平台转入', '展会/年会', '售后（采购使用）',
];

const ORDER_IMAGE_AREAS = {
    goods: {boxId: 'salesOrderGoodsImages', multiple: true},
    pay: {boxId: 'salesOrderPayImages', multiple: true},
    refund: {boxId: 'salesOrderRefundImages', multiple: true},
};

const orderState = {
    client: null,
    clients: [],
    page: 1,
    total: 0,
    item: null,
    submitting: false,
    addressDialog: null,
    addressPage: 1,
    addressPages: 1,
    batches: [],
    images: {
        goods: {files: [], remoteImages: []},
        pay: {files: [], remoteImages: []},
        refund: {files: [], remoteImages: []},
    },
    activeImageField: 'goods',
};

const orderEls = {
    entry: document.getElementById('salesDetailOrderButton'),
    overlay: document.getElementById('salesOrderOverlay'),
    close: document.getElementById('salesOrderClose'),
    closeFooter: document.getElementById('salesOrderCloseFooter'),
    cancel: document.getElementById('salesOrderCancel'),
    submit: document.getElementById('salesOrderSubmit'),
    error: document.getElementById('salesOrderError'),
    picker: document.getElementById('salesOrderClientOverlay'),
    pickerClose: document.getElementById('salesOrderPickerClose'),
    clientKeyword: document.getElementById('salesOrderClientKeyword'),
    clientSearch: document.getElementById('salesOrderClientSearch'),
    clientBody: document.getElementById('salesOrderClientList'),
    clientCount: document.getElementById('salesOrderClientCount'),
    clientPage: document.getElementById('salesOrderClientPage'),
    clientPrev: document.getElementById('salesOrderClientPrev'),
    clientNext: document.getElementById('salesOrderClientNext'),
    clientSelected: document.getElementById('salesOrderClientSelected'),
};

function orderToday() {
    const now = new Date();
    const pad = value => String(value).padStart(2, '0');
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function orderValue(id) {
    const el = document.getElementById(id);
    if (!el) return '';
    return detailValue(el.value ?? el.textContent);
}

function orderSetValue(id, value) {
    const el = document.getElementById(id);
    if (!el) return;
    const next = value ?? '';
    if (!('value' in el)) {
        el.textContent = next;
        return;
    }
    el.value = next;
    if (el.tagName === 'SELECT') {
        syncOrderNativeSelects();
        return;
    }
    // 可搜索下拉把真实值放隐藏项里，显示文案同步到外层输入框
    const box = el.closest?.('[data-select]');
    if (!box) return;
    const input = box.querySelector('.inquiry-select-input');
    if (!input) return;
    const item = Array.from(box.querySelectorAll('.inquiry-select-options li'))
        .find(option => option.dataset.value === String(next));
    const label = next ? (item?.dataset.label || item?.textContent || '') : '';
    input.value = label;
    input.dataset.label = label;
    input.dataset.hint = '0';
    input.classList.remove('is-hint');
    if (typeof syncSelectClear === 'function') syncSelectClear(box);
}

// OA el-select 选中后右侧带 × 清空按钮，原生 select 也统一补上
const ORDER_ICON_CLEAR = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M9 9l6 6M15 9l-6 6"/></svg>';

function enhanceOrderSelects() {
    if (!orderEls.overlay) return;
    orderEls.overlay.querySelectorAll('.inquiry-field > select').forEach(select => {
        if (select.parentElement.classList.contains('order-select-clearable')) return;
        const wrap = document.createElement('span');
        wrap.className = 'order-select-clearable';
        select.parentNode.insertBefore(wrap, select);
        wrap.appendChild(select);
        const clear = document.createElement('button');
        clear.type = 'button';
        clear.className = 'order-select-clear';
        clear.dataset.orderSelectClear = '';
        clear.title = '清空';
        clear.setAttribute('aria-label', '清空');
        clear.innerHTML = ORDER_ICON_CLEAR;
        wrap.appendChild(clear);
    });
    syncOrderNativeSelects();
}

function syncOrderNativeSelects() {
    orderEls.overlay?.querySelectorAll('.order-select-clearable').forEach(wrap => {
        const select = wrap.querySelector('select');
        const clear = wrap.querySelector('[data-order-select-clear]');
        if (select && clear) clear.hidden = !String(select.value ?? '').trim();
    });
}

function orderReleaseBodyScroll() {
    const detailOpen = document.getElementById('salesDetailOverlay')?.classList.contains('show');
    document.body.style.overflow = detailOpen ? 'hidden' : '';
}

function openOrderPicker() {
    orderEls.picker.classList.add('show');
    orderEls.picker.setAttribute('aria-hidden', 'false');
    document.body.style.overflow = 'hidden';
    orderEls.clientKeyword.focus();
    searchOrderClients(1);
}

function closeOrderPicker() {
    orderEls.picker.classList.remove('show');
    orderEls.picker.setAttribute('aria-hidden', 'true');
    if (!orderEls.overlay.classList.contains('show')) orderReleaseBodyScroll();
}

async function searchOrderClients(page = 1) {
    const keyword = orderEls.clientKeyword.value.trim();
    orderEls.clientSearch.disabled = true;
    orderEls.clientSearch.textContent = '加载中…';
    orderEls.clientBody.innerHTML = '<tr><td colspan="7" style="text-align:center;padding:24px;color:#8a96aa;">加载中...</td></tr>';
    try {
        const params = new URLSearchParams({
            page: String(page),
            limit: String(ORDER_CLIENT_PAGE_SIZE),
            only_my_customer: '1',
            is_public_sea_customer: '0',
        });
        if (keyword) {
            if (/^\d{5,}$/.test(keyword)) params.set('phone', keyword);
            else params.set('name', keyword);
        }
        const data = await oaRequest(`/admin/Client/list?${params}`);
        orderState.clients = data?.list || [];
        orderState.page = page;
        orderState.total = Number(data?.count || 0);
        const pages = Math.max(1, Math.ceil(orderState.total / ORDER_CLIENT_PAGE_SIZE));
        orderEls.clientCount.textContent = `共 ${orderState.total} 条`;
        orderEls.clientPage.textContent = `${page}/${pages}`;
        orderEls.clientPrev.disabled = page <= 1;
        orderEls.clientNext.disabled = page >= pages;
        orderEls.clientBody.innerHTML = orderState.clients.length
            ? orderState.clients.map(client => `
                <tr data-order-client-id="${escapeSalesHtml(client.id)}">
                    <td><strong>${escapeSalesHtml(client.name || '未命名客户')}</strong></td>
                    <td>${escapeSalesHtml(client.phone || '-')}</td>
                    <td title="${escapeSalesHtml(client.company_name || '')}">${escapeSalesHtml(client.company_name || '-')}</td>
                    <td>${escapeSalesHtml(client.category || '-')}</td>
                    <td>${escapeSalesHtml(client.zhi_ti_num || '-')}</td>
                    <td>${escapeSalesHtml(client.fu_ti_num || '-')}</td>
                    <td>${escapeSalesHtml(client.admin_id_name || '-')}</td>
                </tr>`).join('')
            : '<tr class="inquiry-client-empty-row"><td colspan="7">没找到客户，换个姓名或手机号试试</td></tr>';
    } catch (error) {
        orderEls.clientBody.innerHTML = `<tr class="inquiry-client-empty-row"><td colspan="7">${escapeSalesHtml(error.message)}</td></tr>`;
        showSalesToast(error.message, 'error');
    } finally {
        orderEls.clientSearch.disabled = false;
        orderEls.clientSearch.textContent = '搜索';
    }
}

function selectOrderClient(client) {
    if (!client) return;
    orderState.client = client;
    orderEls.clientSelected.hidden = false;
    orderEls.clientSelected.innerHTML = `
        <strong>${escapeSalesHtml(client.name || '未命名客户')}</strong>
        <span>${escapeSalesHtml(client.phone || '')}</span>
        <em>${escapeSalesHtml(client.company_name || '')}</em>
        <button type="button" class="inquiry-client-change" id="salesOrderClientChange">更换客户</button>`;
    orderSetValue('salesOrderClientName', client.name || '');
    orderSetValue('salesOrderClientPhone', client.phone || '');
    orderSetValue('salesOrderJob', client.office || '');
    orderSetValue('salesOrderProjectElement', client.company_name || '');
    orderSetValue('salesOrderOfficeAddress', detailValue(client.office_address));
    const source = detailValue(client.root_source);
    if (ORDER_SOURCES.includes(source)) orderSetValue('salesOrderSourceFrom', source);
    document.getElementById('salesOrderClientChange')?.addEventListener('click', openOrderPicker);
    closeOrderPicker();
    openOrderForm();
}

function orderInvoiceValue() {
    const picked = detailValue(activeSalesSelectedPriceType);
    if (picked === 'no_tax') return 2;
    if (picked === 'special') return 1;
    if (picked === 'general') return 0;
    const hint = window.activeSalesVariantInvoiceHint;
    if (!hint) return 2;
    const numeric = value => Number(String(value || 0).replace(/[^\d.-]/g, '')) || 0;
    if (hint.special_invoice_available === true || numeric(hint.special_invoice_price) > 0) return 1;
    if (hint.general_invoice_available === true || numeric(hint.general_invoice_price) > 0) return 0;
    return 2;
}

function fillOrderConfigOptions() {
    const render = (slotId, html) => {
        const slot = document.getElementById(slotId);
        if (slot) slot.innerHTML = html;
    };
    const pairs = values => values.map(value => ({value, label: value}));
    // 与 OA 订单详情表单一致：来源/下单厂家/电梯场景支持输入其他后选择
    render('salesOrderSourceFromSlot', optionSelect('source_from', pairs(ORDER_SOURCES), '', '其他请输入后选择', true, 'salesOrderSourceFrom'));
    render('salesOrderFactorySlot', optionSelect('order_factory', pairs(ORDER_FACTORIES), '', '其他请输入后选择', true, 'salesOrderFactory'));
    render('salesOrderGoodsSourceSlot', optionSelect('source', pairs(GOODS_SOURCES), '', '请选择', false, 'salesOrderGoodsSource'));
    render('salesOrderGoodsFactorySlot', configSelect('factory', '', 'salesOrderGoodsFactory'));
    render('salesOrderGoodsNamesSlot', configSelect('names', '', 'salesOrderGoodsNames'));
    render('salesOrderGoodsEleBrandSlot', configSelect('ele_brand', '', 'salesOrderGoodsEleBrand'));
}

// 「一键填写」把上面输入框里的收货地址同步到所有发货批次的客户收货地址
function syncOrderAddress() {
    const address = orderValue('salesOrderAddress').trim();
    if (!address) {
        showSalesToast('请先填写收货地址', 'error');
        return;
    }
    setOrderAddress(address);
}

// 发货批次字段与 OA order_goods[].delivery_batch 对齐：
// batch_sn 批次号、send_goods_num 发货数量、send_address 客户收货地址、
// send_purchase_state 采购状态、send_order_sn 发货单号、send_order_images 发货单图片、create_time 创建时间
function renderOrderBatches() {
    const body = document.getElementById('salesOrderBatchBody');
    if (!body) return;
    if (!orderState.batches.length) orderState.batches.push({send_address: '', send_goods_num: '1.00'});
    body.innerHTML = orderState.batches.map((row, index) => `
        <tr data-order-batch-index="${index}">
            <td class="order-delivery-address"><input type="text" data-order-batch-field="send_address" placeholder="客户收货地址" value="${escapeSalesHtml(detailValue(row.send_address))}"></td>
            <td><input type="text" data-order-batch-field="send_goods_num" placeholder="1.00" value="${escapeSalesHtml(detailValue(row.send_goods_num))}"></td>
            <td class="order-delivery-status">${escapeSalesHtml(purchaseStateText(row.send_purchase_state))}</td>
            <td>${escapeSalesHtml(detailValue(row.send_order_sn))}</td>
            <td>${escapeSalesHtml(detailValue(row.send_order_images))}</td>
            <td>${escapeSalesHtml(detailValue(row.create_time))}</td>
            <td>${escapeSalesHtml(detailValue(row.batch_sn))}</td>
            <td class="order-delivery-op"><button type="button" data-order-batch-remove="${index}" title="删除">×</button></td>
        </tr>`).join('');
}

function purchaseStateText(value) {
    const map = {0: '未采购', 1: '未采购', 2: '采购中', 3: '已采购'};
    return map[String(value ?? '')] || '未采购';
}

function setOrderAddress(value) {
    orderSetValue('salesOrderAddress', value);
    if (!orderState.batches.length) orderState.batches.push({send_address: value, send_goods_num: '1.00'});
    else orderState.batches.forEach(batch => { batch.send_address = value; });
    renderOrderBatches();
}

// 用 OA orderInfo 返回的 delivery_batch 补齐批次号/创建时间，保留用户已填的地址和数量
function loadOrderBatchesFromOa(info) {
    const good = (info?.order_goods || [])[0];
    const list = Array.isArray(good?.delivery_batch) ? good.delivery_batch : [];
    if (!list.length) return;
    orderState.batches = list.map((batch, i) => ({
        id: batch.id,
        batch_sn: batch.batch_sn,
        send_goods_num: orderState.batches[i]?.send_goods_num || batch.send_goods_num,
        send_address: orderState.batches[i]?.send_address || batch.send_address || '',
        send_purchase_state: batch.send_purchase_state,
        send_order_sn: batch.send_order_sn,
        send_order_images: batch.send_order_images,
        create_time: batch.create_time,
    }));
    renderOrderBatches();
}

function orderImageState(field) {
    if (!orderState.images[field]) orderState.images[field] = {files: [], remoteImages: []};
    return orderState.images[field];
}

function resetOrderImages() {
    Object.keys(ORDER_IMAGE_AREAS).forEach(field => {
        const state = orderState.images[field];
        (state?.files || []).forEach(entry => { if (entry.url) URL.revokeObjectURL(entry.url); });
        orderState.images[field] = {files: [], remoteImages: []};
    });
}

function syncOrderImageState(field) {
    const good = orderImageState(field);
    const uploaded = (good.files || []).map(item => item.remoteUrl).filter(Boolean);
    const urls = [...(good.remoteImages || []), ...uploaded].join(',');
    if (field === 'pay') orderSetValue('salesOrderPayImageUrl', urls);
    if (field === 'refund') {
        orderSetValue('salesOrderRefundImageUrl', urls);
        orderSetValue('salesOrderQrcode', urls ? '已上传' : '未上传');
    }
}

function renderOrderImageArea(field) {
    const area = ORDER_IMAGE_AREAS[field];
    const box = area && document.getElementById(area.boxId);
    if (!box) return;
    const good = orderImageState(field);
    const hasAny = (good.files || []).length || (good.remoteImages || []).length;
    const thumbs = remoteImageThumbsHtml(good)
        + (good.files || []).map(item => imageThumbHtml(good, item)).join('');
    const showZone = area.multiple || !hasAny;
    const fieldAttr = `data-image-field="${field}"`;
    box.innerHTML = thumbs + (showZone ? `
        <label class="inquiry-upload-plus" data-drop-zone ${fieldAttr} title="点击上传，也可以拖拽文件进来">
            <span>＋</span>
            <input type="file" ${area.multiple ? 'multiple ' : ''}data-image-input ${fieldAttr} hidden>
        </label>` : '');
    syncOrderImageState(field);
}

// 单图字段有新图时替换旧图，多图字段照常追加
function appendOrderImageFiles(field, files) {
    const area = ORDER_IMAGE_AREAS[field];
    if (!area) return;
    const list = Array.from(files || []).filter(Boolean);
    if (!list.length) return;
    const good = orderImageState(field);
    if (!area.multiple) {
        (good.files || []).forEach(entry => { if (entry.url) URL.revokeObjectURL(entry.url); });
        good.files.length = 0;
        good.remoteImages.length = 0;
    }
    const rerender = () => renderOrderImageArea(field);
    appendImageFiles(
        good,
        area.multiple ? list : list.slice(0, 1),
        rerender,
        () => syncOrderImageState(field),
    );
}

function orderImageFieldFromNode(node) {
    const box = node?.closest?.('[data-order-image-field]');
    const field = box?.dataset.orderImageField || orderState.activeImageField;
    return ORDER_IMAGE_AREAS[field] ? field : 'goods';
}

// 与 OA 的 YxfUpload 一致：支持悬停/点击图片框后 Ctrl+V 粘贴，也支持右键菜单「粘贴图片」
let orderPasteMenuEl = null;

function closeOrderPasteMenu() {
    orderPasteMenuEl?.remove();
    orderPasteMenuEl = null;
}

function fillOrderGoods(item) {
    const name = detailValue(item?.product_name);
    const model = detailValue(item?.model);
    const hint = window.activeSalesVariantInvoiceHint;
    document.getElementById('salesOrderGoodsTitle').textContent = name || '当前商品';
    orderSetValue('salesOrderGoodsName', name);
    orderSetValue('salesOrderGoodsSpec', model);
    orderSetValue('salesOrderGoodsTaxRate', '');
    orderSetValue('salesOrderGoodsUnit', detailValue(item?.goods_unit));
    orderSetValue('salesOrderGoodsWarehouse', detailValue(hint?.shipping_origin || item?.shipping_origin));
    orderSetValue('salesOrderGoodsNames', configIdByName('names', item?.names || item?.product_classification));
    orderSetValue('salesOrderGoodsEleBrand', configIdByName('ele_brand', item?.applicable_elevator_brand));
    orderSetValue('salesOrderGoodsSource', '');
    orderSetValue('salesOrderGoodsFactory', configIdByName('factory', item?.product_brand));
    orderSetValue('salesOrderGoodsWeight', detailValue(item?.goods_weight));
    orderSetValue('salesOrderGoodsWeightTotal', detailValue(item?.goods_weight_total));
    const warrantyMonth = detailValue(item?.warranty_month || item?.warranty_months);
    orderSetValue('salesOrderGoodsWarrantyMonth', warrantyMonth || '未设置');
    orderSetValue('salesOrderGoodsQuoteTime', orderToday());
    orderSetValue('salesOrderGoodsInvoice', String(orderInvoiceValue()));
    const invoiceCompany = INVOICE_COMPANIES.find(row => row.label === detailValue(hint?.invoice_company))?.value;
    if (invoiceCompany !== undefined) orderSetValue('salesOrderGoodsInvoiceCompany', String(invoiceCompany));
    const images = Array.isArray(item?.images) && item.images.length
        ? item.images.filter(Boolean)
        : (detailValue(item?.image) ? [item.image] : []);
    resetOrderImages();
    orderState.images.goods.remoteImages = images.slice();
    ['goods', 'pay', 'refund'].forEach(renderOrderImageArea);
    const picked = detailValue(activeSalesSelectedPriceType);
    const amount = picked ? detailValue(currentSalesPriceValue(picked)) : '';
    if (picked === 'no_tax') {
        orderSetValue('salesOrderGoodsPrice', amount);
        orderSetValue('salesOrderGoodsPriceTax', '');
    } else if (picked === 'special' || picked === 'general') {
        orderSetValue('salesOrderGoodsPrice', '');
        orderSetValue('salesOrderGoodsPriceTax', amount);
    } else {
        orderSetValue('salesOrderGoodsPrice', '');
        orderSetValue('salesOrderGoodsPriceTax', '');
    }
    syncOrderSummary();
}

// 按 OA 口径复算只读金额：
// 商品金额=(含税售价||售价+商品税费)×数量；运费=含税运费||(运费+运费税费)（运费与含税运费互斥）
// 应收总额=商品金额+运费；记录业绩默认=应收总额；销售额=商品金额；销售提成=销售额×提点
function syncOrderSummary() {
    const num = id => Number(String(orderValue(id) ?? '').replace(/[^\d.-]/g, '')) || 0;
    const qty = num('salesOrderGoodsNum') || 1;
    const price = num('salesOrderGoodsPrice');
    const priceTax = num('salesOrderGoodsPriceTax');
    const taxFee = +(price * num('salesOrderGoodsTaxRate') / 100).toFixed(2);
    const postFee = num('salesOrderGoodsPostFee');
    const postFeeTaxFee = +(postFee * num('salesOrderGoodsPostFeeTaxRate') / 100).toFixed(2);
    const postFeeHasTax = num('salesOrderGoodsPostFeeHasTax');
    const goodsAmount = +((priceTax || price + taxFee) * qty).toFixed(2);
    const freight = postFeeHasTax || +(postFee + postFeeTaxFee).toFixed(2);
    const total = +(goodsAmount + freight).toFixed(2);
    const sign = num('salesOrderGoodsTotalAmountSign') || total;
    // 先按「分」四舍五入，避免 0.015.toFixed(2) 浮点误差成 0.01（OA 为 0.02）
    const commission = Math.round(goodsAmount * num('salesOrderGoodsReminder')) / 100;
    // OA 联动：商品区「差额退还」=差额总额、「差额税费」=差额税费（只读展示）
    const diffAmount = num('salesOrderDifferenceAmount');
    const diffTaxFee = num('salesOrderDifferenceTaxFee');
    orderSetValue('salesOrderGoodsTaxFee', taxFee ? taxFee.toFixed(2) : '');
    orderSetValue('salesOrderGoodsPostFeeTaxFee', postFeeTaxFee ? postFeeTaxFee.toFixed(2) : '');
    orderSetValue('salesOrderGoodsTotalAmount', total ? total.toFixed(2) : '');
    orderSetValue('salesOrderGoodsBalanceRefund', diffAmount.toFixed(2));
    orderSetValue('salesOrderGoodsDifferenceTax', diffTaxFee.toFixed(2));
    orderSetValue('salesOrderRefundAmount', diffAmount.toFixed(2));
    orderSetValue('salesOrderGoodsSalesRevenue', goodsAmount ? goodsAmount.toFixed(2) : '');
    orderSetValue('salesOrderGoodsCommission', commission ? commission.toFixed(2) : '');
    orderSetValue('salesOrderTotalAmount', total ? total.toFixed(2) : '');
    orderSetValue('salesOrderPerformanceAmount', sign ? sign.toFixed(2) : '');

    const totalEl = document.getElementById('salesOrderSummaryTotal');
    const perfEl = document.getElementById('salesOrderSummaryPerformance');
    if (totalEl) totalEl.textContent = total ? total.toFixed(2) : '—';
    if (perfEl) perfEl.textContent = sign ? sign.toFixed(2) : '—';
}

function openOrderForm() {
    orderEls.overlay.classList.add('show');
    orderEls.overlay.setAttribute('aria-hidden', 'false');
    document.body.style.overflow = 'hidden';
    orderEls.error.textContent = '';
}

async function openOrder() {
    if (orderState.submitting) return;
    const item = activeSalesDetailItem;
    if (!item) {
        showSalesToast('请先选择一个商品', 'error');
        return;
    }
    orderState.item = item;
    orderSetValue('salesOrderGoodsNum', '1');
    orderSetValue('salesOrderGoodsAddress', '');
    orderSetValue('salesOrderAddress', '');
    orderSetValue('salesOrderPayMethod', '');
    orderSetValue('salesOrderPayState', '');
    orderSetValue('salesOrderPayChannel', '');
    orderSetValue('salesOrderPayAmount', '');
    orderSetValue('salesOrderTradeDate', '');
    orderSetValue('salesOrderPayRemark', '');
    orderSetValue('salesOrderRefundAmount', '');
    orderSetValue('salesOrderFactory', '');
    orderSetValue('salesOrderOfficeAddress', detailValue(orderState.client?.office_address));
    orderSetValue('salesOrderOldOrderSn', '');
    orderSetValue('salesOrderDate', orderToday());
    orderSetValue('salesOrderGoodsWarrantyDate', '');
    orderSetValue('salesOrderCreator', document.body.dataset.userName || '');
    orderSetValue('salesOrderGoodsReminder', '1.5');
    orderSetValue('salesOrderRemark', '');
    orderSetValue('salesOrderContent', '');
    orderSetValue('salesOrderPayImageUrl', '');
    orderSetValue('salesOrderRefundImageUrl', '');
    orderSetValue('salesOrderQrcode', '未上传');
    document.querySelectorAll('input[name="orderNewClient"]').forEach(radio => { radio.checked = false; });
    const holiday = document.querySelector('input[name="orderHoliday"][value="0"]');
    if (holiday) holiday.checked = true;
    orderState.batches = [];
    orderState.activeImageField = 'goods';
    closeOrderPasteMenu();
    renderOrderBatches();
    orderEls.clientKeyword.value = '';
    orderEls.clientBody.innerHTML = '';
    orderEls.clientCount.textContent = '共 0 条';
    orderEls.clientPage.textContent = '1/1';
    orderState.clients = [];
    orderState.page = 1;
    orderState.total = 0;
    await ensureOaConfig();
    fillOrderConfigOptions();
    fillOrderGoods(item);
    orderSetValue('salesOrderGoodsNum', '1');
    orderSetValue('salesOrderGoodsAddress', '');
    syncOrderSummary();
    if (hasOrderDraft()) restoreOrderDraft(true);
    else openOrderPicker();
}

function closeOrder(force = false, keepDraft = false) {
    if (orderState.submitting && !force) return;
    if (!keepDraft) clearOrderDraft();
    closeOrderDatePicker();
    orderEls.overlay.classList.remove('show');
    orderEls.overlay.setAttribute('aria-hidden', 'true');
    resetOrderImages();
    orderState.activeImageField = 'goods';
    closeOrderPasteMenu();
    orderReleaseBodyScroll();
}

function ensureOrderAddressDialog() {
    if (orderState.addressDialog) return orderState.addressDialog;
    const overlay = document.createElement('div');
    overlay.id = 'salesOrderAddressDialog';
    overlay.className = 'sales-inquiry-overlay picker';
    overlay.setAttribute('aria-hidden', 'true');
    overlay.innerHTML = `
        <section class="sales-inquiry-modal inquiry-client-picker" role="dialog" aria-modal="true">
            <header class="sales-inquiry-header">
                <div><h2>客户收货地址</h2><p>选择一条地址填到订单里</p></div>
                <button type="button" class="sales-inquiry-close" data-order-address-close aria-label="关闭">×</button>
            </header>
            <div class="sales-inquiry-body">
                <div class="inquiry-client-table-wrap">
                    <table class="inquiry-client-table">
                        <thead><tr><th>序号</th><th>收货地址</th><th>操作</th></tr></thead>
                        <tbody data-order-address-body></tbody>
                    </table>
                </div>
                <div class="inquiry-client-pager">
                    <span data-order-address-count>共 0 条</span>
                    <button type="button" data-order-address-page="prev">上一页</button>
                    <span data-order-address-page-now>1/1</span>
                    <button type="button" data-order-address-page="next">下一页</button>
                </div>
            </div>
        </section>`;
    overlay.addEventListener('click', event => {
        if (event.target === overlay || event.target.closest('[data-order-address-close]')) {
            closeOrderAddressDialog();
            return;
        }
        const page = event.target.closest('[data-order-address-page]');
        if (page) {
            loadOrderAddressPage(page.dataset.orderAddressPage === 'next'
                ? orderState.addressPage + 1 : orderState.addressPage - 1);
            return;
        }
        const fill = event.target.closest('[data-order-address-fill]');
        if (fill) {
            setOrderAddress(fill.dataset.orderAddressFill);
            closeOrderAddressDialog();
        }
    });
    document.body.appendChild(overlay);
    orderState.addressDialog = overlay;
    return overlay;
}

function closeOrderAddressDialog() {
    orderState.addressDialog?.classList.remove('show');
    orderState.addressDialog?.setAttribute('aria-hidden', 'true');
}

async function loadOrderAddressPage(page = 1) {
    if (!orderState.client || page < 1) return;
    const overlay = ensureOrderAddressDialog();
    const body = overlay.querySelector('[data-order-address-body]');
    body.innerHTML = '<tr><td colspan="3" class="inquiry-address-empty">加载中…</td></tr>';
    try {
        const data = await oaRequest(`${OA_ORDER_ADDRESS}?id=${orderState.client.id}&page=${page}&limit=${ORDER_ADDRESS_PAGE_SIZE}`);
        const list = data?.list || [];
        const count = Number(data?.count || 0);
        const pages = Math.max(1, Math.ceil(count / ORDER_ADDRESS_PAGE_SIZE));
        orderState.addressPage = Math.min(page, pages);
        orderState.addressPages = pages;
        overlay.querySelector('[data-order-address-count]').textContent = `共 ${count} 条`;
        overlay.querySelector('[data-order-address-page-now]').textContent = `${orderState.addressPage}/${pages}`;
        overlay.querySelector('[data-order-address-page="prev"]').disabled = orderState.addressPage <= 1;
        overlay.querySelector('[data-order-address-page="next"]').disabled = orderState.addressPage >= pages;
        body.innerHTML = list.length
            ? list.map((item, index) => `
                <tr>
                    <td>${(orderState.addressPage - 1) * ORDER_ADDRESS_PAGE_SIZE + index + 1}</td>
                    <td>${escapeSalesHtml(item.send_address || '')}</td>
                    <td><button type="button" data-order-address-fill="${escapeSalesHtml(item.send_address || '')}">一键填写</button></td>
                </tr>`).join('')
            : '<tr><td colspan="3" class="inquiry-address-empty">该客户还没有收货地址</td></tr>';
    } catch (error) {
        body.innerHTML = `<tr><td colspan="3" class="inquiry-address-empty">${escapeSalesHtml(error.message)}</td></tr>`;
    }
}

function openOrderAddressDialog() {
    if (!orderState.client) {
        showSalesToast('请先选择客户', 'error');
        return;
    }
    const overlay = ensureOrderAddressDialog();
    overlay.classList.add('show');
    overlay.setAttribute('aria-hidden', 'false');
    loadOrderAddressPage(1);
}

function buildOrderGood() {
    const item = orderState.item;
    const hint = window.activeSalesVariantInvoiceHint;
    return {
        goods_name: orderValue('salesOrderGoodsName'),
        goods_spec: orderValue('salesOrderGoodsSpec'),
        ele_type: detailValue(item?.ele_type),
        goods_type: Number(orderValue('salesOrderGoodsType')) || 1,
        source: orderValue('salesOrderGoodsSource') || '',
        inquiry_time: orderToday(),
        factory: orderValue('salesOrderGoodsFactory') || configIdByName('factory', item?.product_brand),
        ele_brand: orderValue('salesOrderGoodsEleBrand') || configIdByName('ele_brand', item?.applicable_elevator_brand),
        names: orderValue('salesOrderGoodsNames') || configIdByName('names', item?.names || item?.product_classification),
        ele_scene: orderValue('salesOrderGoodsEleScene'),
        goods_num: Number(orderValue('salesOrderGoodsNum')) || 1,
        goods_unit: orderValue('salesOrderGoodsUnit'),
        goods_price: orderValue('salesOrderGoodsPrice'),
        goods_price_tax: orderValue('salesOrderGoodsPriceTax'),
        tax_rate: orderValue('salesOrderGoodsTaxRate'),
        invoice: Number(orderValue('salesOrderGoodsInvoice')),
        invoice_company: orderValue('salesOrderGoodsInvoiceCompany')
            ? Number(orderValue('salesOrderGoodsInvoiceCompany')) : '',
        post_fee: orderValue('salesOrderGoodsPostFee'),
        post_fee_tax_rate: orderValue('salesOrderGoodsPostFeeTaxRate'),
        post_fee_has_tax: orderValue('salesOrderGoodsPostFeeHasTax'),
        total_amount_sign: orderValue('salesOrderGoodsTotalAmountSign'),
        is_free: Number(orderValue('salesOrderGoodsIsFree')) || 0,
        is_goods_price_fee: Number(orderValue('salesOrderGoodsIsGoodsPriceFee')) || 0,
        goods_weight: orderValue('salesOrderGoodsWeight'),
        goods_weight_total: orderValue('salesOrderGoodsWeightTotal'),
        warehouse: orderValue('salesOrderGoodsWarehouse') || detailValue(hint?.shipping_origin),
        goods_describe: orderValue('salesOrderGoodsDescribe'),
        address: orderValue('salesOrderGoodsAddress'),
        total_amount_sign_remark: orderValue('salesOrderGoodsTotalAmountSignRemark'),
        post_fee_describe: orderValue('salesOrderGoodsPostFeeDescribe'),
        send_address: '',
        images: (() => {
            const good = orderImageState('goods');
            const uploaded = (good.files || []).map(item => item.remoteUrl).filter(Boolean);
            return [...(good.remoteImages || []), ...uploaded].join(',');
        })(),
        quote_time: orderValue('salesOrderGoodsQuoteTime'),
        reminder: orderValue('salesOrderGoodsReminder'),
        warranty_month: (() => {
            const month = orderValue('salesOrderGoodsWarrantyMonth');
            return month && month !== '未设置' ? month : '';
        })(),
        warranty_date: orderValue('salesOrderGoodsWarrantyDate'),
    };
}

// 一键下单的商品字段比一键询价多，单独走 createOrEdit，避免改动询价提交
async function createOrderGoods(good, orderId) {
    return oaRequest(OA_ORDER_GOODS, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
            goods_name: good.goods_name,
            goods_spec: good.goods_spec,
            ele_type: good.ele_type,
            goods_type: good.goods_type,
            source: good.source,
            inquiry_time: good.inquiry_time,
            factory: good.factory ? Number(good.factory) : '',
            ele_brand: good.ele_brand ? Number(good.ele_brand) : '',
            names: good.names ? Number(good.names) : '',
            ele_scene: good.ele_scene,
            goods_num: good.goods_num,
            goods_unit: good.goods_unit,
            goods_price: good.goods_price,
            goods_price_tax: good.goods_price_tax,
            tax_rate: good.tax_rate,
            invoice: String(good.invoice),
            invoice_company: good.invoice_company,
            post_fee: good.post_fee,
            post_fee_tax_rate: good.post_fee_tax_rate,
            post_fee_has_tax: good.post_fee_has_tax,
            total_amount_sign: good.total_amount_sign,
            is_free: good.is_free,
            is_goods_price_fee: good.is_goods_price_fee,
            goods_weight: good.goods_weight,
            goods_weight_total: good.goods_weight_total,
            warehouse: good.warehouse,
            goods_describe: good.goods_describe,
            address: good.address,
            total_amount_sign_remark: good.total_amount_sign_remark,
            post_fee_describe: good.post_fee_describe,
            images: good.images,
            package_id: '',
            send_address: good.send_address,
            query_order_id: orderId || 0,
            quote_time: good.quote_time,
            reminder: good.reminder,
            warranty_month: good.warranty_month,
            warranty_date: good.warranty_date,
        }),
    });
}

function applyOrderForm(dateTemp) {
    dateTemp.all = [];
    dateTemp.yt_type = 1;
    dateTemp.project_element = orderValue('salesOrderProjectElement');
    dateTemp.source_from = orderValue('salesOrderSourceFrom');
    dateTemp.clint_info_name = orderValue('salesOrderClientName');
    dateTemp.clint_info_mobile = orderValue('salesOrderClientPhone');
    dateTemp.job = orderValue('salesOrderJob');
    dateTemp.pay_amount_method = Number(orderValue('salesOrderPayMethod'));
    if (orderValue('salesOrderPayState')) dateTemp.pay_state = Number(orderValue('salesOrderPayState'));
    if (orderValue('salesOrderPayChannel')) dateTemp.p_method = Number(orderValue('salesOrderPayChannel'));
    if (orderValue('salesOrderPayAmount')) dateTemp.p_amount = orderValue('salesOrderPayAmount');
    if (orderValue('salesOrderTradeDate')) dateTemp.trade_date = orderValue('salesOrderTradeDate');
    if (orderValue('salesOrderPayRemark')) dateTemp.pay_amount_remark = orderValue('salesOrderPayRemark');
    if (orderValue('salesOrderPayImageUrl')) dateTemp.p_amount_img = orderValue('salesOrderPayImageUrl');
    // OA 口径：差额总额=refund_amount，差额税费=refund_amount_tax_fee，返款金额=difference_amount
    if (orderValue('salesOrderDifferenceAmount')) dateTemp.refund_amount = orderValue('salesOrderDifferenceAmount');
    if (orderValue('salesOrderDifferenceTaxFee')) dateTemp.refund_amount_tax_fee = orderValue('salesOrderDifferenceTaxFee');
    if (orderValue('salesOrderRefundAmount')) dateTemp.difference_amount = orderValue('salesOrderRefundAmount');
    if (orderValue('salesOrderRefundStatus')) dateTemp.refund_log_status = Number(orderValue('salesOrderRefundStatus'));
    if (orderValue('salesOrderRefundImageUrl')) dateTemp.refund_log_finance_pay_image = orderValue('salesOrderRefundImageUrl');
    dateTemp.order_factory = orderValue('salesOrderFactory');
    if (orderValue('salesOrderOfficeAddress')) dateTemp.office_address = orderValue('salesOrderOfficeAddress');
    if (orderValue('salesOrderOldOrderSn')) dateTemp.old_order_sn = orderValue('salesOrderOldOrderSn');
    const newClient = document.querySelector('input[name="orderNewClient"]:checked');
    if (newClient) dateTemp.new_client = newClient.value;
    dateTemp.order_tags = document.querySelector('input[name="orderHoliday"]:checked')?.value || '0';
    dateTemp.order_data = orderValue('salesOrderDate');
    dateTemp.remark = orderValue('salesOrderRemark');

    const address = orderValue('salesOrderAddress');
    const goodForm = buildOrderGood();
    // 表单留空时保留 OA 已有值，避免把默认 0.00/0000-00-00 等改成空
    const goodUpdates = Object.fromEntries(
        Object.entries(goodForm).filter(([, value]) => value !== '' && value !== null && value !== undefined)
    );
    (dateTemp.order_goods || []).forEach(good => {
        if (Array.isArray(good.delivery_batch) && good.delivery_batch.length) {
            good.delivery_batch.forEach((batch, i) => {
                const row = orderState.batches[i];
                if (!row) return;
                if (row.send_address) batch.send_address = row.send_address;
                else if (address) batch.send_address = address;
                if (row.send_goods_num) batch.send_goods_num = row.send_goods_num;
            });
        }
        // OA 在成单时还会比较商品明细，表单里改过的字段一并带过去
        Object.assign(good, goodUpdates);
    });
}

function validateOrderForm() {
    if (!orderState.client) return '请先选择客户';
    const required = [
        ['salesOrderClientName', '请填写客户姓名'],
        ['salesOrderClientPhone', '请填写客户手机号'],
        ['salesOrderJob', '请填写客户职位'],
        ['salesOrderProjectElement', '请填写项目元素'],
        ['salesOrderSourceFrom', '请选择来源'],
        ['salesOrderAddress', '请填写收货地址'],
        ['salesOrderContent', '请填写询价单沟通'],
        ['salesOrderPayMethod', '请选择付款方式'],
        ['salesOrderFactory', '请填写下单厂家'],
        ['salesOrderDate', '请选择下单日期'],
    ];
    for (const [id, message] of required) {
        if (!orderValue(id)) return message;
    }
    if (!orderValue('salesOrderGoodsName')) return '请填写商品名称';
    if (!orderValue('salesOrderGoodsSpec')) return '请填写规格型号';
    if (!(Number(orderValue('salesOrderGoodsNum')) > 0)) return '商品数量必须大于 0';
    if (!orderValue('salesOrderGoodsPrice') && !orderValue('salesOrderGoodsPriceTax')) {
        return '售价和含税售价至少填写一个';
    }
    if (!orderValue('salesOrderGoodsInvoice')) return '请选择发票类型';
    if (!orderValue('salesOrderGoodsInvoiceCompany')) return '请选择开票单位';
    if (!orderValue('salesOrderGoodsDescribe')) return '请填写询价描述';
    return '';
}

// 暂存仅在浏览器本地保存表单快照，不调用任何 OA 接口；图片只保存已上传的 URL
function collectOrderDraft() {
    const fields = {};
    orderEls.overlay?.querySelectorAll('input[id^="salesOrder"], select[id^="salesOrder"], textarea[id^="salesOrder"], .order-plain-value[id^="salesOrder"]').forEach(el => {
        if (el.type === 'file') return;
        if ('value' in el) fields[el.id] = el.value;
        else fields[el.id] = el.textContent;
    });
    const images = {};
    ['goods', 'pay', 'refund'].forEach(field => {
        const good = orderImageState(field);
        const urls = [...(good.remoteImages || [])];
        (good.files || []).forEach(item => { if (item.remoteUrl) urls.push(item.remoteUrl); });
        images[field] = urls;
    });
    return {
        savedAt: Date.now(),
        client: orderState.client,
        fields,
        images,
        batches: orderState.batches,
        newClient: document.querySelector('input[name="orderNewClient"]:checked')?.value || '',
        holiday: document.querySelector('input[name="orderHoliday"]:checked')?.value || '0',
    };
}

function hasOrderDraft() {
    try { return !!localStorage.getItem(ORDER_DRAFT_KEY); } catch (_) { return false; }
}

function clearOrderDraft() {
    try { localStorage.removeItem(ORDER_DRAFT_KEY); } catch (_) {}
}

function saveOrderDraft() {
    try {
        localStorage.setItem(ORDER_DRAFT_KEY, JSON.stringify(collectOrderDraft()));
        return true;
    } catch (_) {
        showSalesToast('保存失败，浏览器本地存储不可用', 'error');
        return false;
    }
}

function restoreOrderDraft(silent = false) {
    let draft;
    try { draft = JSON.parse(localStorage.getItem(ORDER_DRAFT_KEY) || 'null'); } catch (_) { draft = null; }
    if (!draft || typeof draft !== 'object') {
        if (!silent) showSalesToast('没有可恢复的保存内容', 'warning');
        return false;
    }
    orderState.client = draft.client || null;
    if (orderState.client) {
        orderEls.clientSelected.hidden = false;
        orderEls.clientSelected.innerHTML = `
            <strong>${escapeSalesHtml(orderState.client.name || '未命名客户')}</strong>
            <span>${escapeSalesHtml(orderState.client.phone || '')}</span>
            <em>${escapeSalesHtml(orderState.client.company_name || '')}</em>
            <button type="button" class="inquiry-client-change" id="salesOrderClientChange">更换客户</button>`;
        document.getElementById('salesOrderClientChange')?.addEventListener('click', openOrderPicker);
    } else {
        orderEls.clientSelected.hidden = true;
        orderEls.clientSelected.innerHTML = '';
    }
    orderState.batches = Array.isArray(draft.batches) ? draft.batches : [];
    renderOrderBatches();
    Object.entries(draft.fields || {}).forEach(([id, value]) => orderSetValue(id, value));
    ['goods', 'pay', 'refund'].forEach(field => {
        orderState.images[field] = {
            files: [],
            remoteImages: Array.isArray(draft.images?.[field]) ? draft.images[field].slice() : [],
        };
        renderOrderImageArea(field);
    });
    document.querySelectorAll('input[name="orderNewClient"]').forEach(radio => {
        radio.checked = draft.newClient ? radio.value === draft.newClient : false;
    });
    const holiday = document.querySelector(`input[name="orderHoliday"][value="${draft.holiday || '0'}"]`);
    if (holiday) holiday.checked = true;
    syncOrderSummary();
    closeOrderPicker();
    openOrderForm();
    if (!silent) showSalesToast('已恢复保存的内容', 'success');
    return true;
}

async function submitOrder() {
    if (orderState.submitting) return;
    orderEls.error.textContent = '';
    const invalid = validateOrderForm();
    if (invalid) {
        showSalesToast(invalid, 'error');
        return;
    }
    if (['goods', 'pay', 'refund'].some(field =>
        (orderImageState(field).files || []).some(item => item.stage !== 'done'))) {
        showSalesToast('图片还在压缩或上传，请等完成后再提交', 'warning');
        return;
    }

    orderState.submitting = true;
    orderEls.submit.disabled = true;
    orderEls.submit.querySelector('span').textContent = '提交中…';
    try {
        // OA 只能用沟通记录建询价单，拿到单号后才能挂商品、再成单
        const chat = await oaRequest(OA_ORDER_CHAT, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({
                id: 0,
                client_id: orderState.client.id,
                create_query_order: 1,
                query_order_id: 0,
                content: orderValue('salesOrderContent'),
                type: '主',
            }),
        });
        const queryOrderId = Number(chat?.query_order_id || 0);
        if (!queryOrderId) throw new Error('生成询价单失败');

        const created = await createOrderGoods(buildOrderGood(), queryOrderId);
        if (!Number(created?.id || 0)) throw new Error('创建订单商品失败');

        const info = await oaRequest(`${OA_ORDER_INFO}?query_order_id=${queryOrderId}`);
        const dateTemp = JSON.parse(JSON.stringify(info || {}));
        if (!dateTemp.id) throw new Error('读取订单详情失败');
        loadOrderBatchesFromOa(info);
        applyOrderForm(dateTemp);

        const preview = await oaRequest(OA_ORDER_CHANGE_INFO, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify(dateTemp),
        });
        if (preview?.incomplete === 1) {
            throw new Error(preview.incomplete_msg || '客户信息不完整，请先在 OA 补全后再下单');
        }
        const changes = Array.isArray(preview) ? preview : (preview?.list || []);
        if (!changes.length) throw new Error('没有需要提交的订单信息，请检查填写内容');

        await oaRequest(OA_ORDER_CHANGE_SAVE, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({
                query_order_id: queryOrderId,
                change_content: changes,
                date_temp: dateTemp,
                change_reason: '',
            }),
        });
        showSalesToast('订单已生成', 'success');
        closeOrder(true);
    } catch (error) {
        showSalesToast(error.message, 'error');
    } finally {
        orderState.submitting = false;
        orderEls.submit.disabled = false;
        orderEls.submit.querySelector('span').textContent = '创建订单';
    }
}

orderEls.entry?.addEventListener('click', openOrder);
orderEls.close?.addEventListener('click', closeOrder);
orderEls.closeFooter?.addEventListener('click', closeOrder);
orderEls.cancel?.addEventListener('click', closeOrder);
orderEls.pickerClose?.addEventListener('click', closeOrderPicker);
orderEls.clientSearch?.addEventListener('click', () => searchOrderClients(1));
orderEls.clientKeyword?.addEventListener('keydown', event => {
    if (event.key === 'Enter') searchOrderClients(1);
});
orderEls.clientPrev?.addEventListener('click', () => searchOrderClients(orderState.page - 1));
orderEls.clientNext?.addEventListener('click', () => searchOrderClients(orderState.page + 1));
orderEls.clientBody?.addEventListener('click', event => {
    const row = event.target.closest('[data-order-client-id]');
    if (row) selectOrderClient(orderState.clients.find(client => String(client.id) === row.dataset.orderClientId));
});
document.getElementById('salesOrderAddressPick')?.addEventListener('click', openOrderAddressDialog);
document.getElementById('salesOrderAddressFill')?.addEventListener('click', syncOrderAddress);
orderEls.submit?.addEventListener('click', submitOrder);
document.getElementById('salesOrderSaveDraft')?.addEventListener('click', () => {
    if (saveOrderDraft()) closeOrder(false, true);
});
document.getElementById('salesOrderBatchAdd')?.addEventListener('click', () => {
    orderState.batches.push({send_address: orderValue('salesOrderAddress'), send_goods_num: '1.00'});
    renderOrderBatches();
});
orderEls.overlay?.addEventListener('click', event => {
    const clearBtn = event.target.closest('[data-order-select-clear]');
    if (clearBtn) {
        event.preventDefault();
        event.stopPropagation();
        const select = clearBtn.parentElement.querySelector('select');
        if (select) {
            select.value = '';
            select.dispatchEvent(new Event('change', {bubbles: true}));
        }
        return;
    }
    const imageBox = event.target.closest('[data-order-image-field]');
    if (imageBox) orderState.activeImageField = imageBox.dataset.orderImageField;
    const removeRemoteImage = event.target.closest('[data-remove-remote-image]');
    if (removeRemoteImage) {
        const field = orderImageFieldFromNode(removeRemoteImage);
        const good = orderImageState(field);
        if (!good.remoteImages.length) return;
        good.remoteImages.splice(Number(removeRemoteImage.dataset.removeRemoteImage), 1);
        renderOrderImageArea(field);
        return;
    }
    const previewRemoteImage = event.target.closest('[data-preview-remote-image]');
    if (previewRemoteImage) {
        const field = orderImageFieldFromNode(previewRemoteImage);
        const good = orderImageState(field);
        if (!good.remoteImages.length) return;
        openViewer(good.remoteImages, Number(previewRemoteImage.dataset.previewRemoteImage));
        return;
    }
    const removeImage = event.target.closest('[data-remove-image]');
    if (removeImage) {
        const field = orderImageFieldFromNode(removeImage);
        const good = orderImageState(field);
        const index = Number(removeImage.dataset.removeImage);
        const item = good.files[index];
        if (!item) return;
        URL.revokeObjectURL(item.url);
        good.files.splice(index, 1);
        renderOrderImageArea(field);
        return;
    }
    const preview = event.target.closest('[data-preview-image]');
    if (preview) {
        const field = orderImageFieldFromNode(preview);
        const good = orderImageState(field);
        if (!good.files.length) return;
        const clicked = good.files[Number(preview.dataset.previewImage)];
        const images = good.files.filter(item => (item.file?.type || '').startsWith('image/'));
        if (!clicked || !images.includes(clicked)) return;
        openViewer(images.map(item => item.url), images.indexOf(clicked));
        return;
    }
    const retry = event.target.closest('[data-retry-key]');
    if (retry) {
        const field = orderImageFieldFromNode(retry);
        const good = orderImageState(field);
        const item = good.files.find(entry => String(entry.key) === retry.dataset.retryKey);
        if (!item) return;
        processGoodImage(good, item, () => renderOrderImageArea(field), () => syncOrderImageState(field));
        return;
    }
    const remove = event.target.closest('[data-order-batch-remove]');
    if (!remove) return;
    orderState.batches.splice(Number(remove.dataset.orderBatchRemove), 1);
    renderOrderBatches();
});
orderEls.overlay?.addEventListener('mousedown', event => {
    // 点清空按钮时别让 label 把点击转给下拉
    if (event.target.closest('[data-order-select-clear]')) event.preventDefault();
});
orderEls.overlay?.addEventListener('change', event => {
    const input = event.target.closest('[data-image-input]');
    if (!input) return;
    const field = ORDER_IMAGE_AREAS[input.dataset.imageField] ? input.dataset.imageField : 'goods';
    orderState.activeImageField = field;
    appendOrderImageFiles(field, Array.from(input.files || []));
    input.value = '';
});
orderEls.overlay?.addEventListener('mouseover', event => {
    const imageBox = event.target.closest('[data-order-image-field]');
    if (imageBox) orderState.activeImageField = imageBox.dataset.orderImageField;
});
orderEls.overlay?.addEventListener('contextmenu', event => {
    const dropZone = event.target.closest('[data-drop-zone]');
    if (!dropZone) return;
    event.preventDefault();
    const field = ORDER_IMAGE_AREAS[dropZone.dataset.imageField] ? dropZone.dataset.imageField : 'goods';
    orderState.activeImageField = field;
    closeOrderPasteMenu();
    orderPasteMenuEl = document.createElement('div');
    orderPasteMenuEl.className = 'inquiry-paste-menu';
    orderPasteMenuEl.textContent = '粘贴图片';
    orderPasteMenuEl.style.left = `${event.clientX}px`;
    orderPasteMenuEl.style.top = `${event.clientY}px`;
    orderPasteMenuEl.addEventListener('click', async () => {
        closeOrderPasteMenu();
        // navigator.clipboard 只在 HTTPS 或 localhost 下存在，Firefox 也不支持读图片
        if (!navigator.clipboard?.read) {
            showSalesToast('当前环境读不了剪贴板，请点一下上传位后按 Ctrl + V', 'error');
            return;
        }
        try {
            const files = [];
            for (const item of await navigator.clipboard.read()) {
                for (const type of item.types.filter(type => type.startsWith('image/'))) {
                    const blob = await item.getType(type);
                    files.push(new File([blob], `paste_${Date.now()}.${type.split('/')[1]}`, {type}));
                }
            }
            if (!files.length) {
                showSalesToast('剪贴板里没有图片', 'error');
                return;
            }
            appendOrderImageFiles(field, files);
        } catch {
            // 多数是没点「允许」或权限被拒
            showSalesToast('未获得剪贴板权限，请点一下上传位后按 Ctrl + V', 'error');
        }
    });
    document.body.appendChild(orderPasteMenuEl);
    document.addEventListener('click', closeOrderPasteMenu, {once: true});
});
document.addEventListener('paste', event => {
    if (!orderEls.overlay?.classList.contains('show')) return;
    const files = imagesFromTransfer(event.clipboardData);
    if (!files.length) return;
    event.preventDefault();
    const field = ORDER_IMAGE_AREAS[orderState.activeImageField] ? orderState.activeImageField : 'goods';
    appendOrderImageFiles(field, files);
});
orderEls.overlay?.addEventListener('dragover', event => {
    const zone = event.target.closest('[data-drop-zone]');
    if (!zone) return;
    event.preventDefault();
    zone.classList.add('is-drag');
});
orderEls.overlay?.addEventListener('dragleave', event => {
    const zone = event.target.closest('[data-drop-zone]');
    // 移到子元素时不算离开
    if (zone && !zone.contains(event.relatedTarget)) zone.classList.remove('is-drag');
});
orderEls.overlay?.addEventListener('drop', event => {
    const zone = event.target.closest('[data-drop-zone]');
    if (!zone) return;
    event.preventDefault();
    zone.classList.remove('is-drag');
    const field = ORDER_IMAGE_AREAS[zone.dataset.imageField] ? zone.dataset.imageField : 'goods';
    orderState.activeImageField = field;
    appendOrderImageFiles(field, imagesFromTransfer(event.dataTransfer));
});
// 图片拖到弹窗空白处时别让浏览器直接打开图片
['dragover', 'drop'].forEach(type => {
    orderEls.overlay?.addEventListener(type, event => {
        if (!event.target.closest('[data-drop-zone]')) event.preventDefault();
    });
});
orderEls.overlay?.addEventListener('input', event => {
    const field = event.target.closest('[data-order-batch-field]');
    if (!field) return;
    const row = event.target.closest('[data-order-batch-index]');
    const batch = orderState.batches[Number(row?.dataset.orderBatchIndex)];
    if (batch) batch[field.dataset.orderBatchField] = field.value;
});
document.getElementById('salesOrderAddress')?.addEventListener('input', event => {
    if (!orderState.batches.length) return;
    orderState.batches[0].send_address = event.target.value;
    const input = document.querySelector('[data-order-batch-field="send_address"]');
    if (input) input.value = event.target.value;
});
// OA 互斥：运费/含税运费、售价/含税售价不能同时填写，填一个清另一个
const ORDER_EXCLUSIVE_PAIRS = [
    ['salesOrderGoodsPostFee', 'salesOrderGoodsPostFeeHasTax', '运费与含税运费不能同时填写'],
    ['salesOrderGoodsPrice', 'salesOrderGoodsPriceTax', '售价与含税售价不能同时填写'],
];
// 用户改了表单就清掉上一次的校验提示，避免旧错误一直挂着
['input', 'change'].forEach(type => orderEls.overlay?.addEventListener(type, event => {
    orderEls.error.textContent = '';
    const edited = event.target?.id;
    for (const [a, b, message] of ORDER_EXCLUSIVE_PAIRS) {
        if (edited === a && orderValue(a) && orderValue(b)) {
            orderSetValue(b, '');
            showSalesToast(message, 'warning');
        } else if (edited === b && orderValue(b) && orderValue(a)) {
            orderSetValue(a, '');
            showSalesToast(message, 'warning');
        }
    }
    // OA 联动（按实测口径）：收款金额/记录业绩 = 应收总额 + 差额总额 + 差额税费；
    // 返款金额 = 差额总额（不含差额税费）；「已收金额/待收金额」保持为空。
    // 只在差额字段变化时带出，用户手改收款金额/返款金额/记录业绩不会被顶掉。
    if (edited === 'salesOrderDifferenceAmount' || edited === 'salesOrderDifferenceTaxFee') {
        syncOrderSummary();
        const num = id => Number(String(orderValue(id) ?? '').replace(/[^\d.-]/g, '')) || 0;
        const diffAmount = num('salesOrderDifferenceAmount');
        const diffTaxFee = num('salesOrderDifferenceTaxFee');
        const received = +(num('salesOrderTotalAmount') + diffAmount + diffTaxFee).toFixed(2);
        orderSetValue('salesOrderPayAmount', received.toFixed(2));
        orderSetValue('salesOrderGoodsTotalAmountSign', received.toFixed(2));
    }
    syncOrderSummary();
    if (event.type === 'change') syncOrderNativeSelects();
}));
// 质保到期：自定义日历弹窗（参考 OA，不依赖浏览器原生 date 控件）
let orderDatePickerEl = null;
let orderDatePickerAnchor = null;
let orderDatePickerView = {year: 0, month: 0};

function orderDatePad(value) {
    return String(value).padStart(2, '0');
}

function orderDateToday() {
    const now = new Date();
    return {year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate()};
}

function closeOrderDatePicker() {
    orderDatePickerEl?.remove();
    orderDatePickerEl = null;
    orderDatePickerAnchor = null;
}

function renderOrderDatePicker() {
    if (!orderDatePickerEl) return;
    const {year, month} = orderDatePickerView;
    const today = orderDateToday();
    const selected = orderValue('salesOrderGoodsWarrantyDate');
    const firstWeekday = new Date(year, month - 1, 1).getDay();
    const daysInMonth = new Date(year, month, 0).getDate();
    const cells = [];
    for (let i = 0; i < firstWeekday; i++) cells.push('');
    for (let day = 1; day <= daysInMonth; day++) {
        const value = `${year}-${orderDatePad(month)}-${orderDatePad(day)}`;
        const isToday = year === today.year && month === today.month && day === today.day;
        const isSelected = value === selected;
        cells.push(`<button type="button" class="order-date-cell${isToday ? ' is-today' : ''}${isSelected ? ' is-selected' : ''}" data-order-date="${value}">${day}</button>`);
    }
    orderDatePickerEl.innerHTML = `
        <div class="order-date-head">
            <button type="button" data-order-nav="prev-year" title="上一年">«</button>
            <button type="button" data-order-nav="prev-month" title="上个月">‹</button>
            <span>${year} 年 ${orderDatePad(month)} 月</span>
            <button type="button" data-order-nav="next-month" title="下个月">›</button>
            <button type="button" data-order-nav="next-year" title="下一年">»</button>
        </div>
        <div class="order-date-week"><span>日</span><span>一</span><span>二</span><span>三</span><span>四</span><span>五</span><span>六</span></div>
        <div class="order-date-grid">${cells.join('')}</div>
    `;
    const rect = orderDatePickerAnchor.getBoundingClientRect();
    const width = orderDatePickerEl.offsetWidth || 252;
    const height = orderDatePickerEl.offsetHeight || 250;
    let left = rect.left;
    let top = rect.bottom + 4;
    if (left + width > window.innerWidth - 8) left = window.innerWidth - width - 8;
    if (top + height > window.innerHeight - 8) top = Math.max(8, rect.top - height - 4);
    orderDatePickerEl.style.left = `${Math.max(8, left)}px`;
    orderDatePickerEl.style.top = `${top}px`;
}

function openOrderDatePicker(anchor) {
    if (orderDatePickerAnchor === anchor && orderDatePickerEl) {
        closeOrderDatePicker();
        return;
    }
    closeOrderDatePicker();
    orderDatePickerAnchor = anchor;
    const value = orderValue('salesOrderGoodsWarrantyDate');
    const today = orderDateToday();
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    orderDatePickerView = match
        ? {year: Number(match[1]), month: Number(match[2])}
        : {year: today.year, month: today.month};
    orderDatePickerEl = document.createElement('div');
    orderDatePickerEl.className = 'order-date-picker';
    document.body.appendChild(orderDatePickerEl);
    renderOrderDatePicker();
}

document.getElementById('salesOrderGoodsWarrantyDate')?.addEventListener('click', event => {
    event.stopPropagation();
    openOrderDatePicker(event.currentTarget);
});
document.addEventListener('click', event => {
    if (!orderDatePickerEl) return;
    const nav = event.target.closest('[data-order-nav]');
    if (nav) {
        event.stopPropagation();
        const {year, month} = orderDatePickerView;
        const action = nav.dataset.orderNav;
        if (action === 'prev-year') orderDatePickerView.year = year - 1;
        if (action === 'next-year') orderDatePickerView.year = year + 1;
        if (action === 'prev-month') {
            orderDatePickerView.year = month === 1 ? year - 1 : year;
            orderDatePickerView.month = month === 1 ? 12 : month - 1;
        }
        if (action === 'next-month') {
            orderDatePickerView.year = month === 12 ? year + 1 : year;
            orderDatePickerView.month = month === 12 ? 1 : month + 1;
        }
        renderOrderDatePicker();
        return;
    }
    const cell = event.target.closest('[data-order-date]');
    if (cell) {
        event.stopPropagation();
        orderSetValue('salesOrderGoodsWarrantyDate', cell.dataset.orderDate);
        orderEls.overlay?.dispatchEvent(new Event('input', {bubbles: true}));
        closeOrderDatePicker();
        return;
    }
    if (!event.target.closest('.order-date-picker')) closeOrderDatePicker();
});
// ESC 一次只关最上面那层：更高层的图片放大/询价弹窗先由各自监听关闭，这里不抢着关表单
// 本层顺序：日期弹窗 > 地址弹窗 > 客户列表 > 一键下单表单
const ORDER_HIGHER_OVERLAY_SELECTOR = [
    '.inquiry-viewer.show',
    '.sales-image-overlay.show',
    '.sales-feedback-overlay.show',
    '#salesInquiryClientOverlay.show',
    '#salesInquiryOverlay.show',
    '.sales-inquiry-overlay.address.show',
].join(',');
// 捕获阶段先判断：图片放大等上层弹窗此时还没被各自的冒泡监听关闭；
// 只有确实由本层处理时才拦截冒泡，避免 sales.js 顺带关掉下层的商品详情。
document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    if (document.querySelector(ORDER_HIGHER_OVERLAY_SELECTOR)) return;
    if (orderDatePickerEl) { closeOrderDatePicker(); event.stopPropagation(); return; }
    if (orderState.addressDialog?.classList.contains('show')) { closeOrderAddressDialog(); event.stopPropagation(); return; }
    if (orderEls.picker?.classList.contains('show')) { closeOrderPicker(); event.stopPropagation(); return; }
    if (orderEls.overlay?.classList.contains('show')) { closeOrder(); event.stopPropagation(); return; }
}, true);

enhanceOrderSelects();
if (typeof bindSearchableSelects === 'function') bindSearchableSelects(orderEls.overlay);
