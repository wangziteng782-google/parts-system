"""产品规格与供应商价格模块

负责产品规格字典（spec_name / spec_value）、规格组合（variant_group）、
供应商价格（product_variant_prices）的增删改查，以及对外展示标记的切换。
同时提供 OA 供应商列表查询接口。
"""
import datetime
import uuid
from decimal import Decimal, InvalidOperation
from itertools import product
from typing import Optional, List

from fastapi import BackgroundTasks, HTTPException
from pydantic import BaseModel

from ..bootstrap import app, templates
from ..config import *
from ..model import *
from ..model import get_oa_db as _get_oa_db
from ..util import *
from ..audit import write_operation_log

# OA 供应商数据走本地快照表 oa_suppliers（由 supplier_sync 覆盖写入），不再直连 OA 查询

# ========== 产品规格与供应商价格 ==========
class VariantSpecRequest(BaseModel):
    spec_name: str
    spec_value: str


class VariantSpecNameUpdateRequest(BaseModel):
    old_name: str
    new_name: str


class VariantPriceRequest(BaseModel):
    variant_group_id: str
    supplier: str = ""  # 后端从OA自动填充
    no_tax_price: Optional[float] = None
    purchase_special_invoice: Optional[float] = None
    purchase_general_invoice: Optional[float] = None
    purchase_shipping: Optional[float] = None
    freight_remark: Optional[str] = None
    freight_note: Optional[str] = None  # 运费备注说明，与含/不含运费口径分开存
    retail_price: Optional[float] = None
    shipping_origin: Optional[str] = None
    shipping_time: Optional[str] = None
    warranty_time: Optional[str] = None
    daily_order_time: Optional[str] = None
    quote_time: Optional[str] = None
    expire_date: Optional[str] = None
    is_external_visible: bool = False
    oa_supplier_id: Optional[int] = None  # 可选；不传则使用前端传入的 supplier 名称
    external_price_fields: Optional[str] = None
    remark: Optional[str] = None


class VariantSelection(BaseModel):
    spec_name: str
    spec_value: str


class VariantGroupRequest(BaseModel):
    specs: List[VariantSelection]


def _get_oa_supplier_name(oa_id: int) -> str:
    """按 OA 供应商 ID 取名称，读本地快照表。"""
    conn = get_db()
    try:
        cur = conn.cursor()
        cur.execute("SELECT supplier_name FROM oa_suppliers WHERE oa_supplier_id=%s", (oa_id,))
        row = cur.fetchone()
    finally:
        conn.close()
    if not row:
        raise HTTPException(status_code=400, detail="OA供应商不存在")
    return row["supplier_name"]


def _variant_spec_catalog(cur, product_id: int):
    """按规格名及规格值顺序读取规格字典。"""
    cur.execute(
        """SELECT id, spec_name, spec_value, sort_order
           FROM product_variant_specs
           WHERE part_id=%s AND is_active=1
           ORDER BY sort_order, id""",
        (product_id,),
    )
    catalog = {}
    for row in cur.fetchall():
        catalog.setdefault(row['spec_name'], []).append(row)
    return catalog


def _required_spec_rules(cur, product_id: int):
    """返回命中规则；分类或名称为空表示不限制对应条件。"""
    cur.execute(
        """SELECT rule.id, rule.spec_name, rule.is_required, rule.is_locked,
                  rule.sort_order, rule.remark,
                  rule.product_type AS rule_product_type,
                  rule.product_name AS rule_product_name,
                  rule.product_name_match_mode,
                  (
                    CASE WHEN TRIM(rule.product_type)='' THEN 0 ELSE 1 END
                    + CASE
                        WHEN TRIM(rule.product_name)='' THEN 0
                        WHEN rule.product_name_match_mode='exact' THEN 20
                        WHEN rule.product_name_match_mode='contains' THEN 10
                        ELSE 0
                      END
                  ) AS match_specificity
           FROM parts part
           JOIN product_spec_required_rules rule
             ON (
                TRIM(rule.product_type)=''
                OR TRIM(rule.product_type) COLLATE utf8mb4_unicode_ci
                   = TRIM(COALESCE(part.product_type,'')) COLLATE utf8mb4_unicode_ci
             )
            AND (
                TRIM(rule.product_name)=''
                OR (
                    rule.product_name_match_mode='exact'
                    AND TRIM(rule.product_name) COLLATE utf8mb4_unicode_ci
                        = TRIM(COALESCE(part.product_name,''))
                          COLLATE utf8mb4_unicode_ci
                )
                OR (
                    rule.product_name_match_mode='contains'
                    AND LOCATE(
                        TRIM(rule.product_name) COLLATE utf8mb4_unicode_ci,
                        TRIM(COALESCE(part.product_name,''))
                          COLLATE utf8mb4_unicode_ci
                    ) > 0
                )
            )
            AND NOT (TRIM(rule.product_type)='' AND TRIM(rule.product_name)='')
            AND rule.status=1
           WHERE part.id=%s
           ORDER BY
             match_specificity DESC,
             rule.sort_order, rule.id""",
        (product_id,),
    )
    # 同名规格同时命中多条规则时，条件更多的规则优先；
    # 返回前按显示顺序排列，避免前端出现重复规格名。
    deduplicated = {}
    for row in cur.fetchall():
        deduplicated.setdefault(row['spec_name'], row)
    return sorted(
        deduplicated.values(),
        key=lambda row: (row.get('sort_order', 0), row['id']),
    )


def _locked_required_spec_names(cur, product_id: int):
    return {
        row['spec_name']
        for row in _required_spec_rules(cur, product_id)
        if row.get('is_required') and row.get('is_locked')
    }


def _variant_group_links(cur, product_id: int):
    cur.execute(
        """SELECT link.id, link.variant_group_id, link.spec_id, link.sort_order,
                  link.is_discontinued,
                  spec.spec_name, spec.spec_value, spec.is_active
           FROM product_variant_group_specs link
           JOIN product_variant_specs spec ON spec.id=link.spec_id
           WHERE link.part_id=%s
           ORDER BY link.variant_group_id, link.sort_order, link.id""",
        (product_id,),
    )
    groups = {}
    for row in cur.fetchall():
        groups.setdefault(row['variant_group_id'], []).append(row)
    return groups


def _insert_variant_group(cur, product_id: int, spec_ids, group_id=None):
    group_id = group_id or uuid.uuid4().hex
    unique_ids = list(dict.fromkeys(spec_ids))
    cur.executemany(
        """INSERT INTO product_variant_group_specs
               (part_id, variant_group_id, spec_id, sort_order)
           VALUES(%s,%s,%s,%s)""",
        [(product_id, group_id, spec_id, index) for index, spec_id in enumerate(unique_ids)],
    )
    return group_id


def _ensure_variant_groups_not_empty(cur, product_id: int) -> int:
    """组合被删空时按当前激活规格补回来，否则前端「暂无规格组合」，供应商没地方填。"""
    cur.execute(
        "SELECT COUNT(*) AS count FROM product_variant_group_specs WHERE part_id=%s",
        (product_id,),
    )
    if cur.fetchone()['count']:
        return 0
    catalog = _variant_spec_catalog(cur, product_id)
    if not catalog:
        return 0
    created = 0
    for selection in product(*[catalog[name] for name in catalog.keys()]):
        _insert_variant_group(cur, product_id, [item['id'] for item in selection])
        created += 1
    return created


def _initialize_variant_groups(cur, product_id: int):
    """首次把当前笛卡尔积持久化；旧报价组合优先沿用原ID并绑定缺少规格的第一个值。"""
    # 绝大多数商品早就初始化过，先用普通读走快速路径：
    # 原来一上来就 SELECT ... FOR UPDATE，打开详情要抢 parts 行锁，
    # 并发打开同一商品或有长事务时会卡住甚至超时。
    cur.execute(
        "SELECT variant_groups_initialized FROM parts WHERE id=%s",
        (product_id,),
    )
    part = cur.fetchone()
    if not part:
        raise HTTPException(status_code=404, detail="产品不存在")
    if part.get('variant_groups_initialized'):
        # 初始化过但组合被删光（规格值还在），这里补回来，不然页面填不了供应商
        _ensure_variant_groups_not_empty(cur, product_id)
        return

    cur.execute(
        "SELECT variant_groups_initialized FROM parts WHERE id=%s FOR UPDATE",
        (product_id,),
    )
    part = cur.fetchone()
    if not part:
        raise HTTPException(status_code=404, detail="产品不存在")
    if part.get('variant_groups_initialized'):
        _ensure_variant_groups_not_empty(cur, product_id)
        return

    catalog = _variant_spec_catalog(cur, product_id)
    if not catalog:
        cur.execute(
            "UPDATE parts SET variant_groups_initialized=1 WHERE id=%s",
            (product_id,),
        )
        return

    spec_names = list(catalog.keys())
    existing_groups = _variant_group_links(cur, product_id)

    # 已有价格组合缺少新规格维度时，给它补上每个规格名的第一个值，
    # 保留原 variant_group_id，因此原供应商与价格仍然有效。
    for group_id, links in existing_groups.items():
        linked_names = {link['spec_name'] for link in links}
        for order, spec_name in enumerate(spec_names):
            if spec_name not in linked_names:
                default_spec_id = catalog[spec_name][0]['id']
                cur.execute(
                    """INSERT IGNORE INTO product_variant_group_specs
                           (part_id,variant_group_id,spec_id,sort_order)
                       VALUES(%s,%s,%s,%s)""",
                    (product_id, group_id, default_spec_id, order),
                )

    existing_groups = _variant_group_links(cur, product_id)
    signatures = {
        tuple(sorted(link['spec_id'] for link in links)): group_id
        for group_id, links in existing_groups.items()
    }

    # 补齐当前尚不存在的组合；这些组合没有价格，前端显示为待配置。
    for selection in product(*[catalog[name] for name in spec_names]):
        spec_ids = [item['id'] for item in selection]
        signature = tuple(sorted(spec_ids))
        if signature not in signatures:
            group_id = _insert_variant_group(cur, product_id, spec_ids)
            signatures[signature] = group_id

    cur.execute(
        "UPDATE parts SET variant_groups_initialized=1 WHERE id=%s",
        (product_id,),
    )


def _expand_groups_for_new_spec_value(
    cur,
    product_id: int,
    spec_id: int,
    spec_name: str,
    is_new_name: bool,
):
    """新增规格值后增量扩展组合；新规格名第一个值沿用全部旧组合ID。"""
    groups = {
        group_id: links
        for group_id, links in _variant_group_links(cur, product_id).items()
        if any(link.get('is_active') for link in links)
    }
    if not groups:
        _insert_variant_group(cur, product_id, [spec_id])
        return

    if is_new_name:
        # 新规格名的第一个值直接追加到旧组合，报价通过原组合ID自动保留。
        for order, group_id in enumerate(groups):
            cur.execute(
                """INSERT IGNORE INTO product_variant_group_specs
                       (part_id,variant_group_id,spec_id,sort_order)
                   VALUES(%s,%s,%s,%s)""",
                (product_id, group_id, spec_id, len(groups[group_id])),
            )
        return

    # 同一规格名新增第二、第三个值：按“其他规格值”去重，
    # 每个基础组合生成一个新的待配置组合，不复制任何供应商价格。
    existing_signatures = {
        tuple(sorted(link['spec_id'] for link in links))
        for links in groups.values()
    }
    bases = {}
    for links in groups.values():
        other_ids = tuple(sorted(
            link['spec_id'] for link in links if link['spec_name'] != spec_name
        ))
        bases.setdefault(other_ids, list(other_ids))

    for other_ids in bases.values():
        new_ids = [*other_ids, spec_id]
        signature = tuple(sorted(new_ids))
        if signature not in existing_signatures:
            _insert_variant_group(cur, product_id, new_ids)
            existing_signatures.add(signature)


def _recalculate_part_display_price(product_id, cur):
    """把所有对外展示价的 min/max 写回 parts，单规格/无价格时写 NULL。单次聚合 SQL 代替原 3 次查询。"""
    # 定价模式 2 的展示价来自人工销售价（空供应商行），采购成本不参与
    cur.execute("SELECT pricing_mode FROM parts WHERE id=%s", (product_id,))
    mode_row = cur.fetchone() or {}
    if int(mode_row.get("pricing_mode") or 1) == 2:
        # 只统计被勾选为对外展示的销售价（支持多选）
        cur.execute(
            """SELECT MIN(price) AS min_price, MAX(price) AS max_price FROM (
                   SELECT retail_no_tax_price AS price FROM product_variant_prices
                    WHERE part_id=%s AND supplier='' AND FIND_IN_SET('no_tax', external_price_fields)
                   UNION ALL
                   SELECT retail_special_price FROM product_variant_prices
                    WHERE part_id=%s AND supplier='' AND FIND_IN_SET('special', external_price_fields)
                   UNION ALL
                   SELECT retail_general_price FROM product_variant_prices
                    WHERE part_id=%s AND supplier='' AND FIND_IN_SET('general', external_price_fields)
               ) t""",
            (product_id, product_id, product_id),
        )
        retail = cur.fetchone() or {}
        cur.execute(
            "UPDATE parts SET display_price_min=%s, display_price_max=%s WHERE id=%s",
            (retail.get("min_price"), retail.get("max_price"), product_id),
        )
        return
    cur.execute(
        """SELECT COUNT(DISTINCT variant_group_id) AS group_count,
                  MIN(CASE WHEN FIND_IN_SET('no_tax', external_price_fields) THEN no_tax_price END) AS min_no_tax,
                  MAX(CASE WHEN FIND_IN_SET('no_tax', external_price_fields) THEN no_tax_price END) AS max_no_tax,
                  MIN(CASE WHEN FIND_IN_SET('special', external_price_fields) THEN purchase_special_invoice END) AS min_special,
                  MAX(CASE WHEN FIND_IN_SET('special', external_price_fields) THEN purchase_special_invoice END) AS max_special,
                  MIN(CASE WHEN FIND_IN_SET('general', external_price_fields) THEN purchase_general_invoice END) AS min_general,
                  MAX(CASE WHEN FIND_IN_SET('general', external_price_fields) THEN purchase_general_invoice END) AS max_general
           FROM product_variant_prices WHERE part_id=%s""",
        (product_id,),
    )
    row = cur.fetchone()
    if row['group_count'] <= 1:
        cur.execute(
            "UPDATE parts SET display_price_min=NULL, display_price_max=NULL WHERE id=%s",
            (product_id,),
        )
        return
    # 从聚合结果中找全局 min/max（跳过 NULL）
    lows = [row[k] for k in ('min_no_tax','min_special','min_general') if row[k] is not None]
    highs = [row[k] for k in ('max_no_tax','max_special','max_general') if row[k] is not None]
    if lows and highs:
        cur.execute(
            "UPDATE parts SET display_price_min=%s, display_price_max=%s WHERE id=%s",
            (min(lows), max(highs), product_id),
        )
    else:
        cur.execute(
            "UPDATE parts SET display_price_min=NULL, display_price_max=NULL WHERE id=%s",
            (product_id,),
        )


def _bg_recalculate_display_price(product_id: int):
    """后台任务：用独立连接重算展示价，失败只记日志不影响主流程。"""
    try:
        conn = get_db()
        try:
            cur = conn.cursor()
            _recalculate_part_display_price(product_id, cur)
            conn.commit()
        finally:
            conn.close()
    except Exception:
        logger.exception(f"[后台任务] 产品 {product_id} 展示价重算失败")


# 三档采购价在日志里的固定叫法，与前端价格卡片一一对应（key 与前端 tier.key 一致）
PRICE_TIER_LABELS = [
    ('no_tax_price', '不含票价', 'no_tax'),
    ('purchase_special_invoice', '专票价', 'special'),
    ('purchase_general_invoice', '普票价', 'general'),
]


def _money(value):
    """统一成两位小数的 Decimal；空值返回 None，避免 float 精度和空值比较坑。"""
    if value is None:
        return None
    try:
        number = Decimal(str(value))
    except (InvalidOperation, ValueError):
        return None
    return number.quantize(Decimal('0.01'))


def _price_change_segments(old_row, new_values):
    """只挑出真正发生涨跌的票种档位，形如「不含票价 ↓-50.00（450.00→400.00）」。

    空值→有价（新填）、有价→空值（清空）都不算涨跌——那是录入/清空，不是调价。
    返回空列表表示这次保存没动过任何价格数字。
    """
    if not old_row:
        return []
    segments = []
    for field, label, _tier_key in PRICE_TIER_LABELS:
        old = _money(old_row.get(field))
        new = _money(new_values.get(field))
        if old is None or new is None:
            continue
        delta = new - old
        if delta == 0:
            continue
        arrow = '↓' if delta < 0 else '↑'
        segments.append(f'{label} {arrow}{delta:+}（{old}→{new}）')
    return segments


def _variant_group_spec_text(cur, part_id: int, group_id: str) -> str:
    """把规格组合 uuid 翻译成人能读的「颜色=红、尺寸=大」，日志要看得懂。"""
    cur.execute(
        """SELECT spec.spec_name, spec.spec_value
           FROM product_variant_group_specs link
           JOIN product_variant_specs spec ON spec.id = link.spec_id
           WHERE link.part_id=%s AND link.variant_group_id=%s
           ORDER BY link.sort_order, link.id""",
        (part_id, group_id),
    )
    rows = cur.fetchall()
    return '、'.join(f"{row['spec_name']}={row['spec_value']}" for row in rows) or '默认规格'


def _bg_write_operation_log(*, part_id, operation_type, module_code, detail, user_id=None, product_name=None, model=None):
    """后台任务：用独立连接写操作日志，失败只记日志不影响已保存的业务数据。"""
    try:
        conn = get_db()
        try:
            cur = conn.cursor()
            write_operation_log(
                cur,
                part_id=part_id,
                operation_type=operation_type,
                module_code=module_code,
                detail=detail,
                user_id=user_id,
                product_name=product_name,
                model=model,
            )
            conn.commit()
        finally:
            conn.close()
    except Exception:
        logger.exception(f"[后台任务] 操作日志写入失败 part_id={part_id}")


@app.get("/api/products/{product_id}/variant-specs")
def get_variant_specs(product_id: int):
    conn = get_db()
    try:
        cur = conn.cursor()
        cur.execute(
            """SELECT * FROM product_variant_specs
               WHERE part_id=%s AND is_active=1
               ORDER BY sort_order,id""",
            (product_id,),
        )
        rows = cur.fetchall()
        grouped = {}
        for row in rows:
            item = grouped.setdefault(row['spec_name'], {'spec_name': row['spec_name'], 'values': []})
            item['values'].append({'id': row['id'], 'value': row['spec_value']})

        # 规则规格名可以在没有规格值时直接展示，但不写空值到规格表，
        # 因此不会参与笛卡尔积，也不会生成“规格值为空”的组合。
        result = []
        for rule in _required_spec_rules(cur, product_id):
            item = grouped.pop(
                rule['spec_name'],
                {'spec_name': rule['spec_name'], 'values': []},
            )
            item.update({
                'is_required': bool(rule.get('is_required')),
                'is_locked': bool(rule.get('is_locked')),
                'source': 'required_rule',
                'rule_id': rule['id'],
                'pending': not item['values'],
            })
            result.append(item)
        for item in grouped.values():
            item.update({
                'is_required': False,
                'is_locked': False,
                'source': 'product',
                'rule_id': None,
                'pending': False,
            })
            result.append(item)
        return result
    finally:
        conn.close()


@app.post("/api/products/{product_id}/variant-specs")
async def add_variant_spec(product_id: int, req: VariantSpecRequest):
    name, value = req.spec_name.strip(), req.spec_value.strip()
    if not name or not value:
        raise HTTPException(status_code=400, detail="规格名和规格值不能为空")
    conn = get_db()
    try:
        cur = conn.cursor()
        ensure_employee_operation_logs_table(conn)
        cur.execute("SELECT id FROM parts WHERE id=%s FOR UPDATE", (product_id,))
        if not cur.fetchone(): raise HTTPException(status_code=404, detail="产品不存在")
        _initialize_variant_groups(cur, product_id)
        cur.execute(
            """SELECT COUNT(*) AS count FROM product_variant_specs
               WHERE part_id=%s AND spec_name=%s AND is_active=1""",
            (product_id, name),
        )
        is_new_name = cur.fetchone()['count'] == 0
        cur.execute(
            """SELECT id,is_active FROM product_variant_specs
               WHERE part_id=%s AND spec_name=%s AND spec_value=%s""",
            (product_id, name, value),
        )
        existing_spec = cur.fetchone()
        if existing_spec and existing_spec['is_active']:
            raise HTTPException(status_code=409, detail="该规格值已存在")
        if existing_spec:
            spec_id = existing_spec['id']
            cur.execute(
                """UPDATE product_variant_specs SET is_active=1
                   WHERE id=%s AND part_id=%s""",
                (spec_id, product_id),
            )
            catalog = _variant_spec_catalog(cur, product_id)
            active_names = list(catalog.keys())
            groups = _variant_group_links(cur, product_id)
            restored_group_count = 0
            for group_id, links in groups.items():
                if not any(link['spec_id'] == spec_id for link in links):
                    continue
                linked_names = {link['spec_name'] for link in links}
                for order, active_name in enumerate(active_names):
                    if active_name not in linked_names:
                        cur.execute(
                            """INSERT IGNORE INTO product_variant_group_specs
                                   (part_id,variant_group_id,spec_id,sort_order)
                               VALUES(%s,%s,%s,%s)""",
                            (product_id, group_id, catalog[active_name][0]['id'], order),
                        )
                restored_group_count += 1
            if restored_group_count == 0:
                _expand_groups_for_new_spec_value(
                    cur, product_id, spec_id, name, is_new_name
                )
            cur.execute(
                "UPDATE parts SET update_time_2=CURRENT_TIMESTAMP WHERE id=%s",
                (product_id,),
            )
            write_operation_log(
                cur,
                part_id=product_id,
                operation_type="UPDATE",
                module_code="SPEC",
                detail=f"恢复规格：{name}={value}",
            )
            conn.commit()
            return {
                'id': spec_id,
                'spec_name': name,
                'spec_value': value,
                'restored': True,
                'restored_groups': restored_group_count,
            }
        cur.execute(
            "SELECT COALESCE(MAX(sort_order),-1)+1 AS next_order FROM product_variant_specs WHERE part_id=%s AND spec_name=%s",
            (product_id, name),
        )
        next_order = cur.fetchone()['next_order']
        cur.execute(
            """INSERT INTO product_variant_specs(part_id,spec_name,spec_value,sort_order)
               VALUES(%s,%s,%s,%s)""",
            (product_id, name, value, next_order),
        )
        spec_id = cur.lastrowid
        _expand_groups_for_new_spec_value(
            cur, product_id, spec_id, name, is_new_name
        )
        write_operation_log(
            cur,
            part_id=product_id,
            operation_type="CREATE",
            module_code="SPEC",
            detail=f"新增规格：{name}={value}",
        )
        cur.execute("UPDATE parts SET update_time_2=CURRENT_TIMESTAMP WHERE id=%s", (product_id,))
        conn.commit()
        return {
            'id': spec_id,
            'spec_name': name,
            'spec_value': value,
            'inherited_existing_prices': is_new_name,
        }
    except HTTPException:
        conn.rollback()
        raise
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@app.put("/api/products/{product_id}/variant-specs/{spec_id}")
async def update_variant_spec(product_id: int, spec_id: int, req: VariantSpecRequest):
    """原位修改规格值，保留规格ID以及现有规格组合、供应商价格的关联关系。"""
    name, value = req.spec_name.strip(), req.spec_value.strip()
    if not name or not value:
        raise HTTPException(status_code=400, detail="规格名和规格值不能为空")
    conn = get_db()
    try:
        cur = conn.cursor()
        ensure_employee_operation_logs_table(conn)
        cur.execute(
            """SELECT id, spec_name, spec_value FROM product_variant_specs
               WHERE id=%s AND part_id=%s""",
            (spec_id, product_id),
        )
        current_spec = cur.fetchone()
        if not current_spec:
            raise HTTPException(status_code=404, detail="规格值不存在")
        locked_names = _locked_required_spec_names(cur, product_id)
        if current_spec['spec_name'] in locked_names and name != current_spec['spec_name']:
            raise HTTPException(
                status_code=409,
                detail=f"“{current_spec['spec_name']}”是该产品的固定规格名称，不能修改",
            )
        if name in locked_names and name != current_spec['spec_name']:
            raise HTTPException(
                status_code=409,
                detail=f"“{name}”已由必备规格规则配置，不能将其他规格改为该名称",
            )
        cur.execute(
            """SELECT id FROM product_variant_specs
               WHERE part_id=%s AND spec_name=%s AND spec_value=%s AND id<>%s""",
            (product_id, name, value, spec_id),
        )
        if cur.fetchone():
            raise HTTPException(status_code=409, detail="该规格值已存在")
        cur.execute(
            """UPDATE product_variant_specs
               SET spec_name=%s, spec_value=%s
               WHERE id=%s AND part_id=%s""",
            (name, value, spec_id, product_id),
        )
        write_operation_log(
            cur,
            part_id=product_id,
            operation_type="UPDATE",
            module_code="SPEC",
            detail=(
                f"修改规格：{current_spec['spec_name']}={current_spec['spec_value']} "
                f"→ {name}={value}"
            ),
        )
        cur.execute("UPDATE parts SET update_time_2=CURRENT_TIMESTAMP WHERE id=%s", (product_id,))
        conn.commit()
        return {'id': spec_id, 'spec_name': name, 'spec_value': value, 'message': '规格值已修改'}
    except HTTPException:
        conn.rollback()
        raise
    finally:
        conn.close()


@app.put("/api/products/{product_id}/variant-spec-name")
async def update_variant_spec_name(product_id: int, req: VariantSpecNameUpdateRequest):
    """原位批量修改规格名，保留规格ID、规格组合以及供应商价格关联。"""
    old_name = req.old_name.strip()
    new_name = req.new_name.strip()
    if not old_name or not new_name:
        raise HTTPException(status_code=400, detail="规格名称不能为空")
    if len(new_name) > 100:
        raise HTTPException(status_code=400, detail="规格名称不能超过100个字符")
    if old_name == new_name:
        return {'message': '规格名称未变化', 'updated_count': 0}

    conn = get_db()
    try:
        cur = conn.cursor()
        ensure_employee_operation_logs_table(conn)
        locked_names = _locked_required_spec_names(cur, product_id)
        if old_name in locked_names:
            raise HTTPException(
                status_code=409,
                detail=f"“{old_name}”是该产品的固定规格名称，不能修改",
            )
        if new_name in locked_names:
            raise HTTPException(
                status_code=409,
                detail=f"“{new_name}”已由必备规格规则配置，不能将其他规格改为该名称",
            )
        cur.execute(
            """SELECT id FROM product_variant_specs
               WHERE part_id=%s AND spec_name=%s FOR UPDATE""",
            (product_id, old_name),
        )
        rows = cur.fetchall()
        if not rows:
            raise HTTPException(status_code=404, detail="原规格名称不存在")
        cur.execute(
            "SELECT id FROM product_variant_specs WHERE part_id=%s AND spec_name=%s LIMIT 1",
            (product_id, new_name),
        )
        if cur.fetchone():
            raise HTTPException(status_code=409, detail="新的规格名称已经存在，请使用其他名称")

        cur.execute(
            "UPDATE product_variant_specs SET spec_name=%s WHERE part_id=%s AND spec_name=%s",
            (new_name, product_id, old_name),
        )
        updated_count = cur.rowcount
        write_operation_log(
            cur,
            part_id=product_id,
            operation_type="UPDATE",
            module_code="SPEC",
            detail=f"修改规格名称：{old_name} → {new_name}；影响规格值数量：{updated_count}",
        )
        cur.execute("UPDATE parts SET update_time_2=CURRENT_TIMESTAMP WHERE id=%s", (product_id,))
        conn.commit()
        logger.info(
            f"[规格名修改] 完成 | product_id={product_id}, old={old_name}, "
            f"new={new_name}, count={updated_count}"
        )
        return {
            'message': '规格名称已修改',
            'old_name': old_name,
            'new_name': new_name,
            'updated_count': updated_count,
        }
    except HTTPException:
        conn.rollback()
        raise
    except Exception as e:
        conn.rollback()
        logger.error(
            f"[规格名修改] 失败 | product_id={product_id}, old={old_name}, "
            f"new={new_name}, error={e}"
        )
        raise
    finally:
        conn.close()


def _attach_oa_capability(cur, price_rows):
    """给价格行挂上供应商开票能力，省得前端逐家再请求一遍。

    读本地快照表 oa_suppliers（只有百来行），一次批量查完。
    查不到的行保持 None，前端按「没限制」处理。
    """
    oa_ids = {row.get('oa_supplier_id') for row in price_rows if row.get('oa_supplier_id')}
    if not oa_ids:
        return
    placeholders = ','.join(['%s'] * len(oa_ids))
    cur.execute(
        f"""SELECT oa_supplier_id, is_special_invoice, is_normal_invoice, is_no_invoice
              FROM oa_suppliers WHERE oa_supplier_id IN ({placeholders})""",
        tuple(oa_ids),
    )
    caps = {
        row['oa_supplier_id']: {
            'is_special': bool(row['is_special_invoice']),
            'is_normal': bool(row['is_normal_invoice']),
            'is_no_tax': bool(row['is_no_invoice']),
        }
        for row in cur.fetchall()
    }
    for row in price_rows:
        row['oa_cap'] = caps.get(row.get('oa_supplier_id'))


@app.get("/api/products/{product_id}/variant-prices")
def get_variant_prices(product_id: int):
    conn = get_db()
    try:
        cur = conn.cursor()
        cur.execute("SELECT * FROM product_variant_prices WHERE part_id=%s ORDER BY id", (product_id,))
        prices = cur.fetchall()
        _attach_oa_capability(cur, prices)
        cur.execute(
            """SELECT link.variant_group_id, spec.spec_name, spec.spec_value
               FROM product_variant_group_specs link
               JOIN product_variant_specs spec ON spec.id = link.spec_id
               WHERE link.part_id=%s AND spec.is_active=1
               ORDER BY link.sort_order,link.id""",
            (product_id,)
        )
        specs = {}
        for row in cur.fetchall():
            specs.setdefault(row['variant_group_id'], []).append({'name': row['spec_name'], 'value': row['spec_value']})
        for row in prices: row['specs'] = specs.get(row['variant_group_id'], [])
        return prices
    finally:
        conn.close()


@app.get("/api/products/{product_id}/variant-combinations")
def get_variant_combinations(product_id: int):
    """返回已持久化组合；首次调用补齐当前笛卡尔积，之后只做增量维护。"""
    conn = get_db()
    try:
        cur = conn.cursor()
        _initialize_variant_groups(cur, product_id)
        conn.commit()
        groups = _variant_group_links(cur, product_id)
        cur.execute(
            """SELECT * FROM product_variant_prices
               WHERE part_id=%s ORDER BY variant_group_id,id""",
            (product_id,),
        )
        prices_by_group = {}
        all_prices = cur.fetchall()
        for row in all_prices:
            prices_by_group.setdefault(row['variant_group_id'], []).append(row)
        _attach_oa_capability(cur, all_prices)

        combinations = []
        for group_id, links in groups.items():
            # 已删规格值只在展示层摘掉，组合和报价都保留：
            # 删掉「颜色=蓝色」只是这个维度不再参与展示，报价仍然挂在本组合上。
            active_links = [link for link in links if bool(link['is_active'])]
            if not active_links:
                continue
            prices = prices_by_group.get(group_id, [])
            combinations.append({
                'variant_group_id': group_id,
                'specs': [
                    {
                        'id': link['spec_id'],
                        'name': link['spec_name'],
                        'value': link['spec_value'],
                        'is_active': True,
                    }
                    for link in active_links
                ],
                'prices': prices,
                'is_configured': bool(prices),
                'is_active': True,
                'is_discontinued': any(bool(link.get('is_discontinued')) for link in links),
                '_first_link_id': min(link.get('id', 0) or 0 for link in links),
            })
        combinations.sort(
            key=lambda item: (
                0 if item['is_configured'] else 1,
                item['_first_link_id'],
                item['variant_group_id'],
            )
        )
        for item in combinations:
            item.pop('_first_link_id', None)
        return combinations
    except HTTPException:
        conn.rollback()
        raise
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@app.post("/api/products/{product_id}/variant-groups")
async def resolve_variant_group(product_id: int, req: VariantGroupRequest):
    selected = sorted({(s.spec_name.strip(), s.spec_value.strip()) for s in req.specs if s.spec_name.strip() and s.spec_value.strip()})
    if not selected:
        raise HTTPException(status_code=400, detail="请至少选择一个规格")
    conn = get_db()
    try:
        cur = conn.cursor()
        ensure_employee_operation_logs_table(conn)
        selected_ids = []
        for name, value in selected:
            cur.execute(
                "SELECT id FROM product_variant_specs WHERE part_id=%s AND spec_name=%s AND spec_value=%s",
                (product_id, name, value)
            )
            row = cur.fetchone()
            if not row:
                raise HTTPException(status_code=400, detail=f"规格值不存在: {name}={value}")
            selected_ids.append(row['id'])
        cur.execute(
            """SELECT link.variant_group_id, link.spec_id
               FROM product_variant_group_specs link
               JOIN product_variant_specs spec ON spec.id=link.spec_id
               WHERE link.part_id=%s AND spec.is_active=1
               ORDER BY link.variant_group_id, link.spec_id""",
            (product_id,)
        )
        groups = {}
        for row in cur.fetchall():
            groups.setdefault(row['variant_group_id'], []).append(row['spec_id'])
        for group_id, spec_ids in groups.items():
            if sorted(spec_ids) == sorted(selected_ids):
                return {'variant_group_id': group_id}
        group_id = __import__('uuid').uuid4().hex
        cur.executemany(
            "INSERT INTO product_variant_group_specs(part_id,variant_group_id,spec_id,sort_order) VALUES(%s,%s,%s,%s)",
            [(product_id, group_id, spec_id, i) for i, spec_id in enumerate(selected_ids)]
        )
        write_operation_log(
            cur,
            part_id=product_id,
            operation_type="CREATE",
            module_code="SPEC",
            detail=(
                "新增规格组合："
                + "、".join(f"{name}={value}" for name, value in selected)
            ),
        )
        conn.commit()
        return {'variant_group_id': group_id}
    except HTTPException:
        conn.rollback()
        raise
    finally:
        conn.close()


@app.delete("/api/products/{product_id}/variant-groups/{group_id}")
async def delete_variant_group(product_id: int, group_id: str):
    """直接删除一个规格组合及其全部供应商价格；后续只基于剩余组合增量扩展。"""
    group_id = group_id.strip()
    if not group_id:
        raise HTTPException(status_code=400, detail="规格组合ID不能为空")
    conn = get_db()
    try:
        cur = conn.cursor()
        ensure_employee_operation_logs_table(conn)
        cur.execute(
            """SELECT COUNT(*) AS count FROM product_variant_group_specs
               WHERE part_id=%s AND variant_group_id=%s""",
            (product_id, group_id),
        )
        if cur.fetchone()['count'] == 0:
            raise HTTPException(status_code=404, detail="规格组合不存在")
        cur.execute(
            """DELETE FROM product_variant_prices
               WHERE part_id=%s AND variant_group_id=%s""",
            (product_id, group_id),
        )
        deleted_prices = cur.rowcount
        cur.execute(
            """DELETE FROM product_variant_group_specs
               WHERE part_id=%s AND variant_group_id=%s""",
            (product_id, group_id),
        )
        write_operation_log(
            cur,
            part_id=product_id,
            operation_type="DELETE",
            module_code="SPEC",
            detail=f"删除规格组合：{group_id}；同时删除供应商价格数量：{deleted_prices}",
        )
        cur.execute(
            "UPDATE parts SET update_time_2=CURRENT_TIMESTAMP WHERE id=%s",
            (product_id,),
        )
        conn.commit()
        return {
            'message': '规格组合已删除',
            'deleted_prices': deleted_prices,
        }
    except HTTPException:
        conn.rollback()
        raise
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


class SalePriceRequest(BaseModel):
    """定价模式 2 的人工销售价：按规格组合维护，与供应商无关。"""
    variant_group_id: str
    # 旧字段，兼容只传单一销售价的调用方，等同 no_tax_price
    sale_price: Optional[float] = None
    # 三类销售价，与采购端报价一一对应
    no_tax_price: Optional[float] = None
    special_price: Optional[float] = None
    general_price: Optional[float] = None
    # 销售价对外展示代表的价格类型：no_tax/special/general，空表示不对外展示
    external_price_fields: Optional[str] = None


@app.post("/api/products/{product_id}/sale-price")
async def save_sale_price(product_id: int, req: SalePriceRequest, background_tasks: BackgroundTasks):
    """把人工销售价写到空供应商专用行，不触碰任何供应商的成本价。"""
    if not req.variant_group_id.strip():
        raise HTTPException(status_code=400, detail="规格组合不能为空")
    conn = get_db()
    try:
        cur = conn.cursor()
        cur.execute(
            "SELECT id, product_name, model, pricing_mode FROM parts WHERE id=%s",
            (product_id,),
        )
        product = cur.fetchone()
        if not product:
            raise HTTPException(status_code=404, detail="产品不存在")
        if int(product.get("pricing_mode") or 1) != 2:
            raise HTTPException(status_code=400, detail="该产品按采购成本推算销售价，请在供应商价格里维护")
        # 对外展示可多选，与采购报价的对外展示字段复用同一套枚举
        ext_fields = [f.strip() for f in (req.external_price_fields or "").split(",") if f.strip()]
        invalid_fields = [f for f in ext_fields if f not in ("no_tax", "special", "general")]
        if invalid_fields:
            raise HTTPException(status_code=400, detail="对外展示类型只能是 不含票/含专票/含普票")
        ext_field = ",".join(dict.fromkeys(ext_fields)) or None
        cur.execute(
            "SELECT 1 FROM product_variant_group_specs WHERE part_id=%s AND variant_group_id=%s LIMIT 1",
            (product_id, req.variant_group_id),
        )
        if not cur.fetchone():
            raise HTTPException(status_code=400, detail="规格组合不存在")
        sale_no_tax = req.no_tax_price if req.no_tax_price is not None else req.sale_price
        sale_special = req.special_price
        sale_general = req.general_price
        # retail_price 是老的单一价格字段，写对外展示里第一个有值的，保证旧逻辑兜底可用
        price_by_field = {"no_tax": sale_no_tax, "special": sale_special, "general": sale_general}
        display_price = next(
            (price_by_field[f] for f in ext_fields if price_by_field.get(f) is not None),
            None,
        )
        if display_price is None:
            display_price = next(
                (price for price in (sale_no_tax, sale_special, sale_general) if price is not None),
                None,
            )
        cur.execute(
            """INSERT INTO product_variant_prices
                   (part_id, variant_group_id, supplier, retail_price, external_price_fields,
                    retail_no_tax_price, retail_special_price, retail_general_price)
               VALUES (%s,%s,'',%s,%s,%s,%s,%s)
               ON DUPLICATE KEY UPDATE retail_price=VALUES(retail_price),
                                       external_price_fields=VALUES(external_price_fields),
                                       retail_no_tax_price=VALUES(retail_no_tax_price),
                                       retail_special_price=VALUES(retail_special_price),
                                       retail_general_price=VALUES(retail_general_price)""",
            (product_id, req.variant_group_id, display_price, ext_field or None,
             sale_no_tax, sale_special, sale_general),
        )
        cur.execute("UPDATE parts SET update_time_2=CURRENT_TIMESTAMP WHERE id=%s", (product_id,))
        conn.commit()
        background_tasks.add_task(_bg_recalculate_display_price, product_id)
        return {
            "message": "销售价已保存",
            "sale_price": None if display_price is None else f"{display_price:.2f}",
        }
    finally:
        conn.close()


@app.get("/api/products/{product_id}/price-history")
def get_price_history(product_id: int, tier: str, limit: int = 20):
    """某个票种的历史改价记录，给 goods 价格旁的提示框用。

    只读 PRICE_CHANGE 模块（真有涨跌才写），明细含 规格、供应商、哪一档变了多少。
    shortcut: 从操作日志文本里抽片段，不是独立历史表——哪天改了日志文案这里要跟着改。
    """
    label = next((text for _field, text, key in PRICE_TIER_LABELS if key == tier), None)
    if not label:
        raise HTTPException(status_code=400, detail="不支持的票种")
    conn = get_db()
    try:
        cur = conn.cursor()
        cur.execute(
            "SELECT detail, created_at FROM employee_operation_logs "
            "WHERE part_id=%s AND module_code='PRICE_CHANGE' AND detail LIKE %s "
            "ORDER BY created_at DESC, id DESC LIMIT %s",
            (product_id, f'%{label} %', max(1, min(limit, 50))),
        )
        items = []
        for row in cur.fetchall():
            detail = str(row['detail'] or '')
            # 一条记录可能同时改了几档，只取这一个票种的片段；规格和供应商照抄
            ctx = [s.strip() for s in detail.split('；') if s.strip().startswith(('规格：', '供应商：'))]
            for segment in detail.split('；'):
                segment = segment.strip()
                if segment.startswith(label):
                    items.append({
                        'created_at': str(row['created_at']),
                        'text': segment,
                        'context': '；'.join(ctx),
                    })
                    break
        return {'items': items}
    finally:
        conn.close()


@app.post("/api/products/{product_id}/variant-prices")
async def save_variant_price(product_id: int, req: VariantPriceRequest, background_tasks: BackgroundTasks):
    if not req.variant_group_id.strip():
        raise HTTPException(status_code=400, detail="规格组合不能为空")
    if req.oa_supplier_id:
        try:
            req.supplier = _get_oa_supplier_name(req.oa_supplier_id)
        except HTTPException:
            raise
        except Exception as e:
            logger.error(f"[variant-prices] 供应商查询失败: {e}")
            raise HTTPException(status_code=502, detail=f"供应商查询失败: {e}")
    elif not req.supplier or not req.supplier.strip():
        raise HTTPException(status_code=400, detail="请填写供应商名称或选择OA供应商")
    # is_external_visible 不在此管理——由 PATCH /variant-prices/{id}/external-visible 单独切换
    fields = ['supplier','no_tax_price','purchase_special_invoice','purchase_general_invoice','purchase_shipping','freight_remark','freight_note','retail_price','shipping_origin','shipping_time','warranty_time','daily_order_time','quote_time','expire_date','oa_supplier_id','external_price_fields','remark']
    values = [getattr(req, f) for f in fields]
    conn = get_db()
    try:
        cur = conn.cursor()
        # 1. 产品存在性 + 顺便取 product_name/model 给 write_operation_log 用
        cur.execute("SELECT id, product_name, model, pricing_mode FROM parts WHERE id=%s", (product_id,))
        product = cur.fetchone()
        if not product:
            raise HTTPException(status_code=404, detail="产品不存在")
        # 商品库商品（定价模式2）的对外展示只由销售价决定，采购报价一律不对外
        if int(product.get("pricing_mode") or 1) == 2:
            values[fields.index('external_price_fields')] = None
        # 2. 规格组合存在性检查（SELECT 1 LIMIT 1 比 COUNT 轻）
        cur.execute(
            "SELECT 1 FROM product_variant_group_specs WHERE part_id=%s AND variant_group_id=%s LIMIT 1",
            (product_id, req.variant_group_id)
        )
        if not cur.fetchone():
            raise HTTPException(status_code=400, detail="规格组合不存在")
        # 2.5 停产组合禁止配置供应商
        _assert_variant_group_not_discontinued(cur, product_id, req.variant_group_id)
        # 3. 判重 + 拿 price_id + 拿数据库里实际的 is_external_visible（日志要用）
        # 顺带取三档旧价：必须在写入前拿到，否则记下来的"旧价"其实是新价
        cur.execute(
            "SELECT id, is_external_visible, no_tax_price, purchase_special_invoice, "
            "purchase_general_invoice FROM product_variant_prices "
            "WHERE part_id=%s AND variant_group_id=%s AND supplier=%s FOR UPDATE",
            (product_id, req.variant_group_id, req.supplier),
        )
        existed = cur.fetchone()
        existing_price_id = existed['id'] if existed else None
        # 写入前先算出涨跌，写日志时直接用（后台任务查不到旧值）
        price_changes = _price_change_segments(existed, dict(zip(fields, values)))
        spec_text = _variant_group_spec_text(cur, product_id, req.variant_group_id)
        # 4. 写入（INSERT 或 UPDATE，不碰 is_external_visible）
        cols = ','.join(fields); marks = ','.join(['%s'] * len(fields))
        updates = ','.join(f"{f}=VALUES({f})" for f in fields[1:])
        sql = f"INSERT INTO product_variant_prices(part_id,variant_group_id,{cols}) VALUES(%s,%s,{marks}) ON DUPLICATE KEY UPDATE {updates}"
        cur.execute(sql, [product_id, req.variant_group_id, *values])
        # UPDATE 场景下 lastrowid=0，直接复用之前查到的 id；INSERT 场景用 lastrowid
        price_id = existing_price_id or cur.lastrowid
        # is_external_visible 由 PATCH 接口单独管理，这里不重置其他记录的展示标记
        # 5. 产品更新时间 + commit（到此为止主事务完成，价格已安全落库）
        cur.execute("UPDATE parts SET update_time_2=CURRENT_TIMESTAMP WHERE id=%s", (product_id,))
        conn.commit()
        # 6. 展示价重算 + 操作日志 均为后台异步任务
        op_type = 'UPDATE' if existed else 'CREATE'
        bg_detail = (
            f"{'修改' if existed else '新增'}供应商价格；规格：{spec_text}；"
            f"供应商：{req.supplier}"
        )
        # 两个异步任务来执行计算最大最小值和记录操作日志
        background_tasks.add_task(_bg_recalculate_display_price, product_id)
        background_tasks.add_task(
            _bg_write_operation_log,
            part_id=product_id,
            operation_type=op_type,
            module_code='PRICE',
            detail=bg_detail,
            product_name=product['product_name'],
            model=product['model'],
        )
        # 价格真的涨了或降了才单独记一条「价格变动」，明细到 规格+供应商+哪一档
        if price_changes:
            background_tasks.add_task(
                _bg_write_operation_log,
                part_id=product_id,
                operation_type='UPDATE',
                module_code='PRICE_CHANGE',
                detail=f"规格：{spec_text}；供应商：{req.supplier}；" + '；'.join(price_changes),
                product_name=product['product_name'],
                model=product['model'],
            )
        return {'id': price_id, 'message': '规格组合价格已保存', 'update_time_2': datetime.datetime.now()}
    except HTTPException:
        raise
    except Exception as e:
        logger.exception(f"[variant-prices] 保存规格价格失败: {e}")
        raise HTTPException(status_code=500, detail=f"保存失败: {e}")
    finally:
        conn.close()


@app.delete("/api/products/{product_id}/variant-specs/{spec_id}")
async def delete_variant_spec(product_id: int, spec_id: int):
    """删除规格值：只标记停用，组合和供应商报价一律保留。

    组合按有没有报价分开处理：
    - 没报价的组合就是笛卡尔积派生的空壳，直接删掉（以后重新加回规格值会再生成）；
    - 有报价的组合只摘掉这个维度，留下其它维度，报价仍挂在原 variant_group_id 上。
    规格名（spec_name）不参与删除，只要同名的其它规格值还在就继续显示。
    要恢复把 is_active 改回 1 就行。
    """
    conn = get_db()
    try:
        cur = conn.cursor()
        ensure_employee_operation_logs_table(conn)
        cur.execute(
            """SELECT id, spec_name, spec_value, is_active
               FROM product_variant_specs
               WHERE id=%s AND part_id=%s FOR UPDATE""",
            (spec_id, product_id),
        )
        spec = cur.fetchone()
        if not spec:
            raise HTTPException(status_code=404, detail="规格值不存在")
        if not spec.get('is_active', 1):
            raise HTTPException(status_code=409, detail="该规格值已经删除")

        # 只标记停用，不动物价表：报价是最贵的资产，删了就找不回来
        cur.execute(
            "UPDATE product_variant_specs SET is_active=0 WHERE id=%s AND part_id=%s",
            (spec_id, product_id),
        )
        # 统计影响面：该规格值所在的组合数、这些组合里的报价数，
        # 以及只有这一个有效规格值、删掉后会整个消失的组合数
        cur.execute(
            """SELECT links.variant_group_id,
                      SUM(spec.is_active=1) AS active_count,
                      COUNT(DISTINCT prices.id) AS price_count
               FROM product_variant_group_specs links
               JOIN product_variant_specs spec ON spec.id=links.spec_id
               LEFT JOIN product_variant_prices prices
                 ON prices.part_id=links.part_id
                AND prices.variant_group_id=links.variant_group_id
               WHERE links.part_id=%s
                 AND links.variant_group_id IN (
                     SELECT variant_group_id FROM product_variant_group_specs
                      WHERE part_id=%s AND spec_id=%s
                 )
               GROUP BY links.variant_group_id""",
            (product_id, product_id, spec_id),
        )
        affected = cur.fetchall()
        touched_groups = len(affected)
        kept_prices = sum(int(row['price_count'] or 0) for row in affected)

        # 没报价的空壳组合直接删掉；有报价的留着，只靠读接口摘维度。
        # 空壳留着会变成少一维的重复行，删一次多一行。
        empty_group_ids = [row['variant_group_id'] for row in affected
                           if int(row['price_count'] or 0) == 0]
        if empty_group_ids:
            placeholders = ','.join(['%s'] * len(empty_group_ids))
            cur.execute(
                f"""DELETE FROM product_variant_group_specs
                     WHERE part_id=%s AND variant_group_id IN ({placeholders})""",
                (product_id, *empty_group_ids),
            )
        # 删完空壳后，若该组已没有任何有效规格值，也一并清掉；
        # 但挂着报价的组不能删关联行，否则报价就跟组合断开了。
        cur.execute(
            """SELECT links.variant_group_id,
                      (SELECT COUNT(*) FROM product_variant_prices p
                        WHERE p.part_id=links.part_id
                          AND p.variant_group_id=links.variant_group_id) AS price_count
                 FROM product_variant_group_specs links
                 JOIN product_variant_specs spec ON spec.id=links.spec_id
                WHERE links.part_id=%s
                GROUP BY links.variant_group_id, links.part_id
               HAVING SUM(spec.is_active=1)=0""",
            (product_id,),
        )
        stranded = [row['variant_group_id'] for row in cur.fetchall()
                    if int(row['price_count'] or 0) == 0]
        if stranded:
            placeholders = ','.join(['%s'] * len(stranded))
            cur.execute(
                f"""DELETE FROM product_variant_group_specs
                     WHERE part_id=%s AND variant_group_id IN ({placeholders})""",
                (product_id, *stranded),
            )
        removed_groups = len(set(empty_group_ids) | set(stranded))

        write_operation_log(
            cur,
            part_id=product_id,
            operation_type="DELETE",
            module_code="SPEC",
            detail=(
                f"删除规格：{spec['spec_name']}={spec['spec_value']}；"
                f"删除空组合 {removed_groups} 个、保留供应商报价 {kept_prices} 条"
            ),
        )
        cur.execute("UPDATE parts SET update_time_2=CURRENT_TIMESTAMP WHERE id=%s", (product_id,))
        conn.commit()
        logger.info(
            f"[规格值删除] 完成 | product_id={product_id}, spec_id={spec_id}, "
            f"name={spec['spec_name']}, value={spec['spec_value']}, "
            f"touched_groups={touched_groups}, removed_groups={removed_groups}, "
            f"kept_prices={kept_prices}"
        )
        return {
            'message': '规格值已删除，相关组合已清理，供应商报价保留',
            'deleted_groups': removed_groups,
            'deleted_prices': 0,
            'hidden_groups': 0,
            'touched_groups': touched_groups,
            'kept_prices': kept_prices,
        }
    except HTTPException:
        conn.rollback()
        raise
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@app.delete("/api/products/{product_id}/variant-prices/{price_id}")
async def delete_variant_price(product_id: int, price_id: int):
    conn = get_db()
    try:
        cur = conn.cursor()
        ensure_employee_operation_logs_table(conn)
        cur.execute("SELECT variant_group_id, supplier FROM product_variant_prices WHERE id=%s AND part_id=%s", (price_id, product_id))
        row = cur.fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="价格记录不存在")
        cur.execute("DELETE FROM product_variant_prices WHERE id=%s AND part_id=%s", (price_id, product_id))
        write_operation_log(
            cur,
            part_id=product_id,
            operation_type='DELETE',
            module_code='PRICE',
            detail=f"删除供应商价格；规格组合：{row['variant_group_id']}；供应商：{row['supplier']}",
        )
        cur.execute("UPDATE parts SET update_time_2=CURRENT_TIMESTAMP WHERE id=%s", (product_id,))
        _recalculate_part_display_price(product_id, cur)
        conn.commit()
        return {'message': '已删除'}
    except HTTPException:
        conn.rollback()
        raise
    finally:
        conn.close()


class VariantPriceUpdateRequest(BaseModel):
    supplier: str = ""  # 后端从OA自动填充
    no_tax_price: Optional[float] = None
    purchase_special_invoice: Optional[float] = None
    purchase_general_invoice: Optional[float] = None
    purchase_shipping: Optional[float] = None
    freight_remark: Optional[str] = None
    freight_note: Optional[str] = None  # 运费备注说明，与含/不含运费口径分开存
    retail_price: Optional[float] = None
    shipping_origin: Optional[str] = None
    shipping_time: Optional[str] = None
    warranty_time: Optional[str] = None
    daily_order_time: Optional[str] = None
    quote_time: Optional[str] = None
    expire_date: Optional[str] = None
    is_external_visible: bool = False
    oa_supplier_id: Optional[int] = None  # 可选；不传则使用前端传入的 supplier 名称
    external_price_fields: Optional[str] = None
    remark: Optional[str] = None


class VariantExternalVisibilityRequest(BaseModel):
    is_external_visible: bool


@app.patch("/api/products/{product_id}/variant-prices/{price_id}/external-visible")
async def update_variant_external_visibility(
    product_id: int,
    price_id: int,
    req: VariantExternalVisibilityRequest,
):
    """单独切换供应商报价是否用于销售端展示。"""
    conn = get_db()
    try:
        cur = conn.cursor()
        ensure_employee_operation_logs_table(conn)
        cur.execute(
            """SELECT id, variant_group_id, supplier
               FROM product_variant_prices
               WHERE id=%s AND part_id=%s FOR UPDATE""",
            (price_id, product_id),
        )
        existing = cur.fetchone()
        if not existing:
            raise HTTPException(status_code=404, detail="供应商报价不存在")
        # 停产组合禁止切换可见性
        _assert_variant_group_not_discontinued(cur, product_id, existing['variant_group_id'])
        cur.execute(
            "UPDATE product_variant_prices SET is_external_visible=%s WHERE id=%s AND part_id=%s",
            (1 if req.is_external_visible else 0, price_id, product_id),
        )
        if req.is_external_visible:
            cur.execute(
                """UPDATE product_variant_prices
                   SET is_external_visible=0
                   WHERE part_id=%s AND variant_group_id=%s
                     AND id<>%s AND is_external_visible<>0""",
                (product_id, existing["variant_group_id"], price_id),
            )
        write_operation_log(
            cur,
            part_id=product_id,
            operation_type="UPDATE",
            module_code="PRICE",
            detail=(
                f"修改供应商报价对外展示；规格组合：{existing['variant_group_id']}；"
                f"供应商：{existing['supplier']}；"
                f"对外展示：{'是' if req.is_external_visible else '否'}"
            ),
        )
        cur.execute(
            "UPDATE parts SET update_time_2=CURRENT_TIMESTAMP WHERE id=%s",
            (product_id,),
        )
        conn.commit()
        return {
            "message": "已设为对外展示" if req.is_external_visible else "已取消对外展示",
            "is_external_visible": req.is_external_visible,
        }
    except HTTPException:
        conn.rollback()
        raise
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


class VariantDiscontinuedRequest(BaseModel):
    is_discontinued: bool


def _assert_variant_group_not_discontinued(cur, product_id: int, variant_group_id: str):
    """如果规格组合已停产，抛出 409 异常"""
    cur.execute(
        "SELECT 1 FROM product_variant_group_specs "
        "WHERE part_id=%s AND variant_group_id=%s AND is_discontinued=1 LIMIT 1",
        (product_id, variant_group_id),
    )
    if cur.fetchone():
        raise HTTPException(status_code=409, detail="该规格组合已停产，请先上架再配置供应商")


@app.patch("/api/products/{product_id}/variant-groups/{variant_group_id}/discontinued")
async def update_variant_group_discontinued(
    product_id: int,
    variant_group_id: str,
    req: VariantDiscontinuedRequest,
):
    """切换规格组合的停产状态"""
    conn = get_db()
    try:
        cur = conn.cursor()
        ensure_employee_operation_logs_table(conn)
        cur.execute(
            "SELECT 1 FROM product_variant_group_specs "
            "WHERE part_id=%s AND variant_group_id=%s LIMIT 1",
            (product_id, variant_group_id),
        )
        if not cur.fetchone():
            raise HTTPException(status_code=404, detail="规格组合不存在")
        cur.execute(
            "UPDATE product_variant_group_specs SET is_discontinued=%s "
            "WHERE part_id=%s AND variant_group_id=%s",
            (1 if req.is_discontinued else 0, product_id, variant_group_id),
        )
        write_operation_log(
            cur,
            part_id=product_id,
            operation_type="UPDATE",
            module_code="SPEC",
            detail=f"规格组合停产状态：{variant_group_id} → {'停产' if req.is_discontinued else '上架'}",
        )
        cur.execute("UPDATE parts SET update_time_2=CURRENT_TIMESTAMP WHERE id=%s", (product_id,))
        conn.commit()
        return {
            "message": "已标记为停产" if req.is_discontinued else "已恢复上架",
            "is_discontinued": req.is_discontinued,
        }
    except HTTPException:
        conn.rollback()
        raise
    except Exception as e:
        conn.rollback()
        logger.exception(f"[variant-groups] 切换停产状态失败: {e}")
        raise HTTPException(status_code=500, detail=f"操作失败: {e}")
    finally:
        conn.close()


@app.put("/api/products/{product_id}/variant-prices/{price_id}")
async def update_variant_price(product_id: int, price_id: int, req: VariantPriceUpdateRequest, background_tasks: BackgroundTasks):
    if req.oa_supplier_id:
        try:
            req.supplier = _get_oa_supplier_name(req.oa_supplier_id)
        except HTTPException:
            raise
        except Exception as e:
            logger.error(f"[variant-prices PUT] 供应商查询失败: {e}")
            raise HTTPException(status_code=502, detail=f"供应商查询失败: {e}")
    elif not req.supplier or not req.supplier.strip():
        raise HTTPException(status_code=400, detail="请填写供应商名称或选择OA供应商")
    # is_external_visible 不在此管理——由 PATCH /variant-prices/{id}/external-visible 单独切换
    fields = ['supplier','no_tax_price','purchase_special_invoice','purchase_general_invoice','purchase_shipping','freight_remark','freight_note','retail_price','shipping_origin','shipping_time','warranty_time','daily_order_time','quote_time','expire_date','oa_supplier_id','external_price_fields','remark']
    values = [getattr(req, f) for f in fields]
    conn = get_db()
    try:
        cur = conn.cursor()
        cur.execute("SELECT id, variant_group_id, supplier AS old_supplier, is_external_visible, "
                    "no_tax_price, purchase_special_invoice, purchase_general_invoice "
                    "FROM product_variant_prices WHERE id=%s AND part_id=%s FOR UPDATE", (price_id, product_id))
        existing = cur.fetchone()
        if not existing:
            raise HTTPException(status_code=404, detail="价格记录不存在")
        # 停产组合禁止修改供应商
        _assert_variant_group_not_discontinued(cur, product_id, existing['variant_group_id'])
        cur.execute("SELECT product_name, model, pricing_mode FROM parts WHERE id=%s", (product_id,))
        product = cur.fetchone() or {}
        # 商品库商品（定价模式2）的对外展示只由销售价决定，采购报价一律不对外
        if int(product.get("pricing_mode") or 1) == 2:
            values[fields.index('external_price_fields')] = None
        set_clause = ','.join(f"{f}=%s" for f in fields)
        # 写入前算涨跌 + 规格可读文本（更新后就查不到旧价了）
        price_changes = _price_change_segments(existing, dict(zip(fields, values)))
        spec_text = _variant_group_spec_text(cur, product_id, existing['variant_group_id'])
        cur.execute(f"UPDATE product_variant_prices SET {set_clause} WHERE id=%s AND part_id=%s", [*values, price_id, product_id])
        # is_external_visible 由 PATCH 接口单独管理，这里不重置其他记录的展示标记
        cur.execute("UPDATE parts SET update_time_2=CURRENT_TIMESTAMP WHERE id=%s", (product_id,))
        conn.commit()
        bg_detail = (
            f"修改供应商价格；规格：{spec_text}；"
            f"供应商：{existing['old_supplier']} → {req.supplier}"
        )
        background_tasks.add_task(_bg_recalculate_display_price, product_id)
        background_tasks.add_task(
            _bg_write_operation_log,
            part_id=product_id,
            operation_type='UPDATE',
            module_code='PRICE',
            detail=bg_detail,
            product_name=product.get('product_name'),
            model=product.get('model'),
        )
        # 价格真的涨了或降了才单独记一条，明细到 规格+供应商+哪一档
        if price_changes:
            background_tasks.add_task(
                _bg_write_operation_log,
                part_id=product_id,
                operation_type='UPDATE',
                module_code='PRICE_CHANGE',
                detail=f"规格：{spec_text}；供应商：{req.supplier}；" + '；'.join(price_changes),
                product_name=product.get('product_name'),
                model=product.get('model'),
            )
        return {'message': '已更新'}
    except HTTPException:
        conn.rollback()
        raise
    except Exception as e:
        conn.rollback()
        logger.exception(f"[variant-prices PUT] 更新规格价格失败: {e}")
        raise HTTPException(status_code=500, detail=f"保存失败: {e}")
    finally:
        conn.close()


# ========== OA 供应商查询（读本地快照表） ==========
def _fetch_oa_suppliers():
    """OA 直连兜底：本地表还没同步过时才会走到这里。"""
    conn = _get_oa_db()
    try:
        cur = conn.cursor()
        cur.execute(
            """SELECT id AS oa_supplier_id, supplier_name
               FROM yh_supplier
               WHERE delete_time IS NULL
               ORDER BY id""",
        )
        return cur.fetchall()
    finally:
        conn.close()


@app.get("/api/oa/suppliers")
async def list_oa_suppliers(keyword: str = ""):
    """返回供应商列表供前端下拉选择。读本地快照表，支持keyword模糊搜索。"""
    keyword = keyword.strip()
    where, params, limit = "", [], ""
    if keyword:
        where = " WHERE supplier_name LIKE %s"
        params = [f"%{keyword}%"]
        limit = " LIMIT 50"  # 和原来一致：搜索时只回前 50 条
    conn = get_db()
    try:
        cur = conn.cursor()
        cur.execute(
            f"SELECT oa_supplier_id, supplier_name FROM oa_suppliers{where}"
            f" ORDER BY oa_supplier_id{limit}",
            params,
        )
        rows = cur.fetchall()
    finally:
        conn.close()
    if not rows and not keyword:
        # 表空说明从没同步过，直连 OA 兜底，别让下拉框空着
        logger.warning("[供应商] 本地 oa_suppliers 为空，回退直连 OA，请执行 supplier_sync")
        rows = _fetch_oa_suppliers()
    return rows


@app.get("/api/oa/suppliers/{supplier_id}")
def get_oa_supplier(supplier_id: int):
    """返回供应商开票能力和税点，读本地快照表。"""
    conn = get_db()
    try:
        cur = conn.cursor()
        cur.execute(
            """SELECT oa_supplier_id, supplier_name, is_special_invoice,
                      is_normal_invoice, is_no_invoice,
                      special_tax_point, normal_tax_point, no_tax_point
                 FROM oa_suppliers WHERE oa_supplier_id=%s""",
            (supplier_id,),
        )
        row = cur.fetchone()
    finally:
        conn.close()
    if not row:
        raise HTTPException(status_code=404, detail="供应商不存在")
    row["is_special_invoice"] = bool(row["is_special_invoice"])
    row["is_normal_invoice"] = bool(row["is_normal_invoice"])
    row["is_no_invoice"] = bool(row["is_no_invoice"])
    return row
