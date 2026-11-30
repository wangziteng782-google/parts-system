/* 门户悬浮客服交互：鼠标悬浮展开面板，点击也可切换（兼容触屏）。
   只做展开/收起，没有任何网络请求。 */
(function () {
    'use strict';

    const root = document.getElementById('portalContact');
    if (!root) return;

    const panel = document.getElementById('portalContactPanel');
    const buttons = Array.from(root.querySelectorAll('[data-contact-btn]'));
    const cards = Array.from(root.querySelectorAll('[data-panel]'));
    if (!panel || !buttons.length) return;

    // 鼠标离开后延迟收起，避免从按钮移到面板的斜线路径上闪断
    const HIDE_DELAY = 180;
    let hideTimer = 0;
    let activeKind = '';

    function show(kind) {
        window.clearTimeout(hideTimer);
        activeKind = kind;
        cards.forEach(card => {
            card.hidden = card.dataset.panel !== kind;
        });
        buttons.forEach(button => {
            const on = button.dataset.contactBtn === kind;
            button.classList.toggle('is-active', on);
            button.setAttribute('aria-expanded', on ? 'true' : 'false');
        });
        panel.hidden = false;
    }

    function hide() {
        panel.hidden = true;
        activeKind = '';
        buttons.forEach(button => {
            button.classList.remove('is-active');
            button.setAttribute('aria-expanded', 'false');
        });
    }

    function scheduleHide() {
        window.clearTimeout(hideTimer);
        hideTimer = window.setTimeout(hide, HIDE_DELAY);
    }

    buttons.forEach(button => {
        const kind = button.dataset.contactBtn;

        // 桌面：悬浮即展开
        button.addEventListener('mouseenter', () => show(kind));
        button.addEventListener('mouseleave', scheduleHide);

        // 触屏 / 键盘：点击切换
        button.addEventListener('click', event => {
            event.stopPropagation();
            if (!panel.hidden && activeKind === kind) {
                hide();
            } else {
                show(kind);
            }
        });
    });

    // 鼠标从按钮移到面板的过渡区间也别收起
    panel.addEventListener('mouseenter', () => window.clearTimeout(hideTimer));
    panel.addEventListener('mouseleave', scheduleHide);

    // 点面板外部收起
    document.addEventListener('click', event => {
        if (!root.contains(event.target)) hide();
    });

    // Esc 收起
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !panel.hidden) hide();
    });
}());
