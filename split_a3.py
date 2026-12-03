# -*- coding: utf-8 -*-
"""
把 A3 横向 PDF（420x297mm）拆成左右两张标准 A4 竖版（210x297mm）。

关键点：这类「两页 A4 拼一版 A3」的文件，左右两栏并不一定对称居中。
实测常见错位：左栏内容框 84.6~619.4、右栏 624.1~1167.0。
若在页面正中间（1190.64/2 = 595.32）一刀切，会把左栏最后 1~2 个字
（比如「千克」的「千」）切到右页去，左页读起来就成了「多少克」。

做法：
1. 从内容流里识别左右两栏真实的内容框（那一圈页边框线）；
2. 以「左栏右边框与右栏左边框的中点」为切口，两页各自保留自己的边框；
3. 每栏按「A4 宽 595.32pt、以该栏内容框为中心」重设 MediaBox，原点归零；
4. 给该页内容流先平移、再套一个只覆盖本栏的裁剪框，邻页溢出的内容被裁掉；
5. 顺带清掉页边上黑色实心小方块（装订/裁切标记）与左侧「姓名学号」竖条。

全程 PDF 增量更新，不栅格化，字体/公式/图片矢量无损。

用法:
    python split_a3.py <输入.pdf> [输出.pdf]
    python split_a3.py in.pdf out.pdf --keep-marks           # 保留黑色裁切标记
    python split_a3.py in.pdf out.pdf --keep-strip           # 保留左侧姓名学号竖条
    python split_a3.py in.pdf out.pdf --mark-size 28.2x14.1  # 只认这个尺寸的标记
"""
import os
import re
import sys
import zlib

A4_W = 595.32          # A4 宽（pt），恰好是 A3 横向宽度的一半

# 黑色实心小方块的默认尺寸区间（pt）。装订/裁切标记一般 20~40 x 10~20。
MARK_W = (14.0, 70.0)
MARK_H = (5.0, 45.0)
FILL_OPS = {b'f', b'f*', b'F', b'B', b'B*', b'b', b'b*'}
STROKE_OPS = {b'S', b's', b'B', b'B*', b'b', b'b*'}


# ---------- 基础工具 ----------
def find_obj(data, num):
    m = re.search(rb'(?<!\d)' + str(num).encode() + rb' 0 obj(.*?)endobj', data, re.S)
    if not m:
        raise RuntimeError('找不到对象 %d 0 obj' % num)
    return m.group(1).strip()


def get_boxes(body):
    m = re.search(rb'/MediaBox\s*\[\s*([\d.\-]+)\s+([\d.\-]+)\s+([\d.\-]+)\s+([\d.\-]+)\s*\]', body)
    if not m:
        raise RuntimeError('页面对象里没有 MediaBox')
    return tuple(float(v) for v in m.groups())


def fmt_box(x0, y0, x1, y1):
    return ('[ %.2f %.2f %.2f %.2f]' % (x0, y0, x1, y1)).encode()


def set_boxes(body, value, parent):
    body, n1 = re.subn(rb'/MediaBox\s*\[[^\]]*\]', b'/MediaBox' + value, body)
    if n1 == 0:
        raise RuntimeError('MediaBox 替换失败')
    body = re.sub(rb'/CropBox\s*\[[^\]]*\]', b'/CropBox' + value, body)
    body, n2 = re.subn(rb'/Parent\s+\d+\s+0\s+R', b'/Parent ' + str(parent).encode() + b' 0 R', body)
    if n2 == 0:
        body = body.replace(b'<<', b'<</Parent ' + str(parent).encode() + b' 0 R', 1)
    return body


def get_stream(data, body):
    """取内容流解压后的明文"""
    m = re.search(rb'stream\r?\n(.*?)\r?\nendstream', body, re.S)
    if not m:
        return b''
    raw = m.group(1)
    head = body.split(b'stream')[0]
    if b'FlateDecode' in head:
        try:
            return zlib.decompress(raw)
        except zlib.error:
            return b''
    return raw


# ---------- 黑色裁切标记 ----------
RECT_OP_RE = re.compile(rb'([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+re\s*([A-Za-z*]+)')


def _inside_any(x, y, w, h, frames, tol=2.0):
    for fx, fy, fw, fh in frames:
        if (x >= fx - tol and y >= fy - tol
                and x + w <= fx + fw + tol and y + h <= fy + fh + tol):
            return True
    return False


def strip_black_marks(stream, frames=None, size=None):
    """删掉正文框外的黑色实心小方块（装订/裁切标记）。

    判据：填充型小矩形（默认 14~70 x 5~45pt），且不被任何一栏内容框完整包含
    —— 标记都画在页边空白里；正文里真正的题号框、答题格是**描边**而非填充，
    且落在内容框内，因此不会被误删。

    frames: [(x, y, w, h), ...] 内容框；为 None 时只按尺寸判断。
    size:   (w, h) 固定尺寸，只删这一种。
    返回 (新流, 删除的方块个数)。
    """
    if size:
        wlo = whi = float(size[0])
        hlo = hhi = float(size[1])
    else:
        wlo, whi = MARK_W
        hlo, hhi = MARK_H

    spans, filled = [], set()
    for m in RECT_OP_RE.finditer(stream):
        if m.group(5) not in FILL_OPS:
            continue
        x, y, w, h = (float(m.group(i)) for i in (1, 2, 3, 4))
        if not (wlo - .01 <= w <= whi + .01 and hlo - .01 <= h <= hhi + .01):
            continue
        if frames and _inside_any(x, y, w, h, frames):
            continue
        filled.add((round(x, 2), round(y, 2), round(w, 2), round(h, 2)))
        spans.append((m.start(), m.end()))
    if not filled:
        return stream, 0

    # 同一矩形上的描边指令（标记常写成「填充 + 同位置描边」）一并删掉，
    # 但只删坐标完全一致的，避免误伤正文细线。
    for m in RECT_OP_RE.finditer(stream):
        if m.group(5) not in STROKE_OPS:
            continue
        key = tuple(round(float(m.group(i)), 2) for i in (1, 2, 3, 4))
        if key in filled:
            spans.append((m.start(), m.end()))

    spans.sort()
    out, last = bytearray(), 0
    for s, e in spans:
        if s < last:
            last = max(last, e)
            continue
        out += stream[last:s]
        last = e
    out += stream[last:]
    return bytes(out), len(filled)


# ---------- 栏位识别 ----------
def detect_columns(stream):
    """从内容流里识别左右两栏的 x 范围与内容框矩形。

    返回 ([(minX, maxX), (minX, maxX)], [(x, y, w, h), ...])，识别失败返回 (None, rects)
    """
    rects = []
    for m in re.finditer(rb'(-?[\d.]+) (-?[\d.]+) (-?[\d.]+) (-?[\d.]+) re', stream):
        x, y, w, h = (float(v) for v in m.groups())
        # 只保留「一栏那么大」的矩形：比正文块大、比整页小
        if 150 < w < 700 and 250 < h < 900 and x >= -5:
            rects.append((x, y, w, h))
    if len(rects) < 2:
        return None, rects

    rects.sort(key=lambda r: r[0] + r[2] / 2.0)
    centers = [r[0] + r[2] / 2.0 for r in rects]
    gaps = [(centers[i + 1] - centers[i], i) for i in range(len(centers) - 1)]
    gap, idx = max(gaps)
    if gap < 30:          # 整页只有一栏（普通 A3 文书），退回中线切分
        return None, rects
    left = rects[:idx + 1]
    right = rects[idx + 1:]
    cols = [(min(r[0] for r in left), max(r[0] + r[2] for r in left)),
            (min(r[0] for r in right), max(r[0] + r[2] for r in right))]
    return cols, rects


# ---------- 无边框兜底：内容 x 覆盖区间 ----------
NUM = rb'-?\d*\.?\d+'
# 组号与 web/split_core.js 的 RE_COV 一一对应：
# cm=1-6 Do=7 Td=8,9 Tm=10-15 re=16-19 m/l=20,21 c=22-27 v/y=28-31 绘制=32 q/Q/BT=33
RE_COV = re.compile(
    b'(' + b')\\s+('.join([NUM] * 6) + b')\\s+cm\\b'
    b'|/(\\w+)\\s+Do\\b'
    b'|(' + NUM + b')\\s+(' + NUM + b')\\s+T[dD]\\b'
    b'|(' + b')\\s+('.join([NUM] * 6) + b')\\s+Tm\\b'
    b'|(' + NUM + b')\\s+(' + NUM + b')\\s+(' + NUM + b')\\s+(' + NUM + b')\\s+re\\b'
    b'|(' + NUM + b')\\s+(' + NUM + b')\\s+[ml]\\b'
    b'|(' + b')\\s+('.join([NUM] * 6) + b')\\s+c\\b'
    b'|(' + b')\\s+('.join([NUM] * 4) + b')\\s+[vy]\\b'
    b'|\\b(f\\*?|F|B\\*?|b\\*?|S|s|W\\*?|n)\\b'
    b'|\\b(q|Q|BT)\\b')

MAT_ID = (1.0, 0.0, 0.0, 1.0, 0.0, 0.0)


def _mat_mul(m, n):
    """PDF 矩阵右乘：m × n（m 后作用）"""
    a1, b1, c1, d1, e1, f1 = m
    a2, b2, c2, d2, e2, f2 = n
    return (a1 * a2 + b1 * c2, a1 * b2 + b1 * d2,
            c1 * a2 + d1 * c2, c1 * b2 + d1 * d2,
            e1 * a2 + f1 * c2 + e2, e1 * b2 + f1 * d2 + f2)


def _mat_x(m, x, y):
    return m[0] * x + m[2] * y + m[4]


def _mat_y(m, x, y):
    return m[1] * x + m[3] * y + m[5]


def _fnum(v):
    return float(v.decode('ascii'))


def collect_coverage(s):
    """扫内容流，跟踪 q/Q/cm 的 CTM，收集所有绘制物（路径/矩形/图像/文字起点）
    在页面坐标系里的 x 覆盖区间。路径按「构造点累积、绘制算子收口取包围盒」处理。

    只在「帧识别失败」（没有栏边框矩形）时用，容错优先于精确。
    """
    ivs = []
    stack = []
    ctm = MAT_ID
    tlm = MAT_ID
    path = []

    def flush():
        if path:
            ivs.append((min(path), max(path)))
            del path[:]

    for m in RE_COV.finditer(s):
        g = m.groups()
        if g[32] is not None:                      # q / Q / BT
            if g[32] == b'q':
                stack.append(ctm)
            elif g[32] == b'Q':
                if stack:
                    ctm = stack.pop()
            else:
                tlm = MAT_ID                       # BT：文字行矩阵复位
            continue
        if g[0] is not None:                       # cm：CTM' = M × CTM
            ctm = _mat_mul(tuple(_fnum(v) for v in g[0:6]), ctm)
            continue
        if g[6] is not None:                       # Do：单元方阵四角
            flush()
            xs = (_mat_x(ctm, 0, 0), _mat_x(ctm, 1, 0), _mat_x(ctm, 0, 1), _mat_x(ctm, 1, 1))
            ivs.append((min(xs), max(xs)))
            continue
        if g[7] is not None:                       # Td/TD：行矩阵平移
            tlm = _mat_mul((1.0, 0.0, 0.0, 1.0, _fnum(g[7]), _fnum(g[8])), tlm)
            ivs.append((_mat_x(ctm, tlm[4], tlm[5]),) * 2)
            continue
        if g[14] is not None:                      # Tm：重设行矩阵
            tlm = tuple(_fnum(v) for v in g[9:15])
            ivs.append((_mat_x(ctm, tlm[4], tlm[5]),) * 2)
            continue
        if g[18] is not None:                      # re：矩形四角
            rx, ry, rw, rh = (_fnum(v) for v in g[15:19])
            xs = (_mat_x(ctm, rx, ry), _mat_x(ctm, rx + rw, ry),
                  _mat_x(ctm, rx, ry + rh), _mat_x(ctm, rx + rw, ry + rh))
            ivs.append((min(xs), max(xs)))
            continue
        if g[20] is not None:                      # m/l：路径构造点
            path.append(_mat_x(ctm, _fnum(g[19]), _fnum(g[20])))
            continue
        if g[26] is not None:                      # c：贝塞尔控制点+终点
            path += [_mat_x(ctm, _fnum(g[21]), _fnum(g[22])),
                     _mat_x(ctm, _fnum(g[23]), _fnum(g[24])),
                     _mat_x(ctm, _fnum(g[25]), _fnum(g[26]))]
            continue
        if g[30] is not None:                      # v/y：路径构造点
            path += [_mat_x(ctm, _fnum(g[27]), _fnum(g[28])),
                     _mat_x(ctm, _fnum(g[29]), _fnum(g[30]))]
            continue
        flush()                                    # 绘制/裁剪算子收口
    flush()
    return ivs


def gutter_from_coverage(ivs, x0, x1, min_gap=7.0):
    """从覆盖区间里找「栏间缝」：合并区间后，取中带（页宽 25%~75%）内
    两侧都有内容的最宽空白带的中心。找不到（缝隙 < min_gap）返回 None。
    """
    lst = []
    for a, b in ivs:
        a, b = max(a, x0), min(b, x1)
        if b - a > 0.01:
            lst.append((a, b))
    if len(lst) < 2:
        return None
    lst.sort()
    merged = [list(lst[0])]
    for a, b in lst[1:]:
        last = merged[-1]
        # 容差只吸收浮点抖动；栏间缝靠「路径包围盒贡献整栏宽度」来保住
        if a <= last[1] + 0.5:
            if b > last[1]:
                last[1] = b
        else:
            merged.append([a, b])
    band_lo = x0 + (x1 - x0) * 0.25
    band_hi = x1 - (x1 - x0) * 0.25
    best, best_w = None, min_gap
    for i in range(len(merged) - 1):
        g0, g1 = merged[i][1], merged[i + 1][0]
        c = (g0 + g1) / 2.0
        if g1 - g0 > best_w and band_lo <= c <= band_hi:
            best_w = g1 - g0
            best = c
    return best


def strip_separator_lines(s, zone_lo, zone_hi, min_tall, max_w=3.0):
    """擦除栏间分隔线：扫内容流里切口附近「窄而高」的子路径（源卷自带的
    竖虚线/分隔线），整段从流里删掉——否则它必然留在某一侧页面的边缘上。
    判据：x 宽 <= max_w、y 高 >= min_tall、中心 x 在 [zone_lo, zone_hi] 内。
    跳过裁剪路径（W 前缀 / n 结尾），不动文字与图形。返回 (新流, 删除条数)。
    """
    cuts = []
    stack = []
    ctm = MAT_ID
    start = -1
    pts = []

    def end_path(end_pos, paint):
        nonlocal start
        if start >= 0 and pts:
            xs = [p[0] for p in pts]
            ys = [p[1] for p in pts]
            w = max(xs) - min(xs)
            h = max(ys) - min(ys)
            cx = (max(xs) + min(xs)) / 2.0
            is_clip = paint == b'n' or paint.startswith(b'W')
            if not is_clip and w <= max_w and h >= min_tall \
                    and zone_lo <= cx <= zone_hi:
                cuts.append((start, end_pos))
        start = -1
        del pts[:]

    for m in RE_COV.finditer(s):
        g = m.groups()
        if g[32] is not None:                      # q / Q / BT：路径内不允许，复位
            start = -1
            del pts[:]
            if g[32] == b'q':
                stack.append(ctm)
            elif g[32] == b'Q':
                if stack:
                    ctm = stack.pop()
            continue
        if g[0] is not None:                       # cm：路径内不允许，复位
            start = -1
            del pts[:]
            ctm = _mat_mul(tuple(_fnum(v) for v in g[0:6]), ctm)
            continue
        if g[6] is not None:                       # Do：图像，复位路径
            start = -1
            del pts[:]
            continue
        if g[7] is not None or g[14] is not None:  # Td/Tm：文字，不影响路径
            continue
        if g[18] is not None:                      # re：矩形四角
            if start < 0:
                start = m.start()
            rx, ry, rw, rh = (_fnum(v) for v in g[15:19])
            pts += [(_mat_x(ctm, rx, ry), _mat_y(ctm, rx, ry)),
                    (_mat_x(ctm, rx + rw, ry), _mat_y(ctm, rx + rw, ry)),
                    (_mat_x(ctm, rx, ry + rh), _mat_y(ctm, rx, ry + rh)),
                    (_mat_x(ctm, rx + rw, ry + rh), _mat_y(ctm, rx + rw, ry + rh))]
            continue
        if g[20] is not None:                      # m/l：路径构造点
            if start < 0:
                start = m.start()
            px, py = _fnum(g[19]), _fnum(g[20])
            pts.append((_mat_x(ctm, px, py), _mat_y(ctm, px, py)))
            continue
        if g[26] is not None:                      # c：贝塞尔三点
            if start < 0:
                start = m.start()
            for gi in (21, 23, 25):
                px, py = _fnum(g[gi]), _fnum(g[gi + 1])
                pts.append((_mat_x(ctm, px, py), _mat_y(ctm, px, py)))
            continue
        if g[30] is not None:                      # v/y：两点
            if start < 0:
                start = m.start()
            for gi in (27, 29):
                px, py = _fnum(g[gi]), _fnum(g[gi + 1])
                pts.append((_mat_x(ctm, px, py), _mat_y(ctm, px, py)))
            continue
        end_path(m.end(), g[31])                   # 绘制算子收口
    if not cuts:
        return s, 0
    out = bytearray()
    last = 0
    for a, b in cuts:
        out += s[last:a]
        last = b
    out += s[last:]
    return bytes(out), len(cuts)


def gutter_from_counts(counts, x0, x1, min_gap=4.0):
    """墨迹兜底：counts[i] 是第 i 个像素列的墨迹像素数，等分覆盖 [x0, x1]。
    返回空白谷中心的 PDF 坐标，找不到返回 None。
    贴着页面左右边缘的空白是页边距，不算栏间缝。
    """
    n = len(counts)
    if not n:
        return None
    max_c = max(counts)
    if max_c <= 0:
        return None
    thr = max(1, max_c * 0.02)
    span = x1 - x0
    best = None
    best_w = min_gap / span * n            # 最小缝宽换算成像素列
    s = -1
    for i in range(n + 1):
        blank = i < n and counts[i] <= thr
        if blank and s < 0:
            s = i
            continue
        if not blank and s >= 0:
            center = (s + i) / 2.0
            if i - s > best_w and s > 0 and i < n \
                    and n * 0.25 <= center <= n * 0.75:
                best_w = i - s
                best = x0 + center / n * span
            s = -1
    return best


def gutter_from_ink_pdfium(src, page_index, x0, x1, min_gap=4.0):
    """可选依赖 pypdfium2：把该页渲染成位图按列统计墨迹，找空白谷。
    没装 pypdfium2 或渲染失败都返回 None（回退到中线），不影响主流程。
    """
    try:
        import pypdfium2 as pdfium
    except ImportError:
        return None
    try:
        doc = pdfium.PdfDocument(src)
        bmp = doc[page_index].render(scale=2.0, grayscale=True)
        w, h, stride = bmp.width, bmp.height, bmp.stride
        buf = bmp.buffer
        counts = [0] * w
        for x in range(w):
            col = 0
            for y in range(h):
                if buf[y * stride + x] < 235:
                    col += 1
            counts[x] = col
        return gutter_from_counts(counts, x0, x1, min_gap)
    except Exception:
        return None


def detect_margin_strip(stream, frame_min, frame_max):
    """识别贴在左侧页边距里的竖条（姓名/学号、考场座次这类长条图片）。

    判据：一条窄而高的图片，右边界落在正文框左边界之外。
    返回它的右边界（pt），没有则 None。
    """
    right = None
    for m in re.finditer(rb'([\d.\-]+) ([\d.\-]+) ([\d.\-]+) ([\d.\-]+) '
                         rb'([\d.\-]+) ([\d.\-]+) cm', stream):
        tail = stream[m.end():m.end() + 160]
        if not re.search(rb'/\w+\s+Do', tail):
            continue
        a, b, c, d, e, f = (float(m.group(i)) for i in range(1, 7))
        w, h = abs(a), abs(d)
        if 10 < w < 90 and 300 < h < 820 and (e + w) <= frame_min + 6:
            right = max(right or 0, e + w)
    return right


def make_stream_obj(num, payload):
    comp = zlib.compress(payload, 9)
    head = ('%d 0 obj\r\n<</Length %d/Filter/FlateDecode>>\r\nstream\r\n'
            % (num, len(comp))).encode()
    return head + comp + b'\r\nendstream\r\nendobj\r\n'


def _dict_end(buf, start):
    """buf[start-2:start] == b'<<'，返回配对 b'>>' 之后的下标；找不到返回 -1。
    粗粒度扫描（只认 << >>，忽略字符串内出现），Resources 字典足够用。"""
    depth, i, n = 1, start, len(buf)
    while i + 1 < n:
        two = buf[i:i + 2]
        if two == b'<<':
            depth += 1
            i += 2
        elif two == b'>>':
            depth -= 1
            if depth == 0:
                return i + 2
            i += 2
        else:
            i += 1
    return -1


FOOTER_FONT_KEY = b'/FtPg'   # 页码字体资源名：避开常见 F1~F12/FK 等正文命名


def ensure_font_resource(page_body, font_num, parent_res=None):
    """把页码字体 /FtPg 注入页面 /Resources。
    页面自带 Resources → 注入其中；没有 → 继承 Pages 树的（若能取到）；
    再没有 → 最小 Resources（只有页码字体）。"""
    if font_num is None:
        return page_body
    entry = b'/FtPg %d 0 R' % font_num
    m = re.search(rb'/Resources\s*<<', page_body)
    if m:
        start = m.end()
        end = _dict_end(page_body, start)
        if end > 0:
            inner = page_body[start:end - 2]
            fm = re.search(rb'/Font\s*<<', inner)
            if fm:
                pos = fm.end()
                if _dict_end(inner, pos) > 0:
                    inner = inner[:pos] + entry + b' ' + inner[pos:]
                else:
                    inner += b'/Font<<' + entry + b'>>'
            else:
                inner = b'/Font<<' + entry + b'>>' + inner
            return page_body[:start] + inner + page_body[end - 2:]
    # 页面无 /Resources：继承 Pages 树的
    if parent_res:
        inner = parent_res
        fm = re.search(rb'/Font\s*<<', inner)
        if fm:
            pos = fm.end()
            if _dict_end(inner, pos) > 0:
                inner = inner[:pos] + entry + b' ' + inner[pos:]
            else:
                inner += b'/Font<<' + entry + b'>>'
        else:
            inner = b'/Font<<' + entry + b'>>' + inner
        idx = page_body.rfind(b'>>')
        return page_body[:idx] + b'/Resources<<' + inner + b'>>' + page_body[idx:]
    # 都没有：最小资源（只保证页码字体可用）
    idx = page_body.rfind(b'>>')
    return page_body[:idx] + b'/Resources<</Font<<' + entry + b'>>>>' + page_body[idx:]


def footer_ops(label, page_w=A4_W, y=12.0, size=9.0):
    """页脚页码的内容流算子（必须在 q…Q 组外、默认坐标系里追加）。
    Helvetica 数字宽 556/1000、空格与斜杠 278/1000（近似居中够用）。
    字体名 FOOTER_FONT_KEY（/FtPg），由 ensure_font_resource 注入 Resources。"""
    digits = sum(1 for c in label if 48 <= c <= 57)
    w = digits * 5.0 + (len(label) - digits) * 2.5
    x = (page_w - w) / 2.0
    return (b'0.45 0.45 0.45 rg BT ' + FOOTER_FONT_KEY + b' %.1f Tf %.2f %.1f Td ('
            % (size, x, y) + label + b') Tj ET\r\n')


def split(src, dst=None, keep_marks=False, keep_strip=False, mark_size=None, footer=True):
    if dst is None:
        dst = os.path.splitext(src)[0] + '-A4分割.pdf'
    data = open(src, 'rb').read()

    trailers = re.findall(rb'trailer\s*<<(.*?)>>', data, re.S)
    if not trailers:
        raise RuntimeError('这个 PDF 是 xref-stream 格式（Word/WPS 导出很常见），'
                           '本脚本暂不支持；请用在线版 tool.html 切分（浏览器端支持）')
    trailer = trailers[-1]
    size = int(re.search(rb'/Size\s+(\d+)', trailer).group(1))
    root = re.search(rb'/Root\s+(\d+)\s+0\s+R', trailer).group(1).decode()
    prev = int(re.findall(rb'startxref\s+(\d+)', data)[-1])

    pages_num, kids = None, []
    for m in re.finditer(rb'(\d+) 0 obj\s*<<(.*?)>>\s*endobj', data, re.S):
        body = m.group(2)
        if b'/Type/Pages' in body or b'/Type /Pages' in body:
            pages_num = int(m.group(1))
            kids = [int(v) for v in re.findall(rb'(\d+)\s+0\s+R',
                                              re.search(rb'/Kids\s*\[([^\]]*)\]', body).group(1))]
            break
    if not kids:
        raise RuntimeError('没有找到页树的 Kids')

    new_id = size
    defs, streams, new_kids = [], [], []
    report = []

    # 页脚页码：字体对象号先占一个（Base-14 的 Helvetica 不用嵌入字体文件）
    font_num = None
    parent_res = None
    if footer:
        font_num = new_id
        new_id += 1
        pages_obj = find_obj(data, pages_num)
        pm = re.search(rb'/Resources\s*(<<)', pages_obj)
        if pm:
            pend = _dict_end(pages_obj, pm.end())
            if pend > 0:
                parent_res = pages_obj[pm.end():pend - 2]
    total_out = len(kids) * 2

    for pnum in kids:
        pbody = find_obj(data, pnum)
        x0, y0, x1, y1 = get_boxes(pbody)
        cont = int(re.search(rb'/Contents\s+(\d+)', pbody).group(1))
        cbody = find_obj(data, cont)
        cstream = get_stream(data, cbody)

        cols, frames = detect_columns(cstream)

        if not keep_marks:
            cstream, n_mark = strip_black_marks(cstream, frames, mark_size)
            if n_mark:
                report.append('  第 %d 页：清黑方块 %d 个'
                              % (kids.index(pnum) + 1, n_mark))

        if cols is None:
            # 没有栏边框矩形（无边框排版）：先按内容流的 x 覆盖区间找栏间空白带，
            # 再不行且有 pypdfium2 时按渲染墨迹找，最后才退回页面中线
            valley = gutter_from_coverage(collect_coverage(cstream), x0, x1)
            if valley is None:
                valley = gutter_from_ink_pdfium(src, kids.index(pnum), x0, x1)
                if valley is not None:
                    report.append('  第 %d 页：按墨迹定切口 x=%.1f，请核对两侧'
                                  % (kids.index(pnum) + 1, valley))
            if valley is not None:
                boundary = valley
                cols = [(x0, boundary), (boundary, x1)]
                if not report or '墨迹' not in report[-1]:
                    report.append('  第 %d 页：按内容空隙定切口 x=%.1f，请核对两侧'
                                  % (kids.index(pnum) + 1, boundary))
            else:
                mid = (x0 + x1) / 2.0
                cols = [(x0, mid), (mid, x1)]
                boundary = mid
                report.append('  第 %d 页：未识别到双栏，按中线切分' % (kids.index(pnum) + 1))
        else:
            # 两栏之间那条缝：取左栏右边框与右栏左边框的中点，
            # 这样左页保留自己的边框，右页也保留自己的边框，互不越界。
            boundary = (cols[0][1] + cols[1][0]) / 2.0

        # 擦除源卷自带的栏间分隔线（切口附近窄而高的竖线），否则它必然
        # 留在某一侧页面的边缘上
        cstream, n_sep = strip_separator_lines(
            cstream, boundary - 6.0, boundary + 18.0, (y1 - y0) * 0.5)
        if n_sep:
            report.append('  第 %d 页：擦分隔线 %d 条'
                          % (kids.index(pnum) + 1, n_sep))

        clips = [(x0, boundary), (boundary, x1)]
        report.append('  第 %d 页：切口 x=%.1f' % (kids.index(pnum) + 1, boundary))

        # 左侧页边距里的「姓名/学号」竖条：切出去，不进任何一页
        if not keep_strip:
            strip_right = detect_margin_strip(cstream, cols[0][0], cols[0][1])
            if strip_right:
                clips[0] = (strip_right + 2.0, boundary)
                report.append('  第 %d 页：裁左竖条 x<%.1f'
                              % (kids.index(pnum) + 1, strip_right + 2.0))

        for side, (fmin, fmax) in enumerate(cols):
            # ---- 1. 该栏的 A4 窗口：以内容框为中心，宽 595.32 ----
            cx = (fmin + fmax) / 2.0
            wl, wr = cx - A4_W / 2.0, cx + A4_W / 2.0
            if wl < x0:                       # 贴到纸张边缘时整体平移，保持 A4 宽度
                wr += (x0 - wl); wl = x0
            if wr > x1:
                wl -= (wr - x1); wr = x1
            wl, wr = max(wl, x0), min(wr, x1)

            # ---- 2. 只保留本栏内容：x 方向裁剪，y 方向不裁（避免切掉页眉页脚）----
            #     先平移、再下裁剪框：这样裁剪框和内容处在同一坐标系里，
            #     新页面落在 [0, 0, A4_W, H]，打印时不会因原点偏移被缩放。
            #     （顺序反了会把裁剪框钉在旧坐标上，把内容左半截裁掉。）
            cl, cr = clips[side]
            cl, cr = max(cl, x0), min(cr, x1)
            # 裁剪框整体能放进 A4 窗口时，窗口左缘直接贴住裁剪框左缘——
            # 内容靠左，窄栏（如 A4 横向双拼的右栏）不再被居中开窗推到页面右侧
            if cr - cl <= A4_W:
                wl = cl
                wr = wl + A4_W
            wrapped = (b'q\r\n'
                       + ('1 0 0 1 %.2f 0 cm\r\n' % (-wl)).encode()
                       + ('%.2f -60 %.2f %.2f re W n\r\n'
                          % (cl, cr - cl, (y1 - y0) + 120)).encode()
                       + cstream + b'\r\nQ\r\n')
            # 页脚页码：追加在 Q 之后的默认坐标系里，底部居中
            if footer:
                no = kids.index(pnum) * 2 + side + 1
                wrapped += footer_ops(('%d / %d' % (no, total_out)).encode())

            # ---- 3. 生成新内容流 + 新页面字典（左栏复用原页面对象，右栏新建）----
            new_cont = new_id; new_id += 1
            streams.append((new_cont, wrapped))
            if side == 0:
                page_obj = pnum
            else:
                page_obj = new_id; new_id += 1
            page_body = set_boxes(pbody, fmt_box(0, 0, A4_W, y1 - y0), pages_num)
            page_body = re.sub(rb'/Contents\s+\d+\s+0\s+R',
                               b'/Contents ' + str(new_cont).encode() + b' 0 R', page_body)
            page_body = ensure_font_resource(page_body, font_num, parent_res)
            defs.append((page_obj, page_body))
            new_kids.append(page_obj)
            report.append('  第 %d 页%s栏：内容 %.1f~%.1f，裁剪 %.1f~%.1f，窗口 %.1f~%.1f'
                          % (kids.index(pnum) + 1, '右' if side else '左', fmin, fmax, cl, cr, wl, wr))

    pages_body = ('<</Type/Pages/Count %d/Kids[ %s]>>' %
                  (len(new_kids), ' '.join('%d 0 R' % n for n in new_kids))).encode()

    if footer:
        defs.append((font_num, b'<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>'))

    # 双面配对说明（单行版）
    report.append('双面打印：%d 页 = %d 张纸，相邻两页一正一反（1↔2、3↔4…），选「双面 · 沿长边翻转」%s'
                  % (len(new_kids), len(kids), '，页码即顺序' if footer else ''))

    # ---- 4. 写出增量更新 ----
    out = bytearray(data)
    offsets = {}
    for num, body in defs:
        offsets[num] = len(out)
        out += str(num).encode() + b' 0 obj\r\n' + body + b'\r\nendobj\r\n'
    for num, payload in streams:
        offsets[num] = len(out)
        out += make_stream_obj(num, payload)
    offsets[pages_num] = len(out)
    out += str(pages_num).encode() + b' 0 obj\r\n' + pages_body + b'\r\nendobj\r\n'

    xref_off = len(out)
    groups = []
    for n in sorted(offsets):
        if groups and n == groups[-1][-1] + 1:
            groups[-1].append(n)
        else:
            groups.append([n])
    out += b'xref\r\n'
    for g in groups:
        out += ('%d %d\r\n' % (g[0], len(g))).encode()
        for n in g:
            out += ('%010d 00000 n\r\n' % offsets[n]).encode()

    ids = re.search(rb'/ID\s*\[.*?\]', trailer, re.S)
    id_part = ids.group(0) if ids else b''
    info = re.search(rb'/Info\s+(\d+)', trailer)
    info_part = ('/Info %s 0 R' % info.group(1).decode()) if info else ''
    out += ('trailer\r\n<</Size %d/Root %s 0 R%s/Prev %d%s>>\r\n' %
            (new_id, root, info_part, prev, id_part.decode('latin1'))).encode('latin1')
    out += b'startxref\r\n' + str(xref_off).encode() + b'\r\n%%EOF\r\n'
    open(dst, 'wb').write(out)

    print('输出:', dst)
    print('原页数 %d -> 新页数 %d' % (len(kids), len(new_kids)))
    for line in report:
        print(line)
    print('新页面框:', [b.decode() for b in re.findall(rb'/MediaBox\s*\[[^\]]*\]', bytes(out))[-6:]])
    return dst


def main(argv):
    args = [a for a in argv[1:] if not a.startswith('--')]
    flags = [a for a in argv[1:] if a.startswith('--')]
    mark_size, skip = None, None
    for f in flags:
        if f.startswith('--mark-size'):
            if '=' in f:
                val = f.split('=', 1)[1]
            else:
                i = argv.index(f)
                val = argv[i + 1] if i + 1 < len(argv) else ''
                skip = val
            try:
                mark_size = tuple(float(v) for v in val.lower().split('x'))
            except ValueError:
                print('--mark-size 需要 WxH 形式，例如 28.2x14.1')
                return 1
    if skip:
        args = [a for a in args if a != skip]
    if not args:
        print(__doc__)
        return 1
    if not os.path.exists(args[0]):
        print('找不到文件:', args[0])
        return 1
    try:
        split(args[0], args[1] if len(args) > 1 else None,
              keep_marks='--keep-marks' in flags,
              keep_strip='--keep-strip' in flags,
              mark_size=mark_size,
              footer='--no-footer' not in flags)
    except RuntimeError as e:
        print('切分失败:', e)
        return 2
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
