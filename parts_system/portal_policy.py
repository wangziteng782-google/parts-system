"""外部门户（特殊用户）的策略：登录标识格式 + 字段可见性。

这里是唯一开关：改哪个字段对外、开哪个功能，只改这一个文件。
原则是**白名单**——门户能拿到什么必须显式列出，库里新增的列默认不外泄，
不依赖谁记得去黑名单补一条。

注意：字段剔除必须在服务端做完，不能靠前端 CSS 隐藏。
前端隐藏只是不渲染，用户打开 F12 看接口响应照样能读到。
"""

import re

# ========== 登录标识：手机号 ==========
# 门户用户用手机号登录，手机号就存在 portal_users.username 列里
# （列名沿用建表时的 username，不为此改表结构，语义上它就是登录标识）。
_MOBILE_RE = re.compile(r"^1\d{10}$")


def normalize_mobile(raw: str) -> str:
    """只留数字：用户手打 138-0000-0000 或从通讯录复制的 +86 138... 也能登进去。"""
    digits = re.sub(r"\D", "", str(raw or ""))
    # +86 / 0086 前缀：13 位且以 86 开头的去掉国家码
    if len(digits) == 13 and digits.startswith("86"):
        digits = digits[2:]
    elif len(digits) == 15 and digits.startswith("0086"):
        digits = digits[4:]
    return digits


def is_valid_mobile(raw: str) -> bool:
    return bool(_MOBILE_RE.match(normalize_mobile(raw)))


# ========== 商品主表：门户可见字段（白名单） ==========
# 来源：sales.py 的 _build_parts_item 输出。不在这个集合里的 key 一律剔除。
PORTAL_ITEM_FIELDS = {
    "id",
    "product_name",
    "model",
    "specification",
    "product_brand",
    "product_type",
    "nature",
    # 展示用
    "image",
    "images",
    "display_type",
    "display_price",
    "display_price_min",
    "display_price_max",
    "no_tax_price",
    "special_price",
    "general_price",
    # 状态与时间
    "modification_completed",
    "quote_updated_at",
    "has_any_price",
    "has_nonzero_price",
    "expire_date",
    "record_source",
    "record_source_label",
    # 规格组合列表：前端规格表靠它打底，只有
    # variant_group_id / specification / is_discontinued，都是要展示的信息
    "variant_combinations",
    # 商品资料（客户需要的选型信息，保留）
    "applicable_elevator_brand",
    "substitute_model",
    "precautions",
    "technical_params",
    "remark",
    "remark_2",
}

# 明确不给门户的字段（即使不小心进了白名单也强制剔除）：
# updater / filler = 内部负责人，属于内部信息
PORTAL_ITEM_DENY = {"updater", "filler"}

# ========== SKU 报价行：门户可见字段（白名单） ==========
PORTAL_QUOTE_FIELDS = {
    "variant_group_id",
    "specification",
    "is_discontinued",
    # 三种价格（与内部一致）
    "no_tax_price",
    "special_invoice_price",
    "general_invoice_price",
    "special_invoice_available",
    "general_invoice_available",
    # 交付信息（客户下单要用）
    "shipping_origin",
    "shipping_time",
    "warranty_time",
    "daily_order_time",
    "quote_time",
    "expire_date",
    "freight_remark",
    "freight_note",
    "quote_remark",
}

# 明确不给门户的 SKU 字段：
#   purchase_shipping = 采购运费，成本侧
#   invoice_company   = 开票类型及单位，成本侧
#   tax_rate          = 税率，成本侧
#   supplier          = 供应商，商业机密
#   is_external_visible / update_time = 内部运营信息
PORTAL_QUOTE_DENY = {
    "supplier",
    "is_external_visible",
    "purchase_shipping",
    "invoice_company",
    "tax_rate",
    "update_time",
}

# ========== 功能开关 ==========
# 一键询价依赖 OA 账号，外部用户没有，且会把询价数据写进内部库 → 关闭
# 问题反馈会写 sales_product_feedback，门户用户提交后无人跟进 → 关闭
PORTAL_FEATURES = {
    "inquiry": False,
    "feedback": False,
}

# ========== 悬浮客服联系方式 ==========
# 改联系人/电话/二维码只改这里，模板和前端不用动。
#   name          : 联系人姓名
#   phone_display : 手机号，直接拨打
#   phone_notes   : 补充说明，空列表则不显示
#   location      : 所在地，空字符串则不显示
#   wechat_qr     : 二维码图片路径（放在 static/img 下）；留空则显示「二维码待配置」
PORTAL_CONTACT = {
    "name": "易梯林夕",
    "phone_display": "17333907925",
    "phone_notes": [],
    "location": "河北 石家庄",
    "wechat_qr": "/static/img/portal-wechat-qr.png",
    "wechat_qr_title": "扫码添加易梯林夕",
    "wechat_qr_sub": "微信咨询电梯配件改造",
}


def _keep(source: dict, allow: set, deny: set) -> dict:
    return {
        key: value
        for key, value in source.items()
        if key in allow and key not in deny
    }


def filter_item(item: dict) -> dict:
    """按白名单裁剪商品主表字段。"""
    return _keep(item, PORTAL_ITEM_FIELDS, PORTAL_ITEM_DENY)


def filter_quote(quote: dict) -> dict:
    """按白名单裁剪 SKU 报价行字段。"""
    return _keep(quote, PORTAL_QUOTE_FIELDS, PORTAL_QUOTE_DENY)
