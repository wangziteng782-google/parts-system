"""HTML 页面入口模块

负责所有前端页面的路由入口（首页、销售页、favicon 等），
不处理数据逻辑，只渲染 templates 目录下的模板。
"""
import os

from fastapi import Request
from fastapi.responses import FileResponse, HTMLResponse, RedirectResponse

from ..bootstrap import app, templates
from ..config import PROJECT_ROOT


@app.get("/", include_in_schema=False)
async def root_page():
    """兼容旧根路径，统一跳转到配件维护页。"""
    return RedirectResponse(url="/goods", status_code=302)


@app.get("/goods-sku", response_class=HTMLResponse)
async def goods_sku_page(request: Request):
    """兼容旧路径，重定向到 /goods。"""
    return RedirectResponse(url="/goods", status_code=302)


@app.get("/goods.html", response_class=HTMLResponse, include_in_schema=False)
async def goods_html_page(request: Request):
    """兼容 OA 系统写死的 /goods.html 路径。"""
    return templates.TemplateResponse(request=request, name="goods.html", context={})


@app.get("/sales-multipliers", response_class=HTMLResponse)
async def sales_multipliers_page(request: Request):
    """销售价系数配置页，给主管维护分类/产品名/单品系数。"""
    return templates.TemplateResponse(request=request, name="sales-multipliers.html", context={})


@app.get("/favicon.ico", include_in_schema=False)
async def favicon():
    return FileResponse(
        f"{PROJECT_ROOT}/static/img/favicon.ico",
        media_type="image/x-icon",
    )


@app.get("/sales", response_class=HTMLResponse)
async def sales_page(request: Request):
    """销售只读商品与价格查询页面。"""
    user = getattr(request.state, "current_user", None) or {}
    return templates.TemplateResponse(
        request=request,
        name="sales.html",
        context={
            "sales_user_name": user.get("nickname") or user.get("username") or "内部同事",
            # 仅测试环境用：没有从 OA 跳转进来时，用它顶着 OA 接口的 Admin-Token
            "oa_test_token": (os.getenv("OA_TEST_TOKEN") or "").strip(),
        },
    )


@app.get("/purchase-payment", response_class=HTMLResponse)
async def purchase_payment_page(request: Request):
    """采购付款页面。"""
    return templates.TemplateResponse(
        request=request,
        name="purchase-payment.html",
        context={
            # 仅测试环境用：没有从 OA 跳转进来时，用它顶着 OA 接口的 Admin-Token
            "oa_test_token": (os.getenv("OA_TEST_TOKEN") or "").strip(),
        },
    )


@app.get("/bulk", response_class=HTMLResponse)
async def bulk_page(request: Request):
    """批量询价页面。"""
    user = getattr(request.state, "current_user", None) or {}
    return templates.TemplateResponse(
        request=request,
        name="bulk.html",
        context={
            "sales_user_name": user.get("nickname") or user.get("username") or "内部同事",
        },
    )
