"""Compute a deterministic summary of a pinned two-column CSV, offline."""

import csv
import hashlib
import io
import re
from decimal import Decimal, ROUND_HALF_EVEN
from pathlib import Path
from statistics import median


def display(value):
    rounded = value.quantize(Decimal("0.000001"), rounding=ROUND_HALF_EVEN)
    return format(rounded, "f").rstrip("0").rstrip(".") if rounded else "0"


def summarize(raw):
    if len(raw) > 512 * 1024:
        raise ValueError
    rows = csv.reader(io.StringIO(raw.decode("utf-8-sig"), newline=""), strict=True)
    header = next(rows, [])
    if len(header) != 2 or not all(name.strip() for name in header):
        raise ValueError

    values = []
    missing = 0
    for index, row in enumerate(rows, start=1):
        if index > 20000 or len(row) != 2 or not row[0].strip():
            raise ValueError
        value = row[1].strip()
        if not value:
            missing += 1
        elif re.fullmatch(r"[+-]?[0-9]{1,12}(?:\.[0-9]{1,6})?", value):
            values.append(Decimal(value))
        else:
            raise ValueError
    if not values:
        raise ValueError

    # Only computed numbers and a fingerprint leave the process. In particular
    # no label or header can introduce links or markup in the report.
    total = sum(values)
    return f"""# CSV 统计摘要

第二列共 {len(values) + missing} 条记录，其中有效 {len(values)} 条，缺失 {missing} 条。空值不计入统计。

| 指标 | 数值 |
| --- | ---: |
| 最小值 | {display(min(values))} |
| 中位数 | {display(median(values))} |
| 最大值 | {display(max(values))} |
| 算术平均值 | {display(total / len(values))} |
| 总和 | {display(total)} |

数值最多保留六位小数，使用四舍六入五成双。

原始 CSV 的 SHA-256 为 {hashlib.sha256(raw).hexdigest()}。
"""


if __name__ == "__main__":
    try:
        report = summarize(Path("/input/observations.csv").read_bytes())
    except (ValueError, csv.Error):
        raise SystemExit("Expected UTF-8 CSV with two columns and at least one decimal value.")
    Path("/output/summary.markdown").write_text(report, encoding="utf-8")
