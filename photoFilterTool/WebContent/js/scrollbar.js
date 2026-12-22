// scrollbar.js — 自绘悬浮滚动条（overlay，不占位）
// 原生滚动条被隐藏，这里用一条绝对定位的细 thumb 浮在内容右缘，
// 滚动/悬停时淡入，静止约 0.9s 后淡出。
(function () {
    function init() {
        var wrap = document.getElementById('scroll-wrap');
        var scrollEl = document.getElementById('tool-container');
        var thumb = document.getElementById('scroll-thumb');
        if (!wrap || !scrollEl || !thumb) return;

        var hideTimer = null;
        var dragging = false;
        var dragOffsetY = 0;

        function show() {
            thumb.classList.add('visible');
            clearTimeout(hideTimer);
        }

        function scheduleHide(delay) {
            clearTimeout(hideTimer);
            hideTimer = setTimeout(function () {
                if (!dragging) thumb.classList.remove('visible');
            }, delay || 900);
        }

        function update() {
            var scrollable = scrollEl.scrollHeight - scrollEl.clientHeight;
            if (scrollable <= 0) {
                thumb.style.height = '0px';
                thumb.style.transform = 'translateY(0px)';
                thumb.classList.remove('visible');
                return;
            }
            var ratio = scrollEl.clientHeight / scrollEl.scrollHeight;
            var thumbHeight = Math.max(28, Math.round(scrollEl.clientHeight * ratio));
            var maxTop = scrollEl.clientHeight - thumbHeight;
            var thumbTop = (scrollEl.scrollTop / scrollable) * maxTop;
            thumb.style.height = thumbHeight + 'px';
            thumb.style.transform = 'translateY(' + Math.round(thumbTop) + 'px)';
        }

        scrollEl.addEventListener('scroll', function () {
            update();
            show();
            scheduleHide(900);
        }, { passive: true });

        // 鼠标进入/离开面板时显示/隐藏
        wrap.addEventListener('mouseenter', show);
        wrap.addEventListener('mouseleave', function () { scheduleHide(250); });

        // 拖拽 thumb
        thumb.addEventListener('pointerdown', function (e) {
            dragging = true;
            dragOffsetY = e.clientY - thumb.getBoundingClientRect().top;
            if (thumb.setPointerCapture) thumb.setPointerCapture(e.pointerId);
            show();
            e.preventDefault();
        });
        thumb.addEventListener('pointermove', function (e) {
            if (!dragging) return;
            var wrapRect = scrollEl.getBoundingClientRect();
            var thumbHeight = thumb.getBoundingClientRect().height;
            var movable = wrapRect.height - thumbHeight;
            var scrollable = scrollEl.scrollHeight - scrollEl.clientHeight;
            if (movable <= 0 || scrollable <= 0) return;
            var y = e.clientY - wrapRect.top - dragOffsetY;
            y = Math.max(0, Math.min(movable, y));
            scrollEl.scrollTop = (y / movable) * scrollable;
        });
        thumb.addEventListener('pointerup', function () { dragging = false; scheduleHide(900); });
        thumb.addEventListener('pointercancel', function () { dragging = false; scheduleHide(900); });

        // 内容高度变化时重算：切换工具（childList）、折叠展开（toggle）、窗口尺寸
        var mo = new MutationObserver(function () { update(); });
        mo.observe(scrollEl, { childList: true, subtree: true });
        scrollEl.addEventListener('toggle', function () { update(); }, true);
        window.addEventListener('resize', function () { update(); });

        update();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
