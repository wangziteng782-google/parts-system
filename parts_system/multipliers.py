"""销售价系数配置。

匹配优先级（从具体到宽泛）：
  SKU > SPU(单个商品) > 产品名称 > 产品分类 > 默认系数

库里 parts 是 SPU 层（一个型号的全部规格），product_variant_group_specs 的
variant_group_id 是 SKU 层（如「标准日系门机 / 开门方式=中分2扇 / 开门宽度=700-900」）。

系数存在 sales_price_multipliers 表里，主管可在 /sales-multipliers 页面维护。
注意：系数只影响「实时计算」出来的展示价，不改写任何历史价格字段。
"""
from decimal import Decimal, InvalidOperation
from threading import Lock
import time

from .config import logger
from .model import get_db

# 兜底默认系数，数据库里 default 行缺失时用它
FALLBACK_MULTIPLIER = Decimal("1.15")

# 单次请求内复用同一份配置，避免一页商品反复查库
_CACHE_TTL_SECONDS = 30

SCOPE_DEFAULT = "default"
SCOPE_CATEGORY = "category"
SCOPE_PRODUCT_NAME = "product_name"
SCOPE_PART = "part"
SCOPE_SKU = "sku"

SCOPE_LABELS = {
    SCOPE_DEFAULT: "默认系数",
    SCOPE_CATEGORY: "产品分类",
    SCOPE_PRODUCT_NAME: "产品名称",
    SCOPE_PART: "SPU",
    SCOPE_SKU: "SKU",
}

_cache_lock = Lock()
_cache = {"data": None, "loaded_at": 0.0}


# ============================================================
# 销售价系数链路（由 sales.py 的【查询步骤 7/8】调用）
# 【系数步骤 A】resolve_multiplier  按 SKU→SPU→产品名→分类→默认 取第一个命中
# 【系数步骤 B】_get_rules          30 秒进程内缓存，避免每个价格都查库
# 【系数步骤 C】_load_rules         读启用规则并按 scope 分组
# 【系数步骤 D】clear_multiplier_cache 配置增删改后清缓存
# ============================================================

# 【系数步骤 A-0】把输入统一转成可匹配的字符串，空值变成空串并 strip。
def _normalize(value) -> str:
    return str(value or "").strip()


# 【系数步骤 C】读 sales_price_multipliers 中启用规则，按 scope 分组；读库失败退回空表。
def _load_rules():
    """读全量启用中的规则，按 scope 分组。异常时退回空表，绝不让销售页挂掉。"""
    grouped = {
        SCOPE_DEFAULT: None,
        SCOPE_CATEGORY: {},
        SCOPE_PRODUCT_NAME: {},
        SCOPE_PART: {},
        SCOPE_SKU: {},
    }
    try:
        conn = get_db()
        try:
            with conn.cursor() as cursor:
                cursor.execute(
                    "SELECT scope, scope_value, multiplier FROM sales_price_multipliers "
                    "WHERE is_enabled=1 ORDER BY id"
                )
                rows = cursor.fetchall()
        finally:
            conn.close()
    except Exception as exc:  # pragma: no cover - 数据库不可用时不能拖垮 销售页
        logger.warning(f"[销售系数] 读取配置失败，退回默认 {FALLBACK_MULTIPLIER}：{exc}")
        return grouped
    for row in rows:
        scope = _normalize(row.get("scope"))
        value = _normalize(row.get("scope_value"))
        try:
            multiplier = Decimal(str(row.get("multiplier")))
        except (InvalidOperation, TypeError):
            continue
        if multiplier <= 0:
            continue
        if scope == SCOPE_DEFAULT:
            # 唯一索引保证只有一行 default；ORDER BY id 让万一多行时也取最早那条
            if grouped[SCOPE_DEFAULT] is None:
                grouped[SCOPE_DEFAULT] = multiplier
        elif scope in grouped and value:
            grouped[scope][value] = multiplier
    return grouped


# 【系数步骤 B】30 秒进程内缓存，命中后直接返回；过期后走【系数步骤 C】重读。
def _get_rules():
    """带短 TTL 的缓存，改完配置最多 30 秒生效，避免每次算价都查库。"""
    now = time.time()
    with _cache_lock:
        loaded_at = _cache["loaded_at"]
        if _cache["data"] is not None and now - loaded_at < _CACHE_TTL_SECONDS:
            return _cache["data"]
        data = _load_rules()
        _cache["data"] = data
        _cache["loaded_at"] = now
        return data


# 【系数步骤 D】配置写侧调用：清空当前进程缓存，让改动立即生效。
def clear_multiplier_cache():
    """保存配置后立即失效，页面改完就能看到新价。"""
    with _cache_lock:
        _cache["data"] = None
        _cache["loaded_at"] = 0.0


# 【系数步骤 A】按 SKU→SPU→产品名称→分类→默认 取第一个命中系数；命中即停，不叠加。
def resolve_multiplier(part_id=None, product_name=None, product_type=None,
                       product_category=None, variant_group_id=None):
    """按优先级取系数，返回 (系数, 命中范围)。

    最细到最粗：SKU → SPU → 产品名称 → 产品分类 → 默认。
    variant_group_id 是 SKU 层的规格组合标识，全局唯一。
    """
    rules = _get_rules()

    sku_key = _normalize(variant_group_id)
    if sku_key and sku_key in rules[SCOPE_SKU]:
        return rules[SCOPE_SKU][sku_key], SCOPE_SKU

    key = _normalize(part_id)
    if key and key in rules[SCOPE_PART]:
        return rules[SCOPE_PART][key], SCOPE_PART

    name = _normalize(product_name)
    if name and name in rules[SCOPE_PRODUCT_NAME]:
        return rules[SCOPE_PRODUCT_NAME][name], SCOPE_PRODUCT_NAME

    for candidate in (_normalize(product_type), _normalize(product_category)):
        if candidate and candidate in rules[SCOPE_CATEGORY]:
            return rules[SCOPE_CATEGORY][candidate], SCOPE_CATEGORY

    if rules[SCOPE_DEFAULT] is not None:
        return rules[SCOPE_DEFAULT], SCOPE_DEFAULT
    return FALLBACK_MULTIPLIER, SCOPE_DEFAULT
