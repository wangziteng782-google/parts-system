"""数据库迁移：建表、加列、数据修复等惰性迁移逻辑。"""

from ..config import logger


def ensure_sales_query_logs_has_result(conn):
    """sales_query_logs 新增 has_result 列，标记查询是否命中结果。"""
    cursor = conn.cursor()
    cursor.execute("SHOW COLUMNS FROM sales_query_logs LIKE 'has_result'")
    if not cursor.fetchone():
        logger.info("[数据库迁移] sales_query_logs 新增 has_result 列")
        cursor.execute(
            """ALTER TABLE sales_query_logs
               ADD COLUMN has_result TINYINT(1) NOT NULL DEFAULT 1
               COMMENT '是否搜到结果：1=有，0=无'"""
        )
        conn.commit()


def ensure_sales_query_logs_source(conn):
    """sales_query_logs 新增 source 列，区分内部查询与门户查询。

    加这一列是因为两边的主键空间会撞：user_id 原本只对应 yh_admin_user.id，
    门户账号在 portal_users 里自增也从 1 开始，同一个 user_id 可能是两个人。
    历史数据默认算 internal。
    """
    cursor = conn.cursor()
    cursor.execute("SHOW COLUMNS FROM sales_query_logs LIKE 'source'")
    if not cursor.fetchone():
        logger.info("[数据库迁移] sales_query_logs 新增 source 列")
        cursor.execute(
            """ALTER TABLE sales_query_logs
               ADD COLUMN source VARCHAR(16) NOT NULL DEFAULT 'internal'
               COMMENT '查询来源：internal=内部，portal=门户'"""
        )
        cursor.execute(
            "ALTER TABLE sales_query_logs ADD KEY idx_sales_query_source_time (source, created_at)"
        )
        conn.commit()


def  ensure_employee_operation_logs_table(conn):
    """创建员工操作日志表，并修复历史数据快照。"""
    cursor = conn.cursor()
    cursor.execute(
        """
        CREATE TABLE IF NOT EXISTS employee_operation_logs (
            id BIGINT NOT NULL AUTO_INCREMENT COMMENT '日志ID',
            user_id INT UNSIGNED NOT NULL COMMENT '操作人ID，对应yh_admin_user.id',
            part_id INT DEFAULT NULL COMMENT '配件ID；删除后仍保留原ID',
            product_name_snapshot VARCHAR(255) DEFAULT NULL COMMENT '操作时的产品名称快照',
            model_snapshot VARCHAR(255) DEFAULT NULL COMMENT '操作时的产品型号快照',
            operation_type VARCHAR(20) NOT NULL COMMENT '操作类型：CREATE新增、UPDATE修改、DELETE删除',
            module_code VARCHAR(30) NOT NULL DEFAULT 'PRODUCT' COMMENT '变更模块',
            detail TEXT NOT NULL COMMENT '操作内容或变更摘要',
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '操作时间',
            PRIMARY KEY (id),
            KEY idx_operation_logs_user_time (user_id, created_at),
            KEY idx_operation_logs_part_time (part_id, created_at),
            KEY idx_operation_logs_type_time (operation_type, created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
          COMMENT='员工新增、修改、删除配件的操作日志'
        """
    )
    cursor.execute("SHOW COLUMNS FROM employee_operation_logs")
    existing_columns = {row["Field"] for row in cursor.fetchall()}
    if "product_name_snapshot" not in existing_columns:
        cursor.execute(
            """ALTER TABLE employee_operation_logs
               ADD COLUMN product_name_snapshot VARCHAR(255) DEFAULT NULL
               COMMENT '操作时的产品名称快照' AFTER part_id"""
        )
    if "model_snapshot" not in existing_columns:
        cursor.execute(
            """ALTER TABLE employee_operation_logs
               ADD COLUMN model_snapshot VARCHAR(255) DEFAULT NULL
               COMMENT '操作时的产品型号快照' AFTER product_name_snapshot"""
        )
    cursor.execute(
        """UPDATE employee_operation_logs l
           JOIN parts p ON p.id=l.part_id
           SET l.product_name_snapshot=COALESCE(l.product_name_snapshot,p.product_name),
               l.model_snapshot=COALESCE(l.model_snapshot,p.model)
           WHERE l.product_name_snapshot IS NULL OR l.model_snapshot IS NULL"""
    )
    cursor.execute(
        """SELECT id, part_id, detail
           FROM employee_operation_logs
           WHERE operation_type='DELETE'
             AND (product_name_snapshot IS NULL OR model_snapshot IS NULL)"""
    )
    recovered_snapshots = []
    for row in cursor.fetchall():
        detail = str(row.get("detail") or "")
        name_marker = "产品名称："
        model_marker = "；型号："
        if name_marker not in detail or model_marker not in detail:
            continue
        snapshot_text = detail.split(name_marker, 1)[1]
        product_name, model = snapshot_text.split(model_marker, 1)
        recovered_snapshots.append(
            (product_name.strip() or None, model.strip() or None, row["id"])
        )
    if recovered_snapshots:
        cursor.executemany(
            """UPDATE employee_operation_logs
               SET product_name_snapshot=COALESCE(product_name_snapshot,%s),
                   model_snapshot=COALESCE(model_snapshot,%s)
               WHERE id=%s""",
            recovered_snapshots,
        )
    cursor.execute(
        """SELECT DISTINCT part_id
           FROM employee_operation_logs
           WHERE part_id IS NOT NULL
             AND (product_name_snapshot IS NULL OR model_snapshot IS NULL)"""
    )
    missing_part_ids = [row["part_id"] for row in cursor.fetchall()]
    if missing_part_ids:
        placeholders = ",".join(["%s"] * len(missing_part_ids))
        cursor.execute(
            f"""SELECT part_id, product_name_snapshot, model_snapshot
                FROM employee_operation_logs
                WHERE part_id IN ({placeholders})
                  AND product_name_snapshot IS NOT NULL
                  AND model_snapshot IS NOT NULL
                ORDER BY id DESC""",
            missing_part_ids,
        )
        part_snapshots = {}
        for row in cursor.fetchall():
            part_snapshots.setdefault(
                row["part_id"],
                (row["product_name_snapshot"], row["model_snapshot"]),
            )
        if part_snapshots:
            cursor.executemany(
                """UPDATE employee_operation_logs
                   SET product_name_snapshot=COALESCE(product_name_snapshot,%s),
                       model_snapshot=COALESCE(model_snapshot,%s)
                   WHERE part_id=%s
                     AND (product_name_snapshot IS NULL OR model_snapshot IS NULL)""",
                [
                    (product_name, model, part_id)
                    for part_id, (product_name, model) in part_snapshots.items()
                ],
            )
    conn.commit()


def ensure_technical_params_column(conn):
    """技术参数仍保存为单字段，但使用 TEXT 支持多行、较长内容。"""
    cursor = conn.cursor()
    cursor.execute("SHOW COLUMNS FROM parts LIKE 'technical_params'")
    column = cursor.fetchone()
    if column and str(column.get("Type", "")).lower() != "text":
        logger.info("[数据库迁移] parts.technical_params -> TEXT")
        cursor.execute("ALTER TABLE parts MODIFY COLUMN technical_params TEXT NULL COMMENT '技术参数（多行文本）'")
    for col_name, col_def in [
        ("display_price_min", "DECIMAL(14,2) NULL COMMENT '所有规格组合对外展示价中的最低价'"),
        ("display_price_max", "DECIMAL(14,2) NULL COMMENT '所有规格组合对外展示价中的最高价'"),
    ]:
        try:
            cursor.execute(f"ALTER TABLE parts ADD COLUMN {col_name} {col_def}")
        except Exception:
            pass  # 列已存在


def ensure_retail_invoice_columns(conn):
    """销售价的开票类型及单位、税率：OA 原文透传，销售端展示用。"""
    cursor = conn.cursor()
    for col_name, col_def in [
        ("retail_invoice_company", "VARCHAR(100) NULL COMMENT '开票类型及单位，OA原文，如 昭道开专、吾爱开普'"),
        ("retail_tax_rate", "VARCHAR(20) NULL COMMENT '税率，OA原文，如 13、4'"),
    ]:
        try:
            cursor.execute(f"ALTER TABLE product_variant_prices ADD COLUMN {col_name} {col_def}")
        except Exception:
            pass  # 列已存在


def ensure_parts_indexes(conn):
    """给 parts 补两个二级索引，这张表此前只有主键。

    /api/products 每行都要判断同型号是否重复，没有 model 索引时是逐行全表扫，
    6071 行数据、单页 30 行要比较十几万行。status 索引让上下架筛选和计数不用扫全表。
    """
    cursor = conn.cursor()
    cursor.execute("SHOW INDEX FROM parts")
    existing = {row["Key_name"] for row in cursor.fetchall()}
    for name, ddl in (
        ("idx_parts_model", "CREATE INDEX idx_parts_model ON parts (model)"),
        ("idx_parts_status_id", "CREATE INDEX idx_parts_status_id ON parts (status, id)"),
    ):
        if name in existing:
            continue
        logger.info(f"[数据库迁移] parts 新增索引 {name}")
        cursor.execute(ddl)
        conn.commit()


# 每个进程只做一次结构检查，避免每个列表/详情请求都执行 CREATE TABLE IF NOT EXISTS
_ENSURED_ONCE: set[str] = set()


def ensure_duplicate_marks_table(conn):
    """确保员工重复标记表存在；只创建表，不修改现有产品数据。"""
    if "duplicate_marks" in _ENSURED_ONCE:
        return
    cursor = conn.cursor()
    cursor.execute(
        """CREATE TABLE IF NOT EXISTS duplicate_product_marks (
            id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
            product_id INT NOT NULL,
            product_name VARCHAR(255) NULL,
            model VARCHAR(500) NULL,
            marked_by VARCHAR(100) NOT NULL DEFAULT '当前员工',
            marked_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            UNIQUE KEY uq_duplicate_product_mark (product_id),
            KEY idx_duplicate_marked_at (marked_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4"""
    )
    _ENSURED_ONCE.add("duplicate_marks")


def ensure_product_spec_required_rules(conn):
    """确保产品默认规格规则表结构可用；业务规则统一由数据库维护。"""
    cursor = conn.cursor()
    cursor.execute(
        """CREATE TABLE IF NOT EXISTS product_spec_required_rules (
            id BIGINT NOT NULL AUTO_INCREMENT COMMENT '规则ID',
            product_type VARCHAR(100) NOT NULL DEFAULT ''
                COMMENT '匹配的产品分类，空字符串表示不限制产品分类',
            product_name VARCHAR(255) NOT NULL DEFAULT ''
                COMMENT '匹配的产品名称，空字符串表示不限制产品名称',
            product_name_match_mode VARCHAR(20) NOT NULL DEFAULT 'exact'
                COMMENT '产品名称匹配方式：exact精确匹配，contains包含匹配',
            spec_name VARCHAR(100) NOT NULL COMMENT '必须存在的规格名称',
            is_required TINYINT(1) NOT NULL DEFAULT 1 COMMENT '是否必备规格：1是，0否',
            is_locked TINYINT(1) NOT NULL DEFAULT 1 COMMENT '规格名是否锁定：1不可改名，0可修改',
            sort_order INT NOT NULL DEFAULT 0 COMMENT '规格显示顺序',
            status TINYINT(1) NOT NULL DEFAULT 1 COMMENT '状态：1启用，0停用',
            remark VARCHAR(500) NULL COMMENT '规则说明',
            created_by BIGINT NULL COMMENT '创建员工ID',
            updated_by BIGINT NULL COMMENT '最后修改员工ID',
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
            updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
                ON UPDATE CURRENT_TIMESTAMP COMMENT '最后修改时间',
            PRIMARY KEY (id),
            UNIQUE KEY uq_product_required_spec
                (product_type, product_name, product_name_match_mode, spec_name),
            KEY idx_required_spec_match (product_type, product_name, status)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
          COMMENT='产品必备规格匹配规则表'"""
    )
    cursor.execute(
        """SELECT TABLE_COLLATION AS table_collation
           FROM information_schema.TABLES
           WHERE TABLE_SCHEMA=DATABASE()
             AND TABLE_NAME='product_spec_required_rules'"""
    )
    rule_table = cursor.fetchone()
    if rule_table and rule_table.get("table_collation") != "utf8mb4_unicode_ci":
        logger.info("[数据库迁移] product_spec_required_rules -> utf8mb4_unicode_ci")
        cursor.execute(
            """ALTER TABLE product_spec_required_rules
               CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci"""
        )
    cursor.execute(
        """SELECT COLUMN_DEFAULT AS column_default, COLUMN_COMMENT AS column_comment
           FROM information_schema.COLUMNS
           WHERE TABLE_SCHEMA=DATABASE()
             AND TABLE_NAME='product_spec_required_rules'
             AND COLUMN_NAME='product_name'"""
    )
    product_name_column = cursor.fetchone()
    expected_comment = "匹配的产品名称，空字符串表示不限制产品名称"
    if (
        product_name_column
        and (
            product_name_column.get("column_default") != ""
            or product_name_column.get("column_comment") != expected_comment
        )
    ):
        logger.info("[数据库迁移] product_spec_required_rules.product_name 支持分类级规则")
        cursor.execute(
            """ALTER TABLE product_spec_required_rules
               MODIFY COLUMN product_name VARCHAR(255) NOT NULL DEFAULT ''
               COMMENT '匹配的产品名称，空字符串表示不限制产品名称'"""
        )
    cursor.execute(
        """SELECT COLUMN_NAME
           FROM information_schema.COLUMNS
           WHERE TABLE_SCHEMA=DATABASE()
             AND TABLE_NAME='product_spec_required_rules'
             AND COLUMN_NAME='product_name_match_mode'"""
    )
    if not cursor.fetchone():
        logger.info("[数据库迁移] product_spec_required_rules 新增产品名称匹配方式")
        cursor.execute(
            """ALTER TABLE product_spec_required_rules
               ADD COLUMN product_name_match_mode VARCHAR(20) NOT NULL
               DEFAULT 'exact'
               COMMENT '产品名称匹配方式：exact精确匹配，contains包含匹配'
               AFTER product_name"""
        )
    cursor.execute(
        """SELECT GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS index_columns
           FROM information_schema.STATISTICS
           WHERE TABLE_SCHEMA=DATABASE()
             AND TABLE_NAME='product_spec_required_rules'
           AND INDEX_NAME='uq_product_required_spec'
           GROUP BY INDEX_NAME"""
    )
    unique_index = cursor.fetchone()
    expected_index_columns = "product_type,product_name,product_name_match_mode,spec_name"
    if unique_index and unique_index.get("index_columns") != expected_index_columns:
        logger.info("[数据库迁移] product_spec_required_rules 更新规则唯一索引")
        cursor.execute(
            """ALTER TABLE product_spec_required_rules
               DROP INDEX uq_product_required_spec,
               ADD UNIQUE KEY uq_product_required_spec
               (product_type, product_name, product_name_match_mode, spec_name)"""
        )
    cursor.execute(
        """SELECT COLUMN_DEFAULT AS column_default, COLUMN_COMMENT AS column_comment
           FROM information_schema.COLUMNS
           WHERE TABLE_SCHEMA=DATABASE()
             AND TABLE_NAME='product_spec_required_rules'
             AND COLUMN_NAME='product_type'"""
    )
    product_type_column = cursor.fetchone()
    expected_type_comment = "匹配的产品分类，空字符串表示不限制产品分类"
    if (
        product_type_column
        and (
            product_type_column.get("column_default") != ""
            or product_type_column.get("column_comment") != expected_type_comment
        )
    ):
        logger.info("[数据库迁移] product_spec_required_rules.product_type 支持名称级规则")
        cursor.execute(
            """ALTER TABLE product_spec_required_rules
               MODIFY COLUMN product_type VARCHAR(100) NOT NULL DEFAULT ''
               COMMENT '匹配的产品分类，空字符串表示不限制产品分类'"""
        )
    conn.commit()


def ensure_parts_purchase_columns_removed(conn):
    """删除 parts 主表上已废弃的采购字段和质保字段，价格仍保留在 product_variant_prices。"""
    cursor = conn.cursor()
    deprecated = (
        "purchase_cost",
        "purchase_special_invoice",
        "purchase_general_invoice",
        "purchase_shipping",
        "warranty",
    )
    for col_name in deprecated:
        cursor.execute("SHOW COLUMNS FROM parts LIKE %s", (col_name,))
        if cursor.fetchone():
            logger.info(f"[数据库迁移] parts 删除 {col_name} 字段")
            cursor.execute(f"ALTER TABLE parts DROP COLUMN {col_name}")
    conn.commit()


def ensure_product_variant_tables(conn):
    """创建产品规格值和规格组合价格表；技术参数改由 parts.technical_params 主表字段提供。"""
    cursor = conn.cursor()
    cursor.execute("SHOW COLUMNS FROM parts LIKE 'variant_groups_initialized'")
    if not cursor.fetchone():
        logger.info("[数据库迁移] parts 新增 variant_groups_initialized 字段")
        cursor.execute(
            """ALTER TABLE parts
               ADD COLUMN variant_groups_initialized TINYINT(1) NOT NULL DEFAULT 0
               COMMENT '规格组合是否已完成首次持久化：0否，1是'"""
        )
    cursor.execute(
        """CREATE TABLE IF NOT EXISTS product_variant_specs (
            id BIGINT NOT NULL AUTO_INCREMENT COMMENT '规格明细ID',
            part_id INT NOT NULL COMMENT '产品主表ID，对应parts.id',
            spec_name VARCHAR(100) NOT NULL COMMENT '规格名',
            spec_value VARCHAR(255) NOT NULL COMMENT '规格值',
            sort_order INT NOT NULL DEFAULT 0 COMMENT '规格显示顺序',
            is_active TINYINT(1) NOT NULL DEFAULT 1 COMMENT '是否有效：1有效，0已删除但保留历史组合',
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
            updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '最后修改时间',
            PRIMARY KEY (id),
            UNIQUE KEY uq_variant_spec_value (part_id, spec_name, spec_value),
            KEY idx_variant_specs_name (part_id, spec_name),
            CONSTRAINT fk_variant_specs_part FOREIGN KEY (part_id) REFERENCES parts(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='产品规格字典表：每个规格名和规格值只保存一次'"""
    )
    cursor.execute("SHOW COLUMNS FROM product_variant_specs LIKE 'is_active'")
    if not cursor.fetchone():
        logger.info("[数据库迁移] product_variant_specs 新增 is_active 字段")
        cursor.execute(
            """ALTER TABLE product_variant_specs
               ADD COLUMN is_active TINYINT(1) NOT NULL DEFAULT 1
               COMMENT '是否有效：1有效，0已删除但保留历史组合'
               AFTER sort_order"""
        )
    cursor.execute(
        """CREATE TABLE IF NOT EXISTS product_variant_prices (
            id BIGINT NOT NULL AUTO_INCREMENT COMMENT '规格组合价格ID',
            part_id INT NOT NULL COMMENT '产品主表ID，对应parts.id',
            variant_group_id VARCHAR(64) NOT NULL COMMENT '完整规格组合ID',
            supplier VARCHAR(255) NOT NULL COMMENT '供应商名称',
            no_tax_price DECIMAL(14,2) NULL COMMENT '采购价-不含票',
            purchase_special_invoice DECIMAL(14,2) NULL COMMENT '采购价-含专票',
            purchase_general_invoice DECIMAL(14,2) NULL COMMENT '采购价-含普票',
            freight_remark VARCHAR(255) NULL COMMENT '运费口径：含运费/不含运费',
            freight_note VARCHAR(500) NULL COMMENT '运费备注说明（与运费口径分开存，含/不含运费都可填）',
            retail_price DECIMAL(14,2) NULL COMMENT '销售价格',
            shipping_origin VARCHAR(100) NULL COMMENT '发货地',
            shipping_time VARCHAR(100) NULL COMMENT '发货时间',
            warranty_time VARCHAR(100) NULL COMMENT '质保时间',
            daily_order_time VARCHAR(100) NULL COMMENT '每日结单时间',
            quote_time VARCHAR(100) NULL COMMENT '报价时间',
            expire_date VARCHAR(100) NULL COMMENT '报价有效期',
            is_default TINYINT(1) NOT NULL DEFAULT 0 COMMENT '是否默认规格组合',
            is_external_visible TINYINT(1) NOT NULL DEFAULT 0 COMMENT '是否对外展示：0否，1是',
            remark VARCHAR(500) NULL COMMENT '备注',
            update_time DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '价格最后修改时间',
            PRIMARY KEY (id),
            UNIQUE KEY uq_variant_supplier (part_id, variant_group_id, supplier),
            KEY idx_variant_prices_part_group (part_id, variant_group_id),
            CONSTRAINT fk_variant_prices_part FOREIGN KEY (part_id) REFERENCES parts(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='产品规格组合价格表：保存供应商和对应的全部价格'"""
    )
    new_columns = [
        ("no_tax_price", "DECIMAL(14,2) NULL COMMENT '采购价-不含票'"),
        ("freight_remark", "VARCHAR(255) NULL COMMENT '运费口径：含运费/不含运费'"),
        ("freight_note", "VARCHAR(500) NULL COMMENT '运费备注说明（与运费口径分开存，含/不含运费都可填）'"),
        ("warranty_time", "VARCHAR(100) NULL COMMENT '质保时间'"),
        ("daily_order_time", "VARCHAR(100) NULL COMMENT '每日结单时间'"),
        ("quote_time", "VARCHAR(100) NULL COMMENT '报价时间'"),
        ("expire_date", "VARCHAR(100) NULL COMMENT '报价有效期'"),
        ("is_external_visible", "TINYINT(1) NOT NULL DEFAULT 0 COMMENT '是否对外展示：0否，1是（旧逻辑，后续删除）'"),
        ("oa_supplier_id", "BIGINT(20) NULL COMMENT 'OA供应商ID，对应oa_yixiuti.yh_supplier.id'"),
        ("external_price_fields", "SET('no_tax','special','general') NULL COMMENT '员工选择的对外展示价格字段'"),
        ("retail_no_tax_price", "DECIMAL(14,2) NULL COMMENT '销售价-不含票'"),
        ("retail_special_price", "DECIMAL(14,2) NULL COMMENT '销售价-含专票'"),
        ("retail_general_price", "DECIMAL(14,2) NULL COMMENT '销售价-含普票'"),
    ]
    for col_name, col_def in new_columns:
        try:
            cursor.execute(f"ALTER TABLE product_variant_prices ADD COLUMN {col_name} {col_def}")
        except Exception:
            pass  # 列已存在
    # 已有库：retail_price 语义已变为销售价，统一列注释
    cursor.execute("SHOW FULL COLUMNS FROM product_variant_prices LIKE 'retail_price'")
    column = cursor.fetchone()
    if column and str(column.get("Comment", "")) != '销售价格':
        logger.info("[数据库迁移] product_variant_prices.retail_price 注释 -> 销售价格")
        cursor.execute(
            "ALTER TABLE product_variant_prices MODIFY COLUMN retail_price "
            "DECIMAL(14,2) NULL COMMENT '销售价格'"
        )
    # 价格字段备注统一区分维度：采购价-xxx / 销售价-xxx
    price_columns = [
        ("no_tax_price", "采购价-不含票"),
        ("purchase_special_invoice", "采购价-含专票"),
        ("purchase_general_invoice", "采购价-含普票"),
        ("retail_no_tax_price", "销售价-不含票"),
        ("retail_special_price", "销售价-含专票"),
        ("retail_general_price", "销售价-含普票"),
    ]
    for col_name, comment in price_columns:
        cursor.execute("SHOW FULL COLUMNS FROM product_variant_prices LIKE %s", (col_name,))
        column = cursor.fetchone()
        if not column or str(column.get("Comment") or "") == comment:
            continue
        logger.info(f"[数据库迁移] product_variant_prices.{col_name} 注释 -> {comment}")
        cursor.execute(
            f"ALTER TABLE product_variant_prices MODIFY COLUMN {col_name} "
            f"DECIMAL(14,2) NULL COMMENT '{comment}'"
        )
    # 删除已废弃的采购运费字段
    for col_name in ("purchase_cost", "purchase_shipping"):
        cursor.execute("SHOW COLUMNS FROM product_variant_prices LIKE %s", (col_name,))
        if cursor.fetchone():
            logger.info(f"[数据库迁移] product_variant_prices 删除 {col_name} 字段")
            cursor.execute(f"ALTER TABLE product_variant_prices DROP COLUMN {col_name}")
    # 运费备注拆字段：freight_remark 历史上混存了口径和备注原文，
    # 非「含运费/不含运费」的值本质是备注，搬到 freight_note，口径归一回两值（只搬一次）
    cursor.execute(
        """UPDATE product_variant_prices
              SET freight_note = COALESCE(freight_note, freight_remark),
                  freight_remark = CASE
                      WHEN freight_remark LIKE '不含运%' THEN '不含运费'
                      ELSE '含运费' END
            WHERE freight_remark IS NOT NULL AND TRIM(freight_remark) <> ''
              AND freight_remark NOT IN ('含运费','不含运费')"""
    )
    if cursor.rowcount:
        logger.info(f"[数据库迁移] product_variant_prices 运费备注拆字段：{cursor.rowcount} 行")
    # 早期零售字段已废弃：无录入入口、无数据、销售端不读
    for col_name in ("retail_ladder_price", "retail_tax", "retail_shipping"):
        cursor.execute("SHOW COLUMNS FROM product_variant_prices LIKE %s", (col_name,))
        if cursor.fetchone():
            logger.info(f"[数据库迁移] product_variant_prices 删除 {col_name} 字段")
            cursor.execute(f"ALTER TABLE product_variant_prices DROP COLUMN {col_name}")
    # 销售价拆成三类价格：把原来的单一销售价按已选的对外展示类型搬到对应列（只搬一次）
    cursor.execute(
        """UPDATE product_variant_prices
              SET retail_no_tax_price = CASE
                      WHEN external_price_fields IS NULL OR external_price_fields=''
                           OR external_price_fields='no_tax' THEN retail_price
                      ELSE retail_no_tax_price END,
                  retail_special_price = CASE
                      WHEN external_price_fields='special' THEN retail_price
                      ELSE retail_special_price END,
                  retail_general_price = CASE
                      WHEN external_price_fields='general' THEN retail_price
                      ELSE retail_general_price END
            WHERE supplier='' AND retail_price IS NOT NULL
              AND retail_no_tax_price IS NULL
              AND retail_special_price IS NULL
              AND retail_general_price IS NULL"""
    )
    text_business_columns = [
        ("shipping_time", "VARCHAR(100) NULL COMMENT '发货时间（手动输入）'"),
        ("expire_date", "VARCHAR(100) NULL COMMENT '报价有效期（日期或文字说明）'"),
    ]
    for col_name, col_def in text_business_columns:
        cursor.execute("SHOW COLUMNS FROM product_variant_prices LIKE %s", (col_name,))
        column = cursor.fetchone()
        if column and str(column.get("Type", "")).lower() != "varchar(100)":
            logger.info(f"[数据库迁移] product_variant_prices.{col_name} -> VARCHAR(100)")
            cursor.execute(f"ALTER TABLE product_variant_prices MODIFY COLUMN {col_name} {col_def}")
    cursor.execute(
        """CREATE TABLE IF NOT EXISTS product_variant_group_specs (
            id BIGINT NOT NULL AUTO_INCREMENT COMMENT '组合规格关联ID',
            part_id INT NOT NULL COMMENT '产品主表ID，对应parts.id',
            variant_group_id VARCHAR(64) NOT NULL COMMENT '完整规格组合ID',
            spec_id BIGINT NOT NULL COMMENT '规格字典ID，对应product_variant_specs.id',
            sort_order INT NOT NULL DEFAULT 0 COMMENT '规格在组合中的显示顺序',
            is_discontinued TINYINT(1) NOT NULL DEFAULT 0 COMMENT '是否停产：0否，1是',
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
            PRIMARY KEY (id),
            UNIQUE KEY uq_variant_group_spec (part_id, variant_group_id, spec_id),
            KEY idx_variant_group_specs_group (part_id, variant_group_id),
            KEY idx_variant_group_specs_spec (spec_id),
            CONSTRAINT fk_variant_group_specs_part FOREIGN KEY (part_id) REFERENCES parts(id) ON DELETE CASCADE,
            CONSTRAINT fk_variant_group_specs_spec FOREIGN KEY (spec_id) REFERENCES product_variant_specs(id) ON DELETE RESTRICT
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='规格组合关联表：关联完整组合与规格字典值'"""
    )
    cursor.execute("SHOW COLUMNS FROM product_variant_group_specs LIKE 'is_discontinued'")
    if not cursor.fetchone():
        cursor.execute(
            "ALTER TABLE product_variant_group_specs ADD COLUMN is_discontinued TINYINT(1) NOT NULL DEFAULT 0 COMMENT '是否停产：0否，1是'"
        )
        logger.info("[数据库迁移] product_variant_group_specs.is_discontinued -> TINYINT(1) DEFAULT 0")
    cursor.execute("SHOW COLUMNS FROM product_variant_specs LIKE 'variant_group_id'")
    if cursor.fetchone():
        cursor.execute(
            """INSERT IGNORE INTO product_variant_group_specs
                   (part_id, variant_group_id, spec_id, sort_order)
               SELECT old.part_id, old.variant_group_id, canonical.id, old.sort_order
               FROM product_variant_specs old
               JOIN product_variant_prices price
                 ON price.part_id = old.part_id AND price.variant_group_id = old.variant_group_id
               JOIN product_variant_specs canonical
                 ON canonical.id = (
                    SELECT MIN(s2.id) FROM product_variant_specs s2
                    WHERE s2.part_id = old.part_id
                      AND s2.spec_name = old.spec_name
                      AND s2.spec_value = old.spec_value
                 )"""
        )
        cursor.execute(
            """DELETE duplicate_row FROM product_variant_specs duplicate_row
               JOIN product_variant_specs canonical
                 ON canonical.part_id = duplicate_row.part_id
                AND canonical.spec_name = duplicate_row.spec_name
                AND canonical.spec_value = duplicate_row.spec_value
                AND canonical.id < duplicate_row.id"""
        )
        cursor.execute("ALTER TABLE product_variant_specs DROP INDEX uq_variant_spec_name")
        cursor.execute("ALTER TABLE product_variant_specs DROP INDEX idx_variant_specs_part_group")
        cursor.execute("ALTER TABLE product_variant_specs DROP COLUMN variant_group_id")
        cursor.execute("ALTER TABLE product_variant_specs ADD UNIQUE KEY uq_variant_spec_value (part_id, spec_name, spec_value)")
        cursor.execute("ALTER TABLE product_variant_specs ADD KEY idx_variant_specs_name (part_id, spec_name)")
        cursor.execute("ALTER TABLE product_variant_specs COMMENT='产品规格字典表：每个规格名和规格值只保存一次'")
        conn.commit()

    # 已完成标记：加列 + 回填（放在旧结构分支之外，否则新库永远不会执行）
    cursor.execute("SHOW COLUMNS FROM parts LIKE 'modification_completed'")
    if not cursor.fetchone():
        cursor.execute(
            "ALTER TABLE parts ADD COLUMN modification_completed TINYINT(1) NOT NULL DEFAULT 0 COMMENT '修改是否已完成：0否，1是'"
        )
        logger.info("[数据库迁移] parts.modification_completed -> TINYINT(1) DEFAULT 0")
        # 回填：将当前推导为已完成的产品标记为 1
        cursor.execute(
            """UPDATE parts p
               SET modification_completed = 1
               WHERE COALESCE((SELECT MAX(id) FROM employee_operation_logs WHERE part_id=p.id AND operation_type='COMPLETE'),0)
                   > COALESCE((SELECT MAX(id) FROM employee_operation_logs WHERE part_id=p.id AND operation_type IN ('CREATE','UPDATE')),0)"""
        )
        logger.info("[数据库迁移] parts.modification_completed 回填完成")
        conn.commit()

    # 上架状态：加列（存量数据 DEFAULT 1 即视为上架，无需回填）
    cursor.execute("SHOW COLUMNS FROM parts LIKE 'status'")
    if not cursor.fetchone():
        cursor.execute(
            "ALTER TABLE parts ADD COLUMN status TINYINT(1) NOT NULL DEFAULT 1 COMMENT '上架状态：1上架，0下架'"
        )
        logger.info("[数据库迁移] parts.status -> TINYINT(1) DEFAULT 1")
        conn.commit()

    # 定价模式：1 采购成本推算销售价（默认，存量商品不变），2 人工独立维护销售价
    cursor.execute("SHOW COLUMNS FROM parts LIKE 'pricing_mode'")
    if not cursor.fetchone():
        cursor.execute(
            "ALTER TABLE parts ADD COLUMN pricing_mode TINYINT NOT NULL DEFAULT 1 "
            "COMMENT '定价模式：1采购成本推算销售价，2独立维护销售价' AFTER status"
        )
        logger.info("[数据库迁移] parts.pricing_mode -> TINYINT DEFAULT 1")
        conn.commit()


def ensure_sales_multiplier_tables(conn):
    """销售价系数配置表。

    一个 scope 一行，从宽到细四级：
      default       全局默认
      category      产品分类（product_type 细类 / category 大类）
      product_name  产品名称
      part          SPU（一个 parts 记录，即一个型号的全部规格）
      sku           SKU（parts 下的一个规格组合，scope_value 存 variant_group_id）
    匹配优先级 sku > part > product_name > category > default，取命中的最具体一层。
    """
    cursor = conn.cursor()
    cursor.execute(
        """CREATE TABLE IF NOT EXISTS sales_price_multipliers (
            id INT NOT NULL AUTO_INCREMENT COMMENT '系数配置ID',
            scope VARCHAR(20) NOT NULL COMMENT '生效范围：default/category/product_name/part/sku',
            scope_value VARCHAR(255) NOT NULL COMMENT '范围取值；default 固定存 *；sku 存 variant_group_id',
            part_id INT NULL COMMENT 'SPU 归属，scope=sku 时用来定位是哪个商品的哪个规格',
            multiplier DECIMAL(6,4) NOT NULL COMMENT '销售价系数',
            remark VARCHAR(255) NULL COMMENT '备注',
            is_enabled TINYINT(1) NOT NULL DEFAULT 1 COMMENT '是否启用：1启用，0停用',
            update_user VARCHAR(100) NULL COMMENT '最后修改人',
            update_time DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '最后修改时间',
            PRIMARY KEY (id),
            UNIQUE KEY uq_sales_multiplier_scope (scope, scope_value),
            KEY idx_sales_multiplier_part (part_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='销售价系数配置：按分类/产品名/SPU/SKU 覆盖默认系数'"""
    )
    # 表注释也补上 sku，别让人看 DDL 以为只有四个维度
    cursor.execute(
        "ALTER TABLE sales_price_multipliers COMMENT='销售价系数配置：按分类/产品名/SPU/SKU 覆盖默认系数'"
    )
    # 老库补列：part_id 是后加的，已建好的表要 ALTER
    cursor.execute("SHOW COLUMNS FROM sales_price_multipliers LIKE 'part_id'")
    if not cursor.fetchone():
        cursor.execute(
            "ALTER TABLE sales_price_multipliers "
            "ADD COLUMN part_id INT NULL COMMENT 'SPU 归属，scope=sku 时用' AFTER scope_value"
        )
        logger.info("[数据库迁移] sales_price_multipliers.part_id 已补列")
    # 老库的 scope 注释还写着四个维度，补成五个，避免看 DDL 时以为没有 sku
    cursor.execute(
        "ALTER TABLE sales_price_multipliers MODIFY COLUMN scope VARCHAR(20) NOT NULL "
        "COMMENT '生效范围：default/category/product_name/part/sku'"
    )
    # 默认系数落一行，保证页面随时有兜底值；沿用历史上写死的 1.15
    cursor.execute(
        "INSERT IGNORE INTO sales_price_multipliers (scope, scope_value, multiplier, remark) "
        "VALUES ('default', '*', 1.1500, '默认系数（未命中分类/产品名/SPU/SKU 时使用）')"
    )
    # 沿用历史上写死的产品名系数，避免 92 个商品（制动器 87 + 梯级链 5）
    # 从 1.10 静默跳到默认 1.15 而涨价。主管可在页面里改。
    cursor.execute(
        "INSERT IGNORE INTO sales_price_multipliers (scope, scope_value, multiplier, remark) VALUES "
        "('product_name', '制动器', 1.1000, '沿用历史硬编码系数'), "
        "('product_name', '梯级链', 1.1000, '沿用历史硬编码系数')"
    )
    conn.commit()
    logger.info("[数据库迁移] sales_price_multipliers 已就绪")


def _ensure_inquiry_column(cursor, table, column, ddl_suffix):
    cursor.execute(f"SHOW COLUMNS FROM {table} LIKE '{column}'")
    if cursor.fetchone():
        return
    cursor.execute(f"ALTER TABLE {table} {ddl_suffix}")
    logger.info(f"[数据库迁移] {table}.{column} 已补列")


def ensure_inquiry_tables(conn):
    """询价落地表：任务、明细报价、沟通记录。

    主键沿用 OA 的 id，重复同步靠它幂等。数据由 inquiry_sync 从 OA 拉取。
    """
    cursor = conn.cursor()
    cursor.execute(
        """CREATE TABLE IF NOT EXISTS inquiry_records (
            inquiry_mission_id INT UNSIGNED NOT NULL COMMENT 'OA询价任务ID',
            order_goods_id INT UNSIGNED NOT NULL COMMENT 'OA询价商品ID，沟通记录关联键',
            mission_sn VARCHAR(255) NULL COMMENT '任务编号',
            mission_type TINYINT NULL COMMENT '任务类型 1询价 3运费',
            used_time INT NULL COMMENT '报价用时（秒）',
            product_name VARCHAR(255) NULL COMMENT '商品名称',
            model VARCHAR(255) NULL COMMENT '型号',
            specification VARCHAR(255) NULL COMMENT '规格型号',
            product_brand VARCHAR(255) NULL COMMENT '品牌',
            images VARCHAR(2048) NULL COMMENT '图片URL，英文逗号分隔',
            goods_num DECIMAL(12,2) NULL COMMENT '数量',
            invoice TINYINT NULL COMMENT '发票类型 0不要票 1专票 2普票',
            inquiry_time DATE NULL COMMENT '询价日期',
            goods_describe VARCHAR(1024) NULL COMMENT '询价描述',
            purchase_price VARCHAR(32) NULL COMMENT '采购价',
            quotation_type VARCHAR(8) NULL COMMENT '任务报售价是否含税 0无税 1含税',
            post_fee_purchase VARCHAR(64) NULL COMMENT '任务无税运费',
            post_fee_has_tax_purchase VARCHAR(64) NULL COMMENT '任务含税运费',
            price_label VARCHAR(16) NULL COMMENT '价格标签：无税采购价/含税采购价',
            quote_updated_at DATETIME NULL COMMENT '报价更新时间',
            create_user VARCHAR(100) NULL COMMENT '创建人',
            create_time DATETIME NULL COMMENT '创建时间',
            skip_sku_link TINYINT(1) NOT NULL DEFAULT 0 COMMENT '无需关联SKU：1是',
            PRIMARY KEY (inquiry_mission_id),
            KEY idx_order_goods (order_goods_id),
            KEY idx_specification (specification),
            KEY idx_quote_updated (quote_updated_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='OA询价任务落地表'"""
    )
    cursor.execute(
        """CREATE TABLE IF NOT EXISTS inquiry_quotes (
            id BIGINT NOT NULL COMMENT 'OA明细ID；负数表示从商品主行补齐，值为 -mission_id',
            mission_id INT UNSIGNED NOT NULL COMMENT '所属询价任务ID',
            supplier_name VARCHAR(255) NULL COMMENT '供应商名称',
            purchase_source VARCHAR(255) NULL COMMENT '报价来源',
            factory_name VARCHAR(255) NULL COMMENT '商品品牌',
            ele_brand_name VARCHAR(255) NULL COMMENT '电梯品牌',
            goods_spec VARCHAR(255) NULL COMMENT '规格型号',
            warehouse VARCHAR(255) NULL COMMENT '发货仓库',
            reminder VARCHAR(32) NULL COMMENT '销售提成',
            purchase_quotation_type VARCHAR(8) NULL COMMENT '报价是否含税 0无税 1含税',
            jh_goods_price VARCHAR(32) NULL COMMENT '无税采购价',
            jh_goods_price_has_tax VARCHAR(32) NULL COMMENT '含税采购价',
            profit_rate VARCHAR(32) NULL COMMENT '利润系数',
            jh_post_fee VARCHAR(32) NULL COMMENT '报价运费',
            purchase_price DECIMAL(10,2) NULL COMMENT '报价金额',
            is_selected TINYINT NULL COMMENT '是否成交 1是',
            PRIMARY KEY (id),
            KEY idx_mission (mission_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='OA询价明细报价落地表'"""
    )
    cursor.execute(
        """CREATE TABLE IF NOT EXISTS inquiry_communications (
            id INT UNSIGNED NOT NULL COMMENT 'OA沟通记录ID',
            order_goods_id INT UNSIGNED NOT NULL COMMENT '询价商品ID',
            content VARCHAR(255) NULL COMMENT '沟通内容',
            attachments TEXT NULL COMMENT '附件URL，英文逗号分隔',
            creator VARCHAR(100) NULL COMMENT '创建人',
            create_time DATETIME NULL COMMENT '创建时间',
            PRIMARY KEY (id),
            KEY idx_order_goods (order_goods_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='OA询价沟通记录落地表'"""
    )
    conn.commit()

    # 早期版本建的表缺这几列，补上
    for column, ddl_suffix in (
        ("model", "ADD COLUMN model VARCHAR(255) NULL COMMENT '型号' AFTER product_name"),
        ("quotation_type",
         "ADD COLUMN quotation_type VARCHAR(8) NULL COMMENT '任务报售价是否含税 0无税 1含税' "
         "AFTER purchase_price"),
        ("post_fee_purchase",
         "ADD COLUMN post_fee_purchase VARCHAR(64) NULL COMMENT '任务无税运费' AFTER quotation_type"),
        ("post_fee_has_tax_purchase",
         "ADD COLUMN post_fee_has_tax_purchase VARCHAR(64) NULL COMMENT '任务含税运费' "
         "AFTER post_fee_purchase"),
        ("skip_sku_link",
         "ADD COLUMN skip_sku_link TINYINT(1) NOT NULL DEFAULT 0 "
         "COMMENT '无需关联SKU：1是' AFTER create_time"),
    ):
        _ensure_inquiry_column(cursor, "inquiry_records", column, ddl_suffix)
    conn.commit()


def ensure_part_inquiries_table(conn):
    """确保询价与SPU/SKU的匹配表存在；只建表，不改动产品与询价数据。

    一键询价时 OA 还没生成询价任务，所以 inquiry_mission_id 允许为空，
    先用 order_goods_id 占位，等 inquiry_sync 拉到任务再回填 mission_id。
    """
    cursor = conn.cursor()
    cursor.execute(
        """CREATE TABLE IF NOT EXISTS part_inquiries (
            id BIGINT NOT NULL AUTO_INCREMENT COMMENT '关联ID',
            order_goods_id INT UNSIGNED NULL COMMENT 'OA询价商品ID，一键询价时写入',
            inquiry_mission_id INT NULL COMMENT 'OA询价任务ID，对应yh_query_goods_mission.id',
            part_id INT NULL COMMENT '关联SPU，对应parts.id；NULL表示未关联',
            variant_group_id VARCHAR(64) NULL COMMENT '关联SKU，对应product_variant_group_specs.variant_group_id',
            matched_by VARCHAR(100) NULL COMMENT '核对的员工',
            matched_at DATETIME NULL COMMENT '核对时间',
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
            updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
            PRIMARY KEY (id),
            UNIQUE KEY uq_inquiry (inquiry_mission_id),
            UNIQUE KEY uq_goods (order_goods_id),
            KEY idx_part_sku (part_id, variant_group_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='询价记录与SPU/SKU的匹配关系'"""
    )
    conn.commit()

    # 老表补字段：加 order_goods_id、加唯一索引、放开 mission_id 的 NOT NULL
    _ensure_inquiry_column(
        cursor, "part_inquiries", "order_goods_id",
        "ADD COLUMN order_goods_id INT UNSIGNED NULL COMMENT 'OA询价商品ID，一键询价时写入' AFTER id",
    )
    cursor.execute("SHOW INDEX FROM part_inquiries WHERE Key_name='uq_goods'")
    if not cursor.fetchone():
        try:
            cursor.execute("ALTER TABLE part_inquiries "
                           "ADD UNIQUE KEY uq_goods (order_goods_id)")
            logger.info("[数据库迁移] part_inquiries.uq_goods 已补唯一索引")
        except Exception as exc:  # 有重复数据时建不了索引，不影响主流程
            logger.warning("[数据库迁移] part_inquiries.uq_goods 建索引失败：%s", exc)
    cursor.execute("SHOW COLUMNS FROM part_inquiries LIKE 'inquiry_mission_id'")
    column = cursor.fetchone()
    if column and str(column.get("Null", "")).upper() == "NO":
        try:
            cursor.execute(
                "ALTER TABLE part_inquiries "
                "MODIFY COLUMN inquiry_mission_id INT NULL "
                "COMMENT 'OA询价任务ID，对应yh_query_goods_mission.id', "
                "ALGORITHM=INPLACE, LOCK=NONE"
            )
            logger.info("[数据库迁移] part_inquiries.inquiry_mission_id 已允许为空")
        except Exception as exc:
            logger.warning("[数据库迁移] part_inquiries.inquiry_mission_id 放开可空失败：%s", exc)
    conn.commit()


def ensure_portal_users_table(conn):
    """确保外部门户账号表存在。

    门户用户与 OA 内部账号完全隔离：不写 yh_admin_user，不参与 JWT 交接，
    只用于 /portal 的账号密码登录。密码存 scrypt 哈希，不存明文。
    username 列存的是手机号（登录标识），列名沿用建表时的叫法，不为登录方式改表。
    """
    cursor = conn.cursor()
    cursor.execute(
        """CREATE TABLE IF NOT EXISTS portal_users (
            id INT NOT NULL AUTO_INCREMENT COMMENT '账号ID',
            username VARCHAR(64) NOT NULL COMMENT '登录标识，存手机号',
            display_name VARCHAR(64) NULL COMMENT '显示名，登录后页面右上角展示',
            password_hash VARCHAR(255) NOT NULL COMMENT 'scrypt 密码哈希',
            is_active TINYINT(1) NOT NULL DEFAULT 1 COMMENT '是否启用：1启用，0停用',
            remark VARCHAR(255) NULL COMMENT '备注，记单位或对接人',
            last_login_at DATETIME NULL COMMENT '最后登录时间',
            last_login_ip VARCHAR(64) NULL COMMENT '最后登录IP',
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
            updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
            PRIMARY KEY (id),
            UNIQUE KEY uq_portal_username (username)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='外部门户账号，仅用于/portal账号密码登录'"""
    )
    conn.commit()


def ensure_oa_suppliers_table(conn):
    """确保 OA 供应商快照表存在；只建表，数据由同步脚本从 OA 覆盖写入。"""
    cursor = conn.cursor()
    cursor.execute(
        """CREATE TABLE IF NOT EXISTS oa_suppliers (
            oa_supplier_id INT NOT NULL COMMENT 'OA供应商ID，对应oa_yixiuti.yh_supplier.id',
            supplier_name VARCHAR(255) NOT NULL COMMENT '供应商名称',
            is_special_invoice TINYINT(1) NOT NULL DEFAULT 0 COMMENT '可否开专票：1=可开，0=不可开。取自OA yh_supplier_detail 多条明细的MAX，为0时前端禁用专票价格输入',
            is_normal_invoice TINYINT(1) NOT NULL DEFAULT 0 COMMENT '可否开普票：1=可开，0=不可开。取自OA yh_supplier_detail 多条明细的MAX，为0时前端禁用普票价格输入',
            is_no_invoice TINYINT(1) NOT NULL DEFAULT 0 COMMENT '可否不开票：1=可以不开发票（此时无税点），0=必须开票。取自OA yh_supplier_detail 多条明细的MAX',
            special_tax_point VARCHAR(64) NULL COMMENT '专票税点，保留OA原值如13',
            normal_tax_point VARCHAR(64) NULL COMMENT '普票税点',
            no_tax_point VARCHAR(64) NULL COMMENT '不开票税点',
            PRIMARY KEY (oa_supplier_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='OA供应商与开票能力快照'"""
    )
    conn.commit()
