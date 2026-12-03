#!/usr/bin/env python3
"""Report Audit Tool for TP Cowork Asset Research Team (adapted from AI Berkshire).

数据抽检工具：从研究报告 Markdown 中抽取 15%（3-30 个）财务与经营数据点，
与独立可靠信源（聚源/同花顺 iFinD/财汇 MCP、东方财富、巨潮资讯、Macrotrends、StockAnalysis、AAStocks 等）比对，
按 1% 容差输出【准出】(PASS) 或【打回】(FAIL) 判决。

Zero external dependencies — uses only Python stdlib.
Requires Python >= 3.8.

工作流程（三步）：
  Step 1 — 提取数据点，随机抽样 15%：
    "$DSH_TPCOWORK_PYTHON" report_audit.py extract --report <报告路径.md>

  Step 2 — 对抽检清单中的每项从可靠信源取数，填入 fetched_value / fetched_source

  Step 3 — 输入核验结果，输出准出/打回判决：
    "$DSH_TPCOWORK_PYTHON" report_audit.py verdict --results '[...]' --report <报告文件名>
"""

import argparse
import json
import math
import os
import re
import sys
from random import Random

# 涵盖 ASCII 正负号、Unicode 减号(U+2212)、en-dash(U+2013)、全角正负号
_SIGN = r'[+\-−–－＋]?'
_UNIT = r'(?:万亿(?:元|美元|港元|新台币)?|亿(?:元|美元|港元|新台币|RMB|USD|HKD|TWD)?|[xX倍]|%|港元|美元|新台币|元|[BMT])'

_KV_LABEL_RE = re.compile(
    r'(?P<label>[\u4e00-\u9fa5A-Za-z][^\|\n：:*]{1,30})[：:]\s*[~约]?[\$¥€]?'
    r'(?P<num>' + _SIGN + r'[\d,，\.]+)\s*(?P<unit>' + _UNIT + r')?'
)

_SKIP_LABELS = {
    '来源', 'sources', 'source', '说明', '注意', '备注', '数据来源',
    'n/a', '—', '-', '/', '合计', 'total', '单位', '趋势',
    '#', '序号', '评分', '星级', '综合评分', '通过?', '通过？', '通过率', '检查项', '框架',
    '通过项', '未通过项', '部分通过项', '存疑项', '数据不足项', '待核验项',
    '研究日期', '数据截止日期', '截止日期', '信息丰富度', '股票代码',
}

_SKIP_COL_HEADERS = {
    'YOY', 'YOY增速', '增速', '同比', '变化', '趋势', '说明', '备注',
    '评分', '星级', '通过?', '通过？', '判断', '核心判断', '框架', '来源', '数据来源',
}

_TOLERANCE = 0.01  # 1% 容差


def _clean_num(s: str):
    """Parse number strings with commas and Unicode/full-width signs into float."""
    s = s.replace(',', '').replace('，', '').strip()
    for ch in ('−', '–', '－'):
        s = s.replace(ch, '-')
    s = s.replace('＋', '+')
    try:
        return float(s)
    except ValueError:
        return None


def _is_valid_label(label: str) -> bool:
    """Filter out non-financial noise labels."""
    label = label.strip()
    if len(label) < 2:
        return False
    if re.fullmatch(r'[\d\s年季度Q]+', label):
        return False
    if re.match(r'^[+\-\*#\|~\$>_`★☆✅⚠️❌⬜]', label):
        return False
    if '**' in label or '`' in label or '__' in label:
        return False
    if re.fullmatch(r'[+\-]?\d+(\.\d+)?%', label):
        return False
    if label.lower() in _SKIP_LABELS:
        return False
    if re.search(r'(?:通过|不足|存疑|待核验|检查)项$', label):
        return False
    return True


def _parse_md_tables(lines: list) -> list:
    """Parse Markdown tables into (row_label, col_header, value, unit, lineno, raw) tuples."""
    results = []
    i = 0
    in_code = False
    while i < len(lines):
        line = lines[i].strip()
        if line.startswith('```'):
            in_code = not in_code
            i += 1
            continue
        if in_code:
            i += 1
            continue
        if '|' in line and not re.match(r'^\|[\-\s\|:]+\|$', line):
            headers_raw = [h.strip().strip('*_').strip() for h in line.split('|')]
            headers_raw = [h for h in headers_raw if h]
            if i + 1 < len(lines) and re.match(r'^\|[\-\s\|:]+\|$', lines[i + 1].strip()):
                i += 2
                while i < len(lines):
                    dline = lines[i].strip()
                    if not dline or not dline.startswith('|'):
                        break
                    cells = [c.strip().strip('*_~').strip() for c in dline.split('|')]
                    cells = [c for c in cells if c != '']
                    if len(cells) < 2:
                        i += 1
                        continue
                    row_label = cells[0]
                    # 跳过第一列是纯序号的 Checklist 表（如 | 1 | 能理解这个生意吗？ | ✅ | ... |）
                    if re.fullmatch(r'\d+', row_label):
                        i += 1
                        continue
                    for col_idx, cell in enumerate(cells[1:], start=1):
                        col_header = headers_raw[col_idx] if col_idx < len(headers_raw) else f'列{col_idx}'
                        if '★' in cell or '☆' in cell:
                            continue
                        m = re.search(
                            r'[~约]?[\$¥€]?(' + _SIGN + r'[\d,，\.]+)\s*(' + _UNIT + r')?',
                            cell,
                        )
                        if m:
                            val = _clean_num(m.group(1))
                            unit = (m.group(2) or '').strip()
                            if val is not None and val != 0 and abs(val) < 1e15:
                                results.append((row_label, col_header, val, unit, i + 1, dline))
                    i += 1
                continue
        i += 1
    return results


def extract_data_points(md_text: str) -> list:
    """Extract verifiable financial/operational data points from a Markdown report."""
    points = []
    seen = set()

    def _add(label, val, unit, lineno, raw):
        label = re.sub(r'[\*_`]+', '', label).strip()
        if not _is_valid_label(label):
            return
        if val is None or val == 0 or abs(val) > 1e15:
            return
        # 过滤纯年份/日期数字（如 2024, 2025, 2026）无单位时误抽
        if unit == '' and 1990 <= val <= 2035 and float(val).is_integer():
            return
        if re.fullmatch(r'(20\d{2}|Q[1-4]|\d{4}\s*Q[1-4])', label.strip()):
            return
        key = f"{label}|{round(val, 4)}|{unit}"
        if key in seen:
            return
        seen.add(key)
        points.append({
            'id': len(points) + 1,
            'label': label,
            'reported_value': val,
            'unit': unit,
            'raw_text': raw[:120],
            'line_number': lineno,
        })

    lines = md_text.split('\n')

    # 1. 多列 Markdown 表格
    for row_label, col_header, val, unit, lineno, raw in _parse_md_tables(lines):
        if not _is_valid_label(row_label):
            continue
        if col_header.upper() in _SKIP_COL_HEADERS or col_header in _SKIP_COL_HEADERS:
            continue
        label = f"{row_label} · {col_header}" if (col_header and col_header != row_label) else row_label
        _add(label, val, unit, lineno, raw)

    # 2. KV 冒号行
    in_code = False
    for lineno, line in enumerate(lines, start=1):
        stripped = line.strip()
        if stripped.startswith('```'):
            in_code = not in_code
            continue
        if in_code or stripped.startswith('> ') or re.match(r'^#{1,6}\s', stripped):
            continue
        if '|' in stripped:
            continue
        for m in _KV_LABEL_RE.finditer(stripped):
            label = m.group('label')
            val = _clean_num(m.group('num'))
            unit = (m.group('unit') or '').strip()
            _add(label, val, unit, lineno, stripped)

    return points


def sample_points(points: list, ratio: float = 0.15, seed: int = None) -> list:
    """Randomly sample ratio of extracted data points, bounded to [3, 30]."""
    if not points:
        return []
    n = max(3, min(30, math.ceil(len(points) * ratio)))
    n = min(n, len(points))
    rng = Random(seed)
    sampled = rng.sample(points, n)
    return sorted(sampled, key=lambda p: p['line_number'])


def _pct_diff(reported: float, fetched: float) -> float:
    if reported == 0:
        return 0.0 if fetched == 0 else float('inf')
    return abs(reported - fetched) / abs(reported)


def render_verdict(results: list, report_name: str = "") -> dict:
    """Evaluate verified items with 1% tolerance and render PASS/FAIL verdict."""
    print('=' * 70)
    print('报告数据抽检 — 准出/打回判决')
    if report_name:
        print(f'报告：{report_name}')
    print('=' * 70)
    print()

    fail_items = []
    warn_items = []
    skipped_count = 0

    for idx, item in enumerate(results, 1):
        item_id = item.get('id', idx)
        label = item.get('label') or item.get('metric') or '?'
        reported = float(item.get('reported_value', item.get('report_value', 0)))
        unit = item.get('unit', '')
        fetched = item.get('fetched_value')
        source = item.get('fetched_source') or item.get('source') or '?'
        fetched2 = item.get('fetched_value2')
        source2 = item.get('fetched_source2', '')

        if fetched is None:
            skipped_count += 1
            print(f'  ⬜ [{item_id:>2}] {label[:35]:35s} {reported:>12.2f} {unit}  →  [未提供核验值，跳过]')
            continue

        fetched = float(fetched)
        diff1 = _pct_diff(reported, fetched)

        diff2 = None
        if fetched2 is not None:
            fetched2 = float(fetched2)
            diff2 = _pct_diff(reported, fetched2)

        pass1 = diff1 <= _TOLERANCE
        pass2 = (diff2 is None) or (diff2 <= _TOLERANCE)

        if pass1 and pass2:
            status = '✅ 通过'
            detail = f'{source}: {fetched:.2f} (偏差 {diff1 * 100:.2f}%)'
            if diff2 is not None:
                detail += f'  |  {source2}: {fetched2:.2f} (偏差 {diff2 * 100:.2f}%)'
        elif not pass1 and not pass2:
            status = '❌ 不通过'
            detail = f'{source}: {fetched:.2f} (偏差 {diff1 * 100:.2f}%)'
            if diff2 is not None:
                detail += f'  |  {source2}: {fetched2:.2f} (偏差 {diff2 * 100:.2f}%)'
            fail_items.append({
                'id': item_id,
                'label': label,
                'reported': reported,
                'unit': unit,
                'fetched': fetched,
                'source': source,
                'fetched2': fetched2,
                'source2': source2,
                'diff1_pct': round(diff1 * 100, 2),
                'diff2_pct': round(diff2 * 100, 2) if diff2 is not None else None,
                'raw_text': item.get('raw_text', ''),
                'line_number': item.get('line_number', 0),
            })
        else:
            status = '⚠️  警告'
            detail = f'{source}: {fetched:.2f} (偏差 {diff1 * 100:.2f}%)'
            if diff2 is not None:
                detail += f'  |  {source2}: {fetched2:.2f} (偏差 {diff2 * 100:.2f}%)'
            warn_items.append({
                'id': item_id,
                'label': label,
                'reported': reported,
                'unit': unit,
                'diff1_pct': round(diff1 * 100, 2),
                'diff2_pct': round(diff2 * 100, 2) if diff2 is not None else None,
            })

        print(f'  {status} [{item_id:>2}] {label[:35]:35s}  报告: {reported:>12.2f} {unit}')
        print(f'              {" " * 38}{detail}')

    print()
    print('-' * 70)

    total = len([r for r in results if r.get('fetched_value') is not None])
    fail_count = len(fail_items)
    warn_count = len(warn_items)
    pass_count = total - fail_count - warn_count

    print(f'  已核验总数: {total}  |  通过: {pass_count}  |  警告: {warn_count}  |  不通过: {fail_count}  |  跳过: {skipped_count}')
    print()

    if fail_count == 0:
        print('【准出】所有已核验抽检数据通过，报告可发布。')
        verdict = 'PASS'
    else:
        print(f'【打回】{fail_count} 个数据点核验不通过，报告需修正后重审。')
        print()
        print('打回原因：')
        for fi in fail_items:
            print(f'  ❌ 第 {fi["line_number"]} 行 | {fi["label"]}')
            print(f'     报告值：{fi["reported"]} {fi["unit"]}')
            print(f'     {fi["source"]}：{fi["fetched"]}  （偏差 {fi["diff1_pct"]}%）')
            if fi.get('fetched2') is not None:
                print(f'     {fi["source2"]}：{fi["fetched2"]}  （偏差 {fi["diff2_pct"]}%）')
            print(f'     原文：{fi["raw_text"][:80]}')
            print()
        verdict = 'FAIL'

    if warn_count > 0:
        print(f'注意：{warn_count} 个数据点两来源结果不一致（超过1%），可能是口径差异（GAAP/Non-GAAP或汇率），请确认正文已注明差异原因。')

    print('=' * 70)

    return {
        'verdict': verdict,
        'pass_count': pass_count,
        'warn_count': warn_count,
        'fail_count': fail_count,
        'skipped_count': skipped_count,
        'total': total,
        'fail_items': fail_items,
        'warn_items': warn_items,
    }


def _force_utf8_stdio():
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding='utf-8', errors='replace')
        except Exception:
            pass


def main():
    _force_utf8_stdio()
    parser = argparse.ArgumentParser(
        description='Report Audit Tool — 研究报告数据抽检工具',
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    sub = parser.add_subparsers(dest='command')

    ext = sub.add_parser('extract', help='从报告提取数据点并随机抽样')
    ext.add_argument('--report', required=True, help='报告文件路径（Markdown）')
    ext.add_argument('--ratio', type=float, default=0.15, help='抽样比例，默认 0.15')
    ext.add_argument('--seed', type=int, default=None, help='随机种子（可选，用于复现）')
    ext.add_argument('--dry-run', action='store_true', help='只打印，不输出 JSON')

    vrd = sub.add_parser('verdict', help='根据核验结果输出准出/打回判决')
    vrd.add_argument('--results', required=True, help='JSON 数组，含 fetched_value 等字段')
    vrd.add_argument('--report', default='', help='报告名称（可选，用于显示）')
    vrd.add_argument('--output-json', action='store_true', help='将判决结果以 JSON 输出到 stdout')

    args = parser.parse_args()

    if args.command == 'extract':
        if not os.path.exists(args.report):
            print(f'❌ 文件不存在: {args.report}', file=sys.stderr)
            sys.exit(1)

        with open(args.report, 'r', encoding='utf-8') as f:
            text = f.read()

        all_points = extract_data_points(text)
        sampled = sample_points(all_points, ratio=args.ratio, seed=args.seed)

        print('=' * 70)
        print('报告数据抽检清单')
        print(f'文件：{args.report}')
        print(f'总提取数据点：{len(all_points)}  |  抽样比例：{args.ratio:.0%}  |  抽检数量：{len(sampled)}')
        if args.seed is not None:
            print(f'随机种子：{args.seed}（可用于复现同一批样本）')
        print('=' * 70)
        print()
        print(f'{"ID":>3}  {"行号":>5}  {"数据标签":<35}  {"报告值":>12}  {"单位"}')
        print(f'{"─" * 3}  {"─" * 5}  {"─" * 35}  {"─" * 12}  {"─" * 6}')
        for p in sampled:
            print(f'{p["id"]:>3}  {p["line_number"]:>5}  {p["label"][:35]:<35}  {p["reported_value"]:>12.2f}  {p["unit"]}')
        print()
        print('↑ 请对上述每个数据点，优先使用已挂载机构 MCP（聚源/同花顺 iFinD/财汇等）与权威公开源核验，填入 fetched_value：')
        print('  A股： 聚源/同花顺 iFinD/财汇 MCP、东方财富（eastmoney.com）、巨潮资讯（cninfo.com.cn）')
        print('  港股：聚源/同花顺 iFinD/财汇 MCP、AAStocks（aastocks.com）、HKEX披露易（hkexnews.hk）、Macrotrends ADR')
        print('  美股：Macrotrends（macrotrends.net）、StockAnalysis（stockanalysis.com）、SEC EDGAR')
        print('  台股：Goodinfo（goodinfo.tw）、MOPS（mops.twse.com.tw）')
        print()

        if not args.dry_run:
            template = [
                {
                    'id': p['id'],
                    'label': p['label'],
                    'reported_value': p['reported_value'],
                    'unit': p['unit'],
                    'line_number': p['line_number'],
                    'raw_text': p['raw_text'],
                    'fetched_value': None,
                    'fetched_source': '',
                    'fetched_value2': None,
                    'fetched_source2': '',
                }
                for p in sampled
            ]
            print('抽检清单 JSON（填入 fetched_value 后，传给 verdict 命令）：')
            print()
            print(json.dumps(template, ensure_ascii=False, indent=2))

    elif args.command == 'verdict':
        try:
            results = json.loads(args.results)
        except json.JSONDecodeError as e:
            print(f'❌ JSON 解析失败: {e}', file=sys.stderr)
            sys.exit(1)

        outcome = render_verdict(results, report_name=args.report or '')
        if args.output_json:
            print(json.dumps(outcome, ensure_ascii=False, indent=2))
        sys.exit(0 if outcome['verdict'] == 'PASS' else 1)

    else:
        parser.print_help()


if __name__ == '__main__':
    main()
