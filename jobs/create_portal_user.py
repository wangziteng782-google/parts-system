"""门户（特殊用户）账号管理：建号、改密、停用、启用、列表。

用法：
    python jobs/create_portal_user.py add  <手机号> [--name 显示名] [--remark 备注]
    python jobs/create_portal_user.py passwd <手机号>
    python jobs/create_portal_user.py disable <手机号>
    python jobs/create_portal_user.py enable  <手机号>
    python jobs/create_portal_user.py list

登录标识是手机号，存在 portal_users.username 列里（列名沿用建表时叫法，不为登录方式改表）。
密码不通过命令行参数传（会留在 shell 历史里），统一交互输入。
连的库由 PARTS_DB_* 环境变量决定；不设就用本地测试库（config 默认值）。
"""

import argparse
import getpass
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import pymysql

from parts_system.config import DB_CONFIG
from parts_system.model.migration import ensure_portal_users_table
from parts_system.portal_policy import is_valid_mobile, normalize_mobile
from parts_system.util.portal_password import hash_password


def connect():
    config = dict(DB_CONFIG)
    config.pop("cursorclass", None)
    config["cursorclass"] = pymysql.cursors.DictCursor
    return pymysql.connect(**config)


def describe_target():
    return f"{DB_CONFIG['host']}:{DB_CONFIG['port']}/{DB_CONFIG['database']}"


def mobile_arg(raw):
    """命令行传进来的手机号：规范化并校验，不合格直接退出。"""
    mobile = normalize_mobile(raw)
    if not is_valid_mobile(mobile):
        print(f"手机号格式不对：{raw}（需要 11 位，1 开头）", file=sys.stderr)
        sys.exit(2)
    return mobile


def read_password(confirm=True):
    first = getpass.getpass("密码: ")
    if len(first) < 8:
        print("密码至少 8 位", file=sys.stderr)
        return None
    if confirm:
        again = getpass.getpass("再输一次: ")
        if first != again:
            print("两次输入不一致", file=sys.stderr)
            return None
    return first


def cmd_add(args):
    mobile = mobile_arg(args.mobile)
    password = read_password()
    if not password:
        return 1
    conn = connect()
    try:
        ensure_portal_users_table(conn)
        cursor = conn.cursor()
        cursor.execute(
            "SELECT id FROM portal_users WHERE username=%s",
            (mobile,),
        )
        if cursor.fetchone():
            print(f"手机号 {mobile} 已存在，改用 passwd 改密码", file=sys.stderr)
            return 1
        cursor.execute(
            """INSERT INTO portal_users
                   (username, display_name, password_hash, is_active, remark)
               VALUES (%s,%s,%s,1,%s)""",
            (
                mobile,
                args.name or mobile,
                hash_password(password),
                args.remark or None,
            ),
        )
        conn.commit()
        print(f"已创建 {mobile}（ID={cursor.lastrowid}）于 {describe_target()}")
        return 0
    finally:
        conn.close()


def cmd_passwd(args):
    mobile = mobile_arg(args.mobile)
    password = read_password()
    if not password:
        return 1
    conn = connect()
    try:
        ensure_portal_users_table(conn)
        cursor = conn.cursor()
        cursor.execute(
            "UPDATE portal_users SET password_hash=%s WHERE username=%s",
            (hash_password(password), mobile),
        )
        if cursor.rowcount == 0:
            print(f"手机号 {mobile} 不存在", file=sys.stderr)
            return 1
        conn.commit()
        print(f"{mobile} 密码已更新")
        return 0
    finally:
        conn.close()


def _set_active(mobile, active):
    conn = connect()
    try:
        ensure_portal_users_table(conn)
        cursor = conn.cursor()
        cursor.execute(
            "UPDATE portal_users SET is_active=%s WHERE username=%s",
            (1 if active else 0, mobile),
        )
        if cursor.rowcount == 0:
            print(f"手机号 {mobile} 不存在", file=sys.stderr)
            return 1
        conn.commit()
        print(f"{mobile} 已{'启用' if active else '停用'}")
        return 0
    finally:
        conn.close()


def cmd_disable(args):
    return _set_active(mobile_arg(args.mobile), False)


def cmd_enable(args):
    return _set_active(mobile_arg(args.mobile), True)


def cmd_list(args):
    conn = connect()
    try:
        ensure_portal_users_table(conn)
        cursor = conn.cursor()
        cursor.execute(
            """SELECT id, username, display_name, is_active, remark,
                      last_login_at, last_login_ip
               FROM portal_users ORDER BY id"""
        )
        rows = cursor.fetchall()
    finally:
        conn.close()
    print(f"库: {describe_target()}")
    if not rows:
        print("(暂无门户账号)")
        return 0
    print(f"{'ID':<5}{'手机号':<16}{'显示名':<14}{'状态':<6}{'最后登录':<21}{'备注'}")
    for row in rows:
        state = "启用" if int(row["is_active"]) else "停用"
        last = str(row.get("last_login_at") or "-")
        print(
            f"{row['id']:<5}{(row['username'] or ''):<16}"
            f"{(row['display_name'] or ''):<14}{state:<6}{last:<21}"
            f"{row.get('remark') or ''}"
        )
    return 0


def main():
    parser = argparse.ArgumentParser(description="门户账号管理")
    sub = parser.add_subparsers(dest="command", required=True)

    p_add = sub.add_parser("add", help="新建账号")
    p_add.add_argument("mobile", help="手机号，11 位")
    p_add.add_argument("--name", help="显示名，默认同手机号")
    p_add.add_argument("--remark", help="备注，如单位/对接人")
    p_add.set_defaults(func=cmd_add)

    p_passwd = sub.add_parser("passwd", help="修改密码")
    p_passwd.add_argument("mobile")
    p_passwd.set_defaults(func=cmd_passwd)

    p_disable = sub.add_parser("disable", help="停用账号")
    p_disable.add_argument("mobile")
    p_disable.set_defaults(func=cmd_disable)

    p_enable = sub.add_parser("enable", help="启用账号")
    p_enable.add_argument("mobile")
    p_enable.set_defaults(func=cmd_enable)

    p_list = sub.add_parser("list", help="列出全部账号")
    p_list.set_defaults(func=cmd_list)

    args = parser.parse_args()
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
