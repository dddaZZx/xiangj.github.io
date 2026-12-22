// GPCV Camera (Micro CS8) DIY Filter tool.
// UI structure mirrors NT_CAM_ColorControls + NT_CAM_FilterTemp; the colour
// math is gp_filter.js (window.GPFilter, fixed-point 3x3 CCM + y_lut).

class GPCV_Camera_Tool {
    constructor(container, ctx, canvas) {
        this.container = container;
        this.ctx = ctx;
        this.canvas = canvas;
        this.originalImageData = null;
        this.tag = null;              /* { filter, diy, params } from CS8F tag */
        this.baseSig = null;          /* base color signature (8) from flt/tag */
        this.params = { lum: 0, contrast: 0, sat: 0, hue: 0, rgain: 0, ggain: 0, bgain: 0 };
        this.sliderEls = {};

        this.render();
        this.initEventListeners();
    }

    render() {
        const SLIDERS = [
            { key: 'lum',      id: 'brightness', label: 'Brightness:',          min: -150, max: 150 },
            { key: 'contrast', id: 'contrast',   label: 'Contrast:',              min: -50,  max: 100 },
            { key: 'sat',      id: 'saturation', label: 'Saturation:',            min: -100, max: 50  },
            { key: 'hue',      id: 'hue',        label: 'Hue:',                   min: -180, max: 180 },
            { key: 'rgain',    id: 'red',        label: 'Color Balance Red:',     min: -100, max: 100, color: '#ff7675' },
            { key: 'ggain',    id: 'green',      label: 'Color Balance Green:',   min: -100, max: 100, color: '#55efc4' },
            { key: 'bgain',    id: 'blue',       label: 'Color Balance Blue:',    min: -100, max: 100, color: '#74b9ff' }
        ];

        const PRESETS = [
            { name: 'Vivid',     p: { lum: 12, contrast: 14, sat: 35,  hue: 7,  rgain: -3, ggain: 5,  bgain: -6 } },
            { name: 'Retro',     p: { lum: 24, contrast: 12, sat: -65, hue: 63, rgain: -8, ggain: -12, bgain: -25 } },
            { name: 'Warm',      p: { lum: 12, contrast: 6,  sat: 9,   hue: 8,  rgain: 4,  ggain: 1,  bgain: -10 } },
            { name: 'Cool',      p: { lum: 25, contrast: 3,  sat: 14,  hue: -10, rgain: -5, ggain: 0,  bgain: 7 } },
            { name: 'Cinematic', p: { lum: -12, contrast: 15, sat: 18, hue: -13, rgain: -8, ggain: 2,  bgain: 10 } },
            { name: 'Portrait',  p: { lum: 21, contrast: 4,  sat: -8,  hue: 3,  rgain: 1,  ggain: -2, bgain: -4 } }
        ];

        this.SLIDERS = SLIDERS;
        this.PRESETS = PRESETS;

        let sliderHtml = '';
        SLIDERS.forEach((s) => {
            const style = s.color ? ` style="accent-color: ${s.color};"` : '';
            sliderHtml += `
                <div class="slider-group">
                    <div class="slider-label">
                        <span>${s.label}</span>
                        <span id="${s.id}Value">0</span>
                    </div>
                    <input type="range" id="${s.id}Slider" class="slider" min="${s.min}" max="${s.max}" value="0"${style}>
                </div>`;
        });

        let presetHtml = '';
        PRESETS.forEach((preset, index) => {
            presetHtml += `<button class="filter-template-btn" data-index="${index}">${preset.name}</button>`;
        });

        this.container.innerHTML = `
            <div class="tool-section">
                <details class="collapsible-section filter-temp-section">
                    <summary class="collapsible-header">
                        <div style="display: flex; align-items: center; gap: 10px;">
                            <span>Filter Template</span>
                        </div>
                        <i class="fas fa-chevron-down collapsible-arrow"></i>
                    </summary>
                    <div class="filter-template-buttons" id="templateButtons">
                        ${presetHtml}
                    </div>
                </details>
                <details class="collapsible-section" open>
                    <summary class="collapsible-header">
                        <div style="display: flex; align-items: center; gap: 10px;">
                            <span>Color Controls</span>
                        </div>
                        <i class="fas fa-chevron-down collapsible-arrow"></i>
                    </summary>
                    ${sliderHtml}
                </details>
                <div class="button-group">
                    <button id="importButton" class="import-button">Load Filter</button>
                    <input type="file" id="fltfileInput" accept=".flt,.cube" style="display: none;">
                    <button id="resetButton" class="reset-button">Reset</button>
                    <button id="exportButton" class="export-button">Save Filter</button>
                </div>
            </div>`;
    }

    initEventListeners() {
        this.SLIDERS.forEach((s) => {
            const slider = this.container.querySelector(`#${s.id}Slider`);
            const value = this.container.querySelector(`#${s.id}Value`);
            this.sliderEls[s.key] = { slider, value };
            const onSlide = () => {
                this.params[s.key] = parseInt(slider.value, 10) || 0;
                value.textContent = slider.value;
                this.applyFilters();
            };
            slider.addEventListener('input', onSlide);
            slider.addEventListener('change', onSlide);
        });

        this.container.querySelectorAll('.filter-template-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
                const preset = this.PRESETS[parseInt(btn.dataset.index, 10)];
                if (!preset) return;
                this.setParams(preset.p);
                this.applyFilters();
            });
        });

        const importButton = this.container.querySelector('#importButton');
        const fltfileInput = this.container.querySelector('#fltfileInput');
        importButton.addEventListener('click', () => fltfileInput.click());
        fltfileInput.addEventListener('change', (e) => {
            const file = e.target.files[0];
            if (file) this.handleFltImport(file);
            e.target.value = '';
        });
        this.container.querySelector('#resetButton').addEventListener('click', () => {
            this.setParams({});
            this.applyFilters();
        });
        this.container.querySelector('#exportButton').addEventListener('click', () => {
            this.handleExport();
        });
    }

    onImageUpload(img, tag, keepParams) {
        this.tag = tag || null;

        this.canvas.width = img.width;
        this.canvas.height = img.height;
        this.ctx.drawImage(img, 0, 0);
        this.originalImageData = this.ctx.getImageData(0, 0, this.canvas.width, this.canvas.height);

        if (!keepParams) {
            if (this.tag && this.tag.params) {
                this.setParams(this.tag.params);
            } else {
                this.setParams({});
            }
        }
        this.applyFilters();
    }

    setParams(p) {
        p = p || {};
        this.baseSig = (p.base && p.base.length === 8) ? p.base.slice(0) : null;

        let sp = p;
        const hasDirect = (p.sat !== undefined) && (p.hue !== undefined) &&
                          (p.rgain !== undefined) && (p.ggain !== undefined) &&
                          (p.bgain !== undefined);
        if (!hasDirect && p.cc && p.cc.length === 9 && window.GPFilter && window.GPFilter.ccToSliders) {
            const dec = window.GPFilter.ccToSliders(p.cc);
            sp = {
                lum: p.lum, contrast: p.contrast,
                sat: dec.sliders.sat, hue: dec.sliders.hue,
                rgain: dec.sliders.rgain, ggain: dec.sliders.ggain, bgain: dec.sliders.bgain
            };
        }

        this.SLIDERS.forEach((s) => {
            const v = (sp[s.key] !== undefined) ? sp[s.key] : 0;
            this.params[s.key] = v;
            const el = this.sliderEls[s.key];
            if (el) { el.slider.value = v; el.value.textContent = v; }
        });
    }

    currentParam() {
        const p = {
            lum: this.params.lum, contrast: this.params.contrast,
            sat: this.params.sat, hue: this.params.hue,
            rgain: this.params.rgain, ggain: this.params.ggain, bgain: this.params.bgain
        };
        if (this.baseSig) p.base = this.baseSig;
        return p;
    }

    applyFilters() {
        if (!this.originalImageData || !window.GPFilter) return;
        const w = this.originalImageData.width;
        const h = this.originalImageData.height;
        const img = new ImageData(new Uint8ClampedArray(this.originalImageData.data), w, h);

        if (this.tag && this.tag.params) {
            const td = window.GPFilter.precomputeDelta(this.tag.params, this.currentParam());
            if (td) window.GPFilter.applyDeltaToRGBA(td, img.data, w, h);
        } else {
            const t = window.GPFilter.precompute(this.currentParam());
            if (t) window.GPFilter.applyToRGBA(t, img.data, w, h);
        }
        this.ctx.putImageData(img, 0, 0);
    }

    handleFltImport(file) {
        if (/\.cube$/i.test(file.name)) {
            this.handleCubeImport(file);
            return;
        }
        const reader = new FileReader();
        reader.onload = () => {
            try {
                const p = window.GPFilter.parseFlt(reader.result);
                this.setParams(p);
                this.applyFilters();
                // 未上传图片时，自动加载预设预览图以展示滤镜效果
                if (window.loadPresetImage) window.loadPresetImage();
            } catch (err) {
                console.error('FLT import failed:', err);
            }
        };
        reader.readAsText(file);
    }

    // .cube 3D LUT -> 拟合 7 个滑块（算法在 GPCV_Camera_LUT.js），滑块驱动预览与导出
    async handleCubeImport(file) {
        try {
            const res = window.GPCV_CAM_LUT.fit(await file.text());
            this.setParams(res.params);
            this.applyFilters();
            if (window.showLutHint) window.showLutHint();
            if (window.loadPresetImage) window.loadPresetImage();
        } catch (err) {
            console.error('Cube import failed:', err);
            alert('Cube 导入失败: ' + err.message);
        }
    }

    async handleExport() {
        const content = window.GPFilter.exportFlt(this.currentParam());
        const fileName = 'STD.flt';

        if (window.showSaveFilePicker) {
            try {
                const handle = await window.showSaveFilePicker({
                    suggestedName: fileName,
                    types: [{ description: 'FLT Files', accept: { 'text/plain': ['.flt'] } }]
                });
                const writable = await handle.createWritable();
                await writable.write(content);
                await writable.close();
                return;
            } catch (error) {
                if (error.name !== 'AbortError') throw error;
                return;
            }
        }

        this.startDownload(content, fileName);
    }

    startDownload(content, fileName) {
        const name = prompt('请输入文件名:', fileName.replace(/\.flt$/i, ''));
        if (!name) return;
        const fname = /\.flt$/i.test(name) ? name : name + '.flt';
        const blob = new Blob([content], { type: 'text/plain' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = fname;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 100);
    }
}
