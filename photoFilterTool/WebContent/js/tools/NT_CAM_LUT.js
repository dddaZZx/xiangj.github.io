/*
 * NT_CAM_LUT.js — .cube 3D LUT → NT 相机 7 滑块拟合算法
 *
 * 输入：.cube 文本
 * 输出：NT 相机 7 个颜色滑块的最佳拟合值
 *   { lum, contrast, sat, hue, rgain, ggain, bgain }
 *
 * 思路（坐标下降 / coordinate descent）：
 *   1. parseCube(text)        解析 .cube → N×N×N RGB 查找表
 *   2. makeSamples(lut, 13)   在 13×13×13 的输入颜色网格上采样
 *   3. transformRgb(rgb, p)   用 NT 相机的 7 滑块管线预测某个颜色的输出
 *   4. coordinateDescent()    逐个滑块尝试调整，最小化与 LUT 的平方误差
 *
 * 依赖：无（纯 JavaScript）。滑块范围与 NT_CAM_ColorControls 一致。
 */
window.NT_CAM_LUT = (function () {
    'use strict';

    function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

    /* ======================= 通用 .cube 工具 ======================= */

    // 解析 .cube 文本 → { size, data }，data 为 N^3×3 的 RGB（0-255，红最快）
    function parseCube(text) {
        var lines = String(text).split(/\r?\n/);
        var size = 0;
        var data = [];
        for (var li = 0; li < lines.length; li++) {
            var line = lines[li].trim();
            if (!line) continue;
            var hash = line.indexOf('#');
            if (hash === 0) continue;
            if (hash > 0) line = line.slice(0, hash).trim();
            var m3 = line.match(/^LUT_3D_SIZE\s+(\d+)/i);
            if (m3) { size = parseInt(m3[1], 10); continue; }
            if (/^(TITLE|LUT_1D_SIZE|LUT_3D_INPUT_RANGE|LUT_3D_OUTPUT_RANGE|DOMAIN_MIN|DOMAIN_MAX)/i.test(line)) continue;
            var parts = line.split(/[\s,]+/);
            if (parts.length >= 3) {
                var r = parseFloat(parts[0]), g = parseFloat(parts[1]), b = parseFloat(parts[2]);
                if (!isNaN(r) && !isNaN(g) && !isNaN(b)) data.push(r, g, b);
            }
        }
        if (!size) {
            var n = Math.round(Math.cbrt(data.length / 3));
            if (n * n * n * 3 === data.length) size = n;
        }
        if (!size || size < 2 || data.length !== size * size * size * 3) {
            throw new Error('无法解析 .cube：LUT 尺寸与数据行数不匹配');
        }
        var scaled = new Float32Array(data.length);
        for (var i = 0; i < data.length; i++) scaled[i] = clamp(data[i] * 255, 0, 255);
        return { size: size, data: scaled };
    }

    // 三线性采样（输入输出均 0-255）
    function sampleCube(lut, r, g, b) {
        var n = lut.size, data = lut.data, max = n - 1;
        r = clamp(r, 0, 255); g = clamp(g, 0, 255); b = clamp(b, 0, 255);
        var x = r / 255 * max, y = g / 255 * max, z = b / 255 * max;
        var x0 = Math.floor(x), y0 = Math.floor(y), z0 = Math.floor(z);
        var x1 = Math.min(x0 + 1, max), y1 = Math.min(y0 + 1, max), z1 = Math.min(z0 + 1, max);
        var dx = x - x0, dy = y - y0, dz = z - z0;
        function idx(i, j, k) { return ((k * n + j) * n + i) * 3; }
        var c000 = idx(x0, y0, z0), c100 = idx(x1, y0, z0);
        var c010 = idx(x0, y1, z0), c110 = idx(x1, y1, z0);
        var c001 = idx(x0, y0, z1), c101 = idx(x1, y0, z1);
        var c011 = idx(x0, y1, z1), c111 = idx(x1, y1, z1);
        var out = [0, 0, 0];
        for (var c = 0; c < 3; c++) {
            var c00 = data[c000 + c] * (1 - dx) + data[c100 + c] * dx;
            var c10 = data[c010 + c] * (1 - dx) + data[c110 + c] * dx;
            var c01 = data[c001 + c] * (1 - dx) + data[c101 + c] * dx;
            var c11 = data[c011 + c] * (1 - dx) + data[c111 + c] * dx;
            var c0 = c00 * (1 - dy) + c10 * dy;
            var c1 = c01 * (1 - dy) + c11 * dy;
            out[c] = c0 * (1 - dz) + c1 * dz;
        }
        return out;
    }

    // 生成 grid^3 个均匀采样点：{ in:[r,g,b], out:[r,g,b] }
    function makeSamples(lut, grid) {
        grid = grid || 13;
        var samples = [];
        var step = 255 / (grid - 1);
        for (var bi = 0; bi < grid; bi++) {
            for (var gi = 0; gi < grid; gi++) {
                for (var ri = 0; ri < grid; ri++) {
                    var r = ri * step, g = gi * step, b = bi * step;
                    samples.push({ in: [r, g, b], out: sampleCube(lut, r, g, b) });
                }
            }
        }
        return samples;
    }

    // 通用坐标下降（整数参数）：逐步长、逐参数尝试 ±step，误差下降就接受
    function coordinateDescent(init, ranges, evalFn, opts) {
        opts = opts || {};
        var steps = opts.steps || [16, 4, 1];
        var keys = Object.keys(init);
        var cur = Object.assign({}, init);
        var best = evalFn(cur);
        for (var si = 0; si < steps.length; si++) {
            var step = steps[si];
            var improved = true, rounds = 0;
            while (improved && rounds < (opts.maxRounds || 60)) {
                improved = false; rounds++;
                for (var ki = 0; ki < keys.length; ki++) {
                    var k = keys[ki];
                    for (var di = 0; di < 2; di++) {
                        var d = di === 0 ? -1 : 1;
                        var trial = Object.assign({}, cur);
                        trial[k] = clamp(Math.round(trial[k] + d * step), ranges[k][0], ranges[k][1]);
                        if (trial[k] === cur[k]) continue;
                        var e = evalFn(trial);
                        if (e < best) { cur = trial; best = e; improved = true; }
                    }
                }
            }
        }
        return { params: cur, err: best };
    }

    /* ======================= NT 相机管线（7 滑块） ======================= */

    // 纯函数：复刻 NT_CAM_Tool.applyAllAdjustments 的 7 滑块管线
    //   gamma(RGB) → hue 旋转 → 亮度 → 对比度 → 饱和度
    function transformRgb(rgb, p) {
        function mapToGamma(value) {
            if (value === 0) return 1.0;
            else if (value > 0) return 1.0 + (value / 100);
            else return 1.0 + (value / 100) * 0.9;
        }
        var gR = mapToGamma(p.rgain), gG = mapToGamma(p.ggain), gB = mapToGamma(p.bgain);
        var r = Math.pow(rgb[0] / 255, 1 / gR) * 255;
        var g = Math.pow(rgb[1] / 255, 1 / gG) * 255;
        var b = Math.pow(rgb[2] / 255, 1 / gB) * 255;
        var hue = p.hue * Math.PI / 180;
        var cos = Math.cos(hue), sin = Math.sin(hue);
        var k = (1 - cos) / 3, s3 = Math.sqrt(1 / 3) * sin;
        var r2 = r * (cos + k) + g * (k - s3) + b * (k + s3);
        var g2 = r * (k + s3) + g * (cos + k) + b * (k - s3);
        var b2 = r * (k - s3) + g * (k + s3) + b * (cos + k);
        r = r2; g = g2; b = b2;
        var bf;
        if (p.lum < 0) bf = 1 + (p.lum / 150) * (1 - 0.6);
        else if (p.lum === 0) bf = 1;
        else bf = 1 + (p.lum / 150) * (1.88 - 1);
        bf = clamp(bf, 0.6, 1.88);
        r *= bf; g *= bf; b *= bf;
        var cf;
        if (p.contrast < 0) cf = 1 + (p.contrast / 50) * (1 - 0.8);
        else if (p.contrast === 0) cf = 1;
        else cf = 1 + (p.contrast / 100) * (1.5 - 1);
        r = cf * (r - 128) + 128; g = cf * (g - 128) + 128; b = cf * (b - 128) + 128;
        var rgbStrength = (Math.abs(p.rgain) + Math.abs(p.ggain) + Math.abs(p.bgain)) / 300;
        var srf = 1 - 0.9 * rgbStrength;
        if (p.sat < 0) srf = 1 - 0.9 * rgbStrength * (1 - Math.abs(p.sat) / 100);
        var adjSat = p.sat;
        if (p.sat !== 0) adjSat = p.sat * srf;
        var sf;
        if (adjSat < 0) sf = 1 + (adjSat / 100);
        else if (adjSat === 0) sf = 1;
        else sf = 1 + (adjSat / 50) * 1.5;
        var gray = 0.2989 * r + 0.5870 * g + 0.1140 * b;
        r = gray + sf * (r - gray);
        g = gray + sf * (g - gray);
        b = gray + sf * (b - gray);
        return [clamp(r, 0, 255), clamp(g, 0, 255), clamp(b, 0, 255)];
    }

    /* ======================= 拟合 ======================= */

    var RANGES = {
        lum: [-150, 150], contrast: [-50, 100], sat: [-100, 50], hue: [-60, 60],
        rgain: [-100, 100], ggain: [-100, 100], bgain: [-100, 100]
    };
    var INIT = { lum: 0, contrast: 0, sat: 0, hue: 0, rgain: 0, ggain: 0, bgain: 0 };

    // 输入 .cube 文本；返回 { params, rmse, error, samples }
    function fit(text, opts) {
        opts = opts || {};
        var lut = parseCube(text);
        var samples = makeSamples(lut, opts.grid || 13);
        var evalFn = function (p) {
            var e = 0;
            for (var i = 0; i < samples.length; i++) {
                var s = samples[i];
                var o = transformRgb(s.in, p);
                var d0 = o[0] - s.out[0], d1 = o[1] - s.out[1], d2 = o[2] - s.out[2];
                e += d0 * d0 + d1 * d1 + d2 * d2;
            }
            return e;
        };
        var res = coordinateDescent(INIT, RANGES, evalFn, { steps: [16, 4, 1], maxRounds: 60 });
        return {
            params: res.params,
            rmse: Math.sqrt(res.err / (samples.length * 3)),
            error: res.err,
            samples: samples.length
        };
    }

    return {
        parseCube: parseCube,
        transformRgb: transformRgb,
        fit: fit,
        RANGES: RANGES,
        INIT: INIT
    };
})();
