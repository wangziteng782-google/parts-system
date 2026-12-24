/* ============================================================
 * 统一分页组件（UIPagination）
 * 所有页面的分页统一走本组件，勿各自重写分页 DOM 和事件。
 * 样式按参考图：« ‹ [当前页] / 总页数 › » [每页条数 ▾] 共 N 条记录
 * 配套样式：/static/css/ui-pagination.css
 *
 * 用法：
 *   UIPagination.render(container, {
 *     page: 1,                  // 当前页（从 1 开始）
 *     pageSize: 20,             // 每页条数
 *     total: 19327,             // 总条数
 *     pageSizes: [20, 50, 100], // 可选：每页条数下拉选项，不传则不显示下拉
 *     showTotal: true,          // 可选：是否显示“共 N 条记录”，默认 true
 *     hideOnSinglePage: true,   // 可选：只有一页时隐藏，默认 true
 *     onChange({ page, pageSize, type }) {}, // type: 'page' | 'pageSize'
 *   });
 * ============================================================ */
(function (global) {
  'use strict';

  function toPositiveInt(value, fallback) {
    const num = Math.floor(Number(value));
    return Number.isFinite(num) && num > 0 ? num : fallback;
  }

  function render(container, options) {
    if (typeof container === 'string') container = document.querySelector(container);
    if (!container) return;

    const opts = options || {};
    const total = Math.max(0, Math.floor(Number(opts.total) || 0));
    const pageSize = toPositiveInt(opts.pageSize, 20);
    const pages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(pages, toPositiveInt(opts.page, 1));
    const hideOnSinglePage = opts.hideOnSinglePage !== false;

    container.innerHTML = '';
    if (hideOnSinglePage && pages <= 1) return;

    const pageSizes = (Array.isArray(opts.pageSizes) ? opts.pageSizes : [])
      .map(size => toPositiveInt(size, 0))
      .filter(Boolean);
    if (pageSizes.length && !pageSizes.includes(pageSize)) pageSizes.push(pageSize);
    pageSizes.sort((a, b) => a - b);

    const root = document.createElement('div');
    root.className = 'ui-pagination';
    root.setAttribute('role', 'navigation');
    root.setAttribute('aria-label', '分页');

    function makeButton(className, label, title, disabled, onClick) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'ui-pagination-btn ' + className;
      button.textContent = label;
      button.title = title;
      button.setAttribute('aria-label', title);
      button.disabled = disabled;
      button.addEventListener('click', onClick);
      root.appendChild(button);
      return button;
    }

    function go(target) {
      const next = Math.min(pages, Math.max(1, Math.floor(Number(target)) || 1));
      if (next === page) return;
      if (typeof opts.onChange === 'function') {
        opts.onChange({ page: next, pageSize, type: 'page' });
      }
    }

    makeButton('ui-pagination-first', '«', '首页', page <= 1, () => go(1));
    makeButton('ui-pagination-prev', '‹', '上一页', page <= 1, () => go(page - 1));

    const jump = document.createElement('span');
    jump.className = 'ui-pagination-jump';
    const input = document.createElement('input');
    input.className = 'ui-pagination-input';
    input.type = 'text';
    input.inputMode = 'numeric';
    input.value = String(page);
    input.setAttribute('aria-label', '当前页码');
    const suffix = document.createElement('span');
    suffix.className = 'ui-pagination-pages';
    suffix.textContent = '/ ' + pages;

    function commitInput() {
      const raw = input.value.trim();
      const value = Number(raw);
      if (!raw || !Number.isFinite(value)) {
        input.value = String(page);
        return;
      }
      const next = Math.min(pages, Math.max(1, Math.floor(value)));
      input.value = String(next);
      if (next !== page) go(next);
    }
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter') {
        event.preventDefault();
        commitInput();
      }
    });
    input.addEventListener('blur', commitInput);
    input.addEventListener('focus', () => input.select());
    jump.appendChild(input);
    jump.appendChild(suffix);
    root.appendChild(jump);

    makeButton('ui-pagination-next', '›', '下一页', page >= pages, () => go(page + 1));
    makeButton('ui-pagination-last', '»', '末页', page >= pages, () => go(pages));

    if (pageSizes.length) {
      const select = document.createElement('select');
      select.className = 'ui-pagination-size';
      select.setAttribute('aria-label', '每页条数');
      pageSizes.forEach(size => {
        const option = document.createElement('option');
        option.value = String(size);
        option.textContent = size + '条/页';
        if (size === pageSize) option.selected = true;
        select.appendChild(option);
      });
      select.addEventListener('change', () => {
        const nextSize = toPositiveInt(select.value, pageSize);
        if (nextSize === pageSize) return;
        if (typeof opts.onChange === 'function') {
          opts.onChange({ page: 1, pageSize: nextSize, type: 'pageSize' });
        }
      });
      root.appendChild(select);
    }

    if (opts.showTotal !== false) {
      const totalEl = document.createElement('span');
      totalEl.className = 'ui-pagination-total';
      totalEl.textContent = `共 ${total} 条记录`;
      root.appendChild(totalEl);
    }

    container.appendChild(root);
  }

  global.UIPagination = { render };
})(window);
