/* 无边框兜底识别的回归测试：
 *   1) 真实样本回归：a3.pdf 帧识别路径切口不变（621.8 / 619.6）
 *   2) borderless.pdf 内容流（q/cm/Tm/路径填充，无 re 边框）→ content-gap 切口
 *   3) 真实渲染墨迹（work_cmp/ink_borderless.json，pypdfium2 导出）→ gutterFromInk
 *   4) gutterFromInk 纯函数边界情形（贴边空白、中带外空白不算栏间缝）
 *   5) pdf-lib 造的无边框双栏 PDF → analyze/splitPdf 全链路
 * 用法：node web/test_valley.js
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const PDFLib = require(path.join(__dirname, '..', 'vendor', 'pdf-lib.min.js'));
const createSplitter = require('./split_core.js');

const splitter = createSplitter(PDFLib);
const I = splitter._internals;
const ROOT = path.join(__dirname, '..');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (detail ? '　[' + detail + ']' : '')); }
}
function near(name, got, want, tol) {
  check(name + '（got=' + (got == null ? 'null' : got.toFixed(1)) + ' want≈' + want + '±' + tol + '）',
    got != null && Math.abs(got - want) <= tol);
}

(async () => {
  console.log('[1] a3.pdf 帧识别路径回归');
  {
    const bytes = new Uint8Array(fs.readFileSync(path.join(ROOT, 'work_cmp', 'a3.pdf')));
    const a = await splitter.analyze(bytes);
    check('页数=2', a.pageCount === 2);
    a.pages.forEach((p, i) => {
      check('第' + (i + 1) + '页 boundaryMethod=frames', p.boundaryMethod === 'frames', p.boundaryMethod);
    });
    near('第1页切口', a.pages[0].boundary, 621.8, 0.1);
    near('第2页切口', a.pages[1].boundary, 619.6, 0.1);
  }

  console.log('[2] borderless.pdf 内容流 → 内容空隙兜底');
  let valley1 = null, valley2 = null;
  {
    const data = fs.readFileSync(path.join(ROOT, 'work_cmp', 'borderless.pdf'));
    const streams = [5, 24];   // 两页的 Contents 对象号
    for (let i = 0; i < streams.length; i++) {
      const body = new RegExp('(?<!\\d)' + streams[i] + ' 0 obj(.*?)endobj', 's').exec(data.toString('latin1'))[1];
      const raw = /stream\r?\n(.*?)\r?\nendstream/s.exec(body)[1];
      const s = zlib.inflateSync(Buffer.from(raw, 'latin1')).toString('latin1');
      const valley = I.gutterFromCoverage(I.collectCoverage(s), 0, 841.9);
      if (i === 0) valley1 = valley; else valley2 = valley;
    }
    near('第1页矢量兜底切口', valley1, 426.4, 1.5);
    check('第2页矢量兜底放弃（1D 投影无缝，交给墨迹层）', valley2 == null, String(valley2));
  }

  console.log('[3] 真实渲染墨迹 → gutterFromInk');
  {
    const ink = JSON.parse(fs.readFileSync(path.join(ROOT, 'work_cmp', 'ink_borderless.json'), 'utf8'));
    // 墨迹空白带（pypdfium2 渲染实测）：第1页 (410.5,436.9)，第2页 (426.4,432.4)
    const v1 = I.gutterFromInk(ink[0].counts, ink[0].x0, ink[0].x1, 4);
    const v2 = I.gutterFromInk(ink[1].counts, ink[1].x0, ink[1].x1, 4);
    check('第1页切口落在空白带内', v1 > 410.5 && v1 < 436.9, String(v1));
    check('第2页切口落在空白带内', v2 > 426.4 && v2 < 432.4, String(v2));
    check('第2页 minGap=7 时放弃（缝太窄）', I.gutterFromInk(ink[1].counts, ink[1].x0, ink[1].x1, 7) == null);
    check('全空白页返回 null', I.gutterFromInk(new Array(100).fill(0), 0, 842, 4) == null);
  }

  console.log('[4] gutterFromInk 边界情形（合成数据）');
  {
    // 800 列覆盖 [0,842]：中部 [400,432] 空白，其余有墨
    const mk = (blankLo, blankHi, n) => {
      const c = new Array(n).fill(50);
      for (let x = Math.floor(blankLo / 842 * n); x < Math.ceil(blankHi / 842 * n); x++) c[x] = 0;
      return c;
    };
    const v = I.gutterFromInk(mk(400, 432, 800), 0, 842, 4);
    check('中部空白谷命中', v > 400 && v < 432, String(v));
    check('贴左边缘的空白不算缝', I.gutterFromInk(mk(0, 300, 800), 0, 842, 4) == null);
    check('贴右边缘的空白不算缝', I.gutterFromInk(mk(600, 841, 800), 0, 842, 4) == null);
    check('中带（25%~75%）之外的空白不算缝', I.gutterFromInk(mk(60, 120, 800), 0, 842, 4) == null);
    check('整页全空白返回 null', I.gutterFromInk(new Array(800).fill(0), 0, 842, 4) == null);
    check('无输入返回 null', I.gutterFromInk([], 0, 842, 4) == null);
  }

  console.log('[5] pdf-lib 合成无边框双栏 PDF → 全链路');
  {
    const doc = await PDFLib.PDFDocument.create();
    const page = doc.addPage([841.89, 595.28]);
    const draw = (x, y, w, h) => page.drawRectangle({ x, y, width: w, height: h });
    // 左栏内容块（都是小矩形，凑不出 150x250 以上的「栏框」）
    draw(30, 500, 350, 40); draw(60, 420, 320, 60); draw(30, 300, 355, 30);
    draw(90, 150, 300, 80); draw(120, 60, 270, 40);
    // 右栏内容块
    draw(450, 500, 340, 40); draw(480, 380, 320, 70); draw(455, 250, 330, 30);
    draw(460, 120, 310, 60); draw(470, 55, 300, 35);
    const bytes = await doc.save();
    const a = await splitter.analyze(bytes);
    check('页数=1', a.pageCount === 1);
    check('boundaryMethod=content-gap', a.pages[0].boundaryMethod === 'content-gap', a.pages[0].boundaryMethod);
    near('切口落在栏间缝中心', a.pages[0].boundary, 420, 6);
    check('不再报中线兜底警告', !a.warnings.some(w => w.includes('中线')), a.warnings.join('/'));
    const res = await splitter.splitPdf(bytes, {});
    check('输出 2 页 A4', res.pageCount === 2);
    check('报告里有切口行', /第 1 页：切口 x=/.test(res.report.join('\n')));
    check('报告切口与 analyze 一致',
      res.report.join('\n').includes('x=' + a.pages[0].boundary.toFixed(1)));
  }

  console.log('[6] stripSeparatorLines 擦除栏间分隔线');
  {
    // 形态仿真实样本：q 1 0 0 1 X Y cm q 0 G 0.5 w 1.55 0 m 0 528 l S Q Q
    const sep = 'q 1 0 0 1 433 30 cm q 0 G 0.5 w 1.55000007 0 m 0 528 l S Q Q\r\n';
    const box = 'q 1 0 0 1 200 100 cm 0 0 m 100 0 l 100 50 l 0 50 l h f Q\r\n';
    const clip = 'q 420 0 0.5 595 re W n Q\r\n';
    const s = sep + box + clip;
    const r = I.stripSeparatorLines(s, 406, 451, 297.5);
    check('分隔线被擦除', r.removed === 1, 'removed=' + r.removed);
    check('线段算子已从流中移除', r.s.indexOf('0 528 l') < 0);
    check('普通矩形路径保留', r.s.indexOf('100 50 l') >= 0);
    check('裁剪路径（W n）不被误删', r.s.indexOf('re W n') >= 0);
    check('擦除后流长度只少了路径段（外层 q/Q 配对保留）', s.length - r.s.length === 24,
      (s.length - r.s.length) + ' vs 24');
    // q/Q 配平不受影响
    const bal = (str, ch) => (str.match(new RegExp('\\\\b' + ch + '\\\\b', 'g')) || []).length;
    check('q/Q 数量不变', bal(r.s, 'q') === bal(s, 'q') && bal(r.s, 'Q') === bal(s, 'Q'));
    const r2 = I.stripSeparatorLines(s, 100, 200, 297.5);   // 区域外无线
    check('区域外不删任何东西', r2.removed === 0 && r2.s === s);
    // 横线（宽 > 3pt）不删
    const hline = 'q 1 0 0 1 430 30 cm q 0 0 m 400 0 l S Q Q\r\n';
    const r3 = I.stripSeparatorLines(hline, 406, 451, 10, 3);
    check('横线不误删', r3.removed === 0);
  }

  console.log('[7] 窄栏窗口贴左 + 全链路擦线');
  {
    const doc = await PDFLib.PDFDocument.create();
    const page = doc.addPage([841.89, 595.28]);
    const draw = (x, y, w, h) => page.drawRectangle({ x, y, width: w, height: h });
    draw(30, 500, 350, 40); draw(60, 420, 320, 60); draw(30, 300, 355, 30);
    draw(90, 150, 300, 80); draw(120, 60, 270, 40);
    draw(450, 500, 340, 40); draw(480, 380, 320, 70); draw(455, 250, 330, 30);
    draw(460, 120, 310, 60); draw(470, 55, 300, 35);
    // 栏间分隔线：窄而高的竖矩形（贯穿全页），贴近栏缝左侧
    draw(405, 0, 0.6, 595.28);
    const bytes = await doc.save();
    // 手动指定切口 410（模拟墨迹兜底/滑块微调的结果），分隔线 405.3 在擦除区 [404,428] 内
    const res = await splitter.splitPdf(bytes, { boundary: { 0: 410 } });
    const rep = res.report.join('\n');
    check('报告含擦线记录', rep.includes('擦分隔线'), rep.split('\n').find(l => l.includes('切口')) || '');
    // 输出第2页（右栏）内容流的首个平移量 = -wl；贴左时 wl = 裁剪框左缘 = 410
    const outDoc = await PDFLib.PDFDocument.load(res.bytes, { ignoreEncryption: true });
    const s2 = I.bytesToLatin1(I.pageContentsBytes(outDoc, outDoc.getPage(1)));
    const tm = /1 0 0 1 (-?[\d.]+) 0 cm/.exec(s2);
    check('右栏窗口贴住裁剪框左缘', tm && Math.abs(parseFloat(tm[1]) + 410) < 0.6,
      'translate=' + (tm ? tm[1] : '?') + ' want=-410');
    check('擦除后输出流不含分隔线矩形', s2.indexOf('0.6 595.28') < 0);
  }

  console.log('[8] 页脚页码 + 双面配对报告');
  {
    const doc = await PDFLib.PDFDocument.create();
    const page = doc.addPage([841.89, 595.28]);
    page.drawRectangle({ x: 30, y: 300, width: 350, height: 40 });
    page.drawRectangle({ x: 450, y: 300, width: 340, height: 40 });
    const bytes = await doc.save();
    // 默认（UI 传 footer:true）：输出 2 页，页码 1/2、2/2，报告含双面配对说明
    const on = await splitter.splitPdf(bytes, { footer: true });
    const outDoc = await PDFLib.PDFDocument.load(on.bytes, { ignoreEncryption: true });
    // pdf-lib 内容流是 Flate 压缩的，须经 pageContentsBytes 解压后再搜；
    // 文本以 hex 字符串写入（"1 / 2" → <31202F2032>）
    const hexOf = (t) => '<' + [...t].map(c => c.charCodeAt(0).toString(16).padStart(2, '0').toUpperCase()).join('') + '>';
    const sOn = I.bytesToLatin1(I.pageContentsBytes(outDoc, outDoc.getPage(0)));
    const sOn2 = I.bytesToLatin1(I.pageContentsBytes(outDoc, outDoc.getPage(1)));
    check('含页码文本 (1 / 2)', sOn.includes(hexOf('1 / 2')), '解压流中未找到');
    check('含页码文本 (2 / 2)', sOn2.includes(hexOf('2 / 2')));
    check('嵌入 Helvetica 字体', Buffer.from(on.bytes).toString('latin1').includes('Helvetica'));
    check('报告含双面配对说明', on.report.join('\n').includes('相邻两页一正一反'));
    // footer:false：无页码
    const off = await splitter.splitPdf(bytes, { footer: false });
    const offDoc = await PDFLib.PDFDocument.load(off.bytes, { ignoreEncryption: true });
    const sOff = I.bytesToLatin1(I.pageContentsBytes(offDoc, offDoc.getPage(0)));
    check('关闭页码后无页码文本', !/\(\d\s+\/\s+\d\)/.test(sOff));
    check('关闭页码后仍含双面配对说明', off.report.join('\n').includes('相邻两页一正一反'));
  }

  console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
