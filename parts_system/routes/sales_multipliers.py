"""销售价系数配置

给主管用的系数维护接口，五个维度从宽到细：
  default 默认 / category 产品分类 / product_name 产品名称 / part 单个商品(SPU) / sku 单个规格
匹配优先级 sku > part > product_name > category > default，值存在 sales_price_multipliers 表。
"""
from decimal import Decimal, InvalidOperation
from typing import Optional

from fastapi import HTTPException, Request
from pydantic import BaseModel

from ..bootstrap import app
from ..model import get_db
from ..config import PRODUCT_TYPE_VALUES
from ..multipliers import (
    SCOPE_CATEGORY,
    SCOPE_DEFAULT,
    SCOPE_LABELS,
    SCOPE_PART,
    SCOPE_PRODUCT_NAME,
    SCOPE_SKU,
    clear_multiplier_cache,
)
from ..audit import write_operation_log

VALID_SCOPES = {SCOPE_DEFAULT, SCOPE_CATEGORY, SCOPE_PRODUCT_NAME, SCOPE_PART, SCOPE_SKU}


class MultiplierUpsertRequest(BaseModel):
    scope: str
    scope_value: str
    multiplier: float
    remark: Optional[str] = None
    part_id: Optional[int] = None


class MultiplierUpdateRequest(BaseModel):
    multiplier: float
    remark: Optional[str] = None
    is_enabled: bool = True


def _current_user_name(request: Request) -> str:
    user = getattr(request.state, "current_user", None) or {}
    return user.get("nickname") or user.get("username") or "未知"


def _normalize_value(scope: str, value) -> str:
    if scope == SCOPE_DEFAULT:
        return "*"
    text = str(value or "").strip()
    if not text:
        raise HTTPException(status_code=400, detail="请填写范围取值")
    return text


def _validate_multiplier(value) -> Decimal:
    try:
        multiplier = Decimal(str(value))
    except (InvalidOperation, TypeError):
        raise HTTPException(status_code=400, detail="系数必须是数字")
    if multiplier <= 0:
        raise HTTPException(status_code=400, detail="系数必须大于 0")
    # 合理区间 0.5~5。上限 99 挡不住手滑，1.15 打成 11.5 就是 10 倍价格，
    # 而这个系数一改就可能影响上千个商品的对外报价。
    if multiplier < Decimal("0.5") or multiplier > Decimal("5"):
        raise HTTPException(
            status_code=400,
            detail=f"系数需在 0.5 ~ 5 之间，当前填写 {multiplier}",
        )
    return multiplier.quantize(Decimal("0.0001"))


def _part_label(row) -> str:
    """把商品拼成主管看得懂的一行：名称 + 型号 + 品牌。"""
    parts = [str(row.get("product_name") or "").strip()]
    model = str(row.get("model") or "").strip()
    brand = str(row.get("product_brand") or "").strip()
    if model:
        parts.append(f"型号 {model}")
    if brand:
        parts.append(brand)
    return " ｜ ".join([p for p in parts if p])


def _sku_labels(cursor, pairs) -> dict:
    """批量取 SKU 的可读名称：规格组合 + 所属商品。

    pairs 是 [(part_id, variant_group_id), ...]。
    返回 {variant_group_id: "商品名 ｜ 规格1=值 / 规格2=值"}。
    """
    if not pairs:
        return {}
    group_ids = list({gid for _pid, gid in pairs})
    placeholders = ",".join(["%s"] * len(group_ids))
    # shortcut: 规格串靠 MySQL group_concat_max_len（默认 1024）拼，改小或被规格多的
    # 商品超长会静默截断成半截规格。实测最长 145 字符，出现 5 维以上规格时改子查询。
    cursor.execute(
        f"""SELECT link.part_id, link.variant_group_id,
                   GROUP_CONCAT(CONCAT(spec.spec_name, '=', spec.spec_value)
                                ORDER BY link.sort_order SEPARATOR ' / ') AS specs
              FROM product_variant_group_specs link
              JOIN product_variant_specs spec ON spec.id=link.spec_id
             WHERE link.variant_group_id IN ({placeholders})
             GROUP BY link.part_id, link.variant_group_id""",
        group_ids,
    )
    spec_map = {r["variant_group_id"]: (r["part_id"], r["specs"] or "") for r in cursor.fetchall()}

    part_ids = list({pid for pid, _gid in spec_map.values()})
    name_map = {}
    if part_ids:
        ph = ",".join(["%s"] * len(part_ids))
        cursor.execute(f"SELECT id, product_name, model FROM parts WHERE id IN ({ph})", part_ids)
        for r in cursor.fetchall():
            name_map[r["id"]] = _part_label(r)

    labels = {}
    for gid, (pid, specs) in spec_map.items():
        owner = name_map.get(pid, "")
        labels[gid] = f"{owner} ｜ {specs}" if specs else owner
    return labels


@app.get("/api/sales-multipliers")
def list_multipliers(request: Request):
    """列出所有系数配置，并按当前分类/产品名给出参考可选值。"""
    conn = get_db()
    try:
        with conn.cursor() as cursor:
            cursor.execute(
                "SELECT id, scope, scope_value, part_id, multiplier, remark, is_enabled, "
                "update_user, update_time "
                "FROM sales_price_multipliers "
                "ORDER BY update_time DESC, id DESC"
            )
            rows = cursor.fetchall()
            # 分类维度只认产品分类树的第三级（小类），这是唯一权威分类标准。
            # parts.product_type 就是按这三级树维护的，category 是历史遗留字段，不再提供。
            cursor.execute(
                "SELECT TRIM(product_type) AS v, COUNT(*) n FROM parts "
                "WHERE COALESCE(TRIM(product_type),'')<>'' AND status=1 "
                "GROUP BY TRIM(product_type)"
            )
            type_counts = {r["v"]: r["n"] for r in cursor.fetchall()}
            types = [
                {"value": v, "count": type_counts.get(v, 0)}
                for v in PRODUCT_TYPE_VALUES
            ]

            # 商品名 / 规格名，表格里不让主管看到数据库 ID
            part_labels = {}
            part_ids = [row["scope_value"] for row in rows if row["scope"] == SCOPE_PART]
            if part_ids:
                ph = ",".join(["%s"] * len(part_ids))
                cursor.execute(
                    f"SELECT id, product_name, model, product_brand FROM parts WHERE id IN ({ph})",
                    part_ids,
                )
                for r in cursor.fetchall():
                    part_labels[str(r["id"])] = _part_label(r)

            sku_pairs = [
                (row.get("part_id"), row["scope_value"])
                for row in rows if row["scope"] == SCOPE_SKU
            ]
            sku_labels = _sku_labels(cursor, [p for p in sku_pairs if p[1]])
    finally:
        conn.close()

    items = []
    for row in rows:
        if row["scope"] == SCOPE_SKU:
            text = sku_labels.get(row["scope_value"], "")
        elif row["scope"] == SCOPE_PART:
            text = part_labels.get(str(row["scope_value"]), "")
        else:
            text = ""
        items.append({
            "id": row["id"],
            "scope": row["scope"],
            "scope_label": SCOPE_LABELS.get(row["scope"], row["scope"]),
            "scope_value": row["scope_value"],
            "scope_label_text": text,
            "part_id": row.get("part_id"),
            "multiplier": str(row["multiplier"]),
            "remark": row.get("remark"),
            "is_enabled": bool(row.get("is_enabled")),
            "update_user": row.get("update_user"),
            "update_time": str(row["update_time"]) if row.get("update_time") else None,
        })
    return {
        "items": items,
        "product_types": types,
    }


@app.post("/api/sales-multipliers")
def create_multiplier(req: MultiplierUpsertRequest, request: Request):
    """新增一条系数配置；同 scope+scope_value 已存在则报错，避免重复。"""
    scope = str(req.scope or "").strip()
    if scope not in VALID_SCOPES:
        raise HTTPException(status_code=400, detail="范围类型不合法")
    # 产品名称维度已停用新增（与主管确认），历史规则保留可改可停用
    if scope == SCOPE_PRODUCT_NAME:
        raise HTTPException(status_code=400, detail="产品名称维度已不再支持新增，请改用产品分类或 SPU 维度")
    value = _normalize_value(scope, req.scope_value)
    multiplier = _validate_multiplier(req.multiplier)
    user_name = _current_user_name(request)

    conn = get_db()
    try:
        with conn.cursor() as cursor:
            # SKU 配置要知道属于哪个商品，方便展示和排查
            part_id = req.part_id
            if scope == SCOPE_SKU and not part_id:
                cursor.execute(
                    "SELECT part_id FROM product_variant_group_specs "
                    "WHERE variant_group_id=%s LIMIT 1",
                    (value,),
                )
                found = cursor.fetchone()
                part_id = found["part_id"] if found else None
            if scope != SCOPE_SKU:
                part_id = None

            cursor.execute(
                "SELECT id FROM sales_price_multipliers WHERE scope=%s AND scope_value=%s",
                (scope, value),
            )
            if cursor.fetchone():
                raise HTTPException(status_code=400, detail="该范围已配置系数，请直接修改")
            cursor.execute(
                "INSERT INTO sales_price_multipliers "
                "(scope, scope_value, part_id, multiplier, remark, update_user) "
                "VALUES (%s, %s, %s, %s, %s, %s)",
                (scope, value, part_id, multiplier, req.remark, user_name),
            )
            new_id = cursor.lastrowid
            detail_value = value
            if scope == SCOPE_SKU:
                labels = _sku_labels(cursor, [(part_id, value)])
                detail_value = labels.get(value, value)
            write_operation_log(
                cursor,
                part_id=None,
                operation_type="CREATE",
                module_code="PRICE",
                detail=f"新增销售价系数；范围：{SCOPE_LABELS.get(scope, scope)}；"
                       f"取值：{detail_value}；系数：{multiplier}",
            )
        conn.commit()
    finally:
        conn.close()
    clear_multiplier_cache()
    return {"id": new_id, "message": "已新增"}


@app.put("/api/sales-multipliers/{rule_id}")
def update_multiplier(rule_id: int, req: MultiplierUpdateRequest, request: Request):
    multiplier = _validate_multiplier(req.multiplier)
    user_name = _current_user_name(request)
    conn = get_db()
    try:
        with conn.cursor() as cursor:
            cursor.execute(
                "SELECT scope, scope_value, part_id FROM sales_price_multipliers WHERE id=%s",
                (rule_id,),
            )
            existing = cursor.fetchone()
            if not existing:
                raise HTTPException(status_code=404, detail="系数配置不存在")
            cursor.execute(
                "UPDATE sales_price_multipliers SET multiplier=%s, remark=%s, is_enabled=%s, update_user=%s "
                "WHERE id=%s",
                (multiplier, req.remark, 1 if req.is_enabled else 0, user_name, rule_id),
            )
            detail_value = existing["scope_value"]
            if existing["scope"] == SCOPE_SKU:
                labels = _sku_labels(cursor, [(existing.get("part_id"), existing["scope_value"])])
                detail_value = labels.get(existing["scope_value"], detail_value)
            write_operation_log(
                cursor,
                part_id=None,
                operation_type="UPDATE",
                module_code="PRICE",
                detail=f"修改销售价系数；范围：{SCOPE_LABELS.get(existing['scope'], existing['scope'])}；"
                       f"取值：{detail_value}；系数：{multiplier}",
            )
        conn.commit()
    finally:
        conn.close()
    clear_multiplier_cache()
    return {"message": "已保存"}


@app.delete("/api/sales-multipliers/{rule_id}")
def delete_multiplier(rule_id: int, request: Request):
    conn = get_db()
    try:
        with conn.cursor() as cursor:
            cursor.execute(
                "SELECT scope, scope_value, part_id FROM sales_price_multipliers WHERE id=%s",
                (rule_id,),
            )
            existing = cursor.fetchone()
            if not existing:
                raise HTTPException(status_code=404, detail="系数配置不存在")
            if existing["scope"] == SCOPE_DEFAULT:
                raise HTTPException(status_code=400, detail="默认系数不能删除，只能修改")
            cursor.execute("DELETE FROM sales_price_multipliers WHERE id=%s", (rule_id,))
            detail_value = existing["scope_value"]
            if existing["scope"] == SCOPE_SKU:
                labels = _sku_labels(cursor, [(existing.get("part_id"), existing["scope_value"])])
                detail_value = labels.get(existing["scope_value"], detail_value)
            write_operation_log(
                cursor,
                part_id=None,
                operation_type="DELETE",
                module_code="PRICE",
                detail=f"删除销售价系数；范围：{SCOPE_LABELS.get(existing['scope'], existing['scope'])}；"
                       f"取值：{detail_value}",
            )
        conn.commit()
    finally:
        conn.close()
    clear_multiplier_cache()
    return {"message": "已删除"}


@app.get("/api/sales-multipliers/parts")
def search_parts(q: str = "", limit: int = 20):
    """按名称/型号/品牌搜商品(SPU)，主管不需要知道数据库 ID。"""
    keyword = (q or "").strip()[:60]
    if not keyword:
        return {"items": []}
    limit = min(50, max(1, limit))
    like = f"%{keyword}%"
    conn = get_db()
    try:
        with conn.cursor() as cursor:
            cursor.execute(
                """SELECT p.id, p.product_name, p.model, p.product_brand,
                          p.product_type, p.category,
                          (SELECT COUNT(DISTINCT v.variant_group_id)
                             FROM product_variant_prices v WHERE v.part_id=p.id) AS sku_count
                     FROM parts p
                    WHERE p.status=1
                      AND (p.product_name LIKE %s OR p.model LIKE %s
                           OR p.product_brand LIKE %s)
                    ORDER BY (p.product_name LIKE %s) DESC, p.id DESC
                    LIMIT %s""",
                (like, like, like, like, limit),
            )
            rows = cursor.fetchall()
    finally:
        conn.close()
    return {
        "items": [
            {
                "id": r["id"],
                "product_name": r.get("product_name"),
                "model": r.get("model"),
                "product_brand": r.get("product_brand"),
                "product_type": r.get("product_type"),
                "category": r.get("category"),
                "sku_count": r.get("sku_count") or 0,
                "label": _part_label(r),
            }
            for r in rows
        ]
    }


@app.get("/api/sales-multipliers/skus")
def list_part_skus(part_id: int, q: str = ""):
    """列出一个商品(SPU)下的所有规格(SKU)，给「单个规格」选。"""
    keyword = (q or "").strip()[:60]
    conn = get_db()
    try:
        with conn.cursor() as cursor:
            cursor.execute(
                """SELECT link.variant_group_id,
                          GROUP_CONCAT(CONCAT(spec.spec_name, '=', spec.spec_value)
                                       ORDER BY link.sort_order SEPARATOR ' / ') AS specs,
                          MAX(link.is_discontinued) AS is_discontinued
                     FROM product_variant_group_specs link
                     JOIN product_variant_specs spec ON spec.id=link.spec_id
                    WHERE link.part_id=%s
                      AND spec.is_active=1
                      AND COALESCE(TRIM(spec.spec_value), '')<>''
                    GROUP BY link.variant_group_id
                    ORDER BY link.variant_group_id""",
                (part_id,),
            )
            rows = cursor.fetchall()
            # 每个 SKU 的规格拆成 [{name, value}]，供前端按维度点选
            cursor.execute(
                """SELECT link.variant_group_id, spec.spec_name AS name,
                          spec.spec_value AS value, link.sort_order
                     FROM product_variant_group_specs link
                     JOIN product_variant_specs spec ON spec.id=link.spec_id
                    WHERE link.part_id=%s AND spec.is_active=1
                      AND COALESCE(TRIM(spec.spec_value), '')<>''
                    ORDER BY link.variant_group_id, link.sort_order""",
                (part_id,),
            )
            spec_rows = cursor.fetchall()
            # 哪些规格已经有报价，主管更关心这些
            cursor.execute(
                "SELECT DISTINCT variant_group_id FROM product_variant_prices WHERE part_id=%s",
                (part_id,),
            )
            quoted = {r["variant_group_id"] for r in cursor.fetchall()}
    finally:
        conn.close()

    spec_map: dict[str, list] = {}
    for sr in spec_rows:
        spec_map.setdefault(sr["variant_group_id"], []).append({
            "name": sr["name"], "value": sr["value"],
        })

    items = []
    for r in rows:
        specs = r["specs"] or ""
        if keyword and keyword not in specs:
            continue
        items.append({
            "variant_group_id": r["variant_group_id"],
            "specs": specs,
            "specs_list": spec_map.get(r["variant_group_id"], []),
            "is_discontinued": bool(r.get("is_discontinued")),
            "has_quote": r["variant_group_id"] in quoted,
        })
    return {"items": items, "total": len(items)}
