// main.js
document.addEventListener('DOMContentLoaded', function() {
    const toolSelect = document.getElementById('tool-select');
    const toolContainer = document.getElementById('tool-container');
    const imageUpload = document.getElementById('image-upload');
    const canvas = document.getElementById('image-canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const canvasBackground = document.querySelector('.canvas-background');
    const placeholderContent = document.querySelector('.placeholder-content');
    const toolFooter = document.getElementById('tool-footer');
    
    let currentImage = null;
    let currentTool = null;
    let originalImageData = null;  // 保存原始图像数据，用于对比功能
    let lastTag = null;            // 上传文件带出的 CS8F 标签（GPCV 工具用）
    let presetLoading = false;     // 懒加载预设风景图的防抖标志
    let previewList = [];          // 预览图 data URL 数组
    let userFiles = [];            // 用户上传的 File 数组（最多 5 张，优先显示）
    let cycleIndex = -1;           // 当前轮播位置
    let counterTimer = null;       // 序号提示定时器
    let baMode = false;            // 分屏对比是否开启
    let baPercent = 50;            // 分割线位置（百分比 0-100）
    let baDragging = false;        // 是否正在拖拽分割线
    let baAutoEnabled = false;     // 是否已自动开启过（默认开启一次）

    // ===== 上传区提示文本 =====
    const TOOL_HINTS = {
        'JL-Cam': 'This tool is made for filter tuning on X9 / X10 / S11 cameras.',
        'NT-Cam': 'This tool is made for filter tuning on H9 cameras.',
        'GPCV-Cam': 'Beta only — for supported camera models, please contact sales.'
    };
    const LUT_HINT = "LUT imported — fitted to this camera chip's colour model, so the result may differ from the original .cube.";
    let currentToolName = 'default';

    function setToolHint(text, isLut) {
        const el = document.getElementById('tool-hint');
        if (!el) return;
        el.textContent = text || '';
        el.classList.toggle('lut', !!isLut);
    }
    function restoreToolHint() {
        setToolHint(TOOL_HINTS[currentToolName] || '', false);
    }
    window.showLutHint = function () { setToolHint(LUT_HINT, true); };
    
    // 加载默认工具
    loadTool('default');
    
    // 监听工具选择变化
    toolSelect.addEventListener('change', function() {
        loadTool(this.value);
        
        // 添加动画效果
        toolContainer.style.opacity = 0;
        setTimeout(() => {
            toolContainer.style.opacity = 1;
        }, 300);
    });
    
    imageUpload.addEventListener('change', function(e) {
        if (e.target.files && e.target.files[0]) {
            if (userFiles.length >= 5) {
                e.target.value = '';
                return;
            }
            userFiles.push(e.target.files[0]);
            cycleIndex = userFiles.length - 1;
            handleUpload(e.target.files[0], true);
            e.target.value = '';
            updateUploadButton();
        }
    });

    async function handleUpload(file, keepParams) {
        const loadStart = Date.now();
        showLoading();
        hideHints();
        try {
            const isVideo = window.MicroMedia && window.MicroMedia.isVideoFile(file);
            const ref = await window.MicroMedia.loadReference(file);
            let img = ref.image;
            const tag = ref.tag;
            lastTag = tag;

            if (!isVideo && file.size > 512000) {
                console.log('检测到大图片，进行压缩');
                img = await compressImage(img, 512000);
            }

            placeholderContent.style.display = 'none';
            ctx.clearRect(0, 0, canvas.width, canvas.height);
            ctx.fillStyle = '#1e272e';
            ctx.fillRect(0, 0, canvas.width, canvas.height);

            if (img.height > img.width) {
                document.documentElement.style.setProperty('--container-width', '512px');
            } else {
                document.documentElement.style.setProperty('--container-width', '1024px');
            }

            currentImage = img;
            canvas.width = img.width;
            canvas.height = img.height;
            ctx.drawImage(img, 0, 0);
            originalImageData = ctx.getImageData(0, 0, canvas.width, canvas.height);

            // 绘制原图到原图 canvas（用于分屏对比）
            const origCanvas = document.getElementById('image-canvas-original');
            if (origCanvas) {
                origCanvas.width = canvas.width;
                origCanvas.height = canvas.height;
                origCanvas.getContext('2d').putImageData(originalImageData, 0, 0);
            }

            // 分割线回中；默认自动开启一次分屏对比
            baPercent = 50;
            if (!baAutoEnabled) {
                baAutoEnabled = true;
                setBaMode(true);
            } else if (baMode) {
                updateBaClip();
            }

            // 标记已加载图片，用于让左右切换按钮只在有图时出现
            if (canvas.parentElement) canvas.parentElement.classList.add('has-image');

            if (currentTool && currentTool.onImageUpload) {
                currentTool.onImageUpload(img, tag, keepParams);
            }
            if (currentTool && currentTool.applyFilters) {
                currentTool.applyFilters();
            }

            showCounter();
        } catch (err) {
            console.error('加载失败:', err);
            placeholderContent.innerHTML = '<i class="fas fa-exclamation-circle"></i><p>Error loading file</p>';
            placeholderContent.style.display = 'flex';
        } finally {
            await ensureMinLoading(loadStart);
            hideLoading();
        }
    }

    /**
     * 压缩图片到指定大小以下 (数学公式一步到位版)
     * @param {Image} img - 原始图片对象
     * @param {number} maxSize - 最大字节数
     * @returns {Promise<Image>} - 压缩后的图片
     */
    async function compressImage(img, maxSize) {
        const testQuality = 0.7; // 固定使用 0.7 作为基准质量，兼顾清晰度和体积计算
        
        const testCanvas = document.createElement('canvas');
        const testCtx = testCanvas.getContext('2d');
        
        let baseWidth = img.width;
        let baseHeight = img.height;
        
        // 防御机制：对于超高分辨率图片（如 7000x5000），
        // 连做一次基准 toBlob 都会非常慢，所以先粗略缩小到 800万像素以内做测试
        const maxTestPixels = 8 * 1000 * 1000; 
        if (baseWidth * baseHeight > maxTestPixels) {
            const roughScale = Math.sqrt(maxTestPixels / (baseWidth * baseHeight));
            baseWidth = Math.floor(baseWidth * roughScale);
            baseHeight = Math.floor(baseHeight * roughScale);
        }

        // 第 1 次 toBlob：获取基准数据
        testCanvas.width = baseWidth;
        testCanvas.height = baseHeight;
        testCtx.drawImage(img, 0, 0, baseWidth, baseHeight);
        
        const baseBlob = await new Promise(resolve => testCanvas.toBlob(resolve, 'image/jpeg', testQuality));
        
        // 如果基准测试就已经满足要求了，直接返回
        if (baseBlob.size <= maxSize) {
            return createImageFromBlob(baseBlob);
        }

        // 核心数学计算：算出在 testQuality 下，每个像素平均占用多少字节
        const bytesPerPixel = baseBlob.size / (baseWidth * baseHeight);
        
        // 计算为了达到 maxSize，我们最多能有多少个像素 (乘 0.9 是留 10% 的安全余量)
        const targetPixels = (maxSize * 0.9) / bytesPerPixel;
        
        // 根据原图像素数，计算需要缩放的比例
        const finalScale = Math.sqrt(targetPixels / (img.width * img.height));
        
        // 计算最终确定的宽高 (最小限制 50px，防止极端情况)
        let finalWidth = Math.max(50, Math.floor(img.width * finalScale));
        let finalHeight = Math.max(50, Math.floor(img.height * finalScale));

        // 第 2 次 toBlob：使用计算出的精确尺寸生成最终图片
        const finalCanvas = document.createElement('canvas');
        const finalCtx = finalCanvas.getContext('2d');
        finalCanvas.width = finalWidth;
        finalCanvas.height = finalHeight;
        finalCtx.drawImage(img, 0, 0, finalWidth, finalHeight);
        
        let finalBlob = await new Promise(resolve => finalCanvas.toBlob(resolve, 'image/jpeg', testQuality));

        // 第 3 次 (极少数情况)：如果因为图片色彩极多或 JPEG 算法波动刚好超了几 KB，稍微降一点质量兜底
        let currentQuality = testQuality;
        while (finalBlob.size > maxSize && currentQuality > 0.4) {
            currentQuality -= 0.1;
            finalBlob = await new Promise(resolve => finalCanvas.toBlob(resolve, 'image/jpeg', currentQuality));
        }

        return createImageFromBlob(finalBlob);
    }

    /**
     * 辅助函数：从 Blob 创建 Image 对象
     */
    function createImageFromBlob(blob) {
        return new Promise((resolve, reject) => {
            const tempImg = new Image();
            tempImg.src = URL.createObjectURL(blob);
            tempImg.onload = () => {
                URL.revokeObjectURL(tempImg.src); // 释放内存
                resolve(tempImg);
            };
            tempImg.onerror = reject;
        });
    }

    function loadTool(toolName) {
        currentToolName = toolName;
        restoreToolHint();
        if (toolName === 'default') {
            toolContainer.innerHTML = `
                <div class="empty-state">
                    <i class="fas fa-camera-retro"></i>
                    <p>Select a tool to start editing</p>
                </div>
            `;
            if (toolFooter) toolFooter.innerHTML = '';
            return;
        } else {
            toolContainer.innerHTML = '<div class="tool-loading"><i class="fas fa-spinner fa-spin"></i> Loading tool...</div>';
        }
        
        if (toolFooter) toolFooter.innerHTML = '';
        if (currentImage) {
            redrawOriginalImage();
        }
        
        setTimeout(() => {
            switch(toolName) {
                case 'NT-Cam':
                    currentTool = new NT_CAM_Tool(toolContainer, ctx, canvas);
                    break;
                case 'JL-Cam':
                    currentTool = new JL_CAM_Tool(toolContainer, ctx, canvas);
                    break;
                case 'GPCV-Cam':
                    currentTool = new GPCV_Camera_Tool(toolContainer, ctx, canvas);
                    break;
                default:
                    currentTool = new DefaultTool(toolContainer, ctx, canvas);
                    break;
            }

            // 按钮常驻：把工具渲染出的按钮组移到固定的底部栏
            if (toolFooter) {
                toolFooter.innerHTML = '';
                const btnGroup = toolContainer.querySelector('.button-group');
                if (btnGroup) toolFooter.appendChild(btnGroup);
            }
            
            if (currentImage && currentTool.onImageUpload) {
                currentTool.onImageUpload(currentImage, lastTag);
            }
        }, 300);
    }
    
    function redrawOriginalImage() {
        if (currentImage) {
            canvas.width = currentImage.width;
            canvas.height = currentImage.height;
            ctx.drawImage(currentImage, 0, 0);
            
            if (currentTool && currentTool.updateImageData) {
                currentTool.updateImageData();
            }
        }
    }
    
    // 添加拖放功能
    canvasBackground.addEventListener('dragover', (e) => {
        e.preventDefault();
        canvasBackground.style.border = '2px dashed #6c5ce7';
    });
    
    canvasBackground.addEventListener('dragleave', () => {
        canvasBackground.style.border = '1px solid rgba(255, 255, 255, 0.1)';
    });
    
    canvasBackground.addEventListener('drop', (e) => {
        e.preventDefault();
        canvasBackground.style.border = '1px solid rgba(255, 255, 255, 0.1)';
        
        if (e.dataTransfer.files && e.dataTransfer.files[0]) {
            imageUpload.files = e.dataTransfer.files;
            const event = new Event('change');
            imageUpload.dispatchEvent(event);
        }
    });
    
    // 左右切换按钮
    const previewPrevBtn = document.getElementById('preview-prev');
    const previewNextBtn = document.getElementById('preview-next');
    if (previewPrevBtn) previewPrevBtn.addEventListener('click', (e) => { e.stopPropagation(); prevPreview(); });
    if (previewNextBtn) previewNextBtn.addEventListener('click', (e) => { e.stopPropagation(); nextPreview(); });
    
    // 初始化空状态
    function initEmptyState() {
        placeholderContent.innerHTML = `
            <i class="fas fa-image"></i>
            <p>No image selected</p>
            <small>Click or drop an image here</small>
        `;
        placeholderContent.style.display = 'flex';
    }
    
    initEmptyState();
    
    // 懒加载预设风景图：用户未上传图片但操作了滑条/预设按钮时，自动放入预览
    // 滑条用 change（松手时）触发，确保加载动画在拖动结束后能被看到
    document.addEventListener('change', function(e) {
        if (e.target && e.target.classList && e.target.classList.contains('slider') && !currentImage) {
            loadPresetImage();
        }
    });
    document.addEventListener('click', function(e) {
        if (e.target && e.target.closest && e.target.closest('.filter-template-btn') && !currentImage) {
            loadPresetImage();
        }
        if (e.target && e.target.closest && e.target.closest('.reset-button')) {
            restoreToolHint();
        }
    });

    // ===== 预览图轮播 =====
    function initPreviewList() {
        if (window.PREVIEW_IMAGES && window.PREVIEW_IMAGES.length) {
            previewList = window.PREVIEW_IMAGES.slice();
        } else if (window.PRESET_IMAGE_DATA) {
            previewList = [window.PRESET_IMAGE_DATA];
        } else {
            previewList = [];
        }
    }

    function buildCycle() {
        const items = [];
        userFiles.forEach(f => items.push({ type: 'file', file: f }));
        previewList.forEach(d => items.push({ type: 'data', data: d }));
        return items;
    }

    function loadCycleItem(item, keepParams) {
        if (item.type === 'file') {
            return handleUpload(item.file, keepParams);
        }
        const blob = dataUrlToBlob(item.data);
        const file = new File([blob], 'preview.jpg', { type: 'image/jpeg', lastModified: Date.now() });
        return handleUpload(file, keepParams);
    }

    function nextPreview() {
        initPreviewList();
        hideHints();
        const items = buildCycle();
        if (items.length === 0) return;
        if (!currentImage) {
            cycleIndex = 0;
        } else {
            cycleIndex = (cycleIndex + 1) % items.length;
        }
        loadCycleItem(items[cycleIndex], true);
    }

    function prevPreview() {
        initPreviewList();
        hideHints();
        const items = buildCycle();
        if (items.length === 0) return;
        if (!currentImage) {
            cycleIndex = 0;
        } else {
            cycleIndex = (cycleIndex - 1 + items.length) % items.length;
        }
        loadCycleItem(items[cycleIndex], true);
    }

    // ===== 加载动画 / 序号提示 / 上传限制 =====
    function showLoading() {
        const el = document.getElementById('preview-loading');
        if (el) el.classList.add('visible');
    }

    function hideLoading() {
        const el = document.getElementById('preview-loading');
        if (el) el.classList.remove('visible');
    }

    function ensureMinLoading(startTime) {
        const MIN = 1000;
        const elapsed = Date.now() - startTime;
        if (elapsed < MIN) {
            return new Promise(resolve => setTimeout(resolve, MIN - elapsed));
        }
        return Promise.resolve();
    }

    function showCounter() {
        const el = document.getElementById('preview-counter');
        if (!el) return;
        const total = buildCycle().length;
        if (total <= 0) return;
        el.textContent = (cycleIndex + 1) + ' / ' + total;
        el.classList.add('visible');
        clearTimeout(counterTimer);
        counterTimer = setTimeout(() => el.classList.remove('visible'), 1600);
    }

    function updateUploadButton() {
        const label = document.querySelector('.upload-button');
        if (userFiles.length >= 5) {
            imageUpload.disabled = true;
            if (label) label.classList.add('disabled');
        } else {
            imageUpload.disabled = false;
            if (label) label.classList.remove('disabled');
        }
    }

/**
 * 加载预设风景图 - 图片以内嵌 base64 提供，file:// / http 环境均可用
 */
async function loadPresetImage() {
    if (currentImage || presetLoading) return;
    presetLoading = true;
    try {
        console.log('正在加载预设风景图...');
        initPreviewList();
        if (previewList.length === 0) throw new Error('没有可用的预览图');
        
        placeholderContent.innerHTML = '<i class="fas fa-spinner fa-spin"></i><p>Loading preset...</p>';
        placeholderContent.style.display = 'flex';

        cycleIndex = 0;
        await loadCycleItem({ type: 'data', data: previewList[0] }, true);
        
        console.log('预设风景图加载完成');
        
    } catch (error) {
        console.error('加载预设风景图失败:', error);
        placeholderContent.innerHTML = `
            <i class="fas fa-image"></i>
            <p>No image selected</p>
            <small>Click or drop an image here</small>
        `;
        placeholderContent.style.display = 'flex';
    } finally {
        presetLoading = false;
    }
}

// 暴露给各工具的 Load Filter 导入流程：未上传图片时自动加载预设预览图
window.loadPresetImage = loadPresetImage;

/**
 * dataURL → Blob
 */
function dataUrlToBlob(dataUrl) {
    const parts = dataUrl.split(',');
    const mime = parts[0].match(/:(.*?);/)[1];
    const bstr = atob(parts[1]);
    const n = bstr.length;
    const u8 = new Uint8Array(n);
    for (let i = 0; i < n; i++) u8[i] = bstr.charCodeAt(i);
    return new Blob([u8], { type: mime });
}

    // ===== 分屏对比（before/after）+ 按住看原图 =====
    let savedFilteredData = null;

    let hintEffectTimer = null;
    let hintOriginalTimer = null;

    function positionHint(el, fx, fy) {
        const rect = getImageRect();
        el.style.left = (rect.x + rect.w * fx) + 'px';
        el.style.top = (rect.y + rect.h * fy) + 'px';
    }

    function showEffectHint() {
        const el = document.getElementById('ba-hint-effect');
        if (!el) return;
        positionHint(el, 0.25, 0.5);
        el.classList.add('visible');
        clearTimeout(hintEffectTimer);
        hintEffectTimer = setTimeout(() => el.classList.remove('visible'), 2200);
    }

    function showOriginalHint(atRightHalf) {
        const el = document.getElementById('ba-hint-original');
        if (!el) return;
        positionHint(el, atRightHalf ? 0.75 : 0.5, 0.5);
        el.classList.add('visible');
        clearTimeout(hintOriginalTimer);
        hintOriginalTimer = setTimeout(() => el.classList.remove('visible'), 2200);
    }

    function hideHints() {
        const e = document.getElementById('ba-hint-effect');
        const o = document.getElementById('ba-hint-original');
        if (e) e.classList.remove('visible');
        if (o) o.classList.remove('visible');
        clearTimeout(hintEffectTimer);
        clearTimeout(hintOriginalTimer);
    }

    function showOriginal() {
        if (baMode) return;  // 分屏开启时禁用按住看原图
        if (!originalImageData) return;
        savedFilteredData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        ctx.putImageData(originalImageData, 0, 0);
        showOriginalHint(false);
    }

    function showFiltered() {
        if (!savedFilteredData) return;
        ctx.putImageData(savedFilteredData, 0, 0);
        savedFilteredData = null;
        hideHints();
    }

    function bindCompare(el) {
        if (!el) return;
        el.addEventListener('pointerdown', showOriginal);
        el.addEventListener('pointerup', showFiltered);
        el.addEventListener('pointerleave', showFiltered);
        el.addEventListener('pointercancel', showFiltered);
    }

    function setBaMode(on) {
        baMode = on;
        const divider = document.getElementById('ba-divider');
        const btn = document.getElementById('compare-btn');
        if (baMode) {
            if (divider) divider.classList.add('visible');
            if (btn) btn.classList.add('active');
            updateBaClip();
            showEffectHint();
            showOriginalHint(true);
        } else {
            if (divider) divider.classList.remove('visible');
            if (btn) btn.classList.remove('active');
            canvas.style.clipPath = 'none';
            hideHints();
        }
    }

    function getImageRect() {
        const imgW = canvas.width;
        const imgH = canvas.height;
        const boxW = canvas.clientWidth;
        const boxH = canvas.clientHeight;
        if (imgW <= 0 || imgH <= 0 || boxW <= 0 || boxH <= 0) {
            return { x: 0, y: 0, w: boxW, h: boxH };
        }
        const scale = Math.min(boxW / imgW, boxH / imgH);
        const dispW = imgW * scale;
        const dispH = imgH * scale;
        return { x: (boxW - dispW) / 2, y: (boxH - dispH) / 2, w: dispW, h: dispH };
    }

    function updateBaClip() {
        if (!baMode) return;
        const rect = getImageRect();
        const x = rect.x + (baPercent / 100) * rect.w;
        canvas.style.clipPath = 'inset(0 ' + Math.round(canvas.clientWidth - x) + 'px 0 0)';
        const divider = document.getElementById('ba-divider');
        if (divider) divider.style.left = x + 'px';
    }

    function initBaDividerDrag() {
        const divider = document.getElementById('ba-divider');
        if (!divider) return;
        divider.addEventListener('pointerdown', (e) => {
            baDragging = true;
            hideHints();
            try { if (divider.setPointerCapture) divider.setPointerCapture(e.pointerId); } catch (err) {}
            e.preventDefault();
        });
        divider.addEventListener('pointermove', (e) => {
            if (!baDragging) return;
            const canvasRect = canvas.getBoundingClientRect();
            const boxX = e.clientX - canvasRect.left;
            const imgRect = getImageRect();
            if (imgRect.w <= 0) return;
            const xInImage = boxX - imgRect.x;
            baPercent = Math.max(0, Math.min(100, (xInImage / imgRect.w) * 100));
            updateBaClip();
        });
        divider.addEventListener('pointerup', () => { baDragging = false; });
        divider.addEventListener('pointercancel', () => { baDragging = false; });
    }

    // 眼睛按钮：点击切换分屏对比
    const compareBtn = document.getElementById('compare-btn');
    if (compareBtn) {
        compareBtn.addEventListener('click', () => setBaMode(!baMode));
    }

    // 预览图本身：按住显示原图（分屏开启时禁用）
    bindCompare(canvas);

    // 分割线拖拽
    initBaDividerDrag();

    // 窗口尺寸变化时更新裁剪
    window.addEventListener('resize', () => { if (baMode) updateBaClip(); });
});
