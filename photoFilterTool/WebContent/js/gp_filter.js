/**************************************************************************
 * gp_filter.js  (GPCV2247 DIY filter - CCM color path)
 *
 * Color adjustment is a user 3x3 RGB matrix ("tweak"), folded onto the
 * sensor's base RGB->YUV matrix in firmware:
 *   hw CCM = quantize(M_tweak x M_base)     (3.6 fixed, x64)
 *   Y' = ylut[Y]                            (lum + contrast, unchanged)
 * lum/contrast stay in the y_lut; hue/sat/rgb-gain sliders compose into
 * M_tweak exactly (no least-squares approximation): the device pipeline
 * applies the folded matrix in one pass, the PC preview applies the tweak
 * in RGB then its BT.601 base (pre-existing base approximation; delta
 * rendering against tagged recordings stays consistent).
 *
 * All composition math is INTEGER (Q15 sin/cos, Q16 matrix), bit-mirrored
 * by sino/src/sino_filter.c diy_sliders_to_cc(). The legacy SatHue fit
 * path (FIT_V1/V2) is kept ONLY to invert old fv=1/2 CS8F recordings.
 *
 * Works in browser (window.GPFilter) and node (module.exports).
 **************************************************************************/
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.GPFilter = factory();
    }
}(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    var FLT_ONE = 65536;

    /* C int division: truncate toward zero */
    function tdiv(a, b) {
        var q = a / b;
        return q < 0 ? Math.ceil(q) : Math.floor(q);
    }

    function trunc0(v) {
        return v < 0 ? Math.ceil(v) : Math.floor(v);
    }

    /* C arithmetic >> 16 on long long: floor */
    function shr16(v) {
        return Math.floor(v / 65536);
    }

    function clamp(v, lo, hi) {
        return v < lo ? lo : (v > hi ? hi : v);
    }

    /* sin Q15 table, 0..90 degree step 1 (same as firmware) */
    var SIN_TAB = [
        0,572,1144,1715,2286,2856,3425,3993,4560,5126,5690,6252,6813,7371,7927,8481,
        9032,9580,10126,10668,11207,11743,12275,12803,13328,13848,14365,14876,15384,15886,16384,16877,
        17364,17847,18324,18795,19261,19720,20174,20622,21063,21498,21926,22348,22763,23170,23571,23965,
        24351,24730,25102,25466,25822,26170,26510,26842,27166,27482,27789,28088,28378,28660,28932,29197,
        29452,29698,29935,30163,30382,30592,30792,30983,31164,31336,31499,31651,31795,31928,32052,32166,
        32270,32365,32449,32524,32588,32643,32688,32723,32748,32763,32768
    ];

    /* quadrant-reduced, |deg| <= 180. Mirror: sino_filter.c diy_sin_q15 */
    function sinQ15(deg) {
        var neg = false, a;
        if (deg < 0) { neg = true; deg = -deg; }
        a = deg;
        if (a > 90) a = 180 - a;
        return neg ? -SIN_TAB[a] : SIN_TAB[a];
    }

    function cosQ15(deg) {
        if (deg < 0) deg = -deg;
        if (deg <= 90) return SIN_TAB[90 - deg];
        return -SIN_TAB[deg - 90];
    }

    /* channel gain Q16 (legacy mapping, kept for slider compose) */
    function chGainQ16(gain) {
        if (gain < 0) {
            return tdiv((100 + gain) * 65536, 100);
        }
        return 65536 + tdiv(gain * 3 * 65536, 200);
    }

    /* saturation factor Q16: sat<0 (100+sat)/100 ; sat>0 1+3*sat/100 */
    function satFactorQ16(sat) {
        sat = clamp(sat | 0, -100, 50);
        if (sat < 0) return tdiv((100 + sat) * 65536, 100);
        return 65536 + tdiv(sat * 3 * 65536, 100);
    }

    /**********************************************************************
     * slider -> tweak matrix composition (Q16 integer, mirror of
     * firmware diy_sliders_to_cc)
     *
     * M = Sat(sat) x Rot(hue) x Diag(gr,gg,gb)
     *
     * Rot: Rodrigues rotation about the gray axis (NT tool formula),
     * Q16 constants derived from the exact decimals, sin/cos from the
     * Q15 table (x2 -> Q16).
     *********************************************************************/
    var LUMA_Q16 = [19595, 38470, 7471]; /* 0.299 0.587 0.114 */

    /* Exact Rodrigues rotation about the gray axis (k = (1,1,1)/sqrt(3)):
     * R = c*I + s*[k]x + ((1-c)/3)*J.  Preserves luma and saturation, so
     * hue 180 on pure blue lands on full-brightness yellow.  Q16 constants:
     * 1/3 -> 21845, 1/sqrt(3) -> 37837. Mirror: firmware diy_rot_matrix(). */
    var ROTK_Q16 = 21845;
    var ROTS_Q16 = 37837;

    function rotMatrixQ16(hue) {
        hue = clamp(hue | 0, -180, 180);
        var c = cosQ15(hue) * 2;
        var s = sinQ15(hue) * 2;
        var q = tdiv((65536 - c) * ROTK_Q16, 65536);
        var sp = tdiv(s * ROTS_Q16, 65536);
        return [
            c + q,   -sp + q,   sp + q,
            sp + q,   c + q,   -sp + q,
            -sp + q,  sp + q,   c + q
        ];
    }

    function satMatrixQ16(sat) {
        var f = satFactorQ16(sat);
        var out = new Array(9);
        for (var i = 0; i < 3; i++) {
            for (var j = 0; j < 3; j++) {
                out[i * 3 + j] = tdiv((65536 - f) * LUMA_Q16[j], 65536) + (i === j ? f : 0);
            }
        }
        return out;
    }

    /* 3x3 Q16 multiply: C = tdiv(A*B, 65536) elementwise */
    function matMulQ16(a, b) {
        var out = new Array(9);
        for (var i = 0; i < 3; i++) {
            for (var j = 0; j < 3; j++) {
                var s = 0;
                for (var k = 0; k < 3; k++) {
                    s += tdiv(a[i * 3 + k] * b[k * 3 + j], 65536);
                }
                out[i * 3 + j] = s;
            }
        }
        return out;
    }

    /* compose slider params -> tweak matrix, quantized to hw 3.6 (x64) */
    function slidersToCc(p) {
        var sat = satMatrixQ16(p.sat);
        var rot = rotMatrixQ16(p.hue);
        var d = [chGainQ16(p.rgain), chGainQ16(p.ggain), chGainQ16(p.bgain)];
        var m = matMulQ16(matMulQ16(sat, rot), [
            d[0], 0, 0,
            0, d[1], 0,
            0, 0, d[2]
        ]);
        var cc = new Array(9);
        for (var i = 0; i < 9; i++) {
            cc[i] = clamp(trunc0(tdiv(m[i] * 64, 65536) + 0.5), -512, 511);
        }
        return cc;
    }

    /* invert the slider->cc composition: find slider values whose composed
     * matrix equals the given cc (coordinate descent over the 5 sliders).
     * Matrices saved by this tool decompose EXACTLY (err 0); foreign
     * matrices fall back to the nearest approximation (err > 0).
     * Returns {sliders: {...}, err: int}. */
    function ccToSliders(cc) {
        var ranges = { sat: [-100, 50], hue: [-180, 180],
                       rgain: [-100, 100], ggain: [-100, 100], bgain: [-100, 100] };
        var keys = ['sat', 'hue', 'rgain', 'ggain', 'bgain'];
        function errOf(p) {
            var c = slidersToCc(p);
            var e = 0;
            for (var i = 0; i < 9; i++) e += Math.abs(c[i] - cc[i]);
            return e;
        }
        function descend(init) {
            var cur = { sat: init.sat, hue: init.hue,
                        rgain: init.rgain, ggain: init.ggain, bgain: init.bgain };
            var bestErr = errOf(cur);
            var steps = [32, 8, 2, 1];
            for (var s = 0; s < steps.length; s++) {
                var improved = true, rounds = 0;
                while (improved && rounds < 60) {
                    improved = false;
                    rounds++;
                    for (var k = 0; k < keys.length; k++) {
                        var key = keys[k];
                        for (var d = -1; d <= 1; d += 2) {
                            var trial = { sat: cur.sat, hue: cur.hue,
                                          rgain: cur.rgain, ggain: cur.ggain, bgain: cur.bgain };
                            trial[key] = clamp(trial[key] + d * steps[s],
                                               ranges[key][0], ranges[key][1]);
                            if (trial[key] === cur[key]) continue;
                            var e = errOf(trial);
                            if (e < bestErr) {
                                cur = trial;
                                bestErr = e;
                                improved = true;
                            }
                        }
                    }
                }
                if (bestErr === 0) break;
            }
            return { sliders: cur, err: bestErr };
        }
        /* multi-start: hue is weakly observable at extreme saturation, so
         * seed several hue values and keep the best result */
        var best = descend({ sat: 0, hue: 0, rgain: 0, ggain: 0, bgain: 0 });
        var seeds = [90, -90, 180, -50, 50];
        for (var si = 0; si < seeds.length && best.err > 0; si++) {
            var r = descend({ sat: 0, hue: seeds[si], rgain: 0, ggain: 0, bgain: 0 });
            if (r.err < best.err) best = r;
        }
        /* +180 and -180 compose to the IDENTICAL matrix (sin=0, cos=-1);
         * the descent walks negative first (d=-1 is tried before +1), so
         * normalize the representation to +180 for UI consistency */
        if (best.sliders.hue === -180) best.sliders.hue = 180;
        return best;
    }

    var CC_IDENTITY = [64, 0, 0, 0, 64, 0, 0, 0, 64];

    function ccIsIdentity(cc) {
        for (var i = 0; i < 9; i++) {
            if (cc[i] !== CC_IDENTITY[i]) return false;
        }
        return true;
    }

    /**********************************************************************
     * BT.601 full range, Q8 (same as camera pipeline convention)
     *********************************************************************/
    function yuv2rgb(y, u, v) {
        var ud = u - 128, vd = v - 128;
        return [
            clamp(y + ((359 * vd) >> 8), 0, 255),
            clamp(y + ((-88 * ud - 183 * vd) >> 8), 0, 255),
            clamp(y + ((454 * ud) >> 8), 0, 255)
        ];
    }

    function rgb2yuv(r, g, b) {
        return [
            clamp(((77 * r + 150 * g + 29 * b) >> 8), 0, 255),
            clamp((((-38 * r - 74 * g + 112 * b) >> 8) + 128), 0, 255),
            clamp((((157 * r - 131 * g - 26 * b) >> 8) + 128), 0, 255)
        ];
    }

    /**********************************************************************
     * new CCM path
     *********************************************************************/
    function normalizeParam2(param) {
        var p = {
            lum: clamp(param.lum | 0, -150, 150),
            contrast: clamp(param.contrast | 0, -50, 100),
            cc: null,
            base: null   /* [uo,vo,su,sv,nuo,nvo,nsu,nsv] or null */
        };
        if (param.base && param.base.length === 8) {
            var b = [];
            for (var i = 0; i < 8; i++) b.push(param.base[i] | 0);
            b[0] = clamp(b[0], -128, 127); b[1] = clamp(b[1], -128, 127);
            b[2] = clamp(b[2], 0, 255);    b[3] = clamp(b[3], 0, 255);
            b[4] = clamp(b[4], -128, 127); b[5] = clamp(b[5], -128, 127);
            b[6] = clamp(b[6], 0, 255);    b[7] = clamp(b[7], 0, 255);
            p.base = b;
        }
        if (param.cc) {
            var cc = [];
            for (var i = 0; i < 9; i++) {
                cc.push(clamp(param.cc[i] | 0, -512, 511));
            }
            p.cc = cc;
        } else {
            p.cc = slidersToCc({
                sat: clamp(param.sat | 0, -100, 50),
                hue: clamp(param.hue | 0, -180, 180),
                rgain: clamp(param.rgain | 0, -100, 100),
                ggain: clamp(param.ggain | 0, -100, 100),
                bgain: clamp(param.bgain | 0, -100, 100)
            });
        }
        return p;
    }

    /* y_lut: identity base + lum/contrast compose (mirror diy_build_ylut) */
    function buildYlut(lum, contrast) {
        var b16, c16;
        if (lum < 0) {
            b16 = 65536 + tdiv(lum * 2 * 65536, 750);
        } else {
            b16 = 65536 + tdiv(lum * 88 * 65536, 15000);
        }
        if (contrast < 0) {
            c16 = 65536 + tdiv(contrast * 65536, 250);
        } else {
            c16 = 65536 + tdiv(contrast * 65536, 200);
        }
        var ylut = new Uint8Array(256);
        for (var i = 0; i < 256; i++) {
            var t = (i * b16 + 32768) >> 16;
            var y = (((t - 128) * c16 + 32768) >> 16) + 128;
            ylut[i] = clamp(y, 0, 255);
        }
        return ylut;
    }

    /* Precompute {cc, ccF, ylut} for the new path. null = identity.
     * 2026-12-02: the tool applies cc DIRECTLY on display rgb (cc x photo).
     * The firmware was changed to fold hw = cc x base (was base x cc), so
     * camera out = cc x base x sensor = cc x photo - identical to this
     * direct application, both forward and delta. No conjugation needed. */
    function precomputeCc(param) {
        var p = normalizeParam2(param);
        if (p.lum === 0 && p.contrast === 0 && ccIsIdentity(p.cc)) {
            return null;
        }
        var ccF = [];
        for (var i = 0; i < 9; i++) ccF.push(p.cc[i] / 64.0);
        return { cc: p.cc, ccF: ccF, ylut: buildYlut(p.lum, p.contrast),
                 base: p.base, param: p };
    }

    function applyCcToRgb(t, r, g, b) {
        var m = t.ccF;
        return [
            clamp(Math.round(m[0] * r + m[1] * g + m[2] * b), 0, 255),
            clamp(Math.round(m[3] * r + m[4] * g + m[5] * b), 0, 255),
            clamp(Math.round(m[6] * r + m[7] * g + m[8] * b), 0, 255)
        ];
    }

    /* SAT-level base color (day values for preview): UV affine
     * u' = clamp(128 + ((du*su)>>5) + uo), mirror of the SatHue stage
     * with identity hue matrix. du*su <= 128*255 fits int32.
     * A zero scale means "unknown/bypass" (ANA/VTG day signatures are 0 -
     * their color comes from the special mode/CCM, not the SatHue stage):
     * keep the chroma instead of crushing it to 128+offset. */
    function applyBaseYuv(yuv, base) {
        var du = yuv[1] - 128, dv = yuv[2] - 128;
        var u = (base[2] > 0) ? clamp(128 + ((du * base[2]) >> 5) + base[0], 0, 255) : yuv[1];
        var v = (base[3] > 0) ? clamp(128 + ((dv * base[3]) >> 5) + base[1], 0, 255) : yuv[2];
        return [yuv[0], u, v];
    }

    /* filter one pixel in the new pipeline */
    function filterRgbCc(t, r, g, b) {
        var rgb = applyCcToRgb(t, r, g, b);
        var yuv = rgb2yuv(rgb[0], rgb[1], rgb[2]);
        if (t.base) yuv = applyBaseYuv(yuv, t.base);
        return yuv2rgb(t.ylut[yuv[0]], yuv[1], yuv[2]);
    }

    function applyCore(yuvFn, data, width, height) {
        function filtRgb(r, g, b) {
            var yuv = rgb2yuv(r, g, b);
            var o = yuvFn(yuv[0], yuv[1], yuv[2]);
            return yuv2rgb(o[0], o[1], o[2]);
        }
        for (var idx = 0; idx < width * height * 4; idx += 4) {
            var o = filtRgb(data[idx], data[idx + 1], data[idx + 2]);
            data[idx] = o[0]; data[idx + 1] = o[1]; data[idx + 2] = o[2];
        }
    }

    /* Apply filter on an RGBA ImageData-like object in place (new path):
     * rgb -> tweak(CCM) -> rgb2yuv -> y_lut -> yuv2rgb, single pass. */
    function applyToRGBA(t, data, width, height) {
        if (!t) return;     /* identity -> bypass */
        for (var idx = 0; idx < width * height * 4; idx += 4) {
            var o = filterRgbCc(t, data[idx], data[idx + 1], data[idx + 2]);
            data[idx] = o[0]; data[idx + 1] = o[1]; data[idx + 2] = o[2];
        }
    }

    /**********************************************************************
     * LEGACY path (SatHue UV-affine, fit v1/v2): kept ONLY to invert old
     * fv=1/2 CS8F recordings for delta preview. Never used forward.
     *********************************************************************/

    /* legacy rgb gain -> UV tilt constants (fit v1 = plain LSQ, fit v2 =
     * cross-penalized; see backup_v9/fit_v2.py). Used only to invert old
     * recordings. Mirror: firmware backup (pre-CCM sino_filter.c). */
    var FIT_V2 = [
        [  5869, 17085, 42582],
        [-10368,  6508,  3860],
        [-13732, 24569, -10837],
        [ 49235, 14158,  2143]
    ];
    var FIT_V1 = [
        [  5265, 17809, 42477],
        [-12971, 20487, -7515],
        [-15598, 22505, -6904],
        [ 38427, 25886,  1221]
    ];

    function normalizeParam(param) {
        return {
            lum:      clamp(param.lum | 0, -150, 150),
            contrast: clamp(param.contrast | 0, -50, 100),
            rgain:    clamp(param.rgain | 0, -100, 100),
            ggain:    clamp(param.ggain | 0, -100, 100),
            bgain:    clamp(param.bgain | 0, -100, 100),
            hue:      clamp(param.hue | 0, -180, 180),
            sat:      clamp(param.sat | 0, -100, 50)
        };
    }

    /* legacy precompute: SatHue hw registers + y_lut */
    function precomputeLegacy(param, fitVer) {
        var p = normalizeParam(param);
        var fit = (fitVer === 1) ? FIT_V1 : FIT_V2;

        if (p.lum === 0 && p.contrast === 0 && p.rgain === 0 && p.ggain === 0 &&
            p.bgain === 0 && p.hue === 0 && p.sat === 0) {
            return null;
        }

        var kr = chGainQ16(p.rgain), kg = chGainQ16(p.ggain), kb = chGainQ16(p.bgain);
        var al = shr16(fit[0][0] * kr + fit[0][1] * kg + fit[0][2] * kb);
        var be = shr16(fit[1][0] * kr + fit[1][1] * kg + fit[1][2] * kb);
        var ga = shr16(fit[2][0] * kr + fit[2][1] * kg + fit[2][2] * kb);
        var de = shr16(fit[3][0] * kr + fit[3][1] * kg + fit[3][2] * kb);

        var cos16 = cosQ15(p.hue) * 2;
        var sin16 = sinQ15(p.hue) * 2;

        function toHw(coefQ16) {
            return clamp((coefQ16 * 64 + 32768) >> 16, -127, 127);
        }
        var uc = toHw(shr16(cos16 * al - sin16 * ga));
        var us = toHw(shr16(sin16 * de - cos16 * be));
        var vs = toHw(shr16(sin16 * al + cos16 * ga));
        var vc = toHw(shr16(cos16 * de + sin16 * be));

        var f16;
        if (p.sat < 0) {
            f16 = tdiv((100 + p.sat) * 65536, 100);
        } else {
            f16 = 65536 + tdiv(p.sat * 3 * 65536, 100);
        }

        return { uc: uc, us: us, vs: vs, vc: vc, f: f16,
                 ylut: buildYlut(p.lum, p.contrast), param: p };
    }

    function chromaMapOfLegacy(t) {
        if (!t) return [1, 0, 0, 1];
        var s = t.f / (64 * FLT_ONE);
        return [s * t.uc, -s * t.us, s * t.vs, s * t.vc];
    }

    /**********************************************************************
     * delta transforms
     *********************************************************************/

    /* invert a monotonic y_lut by nearest match */
    function invertYlut(ylut) {
        var inv = new Uint8Array(256), y, i;
        for (y = 0; y < 256; y++) {
            var best = 0x7fffffff, y0 = 0;
            for (i = 0; i < 256; i++) {
                var d = ylut[i] - y;
                if (d < 0) d = -d;
                if (d < best) { best = d; y0 = i; }
            }
            inv[y] = y0;
        }
        return inv;
    }

    /* generic param equality */
    function paramsEqual(A, B) {
        return A.lum === B.lum && A.contrast === B.contrast &&
               A.sat === B.sat && A.hue === B.hue &&
               A.rgain === B.rgain && A.ggain === B.ggain && A.bgain === B.bgain;
    }

    /* ---- new-path (CCM) delta: invert tweak A, apply tweak B ----
     * Recorded frame: YUV(CCM_A(rgb0)) with ylutA on Y.
     *   1. undo ylutA on Y                      (restore pre-lut rgb)
     *   2. deltaM = M_B x M_A^-1 in RGB         (swap tweak)
     *   3. re-derive Y, apply ylutB             (target lum/contrast)
     */
    function invert3(m) {
        var det = m[0] * (m[4] * m[8] - m[5] * m[7])
                - m[1] * (m[3] * m[8] - m[5] * m[6])
                + m[2] * (m[3] * m[7] - m[4] * m[6]);
        if (det > -1e-9 && det < 1e-9) return null;
        return [
            ( m[4] * m[8] - m[5] * m[7]) / det,
            (-(m[1] * m[8] - m[2] * m[7])) / det,
            ( m[1] * m[5] - m[2] * m[4]) / det,
            (-(m[3] * m[8] - m[5] * m[6])) / det,
            ( m[0] * m[8] - m[2] * m[6]) / det,
            (-(m[0] * m[5] - m[2] * m[3])) / det,
            ( m[3] * m[7] - m[4] * m[6]) / det,
            (-(m[0] * m[7] - m[1] * m[6])) / det,
            ( m[0] * m[4] - m[1] * m[3]) / det
        ];
    }

    function mat3Mul(a, b) {
        var out = new Array(9);
        for (var i = 0; i < 3; i++) {
            for (var j = 0; j < 3; j++) {
                out[i * 3 + j] = a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] +
                                 a[i * 3 + 2] * b[6 + j];
            }
        }
        return out;
    }

    function baseEq(a, b) {
        if (!a && !b) return true;
        if (!a || !b) return false;
        for (var i = 0; i < 8; i++) if (a[i] !== b[i]) return false;
        return true;
    }

    function precomputeDeltaCc(fromP, toP) {
        var A = normalizeParam2(fromP);
        var B = normalizeParam2(toP);
        if (paramsEqual(A, B) && ccEq(A.cc, B.cc) && baseEq(A.base, B.base)) return null;

        var tA = precomputeCc(A);
        var tB = precomputeCc(B);
        if (!tA && !tB) return null;

        var lutInvA = tA ? invertYlut(tA.ylut) : null;
        var m;
        if (!tA) {
            m = tB.ccF;
        } else {
            var invA = invert3(tA.ccF);
            m = invA ? mat3Mul(tB ? tB.ccF : [
                1, 0, 0, 0, 1, 0, 0, 0, 1
            ], invA) : (tB ? tB.ccF : [
                1, 0, 0, 0, 1, 0, 0, 0, 1
            ]);
        }
        /* identical base signatures (the common case: reference frame and
         * target carry the SAME slot base, e.g. a plain ANA/VTG recording
         * whose day scales are 0) must be an EXACT passthrough - running
         * inverse-then-forward would only add rounding noise, and the
         * zero-scale guard makes the round trip non-identity */
        var sameBase = baseEq(A.base, B.base);
        return { lutInvA: lutInvA, lutB: tB ? tB.ylut : null, m: m,
                 baseA: sameBase ? null : A.base,
                 baseB: sameBase ? null : B.base, _legacy: false };
    }

    function ccEq(a, b) {
        for (var i = 0; i < 9; i++) if (a[i] !== b[i]) return false;
        return true;
    }

    function filterRgbDeltaCc(t, r, g, b) {
        var yuv = rgb2yuv(r, g, b);
        /* undo the recorded base-color affine on chroma (day values) */
        var u = yuv[1], v = yuv[2];
        if (t.baseA) {
            /* undo the recorded base-color affine on chroma (day values);
             * a zero scale means "unknown/uncolored" (e.g. ANA's day
             * signature) - keep the recorded chroma instead of zeroing it */
            var du = (t.baseA[2] > 0) ? tdiv(((u - 128 - t.baseA[0]) << 5), t.baseA[2]) : (u - 128);
            var dv = (t.baseA[3] > 0) ? tdiv(((v - 128 - t.baseA[1]) << 5), t.baseA[3]) : (v - 128);
            u = clamp(128 + du, 0, 255);
            v = clamp(128 + dv, 0, 255);
        }
        var y0 = t.lutInvA ? t.lutInvA[yuv[0]] : yuv[0];
        var rgb = yuv2rgb(y0, u, v);
        var m = t.m;
        var r2 = clamp(Math.round(m[0] * rgb[0] + m[1] * rgb[1] + m[2] * rgb[2]), 0, 255);
        var g2 = clamp(Math.round(m[3] * rgb[0] + m[4] * rgb[1] + m[5] * rgb[2]), 0, 255);
        var b2 = clamp(Math.round(m[6] * rgb[0] + m[7] * rgb[1] + m[8] * rgb[2]), 0, 255);
        var yuv2 = rgb2yuv(r2, g2, b2);
        if (t.baseB) yuv2 = applyBaseYuv(yuv2, t.baseB);
        var y2 = t.lutB ? t.lutB[yuv2[0]] : yuv2[0];
        return yuv2rgb(y2, yuv2[1], yuv2[2]);
    }

    function applyDeltaCcToRGBA(t, data, width, height) {
        if (!t) return;
        for (var idx = 0; idx < width * height * 4; idx += 4) {
            var o = filterRgbDeltaCc(t, data[idx], data[idx + 1], data[idx + 2]);
            data[idx] = o[0]; data[idx + 1] = o[1]; data[idx + 2] = o[2];
        }
    }

    /* ---- legacy delta (YUV domain) for old fv=1/2 recordings ---- */
    function precomputeDeltaLegacy(fromP, toP) {
        var A = fromP ? normalizeParam(fromP) : null;
        var B = normalizeParam(toP);
        if (A && paramsEqual(A, B)) return null;   /* sliders == tag params */

        var tA = A ? precomputeLegacy(A, fromP._fitVer) : null;
        var tB = precomputeLegacy(B, 2);
        if (!tA && !tB) return null;

        var lut = new Uint8Array(256), y, i;
        for (y = 0; y < 256; y++) {
            var y0 = y;
            if (tA) {
                var best = 0x7fffffff;
                for (i = 0; i < 256; i++) {
                    var d = tA.ylut[i] - y;
                    if (d < 0) d = -d;
                    if (d < best) { best = d; y0 = i; }
                }
            }
            lut[y] = tB ? tB.ylut[y0] : y0;
        }

        var MA = chromaMapOfLegacy(tA), MB = chromaMapOfLegacy(tB);
        var det = MA[0] * MA[3] - MA[1] * MA[2];
        var m;
        if (det > -1e-6 && det < 1e-6) {
            m = MB;
        } else {
            var ia = MA[3] / det, ib = -MA[1] / det,
                ic = -MA[2] / det, id = MA[0] / det;
            m = [
                MB[0] * ia + MB[1] * ic, MB[0] * ib + MB[1] * id,
                MB[2] * ia + MB[3] * ic, MB[2] * ib + MB[3] * id
            ];
        }
        return { ylut: lut, m: m, _legacy: true };
    }

    function filterYuvDeltaLegacy(t, y, u, v) {
        var du = u - 128, dv = v - 128;
        return [
            t.ylut[y],
            clamp(Math.round(128 + t.m[0] * du + t.m[1] * dv), 0, 255),
            clamp(Math.round(128 + t.m[2] * du + t.m[3] * dv), 0, 255)
        ];
    }

    function applyDeltaLegacyToRGBA(t, data, width, height) {
        if (!t) return;
        applyCore(function (y, u, v) { return filterYuvDeltaLegacy(t, y, u, v); },
            data, width, height);
    }

    /* unified delta entry: legacy tag params (with _fitVer 1/2) use the old
     * YUV-domain inverse; fv=3/new-format params use the CCM inverse. The
     * returned object carries _legacy; applyDeltaToRGBA dispatches on it. */
    function precomputeDelta(fromP, toP) {
        if (fromP && fromP._fitVer && fromP._fitVer < 3 && !fromP.cc) {
            return precomputeDeltaLegacy(fromP, toP);
        }
        return precomputeDeltaCc(fromP, toP);
    }

    function applyDeltaToRGBA(t, data, width, height) {
        if (!t) return;
        if (t._legacy) applyDeltaLegacyToRGBA(t, data, width, height);
        else applyDeltaCcToRGBA(t, data, width, height);
    }

    /**********************************************************************
     * .flt text <-> param
     *
     * v2 format (exported):
     *   lum:0 / contrast:0 / cc0:64 ... cc8:64   (cc = 3x3 RGB tweak, x64)
     * legacy format (accepted on load):
     *   lum/contrast/rgain/ggain/bgain/hue/sat  -> converted via slidersToCc
     *********************************************************************/
    function exportFlt(param) {
        var p = normalizeParam2(param);
        var s = '\nlum:' + p.lum + '\ncontrast:' + p.contrast + '\n';
        for (var i = 0; i < 9; i++) {
            s += 'cc' + i + ':' + p.cc[i] + '\n';
        }
        if (p.base) {
            var bk = ['uo', 'vo', 'su', 'sv', 'nuo', 'nvo', 'nsu', 'nsv'];
            for (i = 0; i < 8; i++) {
                s += bk[i] + ':' + p.base[i] + '\n';
            }
        }
        /* UI slider metadata (display-only round-trip): lets the tool show
         * the EXACT design sliders on import instead of a lossy cc->slider
         * inverse fit. The camera ignores these (cc stays authoritative)
         * and carries them into the CS8F tag unchanged. */
        if (param.sat !== undefined && param.hue !== undefined &&
            param.rgain !== undefined && param.ggain !== undefined &&
            param.bgain !== undefined) {
            s += 'sat:' + (param.sat | 0) + '\n';
            s += 'hue:' + (param.hue | 0) + '\n';
            s += 'rg:' + (param.rgain | 0) + '\n';
            s += 'gg:' + (param.ggain | 0) + '\n';
            s += 'bg:' + (param.bgain | 0) + '\n';
        }
        return s;
    }

    /* a fully-monochrome base signature (near-zero sat scales on BOTH day
     * and night, i.e. the BW slot's own signature) must not force the
     * preview to B&W: DIY on BW starts from the color original. A slot like
     * ANA may have zero DAY scales (its color comes from the special mode)
     * while its NIGHT signature carries the look - keep those. */
    function isMonoBase(base) {
        return base && base[2] < 8 && base[3] < 8 && base[6] < 8 && base[7] < 8;
    }

    function parseFlt(text) {
        var lines = String(text).split('\n');
        var sliders = { lum: 0, contrast: 0, sat: 0, hue: 0,
                        rgain: 0, ggain: 0, bgain: 0 };
        var cc = new Array(9);
        var base = new Array(8);
        var gotSlider = 0, gotCc = 0, gotBase = 0, gotMeta = 0, gotSatHue = 0, i;
        for (i = 0; i < 9; i++) cc[i] = null;
        for (i = 0; i < 8; i++) base[i] = null;

        for (i = 0; i < lines.length; i++) {
            var line = lines[i].trim();
            var pos = line.indexOf(':');
            if (pos <= 0) continue;
            var key = line.substring(0, pos).trim().toLowerCase();
            var val = parseInt(line.substring(pos + 1).trim(), 10);
            if (isNaN(val)) continue;
            if (key === 'lum' || key === 'contrast') {
                sliders[key] = val;
            } else if (key === 'sat' || key === 'hue' ||
                       key === 'rgain' || key === 'ggain' || key === 'bgain') {
                sliders[key] = val;
                gotSlider++;
                if (key === 'sat' || key === 'hue') gotSatHue++;
            } else if (key.length === 3 && key.substring(0, 2) === 'cc') {
                var idx = parseInt(key.substring(2), 10);
                if (idx >= 0 && idx < 9) {
                    cc[idx] = clamp(val, -512, 511);
                    gotCc++;
                }
            } else if (key === 'rg' || key === 'gg' || key === 'bg') {
                /* UI slider metadata (short keys, display-only) */
                sliders[{ rg: 'rgain', gg: 'ggain', bg: 'bgain' }[key]] = val;
                gotMeta++;
            } else {
                var bkeys = ['uo', 'vo', 'su', 'sv', 'nuo', 'nvo', 'nsu', 'nsv'];
                var bi = bkeys.indexOf(key);
                if (bi >= 0) {
                    base[bi] = (bi % 4 < 2) ? clamp(val, -128, 127) : clamp(val, 0, 255);
                    gotBase++;
                }
            }
        }

        var p = { lum: sliders.lum, contrast: sliders.contrast };
        /* slider metadata: when a cc matrix AND the original sliders are both
         * present, expose the sliders for exact display round-trip */
        if (gotCc > 0 && gotMeta === 3 && gotSatHue === 2) {
            p.sat = sliders.sat; p.hue = sliders.hue;
            p.rgain = sliders.rgain; p.ggain = sliders.ggain; p.bgain = sliders.bgain;
        }
        if (gotBase > 0) {
            var nb = [];
            var neutral = [0, 0, 32, 32, 0, 0, 32, 32];
            for (i = 0; i < 8; i++) nb.push(base[i] === null ? neutral[i] : base[i]);
            /* legacy-swap auto-fix: .flt files exported from PRE-FIX firmware
             * recordings carry the day/night base signature swapped (day scales
             * 0, night offsets 42 - the DSCF0093-era CS8F tag bug). recognise and
             * swap back. */
            if (nb[2] < 8 && nb[3] < 8 && (nb[4] !== 0 || nb[5] !== 0)) {
                nb = [nb[0], nb[1], nb[4], nb[5], nb[2], nb[3], nb[6], nb[7]];
            }
            if (!isMonoBase(nb)) p.base = nb;
        }
        if (gotCc > 0) {
            /* any missing cc entry falls back to identity */
            var arr = [];
            for (i = 0; i < 9; i++) arr.push(cc[i] === null ? CC_IDENTITY[i] : cc[i]);
            p.cc = arr;
        } else if (gotSlider > 0) {
            p.sat = sliders.sat; p.hue = sliders.hue;
            p.rgain = sliders.rgain; p.ggain = sliders.ggain; p.bgain = sliders.bgain;
        }
        return p;
    }

    /**********************************************************************
     * interpretability helpers (UI). All numbers come from the same
     * precomputeCc()/filterRgbCc() pipeline as the preview.
     *********************************************************************/
    var SWATCH_COLORS = [
        ['white', '白墙',   [255, 255, 255]],
        ['gray',  '灰墙',   [128, 128, 128]],
        ['sky',   '天空蓝', [120, 170, 230]],
        ['leaf',  '绿叶',   [90, 140, 60]],
        ['skin',  '肤色',   [210, 160, 130]],
        ['red',   '红色',   [200, 50, 55]]
    ];

    function chromaOf(rgb) {
        var yuv = rgb2yuv(rgb[0], rgb[1], rgb[2]);
        return [yuv[1] - 128, yuv[2] - 128];
    }

    function hueDeltaDeg(cb, ca) {
        var d = (Math.atan2(ca[1], ca[0]) - Math.atan2(cb[1], cb[0])) * 180 / Math.PI;
        while (d > 180) d -= 360;
        while (d < -180) d += 360;
        return d;
    }

    function describeEffects(param) {
        var t = precomputeCc(param);
        var out = { swatches: [], texts: {}, custom: !!param.cc };

        SWATCH_COLORS.forEach(function (sc) {
            var before = sc[2];
            var after = t ? filterRgbCc(t, before[0], before[1], before[2]) : before;
            var cb = chromaOf(before), ca = chromaOf(after);
            var mb = Math.sqrt(cb[0] * cb[0] + cb[1] * cb[1]);
            var ma = Math.sqrt(ca[0] * ca[0] + ca[1] * ca[1]);
            var dHue = null, dSat = null;
            if (mb >= 8) {
                dHue = Math.round(hueDeltaDeg(cb, ca));
                dSat = Math.round((ma / mb - 1) * 100);
            }
            out.swatches.push({ key: sc[0], label: sc[1], before: before, after: after,
                                dHue: dHue, dSat: dSat });
        });

        /* per-channel text: TRUE RGB gain now (CCM path), neutrals shift */
        [['rgain', '红'], ['ggain', '绿'], ['bgain', '蓝']].forEach(function (ch) {
            var v = (param[ch[0]] | 0);
            if (!v) return;
            var solo = { sat: 0, hue: 0, rgain: 0, ggain: 0, bgain: 0 };
            solo[ch[0]] = v;
            var t2 = precomputeCc(solo);
            if (!t2) return;
            var w = filterRgbCc(t2, 255, 255, 255);
            var cw = chromaOf(w);
            var dir = [];
            if (cw[0] < -8) dir.push('偏黄');
            if (cw[0] > 8) dir.push('偏蓝');
            if (cw[1] > 8) dir.push('偏红');
            if (cw[1] < -8) dir.push('偏青');
            var dirTxt = dir.length ? ('白墙' + dir.join('、')) : '白墙基本不变';
            var k = v > 0 ? (1 + v * 3 / 200) : ((100 + v) / 100);
            out.texts[ch[0]] = ch[1] + '色平衡 ' + (v > 0 ? '+' : '') + v +
                '：' + ch[1] + ' 通道 ×' + k.toFixed(2) +
                '（真 RGB 增益，CCM 实现），' + dirTxt;
        });
        if (out.custom) {
            out.texts.custom = '自定义 CCM 3×3 矩阵生效中（高级模式），滑块组合已停用';
        }
        return out;
    }

    /**********************************************************************
     * exports
     *********************************************************************/
    return {
        /* new CCM path */
        precompute: precomputeCc,
        applyToRGBA: applyToRGBA,
        filterRgb: filterRgbCc,
        slidersToCc: slidersToCc,
        ccToSliders: ccToSliders,
        precomputeDelta: precomputeDelta,
        applyDeltaToRGBA: applyDeltaToRGBA,
        normalizeParam: normalizeParam2,
        exportFlt: exportFlt,
        parseFlt: parseFlt,
        describeEffects: describeEffects,
        yuv2rgb: yuv2rgb,
        rgb2yuv: rgb2yuv,
        CC_IDENTITY: CC_IDENTITY,
        /* legacy (old-recording inversion only) */
        precomputeLegacy: precomputeLegacy,
        /* exposed for testing */
        _sinQ15: sinQ15,
        _cosQ15: cosQ15,
        _chGainQ16: chGainQ16,
        _satFactorQ16: satFactorQ16,
        _SIN_TAB: SIN_TAB,
        _FIT_V1: FIT_V1,
        _FIT_V2: FIT_V2
    };
}));
