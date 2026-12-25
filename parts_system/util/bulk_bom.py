"""批量询价 BOM 上传解析工具。

分层约定：
- 路由层（routes/sales.py）只负责接收上传文件和转 HTTP 错误；
- 文件校验、格式解析、行拆分统一放在本工具模块，后续支持其他格式只改这里。
"""

from __future__ import annotations

import csv
import io
import logging
import os
import re

import xlrd
from docx import Document
from openpyxl import load_workbook

logger = logging.getLogger(__name__)

BULK_BOM_MAX_FILE_SIZE = 5 * 1024 * 1024
BULK_BOM_MAX_ROWS = 250
BULK_BOM_ALLOWED_EXTENSIONS = {".xlsx", ".xls", ".csv", ".docx"}

# 表头识别与前端 bulk-parse.js 保持一致：首行任一单元格是表头词且整行不含数字
_HEADER_CELL_PATTERN = re.compile(
    r"^(?:产品名称|物料名称|零件名称|客户名称|规格型号|规格描述|零件型号|产品型号|需求数量|采购数量"
    r"|物料编码|地址|联系人|电话|供应商|客户|备注|品牌|单位|单价|日期|零件号|物料号|图号|品名"
    r"|名称|型号|规格|数量|序号|编码|料号|model(?:\s*no\.?)?|part\s*no\.?|spec(?:ification)?"
    r"|name|qty|quantity|code|brand|unit|price|remark|no\.?)"
    r"(?:[\s:：()（）/.#].*)?$",
    re.IGNORECASE,
)


class BulkBomError(ValueError):
    """BOM 文件校验或解析失败，由路由层转换成 400 提示。"""


def _is_header_line(line: str) -> bool:
    cells = [cell.strip() for cell in line.split("\t") if cell.strip()]
    if not cells:
        return False
    if any(ch.isdigit() for cell in cells for ch in cell):
        return False
    return any(_HEADER_CELL_PATTERN.match(cell) for cell in cells)


def _preamble_row_count(lines: list[str]) -> int:
    """开头前置标题行/表头行的数量，与前端 parseBomRows 的识别规则一致。"""
    non_empty = [line for line in lines if line]
    for position, line in enumerate(non_empty[:3]):
        if _is_header_line(line):
            return position + 1
        cells = [cell.strip() for cell in line.split("\t") if cell.strip()]
        if len(cells) != 1:
            return 0
    return 0


def parse_bom_upload(filename: str, content: bytes) -> dict:
    """校验并解析上传的 BOM 文件，返回按行拆好的文本（单元格用 Tab 分隔）。

    返回值结构：{"lines": [...], "total_rows": 有效数据行数（不含标题/表头）}
    """
    extension = _validate_upload(filename, content)
    parsers = {
        ".xlsx": _parse_xlsx,
        ".xls": _parse_xls,
        ".csv": _parse_csv,
        ".docx": _parse_docx,
    }
    lines = parsers[extension](content)
    while lines and not lines[-1]:
        lines.pop()
    data_rows = sum(1 for line in lines if line) - _preamble_row_count(lines)
    if data_rows <= 0:
        raise BulkBomError("未读取到有效数据")
    if data_rows > BULK_BOM_MAX_ROWS:
        raise BulkBomError(f"单个文件最多支持 {BULK_BOM_MAX_ROWS} 行")
    return {"lines": lines, "total_rows": data_rows}


def _validate_upload(filename: str, content: bytes) -> str:
    extension = os.path.splitext(filename or "")[1].lower()
    if extension not in BULK_BOM_ALLOWED_EXTENSIONS:
        raise BulkBomError("仅支持上传 .xlsx / .xls / .docx / .csv 格式文件")
    if len(content) > BULK_BOM_MAX_FILE_SIZE:
        raise BulkBomError("单个文件不能超过 5MB")
    if not content:
        raise BulkBomError("文件内容为空")
    return extension


def _xls_cell_text(book, cell) -> str:
    if cell.ctype == xlrd.XL_CELL_DATE:
        try:
            return _format_cell(xlrd.xldate_as_datetime(cell.value, book.datemode).strftime("%Y-%m-%d"))
        except (ValueError, OverflowError):
            return ""
    return _format_cell(cell.value)

def _parse_xls(content: bytes) -> list[str]:
    try:
        book = xlrd.open_workbook(file_contents=content)
        sheet = book.sheet_by_index(0)
    except Exception as exc:
        logger.warning("[批量BOM] Excel(.xls) 解析失败: %s", exc)
        raise BulkBomError("Excel 文件解析失败，请确认文件未损坏") from exc
    try:
        return [
            "\t".join(_xls_cell_text(book, sheet.cell(r, c)) for c in range(sheet.ncols)).strip()
            for r in range(sheet.nrows)
        ]
    except Exception as exc:
        logger.warning("[批量BOM] Excel(.xls) 读取失败: %s", exc)
        raise BulkBomError("Excel 文件解析失败，请确认文件未损坏") from exc


def _parse_docx(content: bytes) -> list[str]:
    try:
        document = Document(io.BytesIO(content))
    except Exception as exc:
        logger.warning("[批量BOM] Word(.docx) 解析失败: %s", exc)
        raise BulkBomError("Word 文件解析失败，请确认文件未损坏") from exc
    try:
        from docx.table import Table
        from docx.text.paragraph import Paragraph

        lines = []
        for child in document.element.body.iterchildren():
            tag = child.tag.split("}")[-1]
            if tag == "p":
                text = _format_cell(Paragraph(child, document).text)
                if text:
                    lines.append(text)
            elif tag == "tbl":
                for row in Table(child, document).rows:
                    # 合并单元格在 row.cells 中重复引用同一个 _tc，只保留首格文本，其余留空以对齐列
                    seen = set()
                    cells = []
                    for cell in row.cells:
                        tc_id = id(cell._tc)
                        if tc_id in seen:
                            cells.append("")
                        else:
                            seen.add(tc_id)
                            cells.append(_format_cell(cell.text))
                    lines.append("\t".join(cells).strip())
        return lines
    except Exception as exc:
        logger.warning("[批量BOM] Word(.docx) 读取失败: %s", exc)
        raise BulkBomError("Word 文件解析失败，请确认文件未损坏") from exc


def _format_cell(value) -> str:
    if value is None:
        return ""
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value).replace("\r", " ").replace("\n", " ").replace("\t", " ").strip()


def _parse_xlsx(content: bytes) -> list[str]:
    try:
        workbook = load_workbook(io.BytesIO(content), read_only=True, data_only=True)
    except Exception as exc:
        logger.warning("[批量BOM] Excel 解析失败: %s", exc)
        raise BulkBomError("Excel 文件解析失败，请确认文件未损坏") from exc
    try:
        lines = []
        for row in workbook.active.iter_rows(values_only=True):
            lines.append("\t".join(_format_cell(value) for value in row).strip())
        return lines
    except Exception as exc:
        logger.warning("[批量BOM] Excel 读取失败: %s", exc)
        raise BulkBomError("Excel 文件解析失败，请确认文件未损坏") from exc
    finally:
        workbook.close()


def _decode_text(content: bytes) -> str:
    for encoding in ("utf-8-sig", "gb18030"):
        try:
            return content.decode(encoding)
        except UnicodeDecodeError:
            continue
    return content.decode("utf-8", errors="replace")


def _parse_csv(content: bytes) -> list[str]:
    reader = csv.reader(io.StringIO(_decode_text(content)))
    lines = []
    try:
        for row in reader:
            cells = [str(cell or "").replace("\r", " ").replace("\n", " ").replace("\t", " ").strip() for cell in row]
            lines.append("\t".join(cells).strip())
    except csv.Error as exc:
        logger.warning("[批量BOM] CSV 解析失败: %s", exc)
        raise BulkBomError("CSV 文件解析失败，请确认文件格式正确") from exc
    return lines
