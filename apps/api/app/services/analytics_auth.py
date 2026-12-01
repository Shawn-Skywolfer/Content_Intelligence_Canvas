from __future__ import annotations

import base64
import hashlib
import hmac
import json
import secrets
import threading
import time
from collections import defaultdict, deque
from pathlib import Path

from fastapi import HTTPException, Request

from app.config import Settings
from app.repositories import analytics as repository


_ITERATIONS = 600_000
_DEFAULT_PASSWORD_HASH = "pbkdf2_sha256$600000$CTcWzd6vItKRoqc4eb_yRA$O-ytMlcDzIdMhpU-_Vwvij_bUG4_Mi2jBjSBsJPBgqQ"
_secret_lock = threading.Lock()


def _b64encode(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).decode("ascii").rstrip("=")


def _b64decode(value: str) -> bytes:
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


def _hash_password(password: str, salt: bytes | None = None) -> str:
    salt = salt or secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, _ITERATIONS)
    return f"pbkdf2_sha256${_ITERATIONS}${_b64encode(salt)}${_b64encode(digest)}"


def _verify_password(password: str, encoded: str) -> bool:
    try:
        algorithm, iterations, salt, expected = encoded.split("$", 3)
        if algorithm != "pbkdf2_sha256":
            return False
        digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), _b64decode(salt), int(iterations))
        return hmac.compare_digest(digest, _b64decode(expected))
    except (ValueError, TypeError):
        return False


class AnalyticsPasswordManager:
    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self.managed_by_env = settings.analytics_admin_password is not None
        if self.managed_by_env:
            self._configured_hash = _hash_password(settings.analytics_admin_password or "")
        else:
            repository.ensure_initialized(settings)
            if repository.get_setting(settings, "password_hash") is None:
                with repository.write_tx(settings) as db:
                    now = repository.utc_now()
                    db.execute(
                        """INSERT INTO usage_settings(key,value,updated_at) VALUES('password_hash',?,?)
                           ON CONFLICT(key) DO NOTHING""",
                        (_DEFAULT_PASSWORD_HASH, now),
                    )
                    db.execute(
                        """INSERT INTO usage_settings(key,value,updated_at) VALUES('password_is_default','1',?)
                           ON CONFLICT(key) DO NOTHING""",
                        (now,),
                    )

    @property
    def using_default_password(self) -> bool:
        return not self.managed_by_env and repository.get_setting(self.settings, "password_is_default", "1") == "1"

    def authenticate(self, username: str, password: str) -> bool:
        expected_user = self.settings.analytics_admin_username
        user_ok = secrets.compare_digest(username.encode("utf-8"), expected_user.encode("utf-8"))
        encoded = self._configured_hash if self.managed_by_env else repository.get_setting(
            self.settings, "password_hash", _DEFAULT_PASSWORD_HASH
        ) or _DEFAULT_PASSWORD_HASH
        password_ok = _verify_password(password, encoded)
        return user_ok and password_ok

    def change_password(self, current_password: str, new_password: str, actor: str) -> int:
        if self.managed_by_env:
            raise ValueError("管理员密码由环境变量接管，不能在线修改")
        if not _verify_password(
            current_password,
            repository.get_setting(self.settings, "password_hash", _DEFAULT_PASSWORD_HASH) or _DEFAULT_PASSWORD_HASH,
        ):
            raise PermissionError("当前密码不正确")
        encoded = _hash_password(new_password)
        with repository.write_tx(self.settings) as db:
            row = db.execute("SELECT value FROM usage_settings WHERE key='token_version'").fetchone()
            version = int(row["value"] if row else "1") + 1
            now = repository.utc_now()
            for key, value in (
                ("password_hash", encoded),
                ("password_is_default", "0"),
                ("token_version", str(version)),
            ):
                db.execute(
                    """INSERT INTO usage_settings(key,value,updated_at) VALUES(?,?,?)
                       ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at""",
                    (key, value, now),
                )
            db.execute(
                "INSERT INTO usage_audit(key,old_value,new_value,reason,actor,created_at) VALUES(?,?,?,?,?,?)",
                ("admin_password", "[redacted]", "[redacted]", "管理员修改密码并使旧令牌失效", actor, now),
            )
        return version


class AnalyticsTokenManager:
    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self._secret = self._load_secret()

    def _load_secret(self) -> bytes:
        if self.settings.analytics_token_secret:
            return self.settings.analytics_token_secret.encode("utf-8")
        path = self.settings.analytics_token_secret_path
        with _secret_lock:
            if path.exists():
                value = path.read_text(encoding="utf-8").strip()
                if value:
                    return value.encode("utf-8")
            path.parent.mkdir(parents=True, exist_ok=True)
            value = secrets.token_urlsafe(48)
            path.write_text(value, encoding="utf-8")
            try:
                path.chmod(0o600)
            except OSError:
                pass
            return value.encode("utf-8")

    def _sign(self, encoded_payload: str) -> str:
        return _b64encode(hmac.new(self._secret, encoded_payload.encode("ascii"), hashlib.sha256).digest())

    def issue(self, username: str) -> tuple[str, int]:
        now = int(time.time())
        ttl = self.settings.analytics_token_ttl_minutes * 60
        version = int(repository.get_setting(self.settings, "token_version", "1") or 1)
        payload = {"u": username, "iat": now, "exp": now + ttl, "tv": version}
        encoded = _b64encode(json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8"))
        return f"{encoded}.{self._sign(encoded)}", now + ttl

    def verify(self, token: str) -> str | None:
        try:
            encoded, signature = token.split(".", 1)
            if not hmac.compare_digest(signature, self._sign(encoded)):
                return None
            payload = json.loads(_b64decode(encoded))
            now = int(time.time())
            if not isinstance(payload, dict) or payload.get("exp", 0) < now or payload.get("iat", now + 1) > now + 60:
                return None
            version = int(repository.get_setting(self.settings, "token_version", "1") or 1)
            if payload.get("tv") != version or not isinstance(payload.get("u"), str):
                return None
            if payload["u"] != self.settings.analytics_admin_username:
                return None
            return payload["u"]
        except (ValueError, TypeError, KeyError, json.JSONDecodeError, UnicodeError):
            return None


def require_analytics_admin(request: Request) -> str:
    settings = Settings.from_env()
    token = request.headers.get("x-admin-token", "").strip()
    if not token:
        authorization = request.headers.get("authorization", "")
        scheme, separator, value = authorization.partition(" ")
        if separator and scheme.lower() == "bearer":
            token = value.strip()
    username = AnalyticsTokenManager(settings).verify(token) if token else None
    if username is None:
        raise HTTPException(status_code=401, detail="统计后台令牌无效或已过期", headers={"WWW-Authenticate": "Bearer"})
    return username


class SlidingWindowRateLimiter:
    def __init__(self, window_seconds: int = 600) -> None:
        self.window_seconds = window_seconds
        self._events: dict[str, deque[float]] = defaultdict(deque)
        self._lock = threading.Lock()

    def _prune(self, key: str, now: float) -> deque[float]:
        events = self._events[key]
        while events and events[0] <= now - self.window_seconds:
            events.popleft()
        return events

    def allow(self, key: str, limit: int) -> bool:
        now = time.monotonic()
        with self._lock:
            events = self._prune(key, now)
            if len(events) >= limit:
                return False
            events.append(now)
            return True

    def record_failure(self, key: str, limit: int = 10) -> bool:
        return self.allow(key, limit)

    def blocked(self, key: str, limit: int = 10) -> bool:
        with self._lock:
            return len(self._prune(key, time.monotonic())) >= limit

    def clear(self, key: str) -> None:
        with self._lock:
            self._events.pop(key, None)

    def reset(self) -> None:
        with self._lock:
            self._events.clear()


login_failures = SlidingWindowRateLimiter()
track_requests = SlidingWindowRateLimiter()
