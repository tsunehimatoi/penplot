# -*- coding: utf-8 -*-
"""Import rich documents (.md, .html, .docx, .txt) for stationery (flow_text)."""
from __future__ import annotations

import html
import io
import json
import os
import re
import zipfile
import xml.etree.ElementTree as ET
from typing import Any

from .table import decode_text

_W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
_M_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/math'
_C_NS = 'http://schemas.openxmlformats.org/drawingml/2006/chart'
_R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'

_W = f'{{{_W_NS}}}'
_M = f'{{{_M_NS}}}'
_C = f'{{{_C_NS}}}'


def _local(tag: str) -> str:
    return tag.split('}', 1)[-1] if '}' in tag else tag


# ------------------------------------------------------------------ OMML -> LaTeX

def _omml_to_latex(el: ET.Element) -> str:
    """Best-effort Office MathML (m:oMath) to LaTeX converter."""
    tag = _local(el.tag)
    if tag in ('oMath', 'oMathPara', 'e', 'num', 'den', 'sub', 'sup', 'deg', 'lim'):
        return ''.join(_omml_to_latex(c) for c in el)
    if tag == 'r':
        txt = ''.join(c.text or '' for c in el.iter() if _local(c.tag) == 't')
        return txt
    if tag == 't':
        return el.text or ''
    if tag == 'f':  # fraction
        num = el.find(f'{_M}num')
        den = el.find(f'{_M}den')
        n_s = _omml_to_latex(num) if num is not None else ''
        d_s = _omml_to_latex(den) if den is not None else ''
        return f'\\frac{{{n_s}}}{{{d_s}}}'
    if tag == 'sSup':
        base = el.find(f'{_M}e')
        sup = el.find(f'{_M}sup')
        return f'{_omml_to_latex(base) if base is not None else ""}^{{{_omml_to_latex(sup) if sup is not None else ""}}}'
    if tag == 'sSub':
        base = el.find(f'{_M}e')
        sub = el.find(f'{_M}sub')
        return f'{_omml_to_latex(base) if base is not None else ""}_{{{_omml_to_latex(sub) if sub is not None else ""}}}'
    if tag == 'sSubSup':
        base = el.find(f'{_M}e')
        sub = el.find(f'{_M}sub')
        sup = el.find(f'{_M}sup')
        b_s = _omml_to_latex(base) if base is not None else ''
        sub_s = _omml_to_latex(sub) if sub is not None else ''
        sup_s = _omml_to_latex(sup) if sup is not None else ''
        return f'{b_s}_{{{sub_s}}}^{{{sup_s}}}'
    if tag == 'rad':
        deg = el.find(f'{_M}deg')
        base = el.find(f'{_M}e')
        deg_s = _omml_to_latex(deg).strip() if deg is not None else ''
        b_s = _omml_to_latex(base) if base is not None else ''
        return f'\\sqrt[{deg_s}]{{{b_s}}}' if deg_s else f'\\sqrt{{{b_s}}}'
    if tag == 'nary':
        pr = el.find(f'{_M}naryPr')
        chr_el = pr.find(f'{_M}chr') if pr is not None else None
        op = chr_el.get(f'{_M}val', '∑') if chr_el is not None else '∑'
        op_map = {'∑': '\\sum', '∏': '\\prod', '∫': '\\int', '∬': '\\iint', '∮': '\\oint'}
        op_tex = op_map.get(op, '\\sum')
        sub = el.find(f'{_M}sub')
        sup = el.find(f'{_M}sup')
        e = el.find(f'{_M}e')
        res = op_tex
        if sub is not None and _omml_to_latex(sub).strip():
            res += f'_{{{_omml_to_latex(sub)}}}'
        if sup is not None and _omml_to_latex(sup).strip():
            res += f'^{{{_omml_to_latex(sup)}}}'
        if e is not None:
            res += ' ' + _omml_to_latex(e)
        return res
    if tag == 'd':  # delimiter
        pr = el.find(f'{_M}dPr')
        beg = pr.find(f'{_M}begChr').get(f'{_M}val', '(') if pr is not None and pr.find(f'{_M}begChr') is not None else '('
        end = pr.find(f'{_M}endChr').get(f'{_M}val', ')') if pr is not None and pr.find(f'{_M}endChr') is not None else ')'
        inner = ', '.join(_omml_to_latex(c) for c in el.findall(f'{_M}e'))
        return f'\\left{beg}{inner}\\right{end}'
    if tag == 'm':  # matrix
        rows = []
        for mr in el.findall(f'{_M}mr'):
            cells = [_omml_to_latex(e) for e in mr.findall(f'{_M}e')]
            rows.append(' & '.join(cells))
        return '\\begin{pmatrix}' + ' \\\\ '.join(rows) + '\\end{pmatrix}'
    return ''.join(_omml_to_latex(c) for c in el)


# ------------------------------------------------------------------ Word Chart XML -> Chart Spec

def _parse_docx_chart(xml_bytes: bytes) -> dict[str, Any] | None:
    root = ET.fromstring(xml_bytes)
    title_el = root.find(f'.//{_C}title//{_C}t')
    title = title_el.text.strip() if title_el is not None and title_el.text else ''

    chart_type = None
    chart_node = None
    for tag, ctype in [('barChart', 'bar'), ('lineChart', 'line'), ('pieChart', 'pie'),
                       ('scatterChart', 'scatter'), ('areaChart', 'area')]:
        node = root.find(f'.//{_C}{tag}')
        if node is not None:
            chart_type = ctype
            chart_node = node
            break
    if chart_node is None:
        return None

    x_vals: list[str] = []
    series: list[dict[str, Any]] = []
    for ser in chart_node.findall(f'{_C}ser'):
        name_el = ser.find(f'.//{_C}tx//{_C}v')
        name = name_el.text.strip() if name_el is not None and name_el.text else f'系列{len(series) + 1}'
        cats = [v.text or '' for v in ser.findall(f'.//{_C}cat//{_C}v')]
        if cats and not x_vals:
            x_vals = cats
        vals_raw = [v.text for v in ser.findall(f'.//{_C}val//{_C}v')]
        if not vals_raw:
            vals_raw = [v.text for v in ser.findall(f'.//{_C}yVal//{_C}v')]
        nums: list[float] = []
        for vr in vals_raw:
            try:
                nums.append(float(vr))
            except (TypeError, ValueError):
                nums.append(0.0)
        if nums:
            series.append({'name': name, 'data': nums})
    if not series:
        return None
    spec: dict[str, Any] = {'type': chart_type, 'series': series}
    if title:
        spec['title'] = title
    if x_vals:
        spec['x'] = x_vals
    return spec


# ------------------------------------------------------------------ DOCX -> HTML

def _docx_numbering(zf: zipfile.ZipFile) -> dict[str, bool]:
    """Map numId -> ordered (True) / unordered (False)."""
    if 'word/numbering.xml' not in zf.namelist():
        return {}
    root = ET.fromstring(zf.read('word/numbering.xml'))
    abs_ordered: dict[str, bool] = {}
    for ab in root.findall(f'{_W}abstractNum'):
        aid = ab.get(f'{_W}abstractNumId', '')
        lvl = ab.find(f'{_W}lvl')
        fmt = lvl.find(f'{_W}numFmt') if lvl is not None else None
        val = fmt.get(f'{_W}val', 'bullet') if fmt is not None else 'bullet'
        abs_ordered[aid] = val != 'bullet'
    num_ordered: dict[str, bool] = {}
    for num in root.findall(f'{_W}num'):
        nid = num.get(f'{_W}numId', '')
        ref = num.find(f'{_W}abstractNumId')
        aid = ref.get(f'{_W}val', '') if ref is not None else ''
        num_ordered[nid] = abs_ordered.get(aid, False)
    return num_ordered


def _docx_rels(zf: zipfile.ZipFile) -> dict[str, str]:
    if 'word/_rels/document.xml.rels' not in zf.namelist():
        return {}
    root = ET.fromstring(zf.read('word/_rels/document.xml.rels'))
    rels: dict[str, str] = {}
    for rel in root.findall(f'{{{_REL_NS}}}Relationship'):
        rid = rel.get('Id', '')
        target = rel.get('Target', '')
        if rid and target:
            rels[rid] = target if target.startswith('word/') else f'word/{target.lstrip("/")}'
    return rels


def _run_to_html(r: ET.Element) -> str:
    rpr = r.find(f'{_W}rPr')
    bold = italic = underline = strike = sup = sub = False
    if rpr is not None:
        bold = rpr.find(f'{_W}b') is not None and rpr.find(f'{_W}b').get(f'{_W}val') != '0'
        italic = rpr.find(f'{_W}i') is not None and rpr.find(f'{_W}i').get(f'{_W}val') != '0'
        u_el = rpr.find(f'{_W}u')
        underline = u_el is not None and u_el.get(f'{_W}val', 'single') != 'none'
        strike = rpr.find(f'{_W}strike') is not None or rpr.find(f'{_W}dstrike') is not None
        va = rpr.find(f'{_W}vertAlign')
        if va is not None:
            vval = va.get(f'{_W}val', '')
            sup = vval == 'superscript'
            sub = vval == 'subscript'

    parts: list[str] = []
    for child in r:
        lt = _local(child.tag)
        if lt == 't':
            parts.append(html.escape(child.text or ''))
        elif lt == 'tab':
            parts.append('    ')
        elif lt == 'br':
            if child.get(f'{_W}type') == 'page':
                parts.append('<div style="page-break-after: always"></div>')
            else:
                parts.append('<br/>')
    txt = ''.join(parts)
    if not txt:
        return ''
    if sup:
        txt = f'<sup>{txt}</sup>'
    if sub:
        txt = f'<sub>{txt}</sub>'
    if bold:
        txt = f'<strong>{txt}</strong>'
    if italic:
        txt = f'<em>{txt}</em>'
    if underline:
        txt = f'<u>{txt}</u>'
    if strike:
        txt = f'<s>{txt}</s>'
    return txt


def _para_to_html(p: ET.Element, zf: zipfile.ZipFile, rels: dict[str, str],
                  num_ordered: dict[str, bool]) -> tuple[str, str | None]:
    """Returns (html_fragment, list_kind_or_None) where list_kind is 'ol'|'ul'|None."""
    ppr = p.find(f'{_W}pPr')
    tag = 'p'
    align_attr = ''
    list_kind = None

    if ppr is not None:
        ps = ppr.find(f'{_W}pStyle')
        if ps is not None:
            sv = (ps.get(f'{_W}val') or '').lower()
            if sv in ('title',):
                tag = 'h1'
            elif sv in ('subtitle',):
                tag = 'h2'
            elif sv.startswith('heading') or sv.startswith('标题'):
                m = re.search(r'(\d)', sv)
                lvl = min(6, max(1, int(m.group(1)))) if m else 1
                tag = f'h{lvl}'
        jc = ppr.find(f'{_W}jc')
        if jc is not None:
            jv = (jc.get(f'{_W}val') or '').lower()
            amap = {'left': 'left', 'center': 'center', 'right': 'right', 'both': 'justify', 'distribute': 'justify'}
            if jv in amap:
                align_attr = f' style="text-align:{amap[jv]}"'
        numpr = ppr.find(f'{_W}numPr')
        if numpr is not None:
            nid_el = numpr.find(f'{_W}numId')
            nid = nid_el.get(f'{_W}val', '') if nid_el is not None else ''
            if nid and nid != '0':
                list_kind = 'ol' if num_ordered.get(nid, False) else 'ul'

    inner: list[str] = []
    for child in p:
        lt = _local(child.tag)
        if lt == 'r':
            # Check for embedded chart inside drawing
            for chart_ref in child.iter(f'{{{_C_NS}}}chart'):
                rid = chart_ref.get(f'{{{_R_NS}}}id', '')
                target = rels.get(rid)
                if target and target in zf.namelist():
                    spec = _parse_docx_chart(zf.read(target))
                    if spec:
                        inner.append(f'<pre><code class="language-chart">{html.escape(json.dumps(spec, ensure_ascii=False))}</code></pre>')
            inner.append(_run_to_html(child))
        elif lt == 'hyperlink':
            ht = ''.join(_run_to_html(r) for r in child.findall(f'{_W}r'))
            if ht:
                inner.append(f'<a>{ht}</a>')
        elif lt == 'oMath':
            tex = _omml_to_latex(child).strip()
            if tex:
                inner.append(f'<span class="math-inline">${html.escape(tex)}$</span>')
        elif lt == 'oMathPara':
            om = child.find(f'{_M}oMath')
            tex = _omml_to_latex(om if om is not None else child).strip()
            if tex:
                inner.append(f'<div class="math-display">$${html.escape(tex)}$$</div>')

    content = ''.join(inner)
    if list_kind:
        return f'<li>{content}</li>', list_kind
    if not content.strip():
        return '', None
    if content.startswith('<pre><code') or content.startswith('<div class="math-display">'):
        return content, None
    return f'<{tag}{align_attr}>{content}</{tag}>', None


def _table_to_html(tbl: ET.Element, zf: zipfile.ZipFile, rels: dict[str, str],
                   num_ordered: dict[str, bool]) -> str:
    rows_html: list[str] = []
    for ri, tr in enumerate(tbl.findall(f'{_W}tr')):
        cells_html: list[str] = []
        cell_tag = 'th' if ri == 0 else 'td'
        for tc in tr.findall(f'{_W}tc'):
            parts: list[str] = []
            for p in tc.findall(f'{_W}p'):
                frag, _ = _para_to_html(p, zf, rels, num_ordered)
                if frag:
                    # strip outer <p> inside table cell
                    inner = re.sub(r'^<p[^>]*>(.*)</p>$', r'\1', frag, flags=re.DOTALL)
                    parts.append(inner)
            cells_html.append(f'<{cell_tag}>{"<br/>".join(parts)}</{cell_tag}>')
        rows_html.append(f'<tr>{"".join(cells_html)}</tr>')
    return f'<table>{"".join(rows_html)}</table>'


def import_docx(data: bytes) -> tuple[str, list[str]]:
    """Convert a .docx file to semantic HTML (+ math + charts)."""
    warnings: list[str] = []
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as zf:
            if 'word/document.xml' not in zf.namelist():
                raise ValueError('无效的 Word 文档（缺少 word/document.xml）')
            num_ordered = _docx_numbering(zf)
            rels = _docx_rels(zf)
            doc_root = ET.fromstring(zf.read('word/document.xml'))
            body = doc_root.find(f'{_W}body')
            if body is None:
                return '', warnings

            out: list[str] = []
            cur_list: str | None = None
            for child in body:
                lt = _local(child.tag)
                if lt == 'p':
                    frag, lkind = _para_to_html(child, zf, rels, num_ordered)
                    if lkind != cur_list:
                        if cur_list:
                            out.append(f'</{cur_list}>')
                        if lkind:
                            out.append(f'<{lkind}>')
                        cur_list = lkind
                    if frag:
                        out.append(frag)
                elif lt == 'tbl':
                    if cur_list:
                        out.append(f'</{cur_list}>')
                        cur_list = None
                    out.append(_table_to_html(child, zf, rels, num_ordered))
            if cur_list:
                out.append(f'</{cur_list}>')
            return '\n'.join(out), warnings
    except (zipfile.BadZipFile, ET.ParseError) as e:
        raise ValueError(f'无法解析 Word 文档：{e}')


def _docx_numbering_detail(zf: zipfile.ZipFile) -> dict[tuple[str, int], tuple[str, int]]:
    """Map (numId, ilvl) -> (kind: 'ordered'|'bullet', start: int)."""
    if 'word/numbering.xml' not in zf.namelist():
        return {}
    root = ET.fromstring(zf.read('word/numbering.xml'))
    abs_levels: dict[str, dict[int, tuple[str, int]]] = {}
    for ab in root.findall(f'{_W}abstractNum'):
        aid = ab.get(f'{_W}abstractNumId', '')
        lvls: dict[int, tuple[str, int]] = {}
        for lvl in ab.findall(f'{_W}lvl'):
            try:
                ilvl = int(lvl.get(f'{_W}ilvl', '0'))
            except ValueError:
                ilvl = 0
            fmt = lvl.find(f'{_W}numFmt')
            val = fmt.get(f'{_W}val', 'bullet') if fmt is not None else 'bullet'
            kind = 'bullet' if val in ('bullet', 'none') else 'ordered'
            start_el = lvl.find(f'{_W}start')
            try:
                start_val = int(start_el.get(f'{_W}val', '1')) if start_el is not None else 1
            except ValueError:
                start_val = 1
            lvls[ilvl] = (kind, start_val)
        abs_levels[aid] = lvls

    out: dict[tuple[str, int], tuple[str, int]] = {}
    for num in root.findall(f'{_W}num'):
        nid = num.get(f'{_W}numId', '')
        ref = num.find(f'{_W}abstractNumId')
        aid = ref.get(f'{_W}val', '') if ref is not None else ''
        base_lvls = dict(abs_levels.get(aid, {}))
        for ov in num.findall(f'{_W}lvlOverride'):
            try:
                ilvl = int(ov.get(f'{_W}ilvl', '0'))
            except ValueError:
                continue
            so = ov.find(f'{_W}startOverride')
            if so is not None:
                try:
                    sv = int(so.get(f'{_W}val', '1'))
                    prev_kind = base_lvls.get(ilvl, ('ordered', 1))[0]
                    base_lvls[ilvl] = (prev_kind, sv)
                except ValueError:
                    pass
        for ilvl, spec in base_lvls.items():
            out[(nid, ilvl)] = spec
    return out


_TWIPS_TO_MM = 25.4 / 1440.0


def _twips_mm(val: str | None) -> float | None:
    if not val:
        return None
    try:
        mm = round(int(val) * _TWIPS_TO_MM, 2)
        return mm if mm != 0 else None
    except ValueError:
        return None


def _run_to_v2_nodes(r: ET.Element, link: str | None = None) -> tuple[list[dict[str, Any]], bool]:
    """Convert a `<w:r>` element into DocumentV2 inline nodes and a `has_page_break` flag."""
    rpr = r.find(f'{_W}rPr')
    marks: dict[str, Any] = {}
    if rpr is not None:
        b_el = rpr.find(f'{_W}b')
        if b_el is not None and b_el.get(f'{_W}val') not in ('0', 'false'):
            marks['bold'] = True
        i_el = rpr.find(f'{_W}i')
        if i_el is not None and i_el.get(f'{_W}val') not in ('0', 'false'):
            marks['italic'] = True
        u_el = rpr.find(f'{_W}u')
        if u_el is not None and u_el.get(f'{_W}val', 'single') != 'none':
            marks['underline'] = True
        if rpr.find(f'{_W}strike') is not None or rpr.find(f'{_W}dstrike') is not None:
            marks['strike'] = True
        va = rpr.find(f'{_W}vertAlign')
        if va is not None:
            vval = va.get(f'{_W}val', '')
            if vval == 'superscript':
                marks['sup'] = True
            elif vval == 'subscript':
                marks['sub'] = True
    if link:
        marks['underline'] = True
        marks['link'] = link

    nodes: list[dict[str, Any]] = []
    has_page_break = False

    def push_text(s: str):
        if not s:
            return
        if nodes and nodes[-1]['type'] == 'text' and nodes[-1].get('marks') == (marks or None):
            nodes[-1]['text'] += s
        else:
            node: dict[str, Any] = {'type': 'text', 'text': s}
            if marks:
                node['marks'] = dict(marks)
            nodes.append(node)

    for child in r:
        lt = _local(child.tag)
        if lt == 't':
            push_text(child.text or '')
        elif lt == 'tab':
            push_text('\t')
        elif lt == 'br':
            if child.get(f'{_W}type') == 'page':
                has_page_break = True
            else:
                nodes.append({'type': 'lineBreak'})
    return nodes, has_page_break


def _docx_para_to_v2_blocks(
    p: ET.Element,
    zf: zipfile.ZipFile,
    rels: dict[str, str],
    num_detail: dict[tuple[str, int], tuple[str, int]],
    seen_lists: set[tuple[str, int]],
    next_id,
) -> list[dict[str, Any]]:
    """Convert a `<w:p>` into 1+ DocumentV2 blocks (preserving empty paragraphs, indents, spacing, lists, math, charts)."""
    ppr = p.find(f'{_W}pPr')
    style = 'normal'
    align: str | None = None
    list_meta: dict[str, Any] | None = None
    quote_depth = 0
    indent: dict[str, float] = {}
    spacing: dict[str, float] = {}
    page_break_before = False

    if ppr is not None:
        if ppr.find(f'{_W}pageBreakBefore') is not None:
            pb_el = ppr.find(f'{_W}pageBreakBefore')
            if pb_el.get(f'{_W}val') not in ('0', 'false'):
                page_break_before = True
        ps = ppr.find(f'{_W}pStyle')
        if ps is not None:
            sv = (ps.get(f'{_W}val') or '').lower()
            if sv == 'title':
                style = 'h1'
            elif sv == 'subtitle':
                style = 'h2'
            elif sv.startswith('heading') or sv.startswith('标题'):
                m = re.search(r'(\d)', sv)
                lvl = min(6, max(1, int(m.group(1)))) if m else 1
                style = f'h{lvl}'
            elif 'quote' in sv or '引用' in sv:
                quote_depth = 1
        jc = ppr.find(f'{_W}jc')
        if jc is not None:
            jv = (jc.get(f'{_W}val') or '').lower()
            align = {'left': 'L', 'center': 'C', 'right': 'R', 'both': 'D', 'distribute': 'D'}.get(jv)
        numpr = ppr.find(f'{_W}numPr')
        if numpr is not None:
            nid_el = numpr.find(f'{_W}numId')
            ilvl_el = numpr.find(f'{_W}ilvl')
            nid = nid_el.get(f'{_W}val', '') if nid_el is not None else ''
            try:
                ilvl = max(0, min(8, int(ilvl_el.get(f'{_W}val', '0')))) if ilvl_el is not None else 0
            except ValueError:
                ilvl = 0
            if nid and nid != '0':
                kind, start_val = num_detail.get((nid, ilvl), num_detail.get((nid, 0), ('bullet', 1)))
                list_meta = {'kind': kind, 'level': ilvl, 'listId': f'docx_{nid}'}
                if kind == 'ordered' and (nid, ilvl) not in seen_lists:
                    seen_lists.add((nid, ilvl))
                    if start_val != 1:
                        list_meta['start'] = start_val
        ind_el = ppr.find(f'{_W}ind')
        if ind_el is not None and list_meta is None:
            left_mm = _twips_mm(ind_el.get(f'{_W}left') or ind_el.get(f'{_W}start'))
            right_mm = _twips_mm(ind_el.get(f'{_W}right') or ind_el.get(f'{_W}end'))
            first_mm = _twips_mm(ind_el.get(f'{_W}firstLine'))
            if left_mm:
                indent['leftMm'] = left_mm
            if right_mm:
                indent['rightMm'] = right_mm
            if first_mm:
                indent['firstLineMm'] = first_mm
        sp_el = ppr.find(f'{_W}spacing')
        if sp_el is not None:
            bl_attr = sp_el.get(f'{_W}beforeLines')
            al_attr = sp_el.get(f'{_W}afterLines')
            b_tw = sp_el.get(f'{_W}before')
            a_tw = sp_el.get(f'{_W}after')
            try:
                if bl_attr:
                    v = round(int(bl_attr) / 100.0, 2)
                    if v > 0:
                        spacing['beforeLines'] = v
                elif b_tw:
                    v = round(int(b_tw) / 240.0, 2)
                    if v >= 0.5:
                        spacing['beforeLines'] = v
            except ValueError:
                pass
            try:
                if al_attr:
                    v = round(int(al_attr) / 100.0, 2)
                    if v > 0:
                        spacing['afterLines'] = v
                elif a_tw:
                    v = round(int(a_tw) / 240.0, 2)
                    if v >= 0.5:
                        spacing['afterLines'] = v
            except ValueError:
                pass

    out_blocks: list[dict[str, Any]] = []
    if page_break_before:
        out_blocks.append({'id': next_id('b'), 'type': 'pageBreak'})

    runs: list[dict[str, Any]] = []

    def flush_para(force: bool = False):
        nonlocal runs
        if not runs and not force:
            return
        blk: dict[str, Any] = {
            'id': next_id('b'),
            'type': 'paragraph',
            'style': style,
            'runs': runs,
        }
        if align:
            blk['align'] = align
        if list_meta:
            blk['list'] = dict(list_meta)
        if quote_depth:
            blk['quoteDepth'] = quote_depth
        if indent:
            blk['indent'] = dict(indent)
        if spacing:
            blk['spacing'] = dict(spacing)
        out_blocks.append(blk)
        runs = []

    emitted_special = False
    for child in p:
        lt = _local(child.tag)
        if lt == 'r':
            for chart_ref in child.iter(f'{{{_C_NS}}}chart'):
                rid = chart_ref.get(f'{{{_R_NS}}}id', '')
                target = rels.get(rid)
                if target and target in zf.namelist():
                    spec = _parse_docx_chart(zf.read(target))
                    if spec:
                        flush_para()
                        out_blocks.append({'id': next_id('b'), 'type': 'chart', 'spec': spec})
                        emitted_special = True
            r_nodes, has_pb = _run_to_v2_nodes(child)
            runs.extend(r_nodes)
            if has_pb:
                flush_para()
                out_blocks.append({'id': next_id('b'), 'type': 'pageBreak'})
                emitted_special = True
        elif lt == 'hyperlink':
            h_rid = child.get(f'{{{_R_NS}}}id', '')
            href = rels.get(h_rid) or '#'
            for r_el in child.findall(f'{_W}r'):
                r_nodes, has_pb = _run_to_v2_nodes(r_el, link=href)
                runs.extend(r_nodes)
                if has_pb:
                    flush_para()
                    out_blocks.append({'id': next_id('b'), 'type': 'pageBreak'})
                    emitted_special = True
        elif lt == 'oMath':
            tex = _omml_to_latex(child).strip()
            if tex:
                runs.append({'type': 'math', 'id': next_id('m'), 'latex': tex})
        elif lt == 'oMathPara':
            om = child.find(f'{_M}oMath')
            tex = _omml_to_latex(om if om is not None else child).strip()
            if tex:
                flush_para()
                out_blocks.append({'id': next_id('b'), 'type': 'math', 'latex': tex, 'align': align or 'C'})
                emitted_special = True

    # Preserve empty <w:p> blank lines (unless this paragraph only held special block nodes)
    if runs or not emitted_special:
        flush_para(force=True)
    return out_blocks


def _docx_table_to_v2_block(
    tbl: ET.Element,
    zf: zipfile.ZipFile,
    rels: dict[str, str],
    num_detail: dict[tuple[str, int], tuple[str, int]],
    next_id,
) -> dict[str, Any]:
    rows: list[dict[str, Any]] = []
    col_aligns: list[str] = []
    tr_list = tbl.findall(f'{_W}tr')
    for ri, tr in enumerate(tr_list):
        trpr = tr.find(f'{_W}trPr')
        is_hdr = (trpr is not None and trpr.find(f'{_W}tblHeader') is not None) or ri == 0
        cells: list[dict[str, Any]] = []
        for ci, tc in enumerate(tr.findall(f'{_W}tc')):
            cell_runs: list[dict[str, Any]] = []
            cell_align: str | None = None
            paras = tc.findall(f'{_W}p')
            for pi, p in enumerate(paras):
                if pi > 0 and cell_runs:
                    cell_runs.append({'type': 'lineBreak'})
                p_blocks = _docx_para_to_v2_blocks(p, zf, rels, num_detail, set(), next_id)
                for pb in p_blocks:
                    if pb.get('type') == 'paragraph':
                        if cell_align is None and pb.get('align'):
                            cell_align = pb['align']
                        cell_runs.extend(pb.get('runs') or [])
                    elif pb.get('type') == 'math':
                        cell_runs.append({'type': 'math', 'id': next_id('m'), 'latex': pb.get('latex', '')})
            c_obj: dict[str, Any] = {'id': next_id('tc'), 'runs': cell_runs}
            if cell_align:
                c_obj['align'] = cell_align
            if ri == 0:
                col_aligns.append(cell_align or 'L')
            cells.append(c_obj)
        rows.append({'id': next_id('tr'), 'isHeader': is_hdr, 'cells': cells})
    return {
        'id': next_id('b'),
        'type': 'table',
        'border': 'grid',
        'aligns': col_aligns,
        'rows': rows,
    }


def import_docx_v2(data: bytes) -> tuple[dict[str, Any], list[str]]:
    """Parse a .docx file directly into a Word-like `FlowDocumentV2` (zero HTML round-trip)."""
    from ..doc_schema import create_empty_doc_v2

    warnings: list[str] = []
    seq = [0]

    def next_id(prefix: str = 'b') -> str:
        val = f'{prefix}_{seq[0]}'
        seq[0] += 1
        return val

    try:
        with zipfile.ZipFile(io.BytesIO(data)) as zf:
            if 'word/document.xml' not in zf.namelist():
                raise ValueError('无效的 Word 文档（缺少 word/document.xml）')
            num_detail = _docx_numbering_detail(zf)
            rels = _docx_rels(zf)
            doc_root = ET.fromstring(zf.read('word/document.xml'))
            body = doc_root.find(f'{_W}body')
            if body is None:
                return create_empty_doc_v2('b_0'), warnings

            blocks: list[dict[str, Any]] = []
            seen_lists: set[tuple[str, int]] = set()
            for child in body:
                lt = _local(child.tag)
                if lt == 'p':
                    blocks.extend(_docx_para_to_v2_blocks(child, zf, rels, num_detail, seen_lists, next_id))
                elif lt == 'tbl':
                    blocks.append(_docx_table_to_v2_block(child, zf, rels, num_detail, next_id))
            if not blocks:
                return create_empty_doc_v2('b_0'), warnings
            return {'version': 2, 'blocks': blocks}, warnings
    except (zipfile.BadZipFile, ET.ParseError) as e:
        raise ValueError(f'无法解析 Word 文档：{e}')


def _extract_html_body(raw_html: str) -> str:
    m = re.search(r'<body[^>]*>(.*?)</body>', raw_html, flags=re.DOTALL | re.IGNORECASE)
    return m.group(1).strip() if m else raw_html.strip()


def import_rich_document(data: bytes, filename: str) -> dict[str, Any]:
    """Import .md / .markdown / .html / .htm / .docx / .txt -> FlowDocumentV2 payload."""
    from ..doc_convert import html_to_doc_v2, markdown_to_doc_v2, plain_to_doc_v2
    from ..doc_schema import doc_v2_to_plain_text

    ext = os.path.splitext(filename.lower())[1]
    title = os.path.splitext(os.path.basename(filename))[0]
    if ext == '.docx':
        doc_v2, warnings = import_docx_v2(data)
        return {
            'format': 'document_v2',
            'document': doc_v2,
            'content': doc_v2_to_plain_text(doc_v2),
            'title': title,
            'warnings': warnings,
        }
    text, _enc = decode_text(data)
    if ext in ('.html', '.htm'):
        tm = re.search(r'<title[^>]*>(.*?)</title>', text, flags=re.DOTALL | re.IGNORECASE)
        if tm and tm.group(1).strip():
            title = html.unescape(tm.group(1).strip())
        body_html = _extract_html_body(text)
        doc_v2 = html_to_doc_v2(body_html)
        return {
            'format': 'document_v2',
            'document': doc_v2,
            'content': doc_v2_to_plain_text(doc_v2),
            'title': title,
            'warnings': [],
        }
    if ext in ('.md', '.markdown'):
        doc_v2 = markdown_to_doc_v2(text)
        return {
            'format': 'document_v2',
            'document': doc_v2,
            'content': doc_v2_to_plain_text(doc_v2),
            'title': title,
            'warnings': [],
        }
    doc_v2 = plain_to_doc_v2(text)
    return {
        'format': 'document_v2',
        'document': doc_v2,
        'content': text,
        'title': title,
        'warnings': [],
    }
