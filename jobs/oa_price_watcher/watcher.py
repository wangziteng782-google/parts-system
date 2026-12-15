#!/usr/bin/env python
from __future__ import annotations

import json
import os
import sys
import time
import traceback
from datetime import date, datetime
from decimal import Decimal
from pathlib import Path

import pymysql

BASE_DIR = Path(__file__).resolve().parent
STATE_PATH = BASE_DIR / "state.json"
LOG_PATH = BASE_DIR / "change.log"
FIELD_LOG_PATH = BASE_DIR / "field_change.log"
RUN_LOG_PATH = BASE_DIR / "run.log"
LOCK_PATH = BASE_DIR / "watcher.lock"

OA_DB = {
    "host": "120.46.152.222",
    "port": 3306,
    "user": "oa_yixiuti",
    "password": "npFKTmTpzTzGAEcr",
    "database": "oa_yixiuti",
    "charset": "utf8mb4",
    "cursorclass": pymysql.cursors.DictCursor,
    "connect_timeout": 30,
    "read_timeout": 120,
}

SQL = """
SELECT id, update_time, goods_name, goods_spec, factory, supplier, warehouse,
       goods_price, purchase_price, purchase_price_has_tax, tax_rate,
       post_fee_purchase, quotation_type, is_on_sale, delete_time,
       tiered_pricing, names
  FROM yh_goods
 WHERE goods_type_name = %s
   AND delete_time IS NULL
 ORDER BY id
"""
SNAPSHOT_FIELDS = [
    "update_time",
    "goods_name",
    "goods_spec",
    "factory",
    "supplier",
    "warehouse",
    "goods_price",
    "purchase_price",
    "purchase_price_has_tax",
    "tax_rate",
    "post_fee_purchase",
    "quotation_type",
    "is_on_sale",
    "delete_time",
    "tiered_pricing",
    "names",
]

WATCH_FIELDS = [
    "goods_price",
    "purchase_price",
    "purchase_price_has_tax",
    "tax_rate",
    "post_fee_purchase",
    "quotation_type",
    "is_on_sale",
    "goods_name",
    "goods_spec",
    "factory",
    "supplier",
    "warehouse",
    "tiered_pricing",
    "names",
]

LOCATION_FIELDS = [
    "goods_name",
    "goods_spec",
    "factory",
    "supplier",
    "warehouse",
    "tiered_pricing",
    "names",
]

LOG_HEADER = [
    "detected_at",
    "change_type",
    "goods_id",
    "goods_name",
    "goods_spec",
    "factory",
    "supplier",
    "warehouse",
    "tiered_pricing",
    "names",
    "old_update_time",
    "new_update_time",
    "old_goods_price",
    "new_goods_price",
    "old_purchase_price",
    "new_purchase_price",
    "old_purchase_price_has_tax",
    "new_purchase_price_has_tax",
    "old_quotation_type",
    "new_quotation_type",
    "old_is_on_sale",
    "new_is_on_sale",
    "old_goods_name",
    "new_goods_name",
    "old_goods_spec",
    "new_goods_spec",
    "detail",
]

FIELD_LOG_HEADER = [
    "detected_at",
    "goods_id",
    "goods_name",
    "goods_spec",
    "factory",
    "supplier",
    "warehouse",
    "tiered_pricing",
    "names",
    "field_name",
    "old_value",
    "new_value",
    "old_update_time",
    "new_update_time",
    "detail",
]

RUN_LOG_HEADER = [
    "detected_at",
    "status",
    "checked_count",
    "update_time_changed",
    "fields_changed",
    "added_count",
    "removed_count",
    "detail",
]


def now_text() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def normalize(value) -> str:
    if value is None:
        return ""
    if isinstance(value, Decimal):
        return format(value, "f")
    if isinstance(value, datetime):
        return value.strftime("%Y-%m-%d %H:%M:%S")
    if isinstance(value, date):
        return value.strftime("%Y-%m-%d")
    if isinstance(value, bytes):
        return value.decode("utf-8", errors="replace")
    return str(value).strip()


def fetch_rows() -> list[dict]:
    with pymysql.connect(**OA_DB) as conn:
        with conn.cursor() as cur:
            cur.execute(SQL, ("爆品",))
            return cur.fetchall()


def build_snapshot(row: dict) -> dict:
    return {field: normalize(row.get(field)) for field in SNAPSHOT_FIELDS}


def load_state() -> dict:
    if not STATE_PATH.exists():
        return {}
    return json.loads(STATE_PATH.read_text(encoding="utf-8"))


def save_state(state: dict) -> None:
    tmp = STATE_PATH.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, STATE_PATH)


def append_tsv(path: Path, header: list, items: list | None) -> None:
    if not path.exists():
        path.write_text("\t".join(header) + "\n", encoding="utf-8")
    if not items:
        return
    line = "\t".join(normalize(item).replace("\t", " ").replace("\n", " ") for item in items)
    with path.open("a", encoding="utf-8") as file:
        file.write(line + "\n")


def location_snapshot(old: dict | None, new: dict | None) -> dict:
    preferred = new or {}
    if not any(preferred.get(field) for field in LOCATION_FIELDS):
        preferred = old or {}
    return preferred


def location_values(snapshot: dict | None) -> list:
    snapshot = snapshot or {}
    return [snapshot.get(field, "") for field in LOCATION_FIELDS]


def change_row(change_type: str, goods_id: str, old: dict | None, new: dict | None, detail: str = "") -> list:
    old = old or {}
    new = new or {}

    def value(snapshot: dict, field: str) -> str:
        return snapshot.get(field, "")

    return [
        now_text(),
        change_type,
        goods_id,
        *location_values(location_snapshot(old, new)),
        value(old, "update_time"),
        value(new, "update_time"),
        value(old, "goods_price"),
        value(new, "goods_price"),
        value(old, "purchase_price"),
        value(new, "purchase_price"),
        value(old, "purchase_price_has_tax"),
        value(new, "purchase_price_has_tax"),
        value(old, "quotation_type"),
        value(new, "quotation_type"),
        value(old, "is_on_sale"),
        value(new, "is_on_sale"),
        value(old, "goods_name"),
        value(new, "goods_name"),
        value(old, "goods_spec"),
        value(new, "goods_spec"),
        detail,
    ]


def log_change(change_type: str, goods_id: str, old: dict | None, new: dict | None, detail: str = "") -> None:
    append_tsv(LOG_PATH, LOG_HEADER, change_row(change_type, goods_id, old, new, detail))


def log_field_change(goods_id: str, field: str, old: dict, new: dict, detail: str = "") -> None:
    append_tsv(
        FIELD_LOG_PATH,
        FIELD_LOG_HEADER,
        [
            now_text(),
            goods_id,
            *location_values(location_snapshot(old, new)),
            field,
            old.get(field, ""),
            new.get(field, ""),
            old.get("update_time", ""),
            new.get("update_time", ""),
            detail,
        ],
    )


def log_run(status: str, checked: int, update_changed: int, fields_changed: int, added: int, removed: int, detail: str = "") -> None:
    append_tsv(
        RUN_LOG_PATH,
        RUN_LOG_HEADER,
        [now_text(), status, checked, update_changed, fields_changed, added, removed, detail],
    )


def diff_fields(old: dict, new: dict) -> list[tuple[str, str, str]]:
    result = []
    for field in WATCH_FIELDS:
        old_value = old.get(field, "")
        new_value = new.get(field, "")
        if old_value != new_value:
            result.append((field, old_value, new_value))
    return result


def acquire_lock():
    if LOCK_PATH.exists():
        age = time.time() - LOCK_PATH.stat().st_mtime
        if age < 600:
            return None
        LOCK_PATH.unlink(missing_ok=True)
    fd = os.open(LOCK_PATH, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
    os.write(fd, str(os.getpid()).encode("utf-8"))
    return fd


def release_lock(fd) -> None:
    try:
        os.close(fd)
    finally:
        LOCK_PATH.unlink(missing_ok=True)


def main() -> int:
    force_init = "--force-init" in sys.argv
    fd = acquire_lock()
    if fd is None:
        return 0

    try:
        rows = fetch_rows()
        current = {str(row["id"]): build_snapshot(row) for row in rows}

        if force_init or not STATE_PATH.exists():
            save_state(current)
            append_tsv(FIELD_LOG_PATH, FIELD_LOG_HEADER, None)
            log_change("初始化完成", "", {}, {}, f"初始化 {len(current)} 条OA爆品快照")
            log_run("INIT", len(current), 0, 0, 0, 0, "初始化完成")
            return 0

        state = load_state()
        checked = len(current)
        update_changed = 0
        fields_changed = 0
        added = 0
        removed = 0

        for goods_id, new_snapshot in current.items():
            old_snapshot = state.get(goods_id)
            if not old_snapshot:
                added += 1
                log_change("新增爆品", goods_id, None, new_snapshot, "当前OA爆品中新增该商品")
                continue

            old_update_time = old_snapshot.get("update_time", "")
            new_update_time = new_snapshot.get("update_time", "")
            update_time_changed = old_update_time != new_update_time

            if update_time_changed:
                update_changed += 1
                log_change("更新时间变化", goods_id, old_snapshot, new_snapshot, "OA update_time 发生变化")

            diffs = diff_fields(old_snapshot, new_snapshot)
            for field, old_value, new_value in diffs:
                fields_changed += 1
                log_field_change(goods_id, field, old_snapshot, new_snapshot, "字段值变化")

            if diffs and not update_time_changed:
                log_change("字段变化但更新时间未变", goods_id, old_snapshot, new_snapshot, "字段值变化，但OA update_time 未变化")

        for goods_id in list(state.keys()):
            if goods_id not in current:
                removed += 1
                log_change("移出爆品或删除", goods_id, state.get(goods_id), None, "当前未删除爆品中已不存在")
                state.pop(goods_id, None)

        save_state(current)
        detail = "检查完成"
        if update_changed == 0 and fields_changed == 0 and added == 0 and removed == 0:
            detail = "检查完成，无变化"
        log_run("OK", checked, update_changed, fields_changed, added, removed, detail)
        return 0
    except Exception as exc:
        message = f"{type(exc).__name__}: {exc} | {traceback.format_exc(limit=3)}"
        log_change("运行错误", "", {}, {}, message)
        log_run("ERROR", 0, 0, 0, 0, 0, message)
        raise
    finally:
        release_lock(fd)


if __name__ == "__main__":
    raise SystemExit(main())
