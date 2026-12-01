"""产品（SPU）CRUD 模块

负责配件库产品的增删改查、图片上传、重复标记管理、完成状态切换，
以及配件维护页（/goods）的 HTML 渲染入口。
"""
import json
import mimetypes
import uuid
from datetime import datetime
from typing import Dict, Optional, List

from fastapi import File, Form, HTTPException, Request, UploadFile
from qiniu import Auth, put_data
from fastapi.responses import HTMLResponse
from pydantic import BaseModel

from ..bootstrap import app, templates
from ..config import *
from ..model import *
from ..util import *
from ..audit import display_change_value, write_operation_log

@app.get("/goods", response_class=HTMLResponse)
async def index(request: Request):
    return templates.TemplateResponse(
        request=request,
        name="index.html",
        context={
            "field_labels": FIELD_LABELS
        }
    )


@app.get("/api/products")
def list_products(
    keyword: Optional[str] = None,
    category: Optional[str] = None,
    product_type: Optional[str] = None,
    classification_status: Optional[str] = None,
    completion_status: Optional[str] = None,
    feedback_status: Optional[str] = None,
    status: Optional[str] = None,
    source: Optional[str] = None,
    duplicates_only: bool = False,
    page: int = 1,
    page_size: int = 30,
):
    """获取产品列表（分页）"""
    logger.info(
        f"[查询] 产品列表 | page={page}, page_size={page_size}, keyword={keyword}, "
        f"category={category}, product_type={product_type}, classification_status={classification_status}, "
        f"completion_status={completion_status}, "
        f"feedback_status={feedback_status}, "
        f"status={status}, "
        f"duplicates_only={duplicates_only}"
    )
    conn = get_db()
    try:
        cursor = conn.cursor()
        ensure_duplicate_marks_table(conn)
        where = " WHERE 1=1"
        duplicate_group_join = ""
        params = []

        if keyword:
            # 按空格拆分多个关键词，每个关键词独立匹配型号/产品名称/品牌（OR 逻辑），满足任意一个即可返回
            terms = [t for t in keyword.split() if t]
            if terms:
                term_conditions = []
                for term in terms:
                    pattern = f"%{term}%"
                    term_conditions.append(
                        "(parts.model LIKE %s OR parts.product_name LIKE %s OR parts.product_brand LIKE %s)"
                    )
                    params.extend([pattern, pattern, pattern])
                where += " AND (" + " OR ".join(term_conditions) + ")"

        if duplicates_only:
            duplicate_group_join = (
                " INNER JOIN ("
                "SELECT model FROM parts"
                " WHERE COALESCE(TRIM(model), '') <> ''"
                " GROUP BY model HAVING COUNT(*) > 1"
                ") duplicate_group"
                " ON duplicate_group.model = parts.model"
            )
            where += (
                " AND COALESCE(TRIM(parts.model), '') <> ''"
            )

        if category:
            where += " AND parts.category = %s"
            params.append(category)

        # 来源筛选：商品库导入的商品统一用 EXT- 前缀的 sku_code 标记
        # 注意：LIKE 的 % 必须走参数绑定，直接写进 SQL 会被 pymysql 当作格式化占位符
        if source == "external":
            where += " AND parts.sku_code LIKE %s"
            params.append("EXT-%")

        if product_type:
            if product_type not in PRODUCT_TYPE_VALUES:
                raise HTTPException(status_code=400, detail="无效的三级产品分类")
            where += " AND parts.product_type = %s"
            params.append(product_type)
        # 「待重新分类」筛选已停用，保留代码备查
        # elif classification_status == "unclassified":
        #     placeholders = ", ".join(["%s"] * len(PRODUCT_TYPE_VALUES))
        #     where += f" AND (parts.product_type IS NULL OR TRIM(parts.product_type) = '' OR parts.product_type NOT IN ({placeholders}))"
        #     params.extend(PRODUCT_TYPE_VALUES)

        # 「未标记完成」筛选：只看还没点过「标记修改完成」的产品
        if completion_status == "incomplete":
            where += " AND COALESCE(parts.modification_completed, 0) = 0"

        if feedback_status:
            normalized_feedback_status = feedback_status.strip().lower()
            if normalized_feedback_status != "pending":
                raise HTTPException(status_code=400, detail="目前只支持查询待处理反馈")
            where += (
                " AND EXISTS (SELECT 1 FROM sales_product_feedback feedback"
                " WHERE feedback.parts_id=parts.id AND feedback.status='pending')"
            )

        # 上架状态：重复筛选不限制状态；goods 页面默认隐藏已下架产品
        # status=all 供关联产品弹窗使用，搜索范围是全库
        if not duplicates_only:
            if status == "delisted":
                where += " AND parts.status = 0"
            elif status != "all":
                where += " AND parts.status = 1"

        # 查总数
        count_sql = "SELECT COUNT(*) AS total FROM parts" + duplicate_group_join + where
        logger.debug(f"[SQL] {count_sql} | params={params}")
        cursor.execute(count_sql, params)
        total = cursor.fetchone()['total']

        # 查分页数据
        offset = (page - 1) * page_size
        # 反馈数、重复型号改成查完这一页再批量补，避免每行一次相关子查询
        sql = "SELECT parts.id, parts.sku_code, parts.product_name, parts.model, parts.product_brand, parts.category, parts.product_type, parts.update_time_2, " \
              "parts.status, parts.pricing_mode, parts.modification_completed, " \
              "CASE WHEN dpm.id IS NULL THEN 0 ELSE 1 END AS duplicate_marked " \
              "FROM parts" + duplicate_group_join + \
              " LEFT JOIN duplicate_product_marks dpm ON dpm.product_id = parts.id" + where
        order_sql = "parts.model, parts.id" if duplicates_only else "parts.id"
        data_params = params
        # 有搜索词时先精确命中型号，再前缀，最后模糊；重复型号筛选保持原排序
        if keyword and keyword.strip() and not duplicates_only:
            normalized_keyword = keyword.replace(" ", "").replace("　", "").lower()
            order_sql = (
                "CASE "
                "WHEN LOWER(REPLACE(REPLACE(parts.model,' ',''),'　','')) = %s THEN 0 "
                "WHEN LOWER(REPLACE(REPLACE(parts.model,' ',''),'　','')) LIKE %s THEN 1 "
                "ELSE 2 END, "
                "parts.id"
            )
            data_params = params + [normalized_keyword, normalized_keyword + "%"]
        sql += " ORDER BY " + order_sql + " LIMIT %s OFFSET %s"
        data_params = data_params + [page_size, offset]
        logger.debug(f"[SQL] {sql} | params={data_params}")
        cursor.execute(sql, data_params)
        items = cursor.fetchall()

        # 批量补两个派生字段：待处理反馈数、是否重复型号
        if items:
            ids = [item["id"] for item in items]
            id_marks = ", ".join(["%s"] * len(ids))
            cursor.execute(
                f"SELECT parts_id, COUNT(*) AS cnt FROM sales_product_feedback"
                f" WHERE status='pending' AND parts_id IN ({id_marks}) GROUP BY parts_id",
                ids,
            )
            feedback_counts = {row["parts_id"]: row["cnt"] for row in cursor.fetchall()}

            duplicate_models = set()
            if not duplicates_only:
                models = [item["model"] for item in items if item["model"] and str(item["model"]).strip()]
                if models:
                    model_marks = ", ".join(["%s"] * len(models))
                    cursor.execute(
                        f"SELECT model FROM parts WHERE model IN ({model_marks})"
                        f" GROUP BY model HAVING COUNT(*) > 1",
                        models,
                    )
                    duplicate_models = {row["model"] for row in cursor.fetchall()}

            for item in items:
                item["pending_feedback_count"] = feedback_counts.get(item["id"], 0)
                item["is_duplicate"] = 1 if (duplicates_only or item["model"] in duplicate_models) else 0

        cursor.execute("SELECT COUNT(*) AS total_all FROM parts")
        total_all = cursor.fetchone()['total_all']

        logger.info(f"[查询] 产品列表完成 | 返回 {len(items)} 条, 总计 {total} 条")
        return {"items": items, "total": total, "total_all": total_all, "page": page, "page_size": page_size}
    except Exception as e:
        logger.error(f"[查询] 产品列表失败 | error={e}")
        raise
    finally:
        conn.close()


@app.get("/api/products/{product_id}")
def get_product(product_id: int):
    """获取单个产品完整详情（产品数据 + 修改完成状态 + 操作人信息，单次查询）

    用同步 DB 的路由写成 def 而不是 async def，FastAPI 会丢到线程池执行，
    否则同步查询会阻塞事件循环，打开商品时的多个请求会排队。
    """
    logger.info(f"[查询] 产品详情 | product_id={product_id}")
    conn = get_db()
    try:
        cursor = conn.cursor()
        sql = """SELECT p.*
            FROM parts p
            WHERE p.id = %s"""
        cursor.execute(sql, (product_id,))
        row = cursor.fetchone()
        if not row:
            logger.warning(f"[查询] 产品不存在 | product_id={product_id}")
            raise HTTPException(status_code=404, detail="产品不存在")
        # 性质不再展示，详情里直接剔除，不返回给前端
        row.pop("nature", None)
        logger.info(f"[查询] 产品详情完成 | product_id={product_id}, name={row.get('product_name', 'N/A')}")
        return row
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"[查询] 产品详情失败 | product_id={product_id}, error={e}")
        raise
    finally:
        conn.close()


@app.post("/api/products/{product_id}/complete-modification")
async def complete_product_modification(product_id: int):
    """切换当前产品本轮修改是否完成。"""
    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute(
            "SELECT id, product_name, model FROM parts WHERE id=%s FOR UPDATE",
            (product_id,),
        )
        product = cursor.fetchone()
        if not product:
            raise HTTPException(status_code=404, detail="产品不存在")
        cursor.execute("SELECT modification_completed FROM parts WHERE id=%s", (product_id,))
        current = cursor.fetchone()
        if not current:
            raise HTTPException(status_code=404, detail="产品不存在")
        if current["modification_completed"]:
            cursor.execute("UPDATE parts SET modification_completed=0 WHERE id=%s", (product_id,))
            cursor.execute(
                "DELETE FROM employee_operation_logs WHERE part_id=%s AND operation_type='COMPLETE'",
                (product_id,),
            )
            conn.commit()
            logger.info("[撤销修改完成] product_id=%s", product_id)
            return {"message": "已撤销修改完成标记", "completed": False}
        cursor.execute("UPDATE parts SET modification_completed=1 WHERE id=%s", (product_id,))
        write_operation_log(
            cursor,
            part_id=product_id,
            operation_type="COMPLETE",
            module_code="WORKFLOW",
            detail="标记产品修改完成",
            product_name=product.get("product_name"),
            model=product.get("model"),
        )
        conn.commit()
        logger.info("[修改完成] product_id=%s", product_id)
        return {"message": "已标记修改完成", "completed": True}
    except HTTPException:
        conn.rollback()
        raise
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@app.post("/api/products/{product_id}/toggle-status")
async def toggle_product_status(product_id: int):
    """切换产品上架/下架状态。"""
    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute("SELECT id, status, product_name, model FROM parts WHERE id=%s FOR UPDATE", (product_id,))
        product = cursor.fetchone()
        if not product:
            raise HTTPException(status_code=404, detail="产品不存在")
        new_status = 0 if product["status"] else 1
        cursor.execute("UPDATE parts SET status=%s WHERE id=%s", (new_status, product_id))
        write_operation_log(
            cursor,
            part_id=product_id,
            operation_type="UPDATE",
            module_code="PRODUCT",
            detail="上架" if new_status == 1 else "下架",
            product_name=product.get("product_name"),
            model=product.get("model"),
        )
        conn.commit()
        logger.info("[上下架] product_id=%s → status=%s", product_id, new_status)
        return {
            "status": new_status,
            "message": "已上架" if new_status == 1 else "已下架",
        }
    except HTTPException:
        conn.rollback()
        raise
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


class DuplicateMarkRequest(BaseModel):
    marked_by: Optional[str] = "当前员工"


@app.post("/api/products/{product_id}/duplicate-mark")
async def mark_duplicate_product(product_id: int, req: DuplicateMarkRequest):
    """记录员工确认的重复产品，幂等写入，不提供删除动作。"""
    conn = get_db()
    try:
        ensure_duplicate_marks_table(conn)
        ensure_employee_operation_logs_table(conn)
        cursor = conn.cursor()
        cursor.execute("SELECT product_name, model FROM parts WHERE id = %s", (product_id,))
        product = cursor.fetchone()
        if not product:
            raise HTTPException(status_code=404, detail="产品不存在")
        marker = (req.marked_by or "当前员工").strip()[:100] or "当前员工"
        cursor.execute(
            """INSERT INTO duplicate_product_marks (product_id, product_name, model, marked_by)
               VALUES (%s, %s, %s, %s)
               ON DUPLICATE KEY UPDATE product_name = VALUES(product_name), model = VALUES(model)""",
            (product_id, product['product_name'], product['model'], marker),
        )
        write_operation_log(
            cursor,
            part_id=product_id,
            operation_type="UPDATE",
            module_code="PRODUCT",
            detail="标记为重复产品，等待后续统一处理",
        )
        conn.commit()
        cursor.execute("SELECT id, marked_by, marked_at FROM duplicate_product_marks WHERE product_id = %s", (product_id,))
        mark = cursor.fetchone()
        return {"message": "已标记为待删除", "marked": True, "mark": mark}
    except HTTPException:
        conn.rollback()
        raise
    except Exception as e:
        conn.rollback()
        logger.error(f"[重复标记] 保存失败 | product_id={product_id}, error={e}")
        raise
    finally:
        conn.close()


@app.delete("/api/products/{product_id}/duplicate-mark")
async def unmark_duplicate_product(product_id: int):
    """取消员工标记的重复产品"""
    conn = get_db()
    try:
        ensure_duplicate_marks_table(conn)
        ensure_employee_operation_logs_table(conn)
        cursor = conn.cursor()
        cursor.execute("DELETE FROM duplicate_product_marks WHERE product_id = %s", (product_id,))
        if cursor.rowcount:
            write_operation_log(
                cursor,
                part_id=product_id,
                operation_type="UPDATE",
                module_code="PRODUCT",
                detail="取消重复产品标记",
            )
        conn.commit()
        logger.info(f"[重复标记] 取消标记 | product_id={product_id}")
        return {"message": "已取消标记", "marked": False}
    except Exception as e:
        conn.rollback()
        logger.error(f"[重复标记] 取消失败 | product_id={product_id}, error={e}")
        raise
    finally:
        conn.close()


class UpdateFieldRequest(BaseModel):
    field: str
    value: Optional[str] = None


class ProductCreateRequest(BaseModel):
    fields: Dict[str, Optional[str]]
    # 型号已存在时前端二次确认后带 force=true 重发
    force: bool = False


class UpdateImagesRequest(BaseModel):
    """一次移动图片时同时更新来源和目标图片字段。"""
    fields: Dict[str, Optional[str]]


@app.post("/api/products")
async def create_product(req: ProductCreateRequest):
    """只新增 parts 主表数据，不创建规格、规格组合或供应商价格记录。"""
    invalid_fields = [field for field in req.fields if field not in CREATE_PRODUCT_FIELDS]
    if invalid_fields:
        raise HTTPException(status_code=400, detail=f"不支持新增字段：{', '.join(invalid_fields)}")

    values = {
        field: (str(value).strip() if value is not None else None)
        for field, value in req.fields.items()
        if field in CREATE_PRODUCT_FIELDS
    }
    # 定价模式由后台运维直接入库，新增时不接受前端传值
    values.pop('pricing_mode', None)
    values = {field: (value if value else None) for field, value in values.items()}
    for image_field in IMAGE_FIELDS:
        if values.get(image_field):
            values[image_field] = clean_image_urls(values[image_field])
    if values.get('product_type') and values['product_type'] not in PRODUCT_TYPE_VALUES:
        raise HTTPException(status_code=400, detail="产品分类必须选择分类树中的三级分类")

    conn = get_db()
    try:
        ensure_employee_operation_logs_table(conn)
        cursor = conn.cursor()
        # 型号查重：同型号在库里可能本来就有多条（有专门的重复标记流程），
        # 所以只拦首次提交，前端确认后带 force=true 放行。
        model = values.get("model")
        if model and not req.force:
            cursor.execute(
                "SELECT 1 FROM parts WHERE TRIM(model) = %s AND TRIM(model) <> '' LIMIT 1",
                (model,),
            )
            if cursor.fetchone():
                raise HTTPException(
                    status_code=409,
                    detail=f"型号「{model}」已有产品",
                )
        fields = list(values.keys())
        if fields:
            placeholders = ', '.join(['%s'] * len(fields))
            field_sql = ', '.join(f"`{field}`" for field in fields)
            cursor.execute(
                f"INSERT INTO parts ({field_sql}, update_time_2) VALUES ({placeholders}, CURRENT_TIMESTAMP)",
                [values[field] for field in fields],
            )
        else:
            cursor.execute(
                "INSERT INTO parts (update_time_2) VALUES (CURRENT_TIMESTAMP)"
            )
        product_id = cursor.lastrowid
        write_operation_log(
            cursor,
            part_id=product_id,
            operation_type="CREATE",
            module_code="PRODUCT",
            detail=(
                f"新增产品；产品名称：{display_change_value(values.get('product_name'))}；"
                f"型号：{display_change_value(values.get('model'))}"
            ),
        )
        conn.commit()
        cursor.execute("SELECT * FROM parts WHERE id = %s", (product_id,))
        product = cursor.fetchone()
        logger.info(f"[新增产品] 完成 | product_id={product_id}, name={values.get('product_name')}")
        return {"message": "产品新增成功", "product": product}
    except Exception as e:
        conn.rollback()
        logger.error(f"[新增产品] 失败 | error={e}")
        raise
    finally:
        conn.close()


class ClassificationCreateRequest(BaseModel):
    level: str
    first_level: str
    second_level: Optional[str] = None
    name: str


class ClassificationEditRequest(BaseModel):
    level: str
    first_level: str
    second_level: Optional[str] = None
    name: str
    new_name: str


class ClassificationDeleteRequest(BaseModel):
    level: str
    first_level: str
    second_level: Optional[str] = None
    name: str


@app.put("/api/products/{product_id}")
async def update_product(product_id: int, req: UpdateFieldRequest):
    """更新产品的某个字段"""
    field_label = FIELD_LABELS.get(req.field, req.field)
    logger.info(f"[修改] 开始 | product_id={product_id}, field={req.field}({field_label}), value={req.value}")

    if req.field not in FIELD_LABELS or req.field == 'id':
        logger.warning(f"[修改] 拒绝非法字段 | field={req.field}")
        raise HTTPException(status_code=400, detail=f"不支持修改字段: {req.field}")

    if req.field == 'update_time_2':
        raise HTTPException(status_code=400, detail="更新时间由系统自动维护")

    # 定价模式只允许后台运维直接改库，前端不提供入口，接口也不放行
    if req.field == 'pricing_mode':
        raise HTTPException(status_code=400, detail="定价模式不支持前端修改")

    if req.field == 'product_type' and req.value and req.value not in PRODUCT_TYPE_VALUES:
        raise HTTPException(status_code=400, detail="产品分类必须选择 Excel 方案中的三级分类")

    # 图片字段自动清洗 URL
    value_to_save = req.value
    if req.field in IMAGE_FIELDS and req.value:
        value_to_save = clean_image_urls(req.value)
        if value_to_save != req.value:
            logger.info(f"[清洗] 图片URL已自动修复 | field={req.field}")

    conn = get_db()
    try:
        ensure_employee_operation_logs_table(conn)
        cursor = conn.cursor()
        # 先查旧值
        cursor.execute("SELECT `%s` FROM parts WHERE id = %%s" % req.field, (product_id,))
        old_row = cursor.fetchone()
        if not old_row:
            logger.warning(f"[修改] 产品不存在 | product_id={product_id}")
            raise HTTPException(status_code=404, detail="产品不存在")
        old_value = old_row.get(req.field, None)

        sql = f"UPDATE parts SET `{req.field}` = %s, update_time_2 = CURRENT_TIMESTAMP WHERE id = %s"
        logger.debug(f"[SQL] {sql} | params=({value_to_save}, {product_id})")
        cursor.execute(sql, (value_to_save, product_id))
        if old_value != value_to_save:
            module_code = (
                "IMAGE"
                if req.field in IMAGE_FIELDS
                else "CLASSIFICATION"
                if req.field == "product_type"
                else "PRODUCT"
            )
            write_operation_log(
                cursor,
                part_id=product_id,
                operation_type="UPDATE",
                module_code=module_code,
                detail=(
                    f"修改{field_label}："
                    f"{display_change_value(old_value)} → {display_change_value(value_to_save)}"
                ),
            )
        # 切换定价模式后展示价来源变了，必须重算区间，否则列表页价格和排序会对不上
        if req.field == "pricing_mode" and str(value_to_save) in ("1", "2"):
            from .variants import _recalculate_part_display_price
            _recalculate_part_display_price(product_id, cursor)
        conn.commit()

        logger.info(f"[修改] 完成 | product_id={product_id}, field={field_label}, "
                     f"old_value={old_value}, new_value={value_to_save}")
        cursor.execute("SELECT update_time_2 FROM parts WHERE id = %s", (product_id,))
        updated_at = cursor.fetchone()['update_time_2']
        return {"message": "更新成功", "field": req.field, "value": value_to_save, "update_time_2": updated_at}
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"[修改] 失败 | product_id={product_id}, field={req.field}, error={e}")
        raise
    finally:
        conn.close()


@app.put("/api/products/{product_id}/images")
async def update_product_images(product_id: int, req: UpdateImagesRequest):
    """原子更新多个图片字段，用于图片类型之间的拖放移动。"""
    invalid_fields = [field for field in req.fields if field not in IMAGE_FIELDS]
    if not req.fields or invalid_fields:
        raise HTTPException(status_code=400, detail="只支持更新产品图片字段")

    conn = get_db()
    try:
        ensure_employee_operation_logs_table(conn)
        cursor = conn.cursor()
        cursor.execute("SELECT id FROM parts WHERE id = %s", (product_id,))
        if not cursor.fetchone():
            raise HTTPException(status_code=404, detail="产品不存在")
        for field, value in req.fields.items():
            value_to_save = clean_image_urls(value) if value else value
            cursor.execute(f"UPDATE parts SET `{field}` = %s WHERE id = %s", (value_to_save, product_id))
        write_operation_log(
            cursor,
            part_id=product_id,
            operation_type="UPDATE",
            module_code="IMAGE",
            detail=(
                "调整图片资料；图片类型："
                + "、".join(FIELD_LABELS.get(field, field) for field in req.fields)
            ),
        )
        cursor.execute("UPDATE parts SET update_time_2 = CURRENT_TIMESTAMP WHERE id = %s", (product_id,))
        conn.commit()
        cursor.execute("SELECT update_time_2 FROM parts WHERE id = %s", (product_id,))
        updated_at = cursor.fetchone()['update_time_2']
        return {"message": "图片分类已更新", "fields": req.fields, "update_time_2": updated_at}
    except HTTPException:
        conn.rollback()
        raise
    except Exception as e:
        conn.rollback()
        logger.error(f"[图片拖放] 更新失败 | product_id={product_id}, error={e}")
        raise
    finally:
        conn.close()


@app.get("/api/image-upload/config")
async def image_upload_config():
    """供页面判断七牛云是否可用，不返回任何密钥。"""
    return {
        "configured": all(QINIU_CONFIG.values()),
        "domain": QINIU_CONFIG['domain'] or None,
        "max_file_size_mb": MAX_UPLOAD_IMAGE_SIZE // 1024 // 1024,
        "max_file_count": MAX_UPLOAD_IMAGE_COUNT,
    }


@app.post("/api/products/{product_id}/images/upload")
async def upload_product_images(
    product_id: int,
    image_field: str = Form(...),
    files: List[UploadFile] = File(...),
):
    """上传本地图片到七牛云，并将云端 URL 追加写入 parts 对应图片字段。"""
    if image_field not in IMAGE_FIELDS:
        raise HTTPException(status_code=400, detail="无效的图片类型")
    if not files:
        raise HTTPException(status_code=400, detail="请选择要上传的图片")
    if len(files) > MAX_UPLOAD_IMAGE_COUNT:
        raise HTTPException(status_code=400, detail=f"一次最多上传 {MAX_UPLOAD_IMAGE_COUNT} 张图片")
    validate_qiniu_config()

    conn = get_db()
    uploaded_urls = []
    try:
        ensure_employee_operation_logs_table(conn)
        cursor = conn.cursor()
        cursor.execute(f"SELECT `{image_field}` FROM parts WHERE id = %s", (product_id,))
        row = cursor.fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="产品不存在")

        auth = Auth(QINIU_CONFIG['access_key'], QINIU_CONFIG['secret_key'])
        for upload in files:
            content_type = (upload.content_type or '').lower()
            if content_type not in ALLOWED_IMAGE_MIME_TYPES:
                raise HTTPException(
                    status_code=400,
                    detail=f"{upload.filename or '文件'} 格式不支持，仅支持 JPG、PNG、GIF、WebP、BMP",
                )
            content = await upload.read(MAX_UPLOAD_IMAGE_SIZE + 1)
            if len(content) > MAX_UPLOAD_IMAGE_SIZE:
                raise HTTPException(status_code=400, detail=f"{upload.filename or '图片'} 超过 10MB")
            if not content:
                raise HTTPException(status_code=400, detail=f"{upload.filename or '图片'} 内容为空")

            extension = ALLOWED_IMAGE_MIME_TYPES.get(content_type) or mimetypes.guess_extension(content_type) or '.jpg'
            key = f"{datetime.now():%Y%m%d}/{uuid.uuid4().hex}{extension}"
            token = auth.upload_token(QINIU_CONFIG['bucket'], key, 3600)
            result, info = put_data(
                token,
                key,
                content,
                mime_type=content_type,
                check_crc=True,
            )
            if not result or result.get('key') != key:
                qiniu_error = getattr(info, 'text_body', None) or getattr(info, 'error', None) or '未知错误'
                raise HTTPException(status_code=502, detail=f"七牛云上传失败：{qiniu_error}")
            uploaded_urls.append(qiniu_public_url(key))

        urls = parse_image_urls(row.get(image_field))
        for url in uploaded_urls:
            if url not in urls:
                urls.append(url)
        value = json.dumps(urls, ensure_ascii=False)
        cursor.execute(
            f"UPDATE parts SET `{image_field}` = %s, update_time_2 = CURRENT_TIMESTAMP WHERE id = %s",
            (value, product_id),
        )
        write_operation_log(
            cursor,
            part_id=product_id,
            operation_type="UPDATE",
            module_code="IMAGE",
            detail=(
                f"上传图片；图片类型：{FIELD_LABELS.get(image_field, image_field)}；"
                f"新增数量：{len(uploaded_urls)}"
            ),
        )
        conn.commit()
        cursor.execute("SELECT update_time_2 FROM parts WHERE id = %s", (product_id,))
        updated_at = cursor.fetchone()['update_time_2']
        logger.info(
            f"[七牛上传] 完成 | product_id={product_id}, field={image_field}, count={len(uploaded_urls)}"
        )
        return {
            "message": f"已上传 {len(uploaded_urls)} 张图片",
            "field": image_field,
            "urls": uploaded_urls,
            "value": value,
            "update_time_2": updated_at,
        }
    except HTTPException:
        conn.rollback()
        raise
    except Exception as e:
        conn.rollback()
        logger.error(f"[七牛上传] 失败 | product_id={product_id}, field={image_field}, error={e}")
        raise HTTPException(status_code=502, detail=f"图片上传失败：{e}")
    finally:
        for upload in files:
            await upload.close()
        conn.close()
