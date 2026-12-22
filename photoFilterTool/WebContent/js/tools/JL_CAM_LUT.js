/*
 * JL_CAM_LUT.js — .cube 3D LUT → JL 相机 7 滑块拟合算法
 *
 * 输入：.cube 文本
 * 输出：JL 相机 7 个颜色滑块的最佳拟合值
 *   { brightness, contrast, saturation, hue, gammaR, gammaG, gammaB }
 *   （数值为滑块实际值：contrast 0-2、saturation 0-4、gamma 0.1-2 …）
 *
 * 思路（坐标下降 / coordinate descent）：
 *   1. parseCube(text)        解析 .cube → N×N×N RGB 查找表
 *   2. makeSamples(lut, 13)   在 13×13×13 的输入颜色网格上采样
 *   3. makeApply(p)           用 JL 相机的完整管线预测某个颜色的输出
 *        inverse_gamma → CC 矩阵 → 固定 gamma 表 → 每通道 segD LUT
 *   4. coordinateDescent()    逐个滑块尝试调整，最小化与 LUT 的平方误差
 *
 * 依赖：window.V105Filters（JL_CAM_Tool_filters.js，提供 makeCCMatrix /
 *       makeSegDLookupTable / gamma_table）。
 */
window.JL_CAM_LUT = (function () {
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

    /* ======================= JL 相机管线 ======================= */

    // 逆 gamma LUT（对应 JL preprocessImage 的 applyInverseGammaTableRGBA），缓存 256 项
    var invGammaCache = null;
    function invGammaLUT() {
        if (invGammaCache) return invGammaCache;
        var gt = window.V105Filters.gamma_table;
        var inv = new Uint8Array(256);
        for (var v = 0; v < 256; v++) {
            var left = 0, right = 1023, best = 0, bestDiff = 0xFFFF;
            while (left <= right) {
                var mid = (left + right) >> 1;
                var gv = gt[mid] >> 8;
                var d = Math.abs(gv - v);
                if (d < bestDiff) { bestDiff = d; best = mid; }
                if (gv < v) left = mid + 1; else right = mid - 1;
            }
            inv[v] = best >> 2;
        }
        invGammaCache = inv;
        return inv;
    }

    // 返回一个 (rgb)->rgb 的函数：inverse_gamma → 矩阵 → 固定 gamma → segD LUT
    function makeApply(p) {
        var V = window.V105Filters;
        var gt = V.gamma_table;
        var inv = invGammaLUT();
        var matrix = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
        V.makeCCMatrix(p.saturation, p.hue, matrix);
        var segD = Array.from({ length: 256 }, function () { return [0, 0, 0]; });
        V.makeSegDLookupTable(p.brightness, p.contrast, p.gammaR, p.gammaG, p.gammaB, segD);
        return function (rgb) {
            var r0 = inv[rgb[0] | 0], g0 = inv[rgb[1] | 0], b0 = inv[rgb[2] | 0];
            var r = matrix[0][0] * r0 + matrix[0][1] * g0 + matrix[0][2] * b0;
            var g = matrix[1][0] * r0 + matrix[1][1] * g0 + matrix[1][2] * b0;
            var b = matrix[2][0] * r0 + matrix[2][1] * g0 + matrix[2][2] * b0;
            r = Math.max(0, Math.min(255, r));
            g = Math.max(0, Math.min(255, g));
            b = Math.max(0, Math.min(255, b));
            r = (gt[Math.min(1023, Math.floor(r * 1023 / 255))] >> 8) & 0xFF;
            g = (gt[Math.min(1023, Math.floor(g * 1023 / 255))] >> 8) & 0xFF;
            b = (gt[Math.min(1023, Math.floor(b * 1023 / 255))] >> 8) & 0xFF;
            return [segD[r][0], segD[g][1], segD[b][2]];
        };
    }

    /* ======================= 拟合 ======================= */

    // 搜索用整数域：contrast / saturation / gamma 用 ×100 定点
    var RANGES = {
        brightness: [-255, 255],
        contrast: [0, 200],    // ×100
        saturation: [0, 400],  // ×100
        hue: [0, 360],
        gammaR: [10, 200],     // ×100
        gammaG: [10, 200],
        gammaB: [10, 200]
    };
    var INIT = { brightness: 0, contrast: 100, saturation: 100, hue: 0, gammaR: 100, gammaG: 100, gammaB: 100 };

    // 输入 .cube 文本；返回 { params, rmse, error, samples }，params 为真实滑块值
    function fit(text, opts) {
        opts = opts || {};
        var lut = parseCube(text);
        var samples = makeSamples(lut, opts.grid || 13);
        var evalFn = function (p) {
            var real = {
                brightness: p.brightness,
                contrast: p.contrast / 100,
                saturation: p.saturation / 100,
                hue: p.hue,
                gammaR: p.gammaR / 100,
                gammaG: p.gammaG / 100,
                gammaB: p.gammaB / 100
            };
            var apply = makeApply(real);
            var e = 0;
            for (var i = 0; i < samples.length; i++) {
                var s = samples[i];
                var o = apply(s.in);
                var d0 = o[0] - s.out[0], d1 = o[1] - s.out[1], d2 = o[2] - s.out[2];
                e += d0 * d0 + d1 * d1 + d2 * d2;
            }
            return e;
        };
        var res = coordinateDescent(INIT, RANGES, evalFn, { steps: [16, 4, 1], maxRounds: 60 });
        var q = res.params;
        return {
            params: {
                brightness: q.brightness,
                contrast: q.contrast / 100,
                saturation: q.saturation / 100,
                hue: q.hue,
                gammaR: q.gammaR / 100,
                gammaG: q.gammaG / 100,
                gammaB: q.gammaB / 100
            },
            rmse: Math.sqrt(res.err / (samples.length * 3)),
            error: res.err,
            samples: samples.length
        };
    }

    return {
        parseCube: parseCube,
        makeApply: makeApply,
        fit: fit,
        RANGES: RANGES,
        INIT: INIT
    };
})();
