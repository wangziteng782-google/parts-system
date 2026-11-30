"""门户（特殊用户）账号密码哈希。

用标准库 hashlib.scrypt，不引入 bcrypt/passlib 依赖。
存储格式：scrypt$<n>$<r>$<p>$<salt_b64>$<hash_b64>
"""

import base64
import hashlib
import hmac
import os

_SCRYPT_N = 2 ** 14
_SCRYPT_R = 8
_SCRYPT_P = 1
_DK_LEN = 32


def _b64(raw: bytes) -> str:
    return base64.b64encode(raw).decode("ascii")


def _unb64(text: str) -> bytes:
    return base64.b64decode(text.encode("ascii"))


def hash_password(password: str) -> str:
    if not password:
        raise ValueError("密码不能为空")
    salt = os.urandom(16)
    digest = hashlib.scrypt(
        password.encode("utf-8"),
        salt=salt,
        n=_SCRYPT_N,
        r=_SCRYPT_R,
        p=_SCRYPT_P,
        dklen=_DK_LEN,
    )
    return "scrypt$%d$%d$%d$%s$%s" % (
        _SCRYPT_N, _SCRYPT_R, _SCRYPT_P, _b64(salt), _b64(digest),
    )


def verify_password(password: str, stored: str) -> bool:
    """恒定时间校验；格式不认识就一律失败，不抛异常。"""
    try:
        scheme, n, r, p, salt_b64, hash_b64 = str(stored or "").split("$")
        if scheme != "scrypt":
            return False
        digest = hashlib.scrypt(
            str(password or "").encode("utf-8"),
            salt=_unb64(salt_b64),
            n=int(n),
            r=int(r),
            p=int(p),
            dklen=len(_unb64(hash_b64)),
        )
        return hmac.compare_digest(digest, _unb64(hash_b64))
    except (ValueError, TypeError):
        return False


if __name__ == "__main__":
    # 快速自测：python -m parts_system.util.portal_password
    h = hash_password("test123")
    assert verify_password("test123", h)
    assert not verify_password("test124", h)
    print("ok:", h[:24] + "...")
