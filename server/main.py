#!/usr/bin/env python3
"""豆包多开管理器激活服务（独立部署，不依赖 ref_project）。

单设备授权：
- 管理员用 CLI 生成激活码；客户端首次激活时绑定设备指纹并签发 Ed25519 凭证；
- 客户端内置公钥离线验签，本地凭证 + 设备指纹一致才放行；
- 换机：绑定设备本人可解绑（/api/unbind），管理员可强制解绑。

CLI（与服务共存，无参数时启动 HTTP 服务）：
    python3 main.py gen [N]      # 生成 N 个激活码并打印
    python3 main.py list         # 激活码与绑定状态
    python3 main.py unbind CODE  # 强制解绑
    python3 main.py passwd USER PWD  # 设置/重置管理后台账号密码
    python3 main.py pubkey       # 打印验签公钥（base64，嵌入客户端）

环境变量：
    ACT_DATA_DIR   数据目录（默认 /opt/activation-server/data）
    ACT_PORT       监听端口（默认 14150）
"""
import base64
import json
import os
import secrets
import sys
import time
from pathlib import Path
from typing import Optional

DATA_DIR = Path(os.environ.get("ACT_DATA_DIR", "/opt/activation-server/data"))
PORT = int(os.environ.get("ACT_PORT", "14150"))
TOKEN_DAYS = 3650               # 凭证有效期 10 年，换机走解绑

_cache_key = None


class ActivationError(Exception):
    """激活相关错误，消息可直接展示给用户。"""


# ---------- 存储 ----------

def codes_file() -> Path:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    try:
        DATA_DIR.chmod(0o700)
    except OSError:
        pass
    return DATA_DIR / "activations.json"


def _load() -> dict:
    p = codes_file()
    if not p.is_file():
        return {}
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    codes = data.get("codes")
    return codes if isinstance(codes, dict) else {}


def _save(codes: dict) -> None:
    p = codes_file()
    p.write_text(json.dumps({"codes": codes}, ensure_ascii=False, indent=2),
                 encoding="utf-8")
    try:
        p.chmod(0o600)
    except OSError:
        pass


def admin_file() -> Path:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    return DATA_DIR / "admin.json"


def set_admin(username: str, password: str) -> None:
    """设置/重置管理员账号密码（PBKDF2-HMAC-SHA256 加盐哈希落盘）。"""
    import hashlib

    salt = secrets.token_hex(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode(), salt.encode(), 200_000)
    admin_file().write_text(json.dumps(
        {"username": username, "salt": salt, "hash": digest.hex()}), encoding="utf-8")
    try:
        admin_file().chmod(0o600)
    except OSError:
        pass


def get_admin_username() -> Optional[str]:
    try:
        return json.loads(admin_file().read_text(encoding="utf-8")).get("username")
    except (OSError, ValueError):
        return None


def verify_admin(username: str, password: str) -> bool:
    try:
        data = json.loads(admin_file().read_text(encoding="utf-8"))
        import hashlib

        digest = hashlib.pbkdf2_hmac("sha256", password.encode(),
                                     data["salt"].encode(), 200_000)
        return (secrets.compare_digest(username, data["username"])
                and secrets.compare_digest(digest.hex(), data["hash"]))
    except (OSError, ValueError, KeyError):
        return False


# 登录会话（内存态，服务重启后需重新登录）
_sessions: dict = {}
SESSION_TTL = 7 * 86400


def create_session() -> str:
    tok = secrets.token_hex(24)
    _sessions[tok] = time.time() + SESSION_TTL
    # 顺手清理过期会话
    for k, exp in list(_sessions.items()):
        if exp < time.time():
            _sessions.pop(k, None)
    return tok


def check_session(token: str) -> bool:
    exp = _sessions.get(token)
    return bool(exp and exp > time.time())


def admin_token() -> str:
    """兼容旧 CLI 的 token 命令：提示当前管理员账号。"""
    return get_admin_username() or "admin（尚未初始化，用 passwd 命令设置）"


# ---------- 签名密钥（Ed25519） ----------

def _load_sign_key():
    global _cache_key
    if _cache_key is not None:
        return _cache_key
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    p = codes_file().parent / "activation_sign_key.pem"
    if p.is_file():
        _cache_key = serialization.load_pem_private_key(p.read_bytes(), password=None)
    else:
        _cache_key = Ed25519PrivateKey.generate()
        pem = _cache_key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
        p.write_bytes(pem)
        try:
            p.chmod(0o600)
        except OSError:
            pass
        pub = _cache_key.public_key().public_bytes(
            serialization.Encoding.PEM,
            serialization.PublicFormat.SubjectPublicKeyInfo,
        )
        (p.parent / "activation_sign_key.pub").write_bytes(pub)
    return _cache_key


def public_key_b64() -> str:
    from cryptography.hazmat.primitives import serialization

    der = _load_sign_key().public_key().public_bytes(
        serialization.Encoding.DER,
        serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    return base64.b64encode(der).decode()


def _sign(payload: bytes) -> str:
    return base64.urlsafe_b64encode(_load_sign_key().sign(payload)).decode().rstrip("=")


def issue_token(code: str, device_id: str) -> str:
    payload = json.dumps(
        {"code": code, "device_id": device_id,
         "iat": int(time.time()), "exp": int(time.time()) + TOKEN_DAYS * 86400},
        sort_keys=True, separators=(",", ":"),
    ).encode()
    return base64.urlsafe_b64encode(payload).decode().rstrip("=") + "." + _sign(payload)


# ---------- 激活码 ----------

def generate_codes(n: int = 1) -> list:
    codes = _load()
    made = []
    while len(made) < n:
        raw = secrets.token_hex(8).upper()
        code = "-".join(raw[i:i + 4] for i in range(0, 16, 4))
        if code in codes:
            continue
        codes[code] = {"created": int(time.time()), "device_id": None,
                       "device_name": None, "activated_at": None}
        made.append(code)
    _save(codes)
    return made


def activate(code: str, device_id: str, device_name: str = "") -> str:
    code = (code or "").strip().upper()
    codes = _load()
    rec = codes.get(code)
    if not rec:
        raise ActivationError("激活码无效")
    if rec.get("device_id") and rec["device_id"] != device_id:
        raise ActivationError("该激活码已绑定其他设备")
    rec["device_id"] = device_id
    rec["device_name"] = (device_name or "").strip()[:64] or None
    rec["activated_at"] = int(time.time())
    _save(codes)
    return issue_token(code, device_id)


def unbind(code: str, device_id: Optional[str] = None) -> None:
    code = (code or "").strip().upper()
    codes = _load()
    rec = codes.get(code)
    if not rec:
        raise ActivationError("激活码无效")
    if not rec.get("device_id"):
        return                      # 未绑定，幂等成功
    if device_id is not None and rec["device_id"] != device_id:
        raise ActivationError("仅已绑定的设备可以解绑")
    rec["device_id"] = None
    rec["device_name"] = None
    rec["activated_at"] = None
    _save(codes)


# ---------- HTTP 服务 ----------

def build_app():
    from fastapi import Body, Depends, FastAPI, HTTPException, Request, Response
    from pydantic import BaseModel

    app = FastAPI(title="豆包多开管理器激活服务", docs_url=None, redoc_url=None)

    class ActivationReq(BaseModel):
        code: str
        device_id: str
        device_name: str = ""

    class UnbindReq(BaseModel):
        code: str
        device_id: str

    class VerifyReq(BaseModel):
        code: str
        device_id: str

    @app.post("/api/verify")
    def verify_api(req: VerifyReq) -> dict:
        """客户端启动校验：激活码必须仍绑定在该设备上（解绑立即失效）。"""
        code = (req.code or "").strip().upper()
        codes = _load()
        rec = codes.get(code)
        if not rec:
            raise HTTPException(404, "激活码无效")
        if not rec.get("device_id") or rec["device_id"] != req.device_id.strip():
            raise HTTPException(403, "该激活码未绑定此设备")
        return {"ok": True}

    class LoginReq(BaseModel):
        username: str
        password: str

    @app.post("/api/admin/login")
    def admin_login_api(req: LoginReq) -> dict:
        if not verify_admin(req.username.strip(), req.password):
            raise HTTPException(401, "账号或密码不正确")
        return {"ok": True, "token": create_session()}

    def require_admin(request: Request) -> None:
        header = request.headers.get("x-admin-token", "")
        if not header or not check_session(header):
            raise HTTPException(401, "未登录或会话已过期")

    @app.get("/health")
    def health() -> dict:
        return {"ok": True}

    @app.post("/api/activate")
    def activate_api(req: ActivationReq) -> dict:
        if not req.code.strip() or not req.device_id.strip():
            raise HTTPException(400, "参数不完整")
        try:
            token = activate(req.code, req.device_id.strip(), req.device_name)
        except ActivationError as e:
            msg = str(e)
            status = 403 if "已绑定其他设备" in msg else (404 if "无效" in msg else 400)
            raise HTTPException(status, msg)
        return {"ok": True, "code": req.code.strip().upper(), "token": token}

    @app.post("/api/unbind")
    def unbind_api(req: UnbindReq) -> dict:
        try:
            unbind(req.code, req.device_id.strip())
        except ActivationError as e:
            msg = str(e)
            status = 404 if "无效" in msg else 403
            raise HTTPException(status, msg)
        return {"ok": True}

    @app.post("/api/admin/unbind")
    def admin_unbind_api(code: str = Body(..., embed=True),
                         _a: None = Depends(require_admin)) -> dict:
        try:
            unbind(code)
        except ActivationError as e:
            raise HTTPException(404 if "无效" in str(e) else 400, str(e))
        return {"ok": True}

    @app.post("/api/admin/gen")
    def admin_gen_api(count: int = Body(..., embed=True),
                      _a: None = Depends(require_admin)) -> dict:
        n = max(1, min(int(count), 100))
        return {"ok": True, "codes": generate_codes(n)}

    @app.get("/admin")
    def admin_page() -> Response:
        html = (Path(__file__).parent / "admin.html").read_text(encoding="utf-8")
        return Response(html, media_type="text/html")

    @app.get("/api/admin/codes")
    def admin_codes(request: Request) -> dict:
        require_admin(request)
        codes = _load()
        out = []
        for code in sorted(codes):
            rec = codes[code]
            out.append({"code": code, "bound": bool(rec.get("device_id")),
                        "device_name": rec.get("device_name"),
                        "activated_at": rec.get("activated_at")})
        return {"ok": True, "codes": out}

    return app


# ---------- CLI ----------

def _cli(argv: list) -> int:
    cmd = argv[0]
    if cmd == "gen":
        n = int(argv[1]) if len(argv) > 1 else 1
        for c in generate_codes(n):
            print(c)
    elif cmd == "list":
        codes = _load()
        for code in sorted(codes):
            rec = codes[code]
            bound = rec.get("device_id")
            state = f"已绑定 {rec.get('device_name') or bound[:12]}…" if bound else "未绑定"
            print(f"{code}  {state}")
    elif cmd == "unbind":
        if len(argv) < 2:
            print("用法: unbind CODE", file=sys.stderr)
            return 1
        unbind(argv[1])
        print(f"已解绑 {argv[1].strip().upper()}")
    elif cmd == "pubkey":
        print(public_key_b64())
    elif cmd == "token":
        print(admin_token())
    elif cmd == "passwd":
        if len(argv) < 3:
            print("用法: passwd USERNAME PASSWORD", file=sys.stderr)
            return 1
        set_admin(argv[1].strip(), argv[2])
        print(f"管理员账号已设置: {argv[1].strip()}")
    else:
        print(f"未知命令: {cmd}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    if len(sys.argv) > 1:
        sys.exit(_cli(sys.argv[1:]))
    import uvicorn
    uvicorn.run(build_app(), host="0.0.0.0", port=PORT)
