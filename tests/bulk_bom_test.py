import io
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from openpyxl import Workbook

from parts_system.util.bulk_bom import (
    BULK_BOM_MAX_FILE_SIZE,
    BULK_BOM_MAX_ROWS,
    BulkBomError,
    parse_bom_upload,
)


def make_xlsx(rows):
    workbook = Workbook()
    sheet = workbook.active
    for row in rows:
        sheet.append(row)
    buffer = io.BytesIO()
    workbook.save(buffer)
    return buffer.getvalue()


def make_xls(rows):
    try:
        import xlwt
    except ImportError:
        raise unittest.SkipTest("需要 xlwt 生成 .xls 测试样本")

    workbook = xlwt.Workbook()
    sheet = workbook.add_sheet("BOM")
    for r, row in enumerate(rows):
        for c, value in enumerate(row):
            if value is not None:
                sheet.write(r, c, value)
    buffer = io.BytesIO()
    workbook.save(buffer)
    return buffer.getvalue()


def make_docx(rows, title=None):
    from docx import Document

    document = Document()
    if title:
        document.add_paragraph(title)
    table = document.add_table(rows=len(rows), cols=max(len(row) for row in rows))
    for r, row in enumerate(rows):
        for c, value in enumerate(row):
            if value is not None:
                table.cell(r, c).text = str(value)
    buffer = io.BytesIO()
    document.save(buffer)
    return buffer.getvalue()


class ParseBomUploadTest(unittest.TestCase):
    def test_xlsx_keeps_header_but_not_counted_as_data(self):
        content = make_xlsx([
            ["型号", "规格描述", "数量"],
            ["EPJ8-150", "150mm", 2],
            ["ABC-001", None, 1.5],
        ])
        result = parse_bom_upload("bom.xlsx", content)
        self.assertEqual(result["total_rows"], 2)
        self.assertEqual(result["lines"][0], "型号\t规格描述\t数量")
        self.assertIn("EPJ8-150\t150mm\t2", result["lines"])
        self.assertIn("ABC-001\t\t1.5", result["lines"])

    def test_header_with_extra_columns_not_counted(self):
        content = make_xlsx([
            ["名称", "型号", "数量", "联系人", "采购日期"],
            ["抱闸接触器", "GSC1-0901DT 110V50Hz", 5, None, None],
            ["门锁触点", "JY12-A1Z", 10, None, None],
        ])
        result = parse_bom_upload("bom.xlsx", content)
        self.assertEqual(result["total_rows"], 2)
        self.assertEqual(result["lines"][0], "名称\t型号\t数量\t联系人\t采购日期")

    def test_title_and_header_rows_not_counted(self):
        content = make_xlsx([
            ["易梯产品库报价单"],
            ["序号", "名称", "型号", "数量"],
            [1, "5G精英版主机", "YT-D-100", 1],
            [2, "接触器", "GSC1-3201/W W AC220V 50/60Hz", 2],
            [3, "急停按钮", "LA42", 1],
        ])
        result = parse_bom_upload("bom.xlsx", content)
        self.assertEqual(result["total_rows"], 3)
        self.assertEqual(result["lines"][0], "易梯产品库报价单")
        self.assertEqual(result["lines"][1], "序号\t名称\t型号\t数量")

    def test_csv_utf8_sig_and_gbk(self):
        content = "型号,规格描述\nEPJ8-150,150mm\n".encode("utf-8-sig")
        result = parse_bom_upload("a.csv", content)
        self.assertEqual(result["total_rows"], 1)
        self.assertEqual(result["lines"][1], "EPJ8-150\t150mm")

        gbk = "零件号,规格描述\nEPJ8-150,150mm\n".encode("gbk")
        result = parse_bom_upload("a.csv", gbk)
        self.assertEqual(result["total_rows"], 1)
        self.assertEqual(result["lines"][0], "零件号\t规格描述")

    def test_csv_cell_with_comma_kept_in_one_column(self):
        content = '"接触器, 110V",GSC1-0901DT,2\n'.encode("utf-8")
        result = parse_bom_upload("a.csv", content)
        self.assertEqual(result["lines"][0], "接触器, 110V\tGSC1-0901DT\t2")

    def test_header_plus_max_rows_is_allowed(self):
        rows = ["型号,数量"] + [f"M{i},1" for i in range(BULK_BOM_MAX_ROWS)]
        result = parse_bom_upload("max.csv", "\n".join(rows).encode("utf-8"))
        self.assertEqual(result["total_rows"], BULK_BOM_MAX_ROWS)

    def test_over_max_rows_rejected(self):
        rows = [f"M{i},1" for i in range(BULK_BOM_MAX_ROWS + 1)]
        with self.assertRaises(BulkBomError) as ctx:
            parse_bom_upload("over.csv", "\n".join(rows).encode("utf-8"))
        self.assertIn(str(BULK_BOM_MAX_ROWS), str(ctx.exception))

        with_header = ["型号,数量"] + [f"M{i},1" for i in range(BULK_BOM_MAX_ROWS + 1)]
        with self.assertRaises(BulkBomError):
            parse_bom_upload("over.csv", "\n".join(with_header).encode("utf-8"))

    def test_header_only_or_empty_rejected(self):
        for content in (b"", b"\n\n  \n", "型号,规格描述\n".encode("utf-8")):
            with self.assertRaises(BulkBomError):
                parse_bom_upload("a.csv", content)

    def test_bad_extension_size_and_corrupt_xlsx(self):
        with self.assertRaises(BulkBomError):
            parse_bom_upload("a.txt", b"x")
        with self.assertRaises(BulkBomError):
            parse_bom_upload("big.csv", b"a" * (BULK_BOM_MAX_FILE_SIZE + 1))
        with self.assertRaises(BulkBomError):
            parse_bom_upload("a.xlsx", b"not excel")

    def test_xls_header_and_rows(self):
        content = make_xls([
            ["型号", "规格描述", "数量"],
            ["EPJ8-150", "150mm", 2],
            ["ABC-001", None, 1.5],
        ])
        result = parse_bom_upload("bom.xls", content)
        self.assertEqual(result["total_rows"], 2)
        self.assertEqual(result["lines"][0], "型号\t规格描述\t数量")
        self.assertIn("EPJ8-150\t150mm\t2", result["lines"])
        self.assertIn("ABC-001\t\t1.5", result["lines"])

    def test_xls_title_and_header_not_counted(self):
        content = make_xls([
            ["易梯产品库报价单"],
            ["序号", "名称", "型号", "数量"],
            [1, "5G精英版主机", "YT-D-100", 1],
            [2, "接触器", "GSC1-3201/W W AC220V 50/60Hz", 2],
        ])
        result = parse_bom_upload("bom.xls", content)
        self.assertEqual(result["total_rows"], 2)
        self.assertEqual(result["lines"][0], "易梯产品库报价单")

    def test_docx_table_with_title(self):
        content = make_docx([
            ["序号", "名称", "型号", "数量"],
            [1, "5G精英版主机", "YT-D-100", 1],
            [2, "接触器", "GSC1-3201/W W AC220V 50/60Hz", 2],
        ], title="易梯产品库报价单")
        result = parse_bom_upload("bom.docx", content)
        self.assertEqual(result["total_rows"], 2)
        self.assertEqual(result["lines"][0], "易梯产品库报价单")
        self.assertEqual(result["lines"][1], "序号\t名称\t型号\t数量")
        self.assertIn("2\t接触器\tGSC1-3201/W W AC220V 50/60Hz\t2", result["lines"])

    def test_docx_merged_cell_keeps_column_alignment(self):
        from docx import Document

        document = Document()
        table = document.add_table(rows=3, cols=3)
        table.cell(0, 0).merge(table.cell(0, 2)).text = "易梯产品库报价单"
        table.cell(1, 0).text = "型号"
        table.cell(1, 1).text = "规格描述"
        table.cell(1, 2).text = "数量"
        table.cell(2, 0).text = "YT-D-100"
        table.cell(2, 1).text = "5G精英版主机"
        table.cell(2, 2).text = "1"
        buffer = io.BytesIO()
        document.save(buffer)
        result = parse_bom_upload("bom.docx", buffer.getvalue())
        self.assertEqual(result["lines"][0], "易梯产品库报价单")
        self.assertEqual(result["lines"][1], "型号\t规格描述\t数量")
        self.assertEqual(result["lines"][2], "YT-D-100\t5G精英版主机\t1")
        self.assertEqual(result["total_rows"], 1)

    def test_corrupt_docx_and_xls(self):
        with self.assertRaises(BulkBomError) as ctx:
            parse_bom_upload("a.docx", b"not docx")
        self.assertIn("Word", str(ctx.exception))
        with self.assertRaises(BulkBomError) as ctx:
            parse_bom_upload("a.xls", b"not xls")
        self.assertIn("Excel", str(ctx.exception))


class ModelSearchKeysTest(unittest.TestCase):
    """纯段落 Word/粘贴行「中文产品名 + 空格 + 型号」的候选键回归。"""

    def test_chinese_prefix_yields_model_key(self):
        from parts_system.routes.sales import _model_search_keys

        cases = [
            ("抱闸接触器 GSC1-0901DT 110V50Hz", "gsc1-0901dt"),
            ("门锁触点 JY12-A1Z", "jy12-a1z"),
            ("支架 氮气弹簧 GSBR6A", "gsbr6a"),
            ("钢丝绳 8*19S+SF/PP-8mm限", "8*19s+sf/pp-8mm限"),
            ("主接触器 GSC1-4011DT 110V50Hz", "gsc1-4011dt"),
        ]
        for text, expected in cases:
            with self.subTest(text=text):
                self.assertIn(expected, _model_search_keys(text))

    def test_chinese_model_and_spaced_model_not_broken(self):
        from parts_system.routes.sales import _model_search_keys

        self.assertEqual(_model_search_keys("坦克链"), ["坦克链"])
        self.assertEqual(_model_search_keys("5G精英固定螺丝"), ["5g精英固定螺丝"])
        self.assertEqual(
            _model_search_keys("ECN 113 2048 16S15-58"),
            ["ecn113204816s15-58", "ecn"],
        )
        self.assertEqual(
            _model_search_keys("GSC1-0901DT 110V50Hz"),
            ["gsc1-0901dt110v50hz", "gsc1-0901dt"],
        )


if __name__ == "__main__":
    unittest.main()
