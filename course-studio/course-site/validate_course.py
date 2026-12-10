"课程稿校验器：发布前必须全绿，否则不出成品"
import json, re, sys, os
from difflib import SequenceMatcher

def div_balance(html):
    depth, first_neg = 0, None
    for m in re.finditer(r"<div\b|</div>", html, re.I):
        depth += -1 if m.group(0).lower().startswith("</") else 1
        if depth < 0 and first_neg is None:
            first_neg = m.start()
    if first_neg is not None:
        return "多余的 </div>（字符位置 %d），后续区块会被移出容器" % first_neg
    if depth != 0:
        return "有 %d 个 <div> 没闭合" % depth
    return None

def inline_balance(html):
    out = []
    for tag in ("b", "em", "span", "i"):
        o = len(re.findall(r"<%s[\s>]" % tag, html, re.I))
        c = len(re.findall(r"</%s>" % tag, html, re.I))
        if o != c:
            out.append("<%s> 开 %d 闭 %d" % (tag, o, c))
    return out

# 安全底线：模型只能用受控组件，禁止脚本/内联事件/外链，防止白屏与注入
_FORBIDDEN = [
    (re.compile(r'<script\b', re.I), '禁止 <script> 标签'),
    (re.compile(r'<iframe\b|<object\b|<embed\b', re.I), '禁止外部嵌入标签'),
    (re.compile(r'\son[a-z]+\s*=', re.I), '禁止内联事件属性 on*='),
    (re.compile(r'javascript:', re.I), '禁止 javascript: 协议'),
    (re.compile(r'(?:src|href)\s*=\s*["\']?https?:', re.I), '禁止外部链接'),
]

def _safety_scan(body):
    for pat, msg in _FORBIDDEN:
        if pat.search(body or ''):
            return msg
    return None

def _as_int(v):
    """模型偶发把步号写成字符串（"2"），统一安全转 int；无法转换返回 None。"""
    if isinstance(v, bool):
        return None
    if isinstance(v, int):
        return v
    try:
        return int(str(v).strip())
    except (TypeError, ValueError):
        return None

def _matrix_checks(html):
    """每个 matrix 的声明列数 --mc 必须能整除其 mcell 总数，否则列数与内容不符、会错位。"""
    out=[]
    for m in re.finditer(r'<div class="matrix(?:"|\s)[^>]*>', html or ''):
        opentag=m.group(0)
        mc=4
        mm=re.search(r'--mc\s*:\s*(\d+)', opentag)
        if mm: mc=int(mm.group(1))
        start=m.start(); depth=0; end=start
        for mm2 in re.finditer(r'<div\b|</div>', html[start:]):
            depth += 1 if mm2.group(0).startswith('<div') else -1
            if depth==0:
                end=start+mm2.end(); break
        cells=len(re.findall(r'class="[^"]*mcell', html[start:end]))
        if cells and cells % mc != 0:
            out.append((mc, cells))
    return out

# 顺序型组件：语义本身就是“先后/流程”，多步页里最该逐步揭示
SEQ_COMPONENTS = ["tree", "steps", "nodeflow", "timeline", "vline"]
# 每个顺序组件里需要被逐步揭示的关键子项类名
SEQ_ITEM_CLASS = {"tree": "tree-node", "steps": "step", "nodeflow": "nd",
                  "timeline": "tl-item", "vline": "vi"}

def _element_range_from(html, open_match):
    """从某个开标签匹配起，按同名标签平衡，返回该元素的 (start,end)。"""
    tag = open_match.group(1)
    start = open_match.start(); depth = 0
    for mm in re.finditer(r'<%s\b[^>]*>|</%s>' % (tag, tag), html[start:]):
        depth += 1 if not mm.group(0).startswith('</') else -1
        if depth == 0:
            return start, start + mm.end()
    return start, len(html)

def _seq_step1_visible(block, item_class):
    """统计组件块内、第一步（无任何带 data-s 的祖先元素包裹）就可见的关键子项数。"""
    ds_ranges = []
    for om in re.finditer(r'<(\w+)\b[^>]*\bdata-s="\d+"', block):
        ds_ranges.append(_element_range_from(block, om))
    visible = 0
    for im in re.finditer(r'class="[^"]*\b' + item_class + r'\b', block):
        pos = im.start()
        if not any(a <= pos < b for (a, b) in ds_ranges):
            visible += 1
    return visible

def _component_ranges(html, comp):
    """定位某组件根元素的每个块（start,end），用 split 精确匹配类名，天然防 tree-node 这类子串误匹配。"""
    ranges = []
    for m in re.finditer(r'<div class="([^"]+)"[^>]*>', html or ''):
        if comp in m.group(1).split():
            start = m.start(); depth = 0; end = start
            for mm in re.finditer(r'<div\b|</div>', html[start:]):
                depth += 1 if mm.group(0).startswith('<div') else -1
                if depth == 0:
                    end = start + mm.end(); break
            ranges.append((start, end))
    return ranges


def check(doc, audio_dir=None, full=False):
    errs, warns = [], []
    pages = doc.get("pages", [])
    if not pages:
        errs.append("pages 为空")

    for i, p in enumerate(pages, 1):
        tag = "P%02d《%s》" % (i, p.get("t", "?")[:14])
        s = p.get("s")
        body = p.get("body") or ""
        vo = p.get("vo") or []

        # 1 步数必须等于旁白段数（这次第 8 页踩过：稿比画面多一段）
        if not isinstance(s, int) or s < 1:
            errs.append("%s s 字段非法：%r" % (tag, s))
        elif len(vo) != s:
            errs.append("%s 旁白 %d 段 ≠ 画面 %d 步（多/少的那段会错位）" % (tag, len(vo), s))

        # 2 div 必须平衡（这次第 7 页踩过：多闭合两个，后两条判断链掉到图区下方）
        b = div_balance(body)
        if b:
            errs.append("%s %s" % (tag, b))
        for x in inline_balance(body):
            errs.append("%s 内联标签不成对：%s" % (tag, x))

        # 安全底线：禁脚本/内联事件/外链
        sf = _safety_scan(body)
        if sf:
            errs.append("%s %s" % (tag, sf))

        # 3 body 里的 data-s 步号不能越界。无 data-s 的元素默认一直可见、可承担第 1 步，
        # 所以不强制 data-s 从 1 开始、也不要求覆盖完整，只要求每个标注都落在 1..s 内
        ds = sorted({int(x) for x in re.findall(r'data-s="(\d+)"', body)})
        if ds and isinstance(s, int):
            bad = [x for x in ds if x < 1 or x > s]
            if bad:
                errs.append("%s data-s 含越界步号 %s，合法范围 1..%d" % (tag, bad, s))

        # 3.5 matrix 声明列数必须与 cell 数量匹配，否则 grid 错位
        for mc, cells in _matrix_checks(body):
            errs.append("%s matrix 声明 %d 列但有 %d 个格子（不能整除），行列错位" % (tag, mc, cells))

        # 3.6 顺序型组件在多步页必须逐步揭示：除第一个锚点（1 项）外，其余子项都要有 data-s 祖先
        if isinstance(s, int) and s >= 2:
            for comp in SEQ_COMPONENTS:
                item_cls = SEQ_ITEM_CLASS[comp]
                for (st, en) in _component_ranges(body, comp):
                    block = body[st:en]
                    visible = _seq_step1_visible(block, item_cls)
                    if visible > 1:
                        errs.append("%s 顺序组件 .%s 有 %d 个子项第 1 步就显示（仅允许 1 个锚点），分步被架空，"
                                    "请给其余子项加 data-s 按认知顺序揭示" % (tag, comp, visible))

        # 4 句子解剖图里的 token 步号不能超界（步号可能是字符串，统一安全转换）
        dia = p.get("dia")
        if dia and isinstance(s, int):
            for row in dia.get("rows", []):
                for tk in row.get("toks", []):
                    tv = _as_int(tk.get("s"))
                    if tv is not None and tv > s:
                        errs.append("%s 图内 token「%s」步号 %s > %d" % (tag, str(tk.get("t"))[:8], tv, s))
                    if tk.get("swap"):
                        at = _as_int(tk["swap"].get("at"))
                        if at is not None and at > s:
                            errs.append("%s 答案替换步 %s 超界" % (tag, at))
                    for key in ("down", "strike", "off"):
                        kv = _as_int(tk.get(key))
                        if kv is not None and kv > s:
                            errs.append("%s token「%s」特技步 %s 超界" % (tag, str(tk.get("t"))[:8], kv))
                    lv = _as_int(tk.get("labat"))
                    if lv is not None and lv > s:
                        errs.append("%s token「%s」标签步 %s 超界" % (tag, str(tk.get("t"))[:8], lv))

        # 5 旁白空段 / 过长（过长会让画面切得跟不上）
        for k, seg in enumerate(vo, 1):
            t = (seg or "").strip()
            if not t:
                errs.append("%s 第 %d 段旁白是空的" % (tag, k))
            elif len(t) > 70:
                warns.append("%s 第 %d 段 %d 字，偏长（约 %.0f 秒）" % (tag, k, len(t), len(t) / 4.6))

        # 6 音频文件必须齐全
        if audio_dir:
            for k in range(1, (s or 0) + 1):
                f = os.path.join(audio_dir, "p%02d_%d.mp3" % (i, k))
                if not os.path.exists(f):
                    errs.append("%s 缺音频 %s" % (tag, os.path.basename(f)))

    # 逐页校验（check_one_page）只跑单页结构/安全门，全局的重复/多样性/密度留到全部页面完成后
    if not full:
        return errs, warns

    # ===== 全局质量门：重复 / 多样性 / 密度 =====
    def _plain(html):
        return re.sub(r'\s+', '', re.sub(r'<[^>]+>', '', html or ''))

    # 7 重复页面：标题完全相同，或正文相似度极高（硬错误）
    plain = [_plain(p.get("body", "")) for p in pages]
    title = [(p.get("t") or "").strip() for p in pages]
    for a in range(len(pages)):
        for c in range(a + 1, len(pages)):
            if title[a] and title[a] == title[c]:
                errs.append("P%02d 与 P%02d 标题完全相同，疑似复制" % (a + 1, c + 1))
            elif plain[a] and plain[c]:
                ratio = SequenceMatcher(None, plain[a], plain[c]).ratio()
                if ratio >= 0.9:
                    errs.append("P%02d 与 P%02d 正文相似度 %.0f%%，实质重复" % (a + 1, c + 1, ratio * 100))

    # 8 组件多样性：整份课件至少 4 种数据可视化/结构组件（硬错误，与提示词一致）
    VIZ = ["ctable", "bars", "donut", "ladder", "matrix", "conj-grid", "venn", "nodeflow",
           "mind", "timeline", "vline", "tree", "steps", "formula", "tabs", "accordion"]
    allcls = set()
    for p in pages:
        for c in re.findall(r'class="([^"]+)"', p.get("body", "")):
            allcls.update(c.split())
    used = sorted(v for v in VIZ if v in allcls)
    if len(used) < 4:
        errs.append("数据可视化/结构组件仅用 %d 种（%s），按硬约束至少 4 种，禁止全用卡片段落"
                    % (len(used), "、".join(used) or "无"))

    # 9 密度：单卡片内部文字极少（<15 字符）却占一个卡片位，提醒稀疏留白（警告，不阻断）。
    # 注：视觉行数需渲染后测量，静态只抓"卡片里真没几个字"的极端情况
    def _card_chars(html):
        out = []
        for m in re.finditer(r'<div class="card', html):
            start = m.start(); depth = 0; end = start
            for mm in re.finditer(r'<div\b|</div>', html[start:]):
                depth += 1 if mm.group(0).startswith('<div') else -1
                if depth == 0:
                    end = start + mm.end(); break
            out.append(len(_plain(html[start:end])))
        return out

    for i, p in enumerate(pages, 1):
        body = p.get("body", "")
        if "metric" in body:   # 大数字卡天然字少，跳过
            continue
        sparse = [c for c in _card_chars(body) if c < 15]
        if sparse:
            warns.append("P%02d 有 %d 个卡片内部不足 15 字，检查是否大卡片留白" % (i + 1, len(sparse)))

    return errs, warns

def main(path, audio_dir=None):
    doc = json.load(open(path, encoding="utf-8"))
    errs, warns = check(doc, audio_dir)
    pages = doc.get("pages", [])
    print("检查：%s ｜ %d 页 / %d 步" % (os.path.basename(path), len(pages), sum(p.get("s", 0) for p in pages)))
    for w in warns:
        print("  [提醒] " + w)
    for e in errs:
        print("  [错误] " + e)
    print("结果：" + ("通过，可以生成成品" if not errs else "不通过，共 %d 项，禁止发布" % len(errs)))
    return 1 if errs else 0

if __name__ == "__main__":
    a = sys.argv[1:]
    sys.exit(main(a[0], a[1] if len(a) > 1 else None))
