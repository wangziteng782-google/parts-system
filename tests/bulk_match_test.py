import asyncio
import os
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from parts_system.routes.sales import BulkMatchRequest, BulkMatchRow, bulk_match


def candidate(product_id, model="ABC-1"):
    return {"id": product_id, "product_name": "测试商品", "model": model}


def run_match(rows, candidates):
    with patch(
        "parts_system.routes.sales._fetch_parts_by_model_keys",
        return_value={"abc-1": candidates},
    ), patch(
        "parts_system.routes.sales._fetch_variant_combinations",
        return_value={},
    ):
        return asyncio.run(bulk_match(BulkMatchRequest(rows=rows)))


class BulkMatchSelectionTest(unittest.TestCase):
    def test_locks_selected_product_and_variant_within_candidates(self):
        result = run_match(
            [
                BulkMatchRow(
                    row_index=1,
                    model_text="ABC-1",
                    selected_product_id=102,
                    selected_variant_group_id="variant-102",
                )
            ],
            [candidate(101), candidate(102)],
        )
        item = result["items"][0]
        self.assertEqual(item["status"], "multi_exact")
        self.assertEqual(item["selected_product_id"], 102)
        self.assertEqual(item["selected_variant_group_id"], "variant-102")

    def test_unique_exact_auto_selects_product_and_keeps_variant(self):
        result = run_match(
            [
                BulkMatchRow(
                    row_index=1,
                    model_text="ABC-1",
                    selected_variant_group_id="variant-101",
                )
            ],
            [candidate(101)],
        )
        item = result["items"][0]
        self.assertEqual(item["status"], "exact")
        self.assertEqual(item["selected_product_id"], 101)
        self.assertEqual(item["selected_variant_group_id"], "variant-101")

    def test_selected_product_outside_candidates_is_not_used(self):
        result = run_match(
            [
                BulkMatchRow(
                    row_index=1,
                    model_text="ABC-1",
                    selected_product_id=999,
                    selected_variant_group_id="variant-999",
                )
            ],
            [candidate(101), candidate(102)],
        )
        item = result["items"][0]
        self.assertEqual(item["status"], "multi_exact")
        self.assertIsNone(item["selected_product_id"])


if __name__ == "__main__":
    unittest.main()
