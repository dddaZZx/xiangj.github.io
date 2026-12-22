/* Micro CS8 reference media reader.
 *
 * - Image files are used as-is (JPEG keeps its CS8F tag when present).
 * - Video files (mov / mp4 / avi): the FIRST frame is used.
 *     * Micro CS8 recordings are MJPEG-in-MOV: every frame is a complete
 *       baseline JPEG (FF D8 ... FF D9) inside the file.  The first such
 *       JPEG is sliced out directly, without decoding video or loading
 *       the whole file into memory.
 *     * Other video files (H.264 mp4 etc.) fall back to a <video> element
 *       and draw its first frame to a canvas.
 */
window.MicroMedia = (function () {
  'use strict';

  function isVideoFile(file) {
    var name = (file && file.name) || '';
    return (file && file.type && file.type.indexOf('video/') === 0) ||
      /\.(mov|mp4|avi|m4v|mkv|webm)$/i.test(name);
  }

  function isImageFile(file) {
    var name = (file && file.name) || '';
    return (file && file.type && file.type.indexOf('image/') === 0) ||
      /\.(jpe?g|png|bmp|webp|gif)$/i.test(name);
  }

    function scanJpegFrames(u8) {
        /* v18: skip length-prefixed header segments (APP1/EXIF...) before the
         * FFD9 scan. Photos with EXIF embed a thumbnail JPEG inside APP1 whose
         * own FFD8/FFD9 would otherwise be mistaken for the frame end (tag
         * read fails and the sliced preview blob is undecodable). */
        var frames = [];
        var i = 0, n = u8.length - 1;
        while (i < n) {
            if (u8[i] === 0xFF && u8[i + 1] === 0xD8 && u8[i + 2] === 0xFF) {
                var j = i + 2;
                while (j < n && u8[j] === 0xFF) {          /* header segments */
                    var m = u8[j + 1];
                    if (m === 0xD9) break;
                    if (m === 0xD8 || m === 0x01 || (m >= 0xD0 && m <= 0xD7)) { j += 2; continue; }
                    var segLen = (u8[j + 2] << 8) | u8[j + 3];
                    if (segLen < 2) break;
                    j += 2 + segLen;
                    if (m === 0xDA) break;                 /* SOS: entropy data follows */
                }
                while (j < n) {
                    if (u8[j] === 0xFF && u8[j + 1] === 0xD9) {
                        frames.push({ start: i, end: j + 2 });
                        i = j + 2;
                        break;
                    }
                    j++;
                }
                if (j >= n) break;
            } else {
                i++;
            }
        }
        return frames;
    }

    function readCs8fTag(u8, fr) {
        /* firmware appends after the JPEG EOI of every recorded frame:
         * "CS8F:<f><d>[,lum=N,con=N,rg=N,gg=N,bg=N,hue=N,sat=N]\n"
         * f: S/1/2/A/B, d: D=flt applied (params follow), -=plain.
         * Backward compatible with the old fixed 8-byte short form. */
        var p = fr.end;
        if (p + 8 > u8.length) return null;
        if (u8[p] !== 0x43 || u8[p + 1] !== 0x53 || u8[p + 2] !== 0x38 ||
            u8[p + 3] !== 0x46 || u8[p + 4] !== 0x3A) return null;
        var fmap = { 'S': 'STD', '1': 'VTG1', '2': 'VTG2', 'A': 'ANA', 'B': 'BW' };
        var f = fmap[String.fromCharCode(u8[p + 5])];
        if (!f) return null;
        var diy = String.fromCharCode(u8[p + 6]) === 'D';
        var tag = { filter: f, diy: diy, params: null, fitVer: 1 };
        /* params may also follow a '-' marker when a plain (no-flt)
         * recording carries the slot's base color signature (",uo=...") */
        if (diy || u8[p + 7] === 0x2C) {
            /* read until '\n' (bounded; v3 CCM tags reach ~150 bytes,
             * v4 + slider metadata up to CS8F_TAG_MAX=224) */
            var s = '', q = p + 7, end = Math.min(u8.length, p + 240);
            while (q < end && u8[q] !== 0x0A) {
                s += String.fromCharCode(u8[q]); q++;
            }
            if (q < end) {
                tag.rawTag = s;   /* for diagnostics when parsing fails */
                /* tolerate firmware builds that missed the comma between the
                 * con value and cc0 ("con=100cc0=-220"): split the pair */
                s = s.replace(/(\d)cc([0-9])=/g, '$1,cc$2=');
                var kmap = { lum: 'lum', con: 'contrast', rg: 'rgain', gg: 'ggain', bg: 'bgain', hue: 'hue', sat: 'sat' };
                var parts = s.split(','), params = {}, got = 0, gotCc = 0;
                var cc = [], base = [], bi;
                for (var ci = 0; ci < 9; ci++) cc.push(null);
                for (bi = 0; bi < 8; bi++) base.push(null);
                var bkeys = ['uo', 'vo', 'su', 'sv', 'nuo', 'nvo', 'nsu', 'nsv'];
                for (var i = 0; i < parts.length; i++) {
                    var kv = parts[i].split('=');
                    if (kv.length === 2 && kmap[kv[0]] !== undefined) {
                        var v = parseInt(kv[1], 10);
                        if (!isNaN(v)) { params[kmap[kv[0]]] = v; got++; }
                    } else if (kv.length === 2 && kv[0].length === 3 &&
                               kv[0].substring(0, 2) === 'cc') {
                        var ci2 = parseInt(kv[0].substring(2), 10);
                        var v2 = parseInt(kv[1], 10);
                        if (!isNaN(ci2) && ci2 >= 0 && ci2 < 9 && !isNaN(v2)) {
                            cc[ci2] = v2; gotCc++;
                        }
                    } else if (kv.length === 2 && bkeys.indexOf(kv[0]) >= 0) {
                        var bv = parseInt(kv[1], 10);
                        if (!isNaN(bv)) { base[bkeys.indexOf(kv[0])] = bv; }
                    } else if (kv.length === 2 && kv[0] === 'fv') {
                        var fv = parseInt(kv[1], 10);
                        if (!isNaN(fv)) tag.fitVer = fv;
                    }
                }
                var neutralBase = [0, 0, 32, 32, 0, 0, 32, 32];
                var gotBase = 0;
                for (bi = 0; bi < 8; bi++) { if (base[bi] !== null) gotBase++; }
                /* tolerate truncated tags (older firmware builds whose
                 * CS8F_TAG_MAX was smaller than the v3/v4 tag - the tail
                 * is lost but lum/con and the leading cc entries survive;
                 * missing cc entries fall back to identity) */
                if (gotCc >= 6) {
                    /* fv=3/4 CCM recording: params carry the tweak matrix */
                    var identity = [64, 0, 0, 0, 64, 0, 0, 0, 64];
                    for (var k = 0; k < 9; k++) {
                        if (cc[k] === null) cc[k] = identity[k];
                    }
                    params.cc = cc;
                    if (gotCc < 9) params._truncated = 1;
                    if (gotBase > 0) {
                        /* neutralize only a FULLY monochrome base (BW slot
                         * signature, day AND night); ANA has zero DAY scales
                         * but a meaningful NIGHT signature - keep those */
                        var nb = [];
                        for (bi = 0; bi < 8; bi++) {
                            nb.push(base[bi] === null ? neutralBase[bi] : base[bi]);
                        }
                        /* legacy-swap auto-fix: recordings from PRE-FIX firmware
                         * carry the day/night base signature swapped (day scales
                         * 0, night offsets 42 - the DSCF0093-era tag bug) */
                        if (nb[2] < 8 && nb[3] < 8 && (nb[4] !== 0 || nb[5] !== 0)) {
                            nb = [nb[0], nb[1], nb[4], nb[5], nb[2], nb[3], nb[6], nb[7]];
                        }
                        if (!(nb[2] < 8 && nb[3] < 8 && nb[6] < 8 && nb[7] < 8)) {
                            params.base = nb;
                        }
                    }
                    params._fitVer = tag.fitVer;
                    tag.params = params;
                } else if (gotBase > 0) {
                    /* plain recording carrying only the base color signature
                     * (no DIY params) */
                    var pb = [];
                    for (bi = 0; bi < 8; bi++) {
                        pb.push(base[bi] === null ? neutralBase[bi] : base[bi]);
                    }
                    /* legacy-swap auto-fix (same rule as the diy branch above) */
                    if (pb[2] < 8 && pb[3] < 8 && (pb[4] !== 0 || pb[5] !== 0)) {
                        pb = [pb[0], pb[1], pb[4], pb[5], pb[2], pb[3], pb[6], pb[7]];
                    }
                    if (!(pb[2] < 8 && pb[3] < 8 && pb[6] < 8 && pb[7] < 8)) {
                        params.base = pb;
                    }
                    params._fitVer = tag.fitVer;
                    tag.params = params;
                } else if (got >= 5) {
                    params._fitVer = tag.fitVer; /* invert baked frame with its own fit */
                    tag.params = params;
                }
            }
        }
        return tag;
    }

  function loadImageURL(url) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.onload = function () { resolve(img); };
      img.onerror = function () { reject(new Error('Image decode failed')); };
      img.src = url;
    });
  }

  /* Read the first JPEG frame from the first few MB of a video file. */
  async function findFirstJpegFrame(file) {
    var limit = Math.min(file.size, 8 * 1024 * 1024);
    var CHUNK = 1024 * 1024;
    var buf = null;
    for (var off = 0; off < limit; off += CHUNK) {
      var part = new Uint8Array(await file.slice(off, Math.min(limit, off + CHUNK)).arrayBuffer());
      if (!buf) {
        buf = part;
      } else {
        var nb = new Uint8Array(buf.length + part.length);
        nb.set(buf, 0); nb.set(part, buf.length);
        buf = nb;
      }
      var frames = scanJpegFrames(buf);
      if (frames.length) return { frame: frames[0], u8: buf };
    }
    return null;
  }

  /* Fallback for non-MJPEG videos (H.264 mp4 etc.): draw first frame. */
  function grabFirstVideoFrame(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var video = document.createElement('video');
      video.preload = 'auto';
      video.muted = true;
      video.playsInline = true;
      var done = false;
      function cleanup() {
        try { video.onloadeddata = null; video.onseeked = null; video.onerror = null; video.removeAttribute('src'); video.load(); } catch (e) {}
        try { URL.revokeObjectURL(url); } catch (e) {}
      }
      function capture() {
        if (done || !video.videoWidth || !video.videoHeight) return;
        done = true;
        var c = document.createElement('canvas');
        c.width = video.videoWidth;
        c.height = video.videoHeight;
        c.getContext('2d').drawImage(video, 0, 0, c.width, c.height);
        cleanup();
        resolve(c);
      }
      video.onloadeddata = function () {
        try { video.currentTime = 0; } catch (e) {}
        setTimeout(capture, 120);
        setTimeout(function () { if (!done) capture(); }, 500);
      };
      video.onseeked = capture;
      video.onerror = function () {
        if (!done) { done = true; cleanup(); reject(new Error('This browser cannot decode the video file')); }
      };
      video.src = url;
    });
  }

  async function loadReference(file) {
    if (isVideoFile(file)) {
      var found = await findFirstJpegFrame(file);
      if (found) {
        var tag = readCs8fTag(found.u8, found.frame);
        var blob = new Blob([found.u8.slice(found.frame.start, found.frame.end)], { type: 'image/jpeg' });
        var u = URL.createObjectURL(blob);
        var img = await loadImageURL(u);
        URL.revokeObjectURL(u);
        return { image: img, tag: tag };
      }
      var frameCanvas = await grabFirstVideoFrame(file);
      return { image: frameCanvas, tag: null };
    }
    if (isImageFile(file)) {
      var jtag = null;
      if (/jpe?g/i.test(file.name || '') || file.type === 'image/jpeg') {
        try {
          var u8 = new Uint8Array(await file.arrayBuffer());
          var frames = scanJpegFrames(u8);
          if (frames.length) jtag = readCs8fTag(u8, frames[0]);
        } catch (e) { /* tag is optional */ }
      }
      var purl = URL.createObjectURL(file);
      var pimg = await loadImageURL(purl);
      URL.revokeObjectURL(purl);
      return { image: pimg, tag: jtag };
    }
    throw new Error('Unsupported file type: ' + (file.name || ''));
  }

  return {
    isVideoFile: isVideoFile,
    isImageFile: isImageFile,
    scanJpegFrames: scanJpegFrames,
    readCs8fTag: readCs8fTag,
    loadReference: loadReference
  };
})();
