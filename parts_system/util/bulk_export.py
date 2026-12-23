"""批量询价 Excel 导出工具。

把批量询价结果整理成可发给客户的报价单；列定义和样式集中在这里，
后续确认模板时只需调整本文件的列配置与样式。
"""

from io import BytesIO
from typing import Optional

from openpyxl import Workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter
from pydantic import BaseModel


class BulkExportRow(BaseModel):
    """批量询价导出单行：前端按当前选中的商品与规格组装后传入。"""

    row_index: int = 0
    product_name: str = ""
    model: str = ""
    specification: str = ""
    product_brand: str = ""
    no_tax_price: Optional[float] = None
    special_invoice_price: Optional[float] = None
    general_invoice_price: Optional[float] = None
    shipping_origin: str = ""
    technical_params: str = ""
    warranty_time: str = ""
    remark: str = ""
    expire_date: str = ""
    freight_remark: str = ""


BULK_EXPORT_COLUMNS = [
    ("序号", 7),
    ("商品名称", 22),
    ("型号", 28),
    ("规格", 36),
    ("品牌", 14),
    ("不含税价", 12),
    ("含专票价", 12),
    ("含普票价", 12),
    ("发货地", 16),
    ("技术参数", 32),
    ("质保期限", 14),
    ("商品备注", 28),
    ("报价有效期", 14),
    ("运费备注", 28),
]

# 数据库里用单个横杠表示"无内容"，导出时应留空，避免显示成 '- 或 –
_EMPTY_PLACEHOLDERS = {"-", "–", "—", "－"}


def _excel_safe_text(value) -> str:
    text = "" if value is None else str(value).strip()
    if text in _EMPTY_PLACEHOLDERS:
        return ""
    # 避免以公式符号开头的文本被 Excel 当成公式执行
    if text[:1] in ("=", "+", "-", "@"):
        return "'" + text
    return text


def build_bulk_export_workbook(rows: list[BulkExportRow]) -> BytesIO:
    """生成批量询价 Excel 工作簿，返回内存中的 xlsx 字节流。"""
    workbook = Workbook()
    sheet = workbook.active
    sheet.title = "报价单"

    last_col = get_column_letter(len(BULK_EXPORT_COLUMNS))
    sheet.merge_cells(f"A1:{last_col}1")
    title_cell = sheet["A1"]
    title_cell.value = "易梯产品库报价单"
    title_cell.font = Font(bold=True, size=14, color="003399")
    title_cell.alignment = Alignment(horizontal="center", vertical="center")
    sheet.row_dimensions[1].height = 35

    thin = Side(style="thin", color="C9D6EA")
    border = Border(left=thin, right=thin, top=thin, bottom=thin)
    header_fill = PatternFill("solid", fgColor="003399")
    header_font = Font(bold=True, color="FFFFFF")
    header_align = Alignment(horizontal="center", vertical="center", wrap_text=True)
    text_align = Alignment(horizontal="left", vertical="center", wrap_text=True)
    center_align = Alignment(horizontal="center", vertical="center", wrap_text=True)
    price_align = Alignment(horizontal="right", vertical="center")

    header_row = 2
    for col_idx, (title, width) in enumerate(BULK_EXPORT_COLUMNS, start=1):
        cell = sheet.cell(row=header_row, column=col_idx, value=title)
        cell.fill = header_fill
        cell.font = header_font
        cell.alignment = header_align
        cell.border = border
        sheet.column_dimensions[get_column_letter(col_idx)].width = width
    sheet.row_dimensions[header_row].height = 25

    for offset, row in enumerate(rows, start=1):
        excel_row = header_row + offset
        sheet.row_dimensions[excel_row].height = 35
        prices = [row.no_tax_price, row.special_invoice_price, row.general_invoice_price]
        values = [
            row.row_index or offset,
            _excel_safe_text(row.product_name),
            _excel_safe_text(row.model),
            _excel_safe_text(row.specification),
            _excel_safe_text(row.product_brand),
            *[round(float(price), 2) if price is not None else None for price in prices],
            _excel_safe_text(row.shipping_origin),
            _excel_safe_text(row.technical_params),
            _excel_safe_text(row.warranty_time),
            _excel_safe_text(row.remark),
            _excel_safe_text(row.expire_date),
            _excel_safe_text(row.freight_remark),
        ]
        for col_idx, value in enumerate(values, start=1):
            cell = sheet.cell(row=excel_row, column=col_idx, value=value)
            cell.border = border
            if col_idx == 1:
                cell.alignment = center_align
            elif 6 <= col_idx <= 8:
                cell.alignment = price_align
                cell.number_format = "#,##0.00"
            else:
                cell.alignment = text_align

    sheet.freeze_panes = f"A{header_row + 1}"
    output = BytesIO()
    workbook.save(output)
    output.seek(0)
    return output
