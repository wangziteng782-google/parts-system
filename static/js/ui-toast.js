/* ============================================================
 * 统一轻提示弹窗（Toast）组件
 * 所有页面的提示弹窗统一走本组件，勿各自重写 showToast。
 * 配套样式：/static/css/ui-toast.css
 * 规范与提示词：docs/统一弹窗提示规范.md
 *
 * 用法：
 *   UIToast.show('操作成功');                 // 默认 success
 *   UIToast.show('请填写询价单沟通', 'error'); // 错误 / 校验不通过
 *   UIToast.success('已保存');
 *   UIToast.error('请先选择客户');
 *   UIToast.warning('图片还在上传');
 *   UIToast.info('请按 Ctrl + V 粘贴');
 * ============================================================ */
(function (global) {
  'use strict';

  const VALID_TYPES = ['success', 'error', 'warning', 'info'];
  const DEFAULT_DURATION = 2600;
  const ERROR_DURATION = 3200;
  let el = null;
  let timer = null;

  function ensureElement() {
    if (el && el.isConnected) return el;
    el = document.getElementById('uiToast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'uiToast';
      el.className = 'ui-toast';
      el.setAttribute('role', 'status');
      el.setAttribute('aria-live', 'polite');
      document.body.appendChild(el);
    }
    return el;
  }

  /**
   * 显示一条统一提示
   * @param {string} message 提示文案
   * @param {'success'|'error'|'warning'|'info'} type 类型，默认 success
   * @param {number} [duration] 显示毫秒数，默认按类型取 2600 / 3200
   */
  function show(message, type = 'success', duration) {
    const node = ensureElement();
    const kind = VALID_TYPES.includes(type) ? type : 'success';
    const ms = Number.isFinite(duration) ? duration
      : (kind === 'error' ? ERROR_DURATION : DEFAULT_DURATION);

    node.textContent = String(message == null ? '' : message);
    // 先去掉 show 再重排，保证连点同一条提示也能重新触发淡入
    node.className = 'ui-toast ' + kind;
    node.setAttribute('role', kind === 'error' ? 'alert' : 'status');
    node.setAttribute('aria-live', kind === 'error' ? 'assertive' : 'polite');
    void node.offsetWidth;
    node.classList.add('show');

    clearTimeout(timer);
    timer = setTimeout(() => {
      // 只收起 show，保留类型：淡出动画期间图标不闪烁
      node.classList.remove('show');
    }, ms);
  }

  global.UIToast = {
    show,
    success: message => show(message, 'success'),
    error: message => show(message, 'error'),
    warning: message => show(message, 'warning'),
    info: message => show(message, 'info'),
  };
})(window);
