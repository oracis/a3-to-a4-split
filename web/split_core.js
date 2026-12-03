/*!
 * A3 双拼 → A4 切分核心（浏览器 / Node 通用，纯逻辑、无 DOM）
 *
 * 与 split_a3.py 的几何算法一一对应：
 *   1) 从内容流的 `re` 矩形里识别左右两栏的真实边框
 *   2) 切口取「左栏右边框」与「右栏左边框」的中点（不是页面中线）
 *   3) 每栏以自身内容框为中心开一个 A4 宽的窗口，先平移再下裁剪框
 *   4) 顺带删掉页边空白里的黑色实心小方块、裁掉左侧姓名/学号竖条
 *
 * 用法：const splitter = createSplitter(PDFLib); await splitter.splitPdf(bytes, opts)
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory;
  else root.createSplitter = factory;
})(typeof self !== 'undefined' ? self : this, function createSplitter(PDFLib) {
  'use strict';

  var PDFDocument = PDFLib.PDFDocument;
  var PDFName = PDFLib.PDFName;
  var PDFArray = PDFLib.PDFArray;
  var PDFRawStream = PDFLib.PDFRawStream;
  var StandardFonts = PDFLib.StandardFonts;
  var decodePDFRawStream = PDFLib.decodePDFRawStream;

  var A4_W = 595.32;
  var MARK_W = [14, 70];
  var MARK_H = [5, 45];
  var FILL_OPS = { f: 1, 'f*': 1, F: 1, B: 1, 'B*': 1, b: 1, 'b*': 1 };
  var STROKE_OPS = { S: 1, s: 1, B: 1, 'B*': 1, b: 1, 'b*': 1 };

  var RE_RECT = /(-?\d*\.?\d+)\s+(-?\d*\.?\d+)\s+(-?\d*\.?\d+)\s+(-?\d*\.?\d+)\s+re\s*([A-Za-z*]+)/g;
  var RE_CM = /(-?\d*\.?\d+)\s+(-?\d*\.?\d+)\s+(-?\d*\.?\d+)\s+(-?\d*\.?\d+)\s+(-?\d*\.?\d+)\s+(-?\d*\.?\d+)\s+cm\b/g;

  /* ---------------- 字节 ↔ 单字节字符串（下标与字节偏移一一对应） ---------------- */

  function bytesToLatin1(u8) {
    var s = '', CH = 8192;
    for (var i = 0; i < u8.length; i += CH) {
      s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
    }
    return s;
  }

  function latin1ToBytes(str) {
    var u = new Uint8Array(str.length);
    for (var i = 0; i < str.length; i++) u[i] = str.charCodeAt(i) & 0xff;
    return u;
  }

  function f2(v) { return (Math.round(v * 100) / 100).toFixed(2); }

  /* ---------------- 内容流解码 ---------------- */

  function pageContentsBytes(doc, page) {
    var c = page.node.get(PDFName.of('Contents'));
    var refs = [];
    if (c instanceof PDFArray) refs = c.asArray();
    else if (c) refs = [c];

    var parts = [], total = 0;
    for (var i = 0; i < refs.length; i++) {
      var st = doc.context.lookup(refs[i]);
      if (!st) continue;
      var bytes = null;
      if (st instanceof PDFRawStream) {
        try { bytes = decodePDFRawStream(st).decode(); }
        catch (e) { bytes = st.getContents ? st.getContents() : null; }
      } else if (typeof st.getUnencodedContents === 'function') {
        bytes = st.getUnencodedContents();
      }
      if (bytes && bytes.length) { parts.push(bytes); total += bytes.length; }
    }
    var out = new Uint8Array(total), off = 0;
    for (var j = 0; j < parts.length; j++) { out.set(parts[j], off); off += parts[j].length; }
    return out;
  }

  /* ---------------- 栏位识别 ---------------- */

  function parseRects(s) {
    var out = [], m;
    RE_RECT.lastIndex = 0;
    while ((m = RE_RECT.exec(s)) !== null) {
      out.push({
        x: parseFloat(m[1]), y: parseFloat(m[2]),
        w: parseFloat(m[3]), h: parseFloat(m[4]),
        op: m[5], start: m.index, end: m.index + m[0].length
      });
    }
    return out;
  }

  // 只保留「一栏那么大」的矩形：比正文块大、比整页小
  function columnFrames(rects) {
    var keep = [];
    for (var i = 0; i < rects.length; i++) {
      var r = rects[i];
      if (r.w > 150 && r.w < 700 && r.h > 250 && r.h < 900 && r.x >= -5) keep.push(r);
    }
    return keep;
  }

  function detectColumns(rects) {
    var frames = columnFrames(rects);
    if (frames.length < 2) return { cols: null, frames: frames };

    var sorted = frames.slice().sort(function (a, b) { return (a.x + a.w / 2) - (b.x + b.w / 2); });
    var best = -1, idx = -1;
    for (var i = 0; i < sorted.length - 1; i++) {
      var c0 = sorted[i].x + sorted[i].w / 2;
      var c1 = sorted[i + 1].x + sorted[i + 1].w / 2;
      var gap = c1 - c0;
      if (gap > best) { best = gap; idx = i; }
    }
    if (best < 30) return { cols: null, frames: frames };   // 整页一栏，退回中线

    var left = sorted.slice(0, idx + 1);
    var right = sorted.slice(idx + 1);
    var lmin = Infinity, lmax = -Infinity, rmin = Infinity, rmax = -Infinity;
    left.forEach(function (r) { lmin = Math.min(lmin, r.x); lmax = Math.max(lmax, r.x + r.w); });
    right.forEach(function (r) { rmin = Math.min(rmin, r.x); rmax = Math.max(rmax, r.x + r.w); });
    return { cols: [[lmin, lmax], [rmin, rmax]], frames: frames, gutter: [lmax, rmin] };
  }

  /* ---------------- 黑色实心小方块 ---------------- */

  function insideAny(x, y, w, h, frames, tol) {
    tol = tol == null ? 2 : tol;
    for (var i = 0; i < frames.length; i++) {
      var fr = frames[i];
      if (x >= fr.x - tol && y >= fr.y - tol &&
          x + w <= fr.x + fr.w + tol && y + h <= fr.y + fr.h + tol) return true;
    }
    return false;
  }

  function stripBlackMarks(s, frames, size) {
    var wlo, whi, hlo, hhi;
    if (size) { wlo = whi = size[0]; hlo = hhi = size[1]; }
    else { wlo = MARK_W[0]; whi = MARK_W[1]; hlo = MARK_H[0]; hhi = MARK_H[1]; }

    var rects = parseRects(s);
    var spans = [], filled = {}, count = 0;
    var i;
    for (i = 0; i < rects.length; i++) {
      var r = rects[i];
      if (!FILL_OPS[r.op]) continue;
      if (!(r.w >= wlo - 0.01 && r.w <= whi + 0.01 && r.h >= hlo - 0.01 && r.h <= hhi + 0.01)) continue;
      if (frames && frames.length && insideAny(r.x, r.y, r.w, r.h, frames)) continue;
      var key = [r.x, r.y, r.w, r.h].map(function (v) { return v.toFixed(2); }).join(',');
      if (!filled[key]) { filled[key] = 1; count++; }
      spans.push([r.start, r.end]);
    }
    if (!count) return { text: s, removed: 0 };

    // 同一矩形上的描边指令（标记常写成「填充 + 同位置描边」）一并删掉
    for (i = 0; i < rects.length; i++) {
      var q = rects[i];
      if (!STROKE_OPS[q.op]) continue;
      var k2 = [q.x, q.y, q.w, q.h].map(function (v) { return v.toFixed(2); }).join(',');
      if (filled[k2]) spans.push([q.start, q.end]);
    }

    spans.sort(function (a, b) { return a[0] - b[0]; });
    var out = '', last = 0;
    for (i = 0; i < spans.length; i++) {
      if (spans[i][0] < last) { last = Math.max(last, spans[i][1]); continue; }
      out += s.slice(last, spans[i][0]);
      last = spans[i][1];
    }
    out += s.slice(last);
    return { text: out, removed: count };
  }

  /* ---------------- 左侧姓名/学号竖条 ---------------- */

  function detectMarginStrip(s, frameMin, frameMax) {
    var right = null, m;
    RE_CM.lastIndex = 0;
    while ((m = RE_CM.exec(s)) !== null) {
      var tail = s.slice(m.index + m[0].length, m.index + m[0].length + 160);
      if (!/\/[\w.\-]+\s+Do/.test(tail)) continue;
      var a = parseFloat(m[1]), d = parseFloat(m[4]), e = parseFloat(m[5]);
      var w = Math.abs(a), h = Math.abs(d);
      if (w > 10 && w < 90 && h > 300 && h < 820 && (e + w) <= frameMin + 6) {
        right = Math.max(right == null ? 0 : right, e + w);
      }
    }
    return right;
  }

  /* ---------------- CTM 跟踪：内容 x 覆盖区间（无边框兜底用） ---------------- */

  // PDF 矩阵 [a b c d e f]：点变换 x' = a*x + c*y + e, y' = b*x + d*y + f
  function mul(m, n) {   // m × n（m 后作用）
    return [
      m[0] * n[0] + m[1] * n[2],
      m[0] * n[1] + m[1] * n[3],
      m[2] * n[0] + m[3] * n[2],
      m[2] * n[1] + m[3] * n[3],
      m[4] * n[0] + m[5] * n[2] + n[4],
      m[4] * n[1] + m[5] * n[3] + n[5]
    ];
  }
  function ptX(m, x, y) { return m[0] * x + m[2] * y + m[4]; }
  function ptY(m, x, y) { return m[1] * x + m[3] * y + m[5]; }
  var MAT_ID = [1, 0, 0, 1, 0, 0];

  var NUM = '-?\\d*\\.?\\d+';
  function alt6(op) {
    return '(' + [NUM, NUM, NUM, NUM, NUM, NUM].join(')\\s+(') + ')\\s+' + op + '\\b';
  }
  /* 组号：cm=1-6 Do=7 Td=8,9 Tm=10-15 re=16-19 m/l=20,21 c=22-27 v/y=28-31
     绘制算子(f F f* B b S s W n)=32 q/Q/BT=33 */
  var RE_COV = new RegExp([
    alt6('cm'),
    '/(\\w+)\\s+Do\\b',
    '(' + NUM + ')\\s+(' + NUM + ')\\s+T[dD]\\b',
    alt6('Tm'),
    '(' + NUM + ')\\s+(' + NUM + ')\\s+(' + NUM + ')\\s+(' + NUM + ')\\s+re\\b',
    '(' + NUM + ')\\s+(' + NUM + ')\\s+[ml]\\b',
    alt6('c'),
    '(' + NUM + ')\\s+(' + NUM + ')\\s+(' + NUM + ')\\s+(' + NUM + ')\\s+[vy]\\b',
    '\\b(f\\*?|F|B\\*?|b\\*?|S|s|W\\*?|n)\\b',
    '\\b(q|Q|BT)\\b'
  ].join('|'), 'g');

  /**
   * 扫内容流，跟踪 q/Q/cm 的 CTM，收集所有画过的东西（路径 / 矩形 / 图像 /
   * 文字起点）在页面坐标系里的 x 覆盖区间。
   * 路径按「构造点累积、绘制算子收口取包围盒」处理——答题框这类
   * `0 0 m 351 0 l … h f*` 才能贡献整栏宽度，而不是两个孤点。
   * 只在「帧识别失败」（没有栏边框矩形）时用，容错优先于精确。
   */
  function collectCoverage(s) {
    var ivs = [], m;
    var stack = [], ctm = MAT_ID.slice(), tlm = MAT_ID.slice();
    var pathXs = [];
    function flushPath() {
      if (pathXs.length) {
        ivs.push([Math.min.apply(null, pathXs), Math.max.apply(null, pathXs)]);
        pathXs = [];
      }
    }
    RE_COV.lastIndex = 0;
    while ((m = RE_COV.exec(s)) !== null) {
      if (m[33]) {                                   // q / Q / BT
        if (m[33] === 'q') stack.push(ctm.slice());
        else if (m[33] === 'Q') { if (stack.length) ctm = stack.pop(); }
        else tlm = MAT_ID.slice();                   // BT：文字行矩阵复位
        continue;
      }
      if (m[1] !== undefined) {                      // cm：CTM' = M × CTM
        ctm = mul([+m[1], +m[2], +m[3], +m[4], +m[5], +m[6]], ctm);
        continue;
      }
      if (m[7]) {                                    // Do：单元方阵四角
        flushPath();
        var xsD = [ptX(ctm, 0, 0), ptX(ctm, 1, 0), ptX(ctm, 0, 1), ptX(ctm, 1, 1)];
        ivs.push([Math.min.apply(null, xsD), Math.max.apply(null, xsD)]);
        continue;
      }
      if (m[8] !== undefined) {                      // Td/TD：行矩阵平移
        tlm = mul([1, 0, 0, 1, +m[8], +m[9]], tlm);
        ivs.push([ptX(ctm, tlm[4], tlm[5]), ptX(ctm, tlm[4], tlm[5])]);
        continue;
      }
      if (m[15] !== undefined) {                     // Tm：重设行矩阵
        tlm = [+m[10], +m[11], +m[12], +m[13], +m[14], +m[15]];
        ivs.push([ptX(ctm, tlm[4], tlm[5]), ptX(ctm, tlm[4], tlm[5])]);
        continue;
      }
      if (m[19] !== undefined) {                     // re：矩形四角
        var rx = +m[16], ry = +m[17], rw = +m[18], rh = +m[19];
        var xsR = [ptX(ctm, rx, ry), ptX(ctm, rx + rw, ry), ptX(ctm, rx, ry + rh), ptX(ctm, rx + rw, ry + rh)];
        ivs.push([Math.min.apply(null, xsR), Math.max.apply(null, xsR)]);
        continue;
      }
      if (m[21] !== undefined) {                     // m/l：路径构造点
        pathXs.push(ptX(ctm, +m[20], +m[21]));
        continue;
      }
      if (m[27] !== undefined) {                     // c：贝塞尔控制点+终点
        pathXs.push(ptX(ctm, +m[22], +m[23]), ptX(ctm, +m[24], +m[25]), ptX(ctm, +m[26], +m[27]));
        continue;
      }
      if (m[31] !== undefined) {                     // v/y：路径构造点
        pathXs.push(ptX(ctm, +m[28], +m[29]), ptX(ctm, +m[30], +m[31]));
        continue;
      }
      flushPath();                                   // 32：绘制/裁剪算子收口
    }
    flushPath();
    return ivs;
  }

  /**
   * 擦除栏间分隔线：扫描内容流里切口附近「窄而高」的子路径（源卷自带的
   * 竖虚线/分隔线），整段从流里删掉——否则它必然留在某一侧页面的边缘上。
   * 判据：x 宽 ≤ maxWpt、y 高 ≥ minTall、中心 x 在 [zoneLo, zoneHi] 内。
   * 跳过裁剪路径（W 前缀 / n 结尾），不动文字与图形。
   */
  function stripSeparatorLines(s, zoneLo, zoneHi, minTall, maxW) {
    maxW = maxW || 3;
    var NUM2 = '-?\\d*\\.?\\d+';
    var RE_SEP = new RegExp([
      alt6('cm'),                                                     // 1-6
      '(' + NUM2 + ')\\s+(' + NUM2 + ')\\s+[ml]\\b',                  // 7,8
      alt6('c'),                                                      // 9-14
      '(' + NUM2 + ')\\s+(' + NUM2 + ')\\s+(' + NUM2 + ')\\s+(' + NUM2 + ')\\s+[vy]\\b', // 15-18
      '(' + NUM2 + ')\\s+(' + NUM2 + ')\\s+(' + NUM2 + ')\\s+(' + NUM2 + ')\\s+re\\b',   // 19-22
      '\\b(f\\*?|F|B\\*?|b\\*?|S|s|W\\*?|n)\\b',                      // 23
      '\\b(q|Q)\\b'                                                   // 24
    ].join('|'), 'g');
    var cuts = [], m;
    var stack = [], ctm = MAT_ID.slice();
    var start = -1, pts = [];
    function bboxOf(pts) {
      var minx = Infinity, maxx = -Infinity, miny = Infinity, maxy = -Infinity;
      for (var i = 0; i < pts.length; i++) {
        if (pts[i][0] < minx) minx = pts[i][0];
        if (pts[i][0] > maxx) maxx = pts[i][0];
        if (pts[i][1] < miny) miny = pts[i][1];
        if (pts[i][1] > maxy) maxy = pts[i][1];
      }
      return [minx, maxx, miny, maxy];
    }
    function endPath(endPos) {
      if (start >= 0 && pts.length) {
        var b = bboxOf(pts);
        var w = b[1] - b[0], h = b[3] - b[2], cx = (b[0] + b[1]) / 2;
        var isClip = m[23] === 'n' || (m[23] && m[23].charAt(0) === 'W');
        if (!isClip && w <= maxW && h >= minTall && cx >= zoneLo && cx <= zoneHi) {
          cuts.push([start, endPos]);
        }
      }
      start = -1; pts = [];
    }
    RE_SEP.lastIndex = 0;
    while ((m = RE_SEP.exec(s)) !== null) {
      if (m[24]) {                                   // q / Q：路径内不允许，复位
        start = -1; pts = [];
        if (m[24] === 'q') stack.push(ctm.slice());
        else if (stack.length) ctm = stack.pop();
        continue;
      }
      if (m[1] !== undefined) {                      // cm：路径内不允许，复位
        start = -1; pts = [];
        ctm = mul([+m[1], +m[2], +m[3], +m[4], +m[5], +m[6]], ctm);
        continue;
      }
      if (m[7] !== undefined) {                      // m/l：路径点
        if (start < 0) start = m.index;
        pts.push([ptX(ctm, +m[7], +m[8]), ptY(ctm, +m[7], +m[8])]);
        continue;
      }
      if (m[9] !== undefined) {                      // c：贝塞尔三点的 x/y
        if (start < 0) start = m.index;
        for (var ci = 0; ci < 3; ci++) {
          var cxp = +m[9 + ci * 2], cyp = +m[10 + ci * 2];
          pts.push([ptX(ctm, cxp, cyp), ptY(ctm, cxp, cyp)]);
        }
        continue;
      }
      if (m[15] !== undefined) {                     // v/y：两点
        if (start < 0) start = m.index;
        for (var vi = 0; vi < 2; vi++) {
          var vxp = +m[15 + vi * 2], vyp = +m[16 + vi * 2];
          pts.push([ptX(ctm, vxp, vyp), ptY(ctm, vxp, vyp)]);
        }
        continue;
      }
      if (m[19] !== undefined) {                     // re：四角
        if (start < 0) start = m.index;
        var rx = +m[19], ry = +m[20], rw = +m[21], rh = +m[22];
        var corn = [[rx, ry], [rx + rw, ry], [rx, ry + rh], [rx + rw, ry + rh]];
        for (var ri = 0; ri < 4; ri++) {
          pts.push([ptX(ctm, corn[ri][0], corn[ri][1]), ptY(ctm, corn[ri][0], corn[ri][1])]);
        }
        continue;
      }
      endPath(m.index + m[0].length);                // 23：绘制算子收口
    }
    if (!cuts.length) return { s: s, removed: 0 };
    var out = '', last = 0;
    for (var k = 0; k < cuts.length; k++) {
      out += s.slice(last, cuts[k][0]);
      last = cuts[k][1];
    }
    out += s.slice(last);
    return { s: out, removed: cuts.length };
  }

  /**
   * 从覆盖区间里找「栏间缝」：合并区间后，取中带（页宽 25%~75%）内
   * 两侧都有内容的最宽空白带的中心。找不到（缝隙 < minGap）返回 null。
   */
  function gutterFromCoverage(ivs, x0, x1, minGap) {
    minGap = minGap || 7;
    var list = [], i;
    for (i = 0; i < ivs.length; i++) {
      var a = Math.max(ivs[i][0], x0), b = Math.min(ivs[i][1], x1);
      if (b - a > 0.01) list.push([a, b]);
    }
    if (list.length < 2) return null;
    list.sort(function (p, q) { return p[0] - q[0]; });
    var merged = [list[0].slice()];
    for (i = 1; i < list.length; i++) {
      var last = merged[merged.length - 1];
      // 容差只吸收浮点抖动；栏间缝靠「路径包围盒贡献整栏宽度」来保住
      if (list[i][0] <= last[1] + 0.5) { if (list[i][1] > last[1]) last[1] = list[i][1]; }
      else merged.push(list[i].slice());
    }
    var bandLo = x0 + (x1 - x0) * 0.25, bandHi = x1 - (x1 - x0) * 0.25;
    var best = null, bestW = minGap;
    for (i = 0; i < merged.length - 1; i++) {
      var g0 = merged[i][1], g1 = merged[i + 1][0];
      var c = (g0 + g1) / 2;
      if (g1 - g0 > bestW && c >= bandLo && c <= bandHi) { bestW = g1 - g0; best = c; }
    }
    return best;
  }

  /**
   * 墨迹兜底（给 UI / 扫描件）：counts[i] 是第 i 个像素列的墨迹像素数，
   * 等分覆盖 [x0, x1]。返回空白谷中心的 PDF 坐标，找不到返回 null。
   * 贴着页面左右边缘的空白是页边距，不算栏间缝。
   */
  function gutterFromInk(counts, x0, x1, minGap) {
    var n = counts && counts.length;
    if (!n) return null;
    var maxC = 0, i;
    for (i = 0; i < n; i++) if (counts[i] > maxC) maxC = counts[i];
    if (maxC <= 0) return null;
    var thr = Math.max(1, maxC * 0.02);
    var W = x1 - x0;
    var best = null;
    var bestW = (minGap || 6) / W * n;               // 最小缝宽换算成像素列
    var s = -1;
    for (i = 0; i <= n; i++) {
      var blank = i < n && counts[i] <= thr;
      if (blank && s < 0) { s = i; continue; }
      if (!blank && s >= 0) {
        var centerIdx = (s + i) / 2;
        if (i - s > bestW && s > 0 && i < n &&
            centerIdx >= n * 0.25 && centerIdx <= n * 0.75) {
          bestW = i - s;
          best = x0 + centerIdx / n * W;
        }
        s = -1;
      }
    }
    return best;
  }

  /* ---------------- 单页分析 ---------------- */

  function analyzePage(pageIndex, mediaBox, contentBytes, opts) {
    opts = opts || {};
    var x0 = mediaBox.x, y0 = mediaBox.y;
    var x1 = mediaBox.x + mediaBox.width, y1 = mediaBox.y + mediaBox.height;

    var s = bytesToLatin1(contentBytes);
    var det = detectColumns(parseRects(s));
    var cols = det.cols, boundary, auto = true, method = 'frames';

    if (!cols) {
      // 没有栏边框矩形（无边框排版 / 扫描件）：
      // 先按内容流的 x 覆盖区间找栏间空白带，不行再退回页面中线
      var valley = gutterFromCoverage(collectCoverage(s), x0, x1, 6);
      if (valley != null) {
        boundary = valley;
        method = 'content-gap';
      } else {
        boundary = (x0 + x1) / 2;
        auto = false;
        method = 'midline';
      }
      cols = [[x0, boundary], [boundary, x1]];
    } else {
      // 两栏之间那条缝：左栏右边框与右栏左边框的中点（不是页面中线）
      boundary = (cols[0][1] + cols[1][0]) / 2;
    }

    var stripRight = null;
    if (!opts.keepStrip) stripRight = detectMarginStrip(s, cols[0][0], cols[0][1]);

    var markInfo = { removed: 0, text: s };
    if (!opts.keepMarks) markInfo = stripBlackMarks(s, det.frames, opts.markSize);

    return {
      index: pageIndex,
      mediaBox: { x0: x0, y0: y0, x1: x1, y1: y1 },
      cols: cols,
      gutter: det.gutter || null,
      boundary: boundary,
      autoBoundary: auto,
      boundaryMethod: method,
      stripRight: stripRight,
      marksRemoved: markInfo.removed,
      width: x1 - x0,
      height: y1 - y0,
      // 内部字段（analyze 会剔除，splitPdf 复用，避免重复解码与重复去标记）
      _frames: det.frames,
      _stripped: markInfo.text
    };
  }

  function publicPage(info) {
    var out = {};
    for (var k in info) if (k.charAt(0) !== '_') out[k] = info[k];
    return out;
  }

  /* ---------------- 主流程 ---------------- */

  async function loadDoc(bytes) {
    return await PDFDocument.load(bytes, {
      ignoreEncryption: true,
      throwOnInvalidObject: false,
      updateMetadata: false
    });
  }

  function clampWindow(fmin, fmax, x0, x1) {
    var cx = (fmin + fmax) / 2;
    var wl = cx - A4_W / 2, wr = cx + A4_W / 2;
    if (wl < x0) { wr += (x0 - wl); wl = x0; }
    if (wr > x1) { wl -= (wr - x1); wr = x1; }
    wl = Math.max(wl, x0); wr = Math.min(wr, x1);
    return [wl, wr];
  }

  // 把「原内容 + 平移 + 裁剪」包成一个新内容流
  function wrapContent(contentStr, wl, cl, cr, y0, y1) {
    return 'q\r\n' +
      '1 0 0 1 ' + f2(-wl) + ' 0 cm\r\n' +
      f2(cl) + ' -60 ' + f2(cr - cl) + ' ' + f2((y1 - y0) + 120) + ' re W n\r\n' +
      contentStr + '\r\nQ\r\n';
  }

  async function deflate(bytes) {
    if (typeof CompressionStream !== 'function') return null;
    try {
      var cs = new CompressionStream('deflate');
      var w = cs.writable.getWriter();
      w.write(bytes); w.close();
      var ab = await new Response(cs.readable).arrayBuffer();
      return new Uint8Array(ab);
    } catch (e) { return null; }
  }

  /**
   * 分析（不写出）：给 UI 用
   * @returns {Promise<{pageCount, pages:[...], warnings:[]}>}
   */
  async function analyze(bytes, opts) {
    var doc = await loadDoc(bytes);
    var pages = [], warnings = [];
    for (var i = 0; i < doc.getPageCount(); i++) {
      var page = doc.getPage(i);
      var mb = page.getMediaBox();
      var info = analyzePage(i, mb, pageContentsBytes(doc, page), opts);
      pages.push(publicPage(info));
      if (info.boundaryMethod === 'midline') {
        warnings.push('第 ' + (i + 1) + ' 页：未识别到两栏，按中线切分，请拖滑块核对切口');
      } else if (info.boundaryMethod === 'content-gap') {
        warnings.push('第 ' + (i + 1) + ' 页：无边框，按内容空隙定切口 x=' +
          info.boundary.toFixed(1) + '，请核对切口两侧');
      }
      if (info.width < info.height * 1.25) {
        warnings.push('第 ' + (i + 1) + ' 页：宽高比 ' + (info.width / info.height).toFixed(2) +
          '，不像 A3 横向双拼，拆开后可能是两张窄页');
      }
    }
    return { pageCount: pages.length, pages: pages, warnings: toUniq(warnings) };
  }

  function toUniq(a) {
    var seen = {}, out = [];
    a.forEach(function (v) { if (!seen[v]) { seen[v] = 1; out.push(v); } });
    return out;
  }

  /**
   * 切分并输出 PDF
   * @param {Uint8Array} bytes 源 PDF
   * @param {object} opts
   *   boundary:  {页序号: 切口x}  手动微调（缺省用自动识别值）
   *   keepMarks: true 保留黑色小方块
   *   keepStrip: true 保留左侧姓名/学号竖条
   *   markSize:  [w,h] 只删固定尺寸的方块
   */
  async function splitPdf(bytes, opts) {
    opts = opts || {};
    var src = await loadDoc(bytes);
    var out = await PDFDocument.create();
    var report = [], overrides = opts.boundary || {};
    // 页脚页码：在每张输出页底部居中画 "X / Y"（数字+斜杠，Helvetica 免字体嵌入）
    var helv = opts.footer ? await out.embedFont(StandardFonts.Helvetica) : null;
    var totalOut = src.getPageCount() * 2;

    for (var i = 0; i < src.getPageCount(); i++) {
      var page = src.getPage(i);
      var mb = page.getMediaBox();
      var contentBytes = pageContentsBytes(src, page);
      var info = analyzePage(i, mb, contentBytes, opts);

      var boundary = (overrides[i] != null) ? Number(overrides[i]) : info.boundary;
      var x0 = info.mediaBox.x0, y0 = info.mediaBox.y0;
      var x1 = info.mediaBox.x1, y1 = info.mediaBox.y1;

      var clips = [[x0, boundary], [boundary, x1]];
      if (info.stripRight != null) clips[0] = [info.stripRight + 2, boundary];

      // 内容流已在此前去掉黑方块（opts.keepMarks 时原样）
      var contentStr = info._stripped;
      // 再擦掉源卷自带的栏间分隔线（切口附近窄而高的竖线），否则它必然
      // 留在某一侧页面的边缘上
      var sep = stripSeparatorLines(contentStr, boundary - 6, boundary + 18, (y1 - y0) * 0.5);
      contentStr = sep.s;

      // 同一页要出两张（左栏 / 右栏），copyPages 复制两份，资源各自独立
      var copied = await out.copyPages(src, [i, i]);
      out.addPage(copied[0]);
      out.addPage(copied[1]);

      var newPages = [out.getPage(out.getPageCount() - 2), out.getPage(out.getPageCount() - 1)];

      for (var side = 0; side < 2; side++) {
        var fr = info.cols[side];
        var win = clampWindow(fr[0], fr[1], x0, x1);
        var wl = win[0];
        var cl = Math.max(clips[side][0], x0), cr = Math.min(clips[side][1], x1);
        // 裁剪框整体能放进 A4 窗口时，窗口左缘直接贴住裁剪框左缘——
        // 内容靠左，窄栏（如 A4 横向双拼的右栏）不再被居中开窗推到页面右侧
        if (cr - cl <= A4_W) wl = cl;
        var wrapped = wrapContent(contentStr, wl, cl, cr, y0, y1);

        var pageObj = newPages[side];
        var raw = latin1ToBytes(wrapped);
        var packed = await deflate(raw);
        var dict = { };
        if (packed) dict = { Filter: PDFName.of('FlateDecode') };
        var stream = out.context.stream(packed || raw, dict);
        pageObj.node.set(PDFName.of('Contents'), out.context.register(stream));

        pageObj.setMediaBox(0, 0, A4_W, y1 - y0);
        pageObj.setCropBox(0, 0, A4_W, y1 - y0);
        pageObj.node.delete(PDFName.of('Rotate'));

        // 页脚页码：底部居中 "X / Y"
        if (helv) {
          var no = i * 2 + side + 1;
          var label = no + ' / ' + totalOut;
          var wEst = (label.replace(/\d/g, '').length * 2.78 +
                      (label.length - label.replace(/\d/g, '').length) * 5.0) * 0.9;
          pageObj.drawText(label, {
            x: (A4_W - wEst) / 2, y: 12,
            size: 9, font: helv, color: PDFLib.rgb(0.45, 0.45, 0.45)
          });
        }

        report.push('第 ' + (i + 1) + ' 页' + (side ? '右栏' : '左栏') + '：内容 ' +
          fr[0].toFixed(1) + '~' + fr[1].toFixed(1) + '，裁剪 ' + cl.toFixed(1) + '~' +
          cr.toFixed(1) + '，窗口 ' + wl.toFixed(1) + '~' + (wl + A4_W).toFixed(1));
      }
      report.push('第 ' + (i + 1) + ' 页：切口 x=' + boundary.toFixed(1) +
        (info.stripRight != null ? '，裁左竖条 x<' + (info.stripRight + 2).toFixed(1) : '') +
        (sep.removed ? '，擦分隔线 ' + sep.removed + ' 条' : '') +
        (info.marksRemoved ? '，清黑方块 ' + info.marksRemoved + ' 个' : ''));
    }

    var saved = await out.save({ useObjectStreams: false, addDefaultPage: false });
    // 双面配对说明（单行版）
    report.push('双面打印：' + totalOut + ' 页 = ' + src.getPageCount() + ' 张纸，相邻两页一正一反（1↔2、3↔4…），选「双面 · 沿长边翻转」' +
      (opts.footer ? '，页码即顺序' : ''));
    return {
      bytes: saved,
      pageCount: out.getPageCount(),
      report: report,
      analysis: { pageCount: src.getPageCount() }
    };
  }

  return {
    analyze: analyze,
    splitPdf: splitPdf,
    // 供测试
    _internals: {
      bytesToLatin1: bytesToLatin1, latin1ToBytes: latin1ToBytes,
      parseRects: parseRects, detectColumns: detectColumns,
      stripBlackMarks: stripBlackMarks, detectMarginStrip: detectMarginStrip,
      collectCoverage: collectCoverage, gutterFromCoverage: gutterFromCoverage,
      gutterFromInk: gutterFromInk, stripSeparatorLines: stripSeparatorLines,
      analyzePage: analyzePage, pageContentsBytes: pageContentsBytes
    }
  };
});
