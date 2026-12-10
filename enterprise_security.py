"""
Enterprise Multi-Tenant Security, RBAC & Tamper-Evident Audit Trail for NASEER CAE Studio.

Zero-Mock / Production-Grade Implementation:
- Password hashing: hashlib.scrypt (N=16384, r=8, p=1, dklen=32) + 16-byte cryptographic salt + hmac.compare_digest
- Tokens: RFC 7519 HS256 JWT signed with NASEER_JWT_SECRET (or ephemeral 32-byte in-memory key on localhost)
- Database:
    * Primary (Docker / FastAPI / PostgreSQL / SQLite): SQLAlchemy 2.0 ORM tables
      (cae_workspaces, cae_users, cae_audit_logs) sharing cae_repository.Base.
    * Lightweight fallback (when a sqlite_path is passed without SQLAlchemy): parameterized stdlib sqlite3
      using the identical schema and queries.
- Audit Trail: SHA-256 hash-chained immutable ledger recording actor, role, action, resource, status, IP, and timestamp.
- Modes:
    * local_open (default on workstation): Allows seamless local simulations without lockouts; still strictly verifies
      any Bearer token if supplied and supports full Admin Claim / Sign-In / RBAC / Audit Logging.
    * enforced: Requires a valid Bearer JWT and strictly enforces role hierarchy (viewer < engineer < admin).
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3

class _ClosingSQLiteConnection(sqlite3.Connection):
    """SQLite connection that commits/rolls back AND closes the OS handle on `with` exit."""

    def __exit__(self, exc_type, exc_val, exc_tb):
        try:
            return super().__exit__(exc_type, exc_val, exc_tb)
        finally:
            self.close()


def _open_hardened_sqlite(db_path: str, *, foreign_keys: bool = False) -> sqlite3.Connection:
    conn = sqlite3.connect(str(db_path), timeout=30.0, factory=_ClosingSQLiteConnection)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("PRAGMA busy_timeout = 30000;")
        conn.execute("PRAGMA journal_mode = WAL;")
        conn.execute("PRAGMA synchronous = NORMAL;")
        if foreign_keys:
            conn.execute("PRAGMA foreign_keys = ON;")
    except sqlite3.DatabaseError:
        pass
    return conn

import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

try:
    from sqlalchemy import Boolean, DateTime, ForeignKey, Integer, String, Text, func, select
    from sqlalchemy.orm import Mapped, mapped_column, sessionmaker
    from cae_repository import Base

    HAS_SQLALCHEMY = True
except ImportError:  # pragma: no cover - bare Python environments without sqlalchemy
    HAS_SQLALCHEMY = False
    Base = None  # type: ignore[assignment]


VALID_ROLES = ("viewer", "engineer", "admin")
ROLE_RANK = {"viewer": 1, "engineer": 2, "admin": 3}
EMAIL_PATTERN = re.compile(r"^[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}$")
MIN_PASSWORD_LENGTH = 10


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _b64url_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _b64url_decode(segment: str) -> bytes:
    padding = "=" * (-len(segment) % 4)
    return base64.urlsafe_b64decode((segment + padding).encode("ascii"))


if HAS_SQLALCHEMY:

    class Workspace(Base):  # type: ignore[misc]
        __tablename__ = "cae_workspaces"

        id: Mapped[str] = mapped_column(String(64), primary_key=True)
        name: Mapped[str] = mapped_column(String(128), nullable=False)
        slug: Mapped[str] = mapped_column(String(128), unique=True, nullable=False, index=True)
        created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, nullable=False)

    class User(Base):  # type: ignore[misc]
        __tablename__ = "cae_users"

        id: Mapped[str] = mapped_column(String(64), primary_key=True)
        email: Mapped[str] = mapped_column(String(255), unique=True, nullable=False, index=True)
        full_name: Mapped[str] = mapped_column(String(128), nullable=False)
        role: Mapped[str] = mapped_column(String(32), nullable=False, default="engineer")
        workspace_id: Mapped[str] = mapped_column(
            String(64), ForeignKey("cae_workspaces.id"), nullable=False, index=True
        )
        password_hash: Mapped[str] = mapped_column(String(256), nullable=False)
        is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
        created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, nullable=False)

    class AuditLog(Base):  # type: ignore[misc]
        __tablename__ = "cae_audit_logs"

        id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
        actor_email: Mapped[str] = mapped_column(String(255), nullable=False, index=True)
        actor_role: Mapped[str] = mapped_column(String(32), nullable=False)
        workspace_id: Mapped[str] = mapped_column(String(64), nullable=False, default="ws-default")
        action: Mapped[str] = mapped_column(String(96), nullable=False, index=True)
        resource: Mapped[str] = mapped_column(String(255), nullable=False)
        status: Mapped[str] = mapped_column(String(32), nullable=False, default="allowed")
        detail_json: Mapped[str] = mapped_column(Text, nullable=False, default="{}")
        ip_address: Mapped[str] = mapped_column(String(64), nullable=False, default="local")
        prev_hash: Mapped[str] = mapped_column(String(64), nullable=False, default="GENESIS")
        entry_hash: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
        created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, nullable=False)

    class RevokedToken(Base):  # type: ignore[misc]
        __tablename__ = "cae_revoked_tokens"

        jti: Mapped[str] = mapped_column(String(128), primary_key=True)
        user_id: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
        revoked_before: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
        expires_at: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
        created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, nullable=False)


class SecurityError(Exception):
    """Typed security error carrying an HTTP status code and machine-readable code."""

    def __init__(self, status_code: int, detail: str, *, code: str = "SECURITY_POLICY_VIOLATION"):
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail
        self.code = code


EnterpriseSecurityError = SecurityError


def hash_password(password: str) -> str:
    if not isinstance(password, str) or len(password) < MIN_PASSWORD_LENGTH:
        raise ValueError(f"Password must be at least {MIN_PASSWORD_LENGTH} characters long.")
    salt = secrets.token_bytes(16)
    derived = hashlib.scrypt(password.encode("utf-8"), salt=salt, n=16384, r=8, p=1, dklen=32)
    return f"scrypt$16384$8$1${salt.hex()}${derived.hex()}"


def verify_password(password: str, stored_hash: str) -> bool:
    if not password or not stored_hash:
        return False
    try:
        parts = stored_hash.split("$")
        if len(parts) != 6 or parts[0] != "scrypt":
            return False
        n = int(parts[1])
        r = int(parts[2])
        p = int(parts[3])
        salt = bytes.fromhex(parts[4])
        expected = bytes.fromhex(parts[5])
        derived = hashlib.scrypt(password.encode("utf-8"), salt=salt, n=n, r=r, p=p, dklen=len(expected))
        return hmac.compare_digest(derived, expected)
    except Exception:
        return False


def _serialize_user_dict(
    *,
    user_id: str,
    email: str,
    full_name: str,
    role: str,
    workspace_id: str,
    is_active: bool,
    created_at: Any,
) -> Dict[str, Any]:
    return {
        "id": user_id,
        "email": email,
        "full_name": full_name,
        "role": role,
        "workspace_id": workspace_id,
        "is_active": bool(is_active),
        "created_at": created_at.isoformat() if isinstance(created_at, datetime) else created_at,
    }


def _serialize_audit_dict(
    *,
    entry_id: int,
    actor_email: str,
    actor_role: str,
    workspace_id: str,
    action: str,
    resource: str,
    status: str,
    detail_json: str,
    ip_address: str,
    prev_hash: str,
    entry_hash: str,
    created_at: Any,
) -> Dict[str, Any]:
    try:
        detail = json.loads(detail_json or "{}")
    except Exception:
        detail = {}
    return {
        "id": entry_id,
        "actor_email": actor_email,
        "actor_role": actor_role,
        "workspace_id": workspace_id,
        "action": action,
        "resource": resource,
        "status": status,
        "detail": detail,
        "ip_address": ip_address,
        "prev_hash": prev_hash,
        "entry_hash": entry_hash,
        "created_at": created_at.isoformat() if isinstance(created_at, datetime) else created_at,
    }


class EnterpriseSecurityService:
    """Multi-tenant auth, RBAC, and SHA-256 chained audit log service (SQLAlchemy ORM or stdlib sqlite3)."""

    def __init__(self, engine: Any = None, *, sqlite_path: Optional[str] = None, token_ttl_seconds: int = 8 * 3600):
        self.token_ttl_seconds = max(300, int(token_ttl_seconds))
        self.max_login_failures = max(3, int(os.getenv("NASEER_LOGIN_MAX_FAILURES", "8")))
        self.login_window_seconds = max(30, int(os.getenv("NASEER_LOGIN_WINDOW_SEC", "300")))
        self._login_lock = threading.Lock()
        self._login_failures: Dict[Tuple[str, str], List[float]] = {}
        # Process-scoped ephemeral signing key when NASEER_JWT_SECRET is unset (never hardcoded or persisted)
        self._ephemeral_secret = secrets.token_bytes(32)
        self._use_sqlalchemy = HAS_SQLALCHEMY and engine is not None and not isinstance(engine, (str, Path))
        self.engine = engine
        self._sqlite_path: Optional[Path] = None

        if self._use_sqlalchemy:
            self.SessionLocal = sessionmaker(bind=self.engine, expire_on_commit=False)
            Base.metadata.create_all(self.engine)  # type: ignore[union-attr]
        else:
            raw_path = sqlite_path or (str(engine) if isinstance(engine, (str, Path)) else None) or os.getenv("CAE_SQLITE_PATH", "data/cae.db")
            self._sqlite_path = Path(raw_path).resolve()
            self._sqlite_path.parent.mkdir(parents=True, exist_ok=True)
            self._init_sqlite_schema()

        self._ensure_default_workspace()

    def _sqlite_conn(self) -> sqlite3.Connection:
        assert self._sqlite_path is not None
        return _open_hardened_sqlite(str(self._sqlite_path), foreign_keys=False)

    def _init_sqlite_schema(self) -> None:
        with self._sqlite_conn() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS cae_workspaces (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    slug TEXT UNIQUE NOT NULL,
                    created_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS cae_users (
                    id TEXT PRIMARY KEY,
                    email TEXT UNIQUE NOT NULL,
                    full_name TEXT NOT NULL,
                    role TEXT NOT NULL DEFAULT 'engineer',
                    workspace_id TEXT NOT NULL REFERENCES cae_workspaces(id),
                    password_hash TEXT NOT NULL,
                    is_active INTEGER NOT NULL DEFAULT 1,
                    created_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS cae_audit_logs (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    actor_email TEXT NOT NULL,
                    actor_role TEXT NOT NULL,
                    workspace_id TEXT NOT NULL DEFAULT 'ws-default',
                    action TEXT NOT NULL,
                    resource TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'allowed',
                    detail_json TEXT NOT NULL DEFAULT '{}',
                    ip_address TEXT NOT NULL DEFAULT 'local',
                    prev_hash TEXT NOT NULL DEFAULT 'GENESIS',
                    entry_hash TEXT NOT NULL,
                    created_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS cae_revoked_tokens (
                    jti TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    revoked_before INTEGER NOT NULL DEFAULT 0,
                    expires_at INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_cae_revoked_user ON cae_revoked_tokens (user_id);
                """
            )

    def _signing_key(self) -> bytes:
        configured = (os.getenv("NASEER_JWT_SECRET") or "").strip()
        if configured:
            return configured.encode("utf-8")
        return self._ephemeral_secret

    @staticmethod
    def auth_mode() -> str:
        raw = (os.getenv("NASEER_AUTH_MODE") or "local_open").strip().lower()
        return "enforced" if raw == "enforced" else "local_open"

    @staticmethod
    def is_jwt_secret_configured() -> bool:
        return bool((os.getenv("NASEER_JWT_SECRET") or "").strip())

    def _ensure_default_workspace(self) -> str:
        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                ws = session.execute(select(Workspace).where(Workspace.slug == "default")).scalar_one_or_none()
                if ws is None:
                    ws = Workspace(
                        id="ws-default",
                        name="NASEER Default Engineering Workspace",
                        slug="default",
                    )
                    session.add(ws)
                    session.commit()
                return ws.id
        with self._sqlite_conn() as conn:
            row = conn.execute("SELECT id FROM cae_workspaces WHERE slug = ?", ("default",)).fetchone()
            if row is None:
                conn.execute(
                    "INSERT INTO cae_workspaces (id, name, slug, created_at) VALUES (?, ?, ?, ?)",
                    ("ws-default", "NASEER Default Engineering Workspace", "default", _utcnow().isoformat()),
                )
                return "ws-default"
            return str(row["id"])

    def has_users(self) -> bool:
        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                count = session.execute(select(func.count(User.id))).scalar_one()
                return int(count or 0) > 0
        with self._sqlite_conn() as conn:
            row = conn.execute("SELECT COUNT(id) AS cnt FROM cae_users").fetchone()
            return int(row["cnt"] if row else 0) > 0

    def status_summary(self) -> Dict[str, Any]:
        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                user_count = int(session.execute(select(func.count(User.id))).scalar_one() or 0)
                workspace_count = int(session.execute(select(func.count(Workspace.id))).scalar_one() or 0)
                audit_count = int(session.execute(select(func.count(AuditLog.id))).scalar_one() or 0)
        else:
            with self._sqlite_conn() as conn:
                user_count = int(conn.execute("SELECT COUNT(id) FROM cae_users").fetchone()[0])
                workspace_count = int(conn.execute("SELECT COUNT(id) FROM cae_workspaces").fetchone()[0])
                audit_count = int(conn.execute("SELECT COUNT(id) FROM cae_audit_logs").fetchone()[0])
        return {
            "auth_mode": self.auth_mode(),
            "has_users": user_count > 0,
            "user_count": user_count,
            "workspace_count": workspace_count,
            "audit_log_count": audit_count,
            "jwt_secret_configured": self.is_jwt_secret_configured(),
            "admin_passcode_required": bool((os.getenv("NASEER_ADMIN_PASSCODE") or "").strip()),
            "rbac_roles": list(VALID_ROLES),
        }

    def create_access_token(self, user_dict: Dict[str, Any]) -> str:
        now_us = int(time.time() * 1_000_000)
        now = now_us // 1_000_000
        header = {"alg": "HS256", "typ": "JWT"}
        payload = {
            "jti": uuid.uuid4().hex,
            "sub": user_dict["id"],
            "email": user_dict["email"],
            "full_name": user_dict["full_name"],
            "role": user_dict["role"],
            "workspace_id": user_dict["workspace_id"],
            "iat": now,
            "iat_us": now_us,
            "exp": now + self.token_ttl_seconds,
        }
        header_b64 = _b64url_encode(json.dumps(header, separators=(",", ":")).encode("utf-8"))
        payload_b64 = _b64url_encode(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
        signing_input = f"{header_b64}.{payload_b64}".encode("ascii")
        signature = hmac.new(self._signing_key(), signing_input, hashlib.sha256).digest()
        return f"{header_b64}.{payload_b64}.{_b64url_encode(signature)}"

    def _store_revocation(self, jti: str, user_id: str, *, revoked_before: int = 0, expires_at: int = 0) -> None:
        now = _utcnow()
        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                existing = session.get(RevokedToken, jti)
                if existing is not None:
                    existing.revoked_before = max(int(existing.revoked_before or 0), int(revoked_before))
                    existing.expires_at = max(int(existing.expires_at or 0), int(expires_at))
                    existing.created_at = now
                else:
                    session.add(
                        RevokedToken(
                            jti=jti[:128],
                            user_id=user_id[:64],
                            revoked_before=int(revoked_before),
                            expires_at=int(expires_at),
                            created_at=now,
                        )
                    )
                session.commit()
            return
        with self._sqlite_conn() as conn:
            conn.execute(
                """
                INSERT INTO cae_revoked_tokens (jti, user_id, revoked_before, expires_at, created_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(jti) DO UPDATE SET
                    revoked_before = MAX(revoked_before, excluded.revoked_before),
                    expires_at = MAX(expires_at, excluded.expires_at),
                    created_at = excluded.created_at
                """,
                (jti[:128], user_id[:64], int(revoked_before), int(expires_at), now.isoformat()),
            )

    def _revoke_all_user_tokens(self, user_id: str) -> None:
        cutoff_us = int(time.time() * 1_000_000)
        self._store_revocation(
            f"user_cutoff:{user_id}",
            user_id,
            revoked_before=cutoff_us,
            expires_at=int(time.time()) + self.token_ttl_seconds + 86400,
        )

    def _is_token_revoked(self, jti: str, user_id: str, iat_us: int) -> bool:
        cutoff_key = f"user_cutoff:{user_id}"
        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                if jti and session.get(RevokedToken, jti) is not None:
                    return True
                cutoff = session.get(RevokedToken, cutoff_key)
                if cutoff is not None and iat_us <= int(cutoff.revoked_before or 0):
                    return True
            return False
        with self._sqlite_conn() as conn:
            if jti:
                hit = conn.execute("SELECT 1 FROM cae_revoked_tokens WHERE jti = ?", (jti,)).fetchone()
                if hit is not None:
                    return True
            cutoff_row = conn.execute(
                "SELECT revoked_before FROM cae_revoked_tokens WHERE jti = ?",
                (cutoff_key,),
            ).fetchone()
            if cutoff_row is not None and iat_us <= int(cutoff_row["revoked_before"] or 0):
                return True
        return False

    def _decode_and_verify_payload(self, token: str) -> Dict[str, Any]:
        if not token or token.count(".") != 2:
            raise SecurityError(401, "Invalid bearer token format.")
        header_b64, payload_b64, sig_b64 = token.split(".")
        try:
            header = json.loads(_b64url_decode(header_b64).decode("utf-8"))
            if header.get("alg") != "HS256":
                raise SecurityError(401, "Unsupported token signing algorithm.")
            signing_input = f"{header_b64}.{payload_b64}".encode("ascii")
            expected_sig = hmac.new(self._signing_key(), signing_input, hashlib.sha256).digest()
            provided_sig = _b64url_decode(sig_b64)
            if not hmac.compare_digest(expected_sig, provided_sig):
                raise SecurityError(401, "Token signature verification failed.")
            payload = json.loads(_b64url_decode(payload_b64).decode("utf-8"))
        except SecurityError:
            raise
        except Exception:
            raise SecurityError(401, "Malformed authentication token.")
        return payload

    def _get_active_user_by_id(self, user_id: str) -> Optional[Dict[str, Any]]:
        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                user = session.get(User, user_id)
                if user is None or not user.is_active:
                    return None
                return _serialize_user_dict(
                    user_id=user.id,
                    email=user.email,
                    full_name=user.full_name,
                    role=user.role,
                    workspace_id=user.workspace_id,
                    is_active=user.is_active,
                    created_at=user.created_at,
                )
        with self._sqlite_conn() as conn:
            row = conn.execute(
                "SELECT id, email, full_name, role, workspace_id, is_active, created_at FROM cae_users WHERE id = ?",
                (user_id,),
            ).fetchone()
            if row is None or not bool(row["is_active"]):
                return None
            return _serialize_user_dict(
                user_id=row["id"],
                email=row["email"],
                full_name=row["full_name"],
                role=row["role"],
                workspace_id=row["workspace_id"],
                is_active=bool(row["is_active"]),
                created_at=row["created_at"],
            )

    def verify_access_token(self, token: str) -> Dict[str, Any]:
        payload = self._decode_and_verify_payload(token)

        exp = int(payload.get("exp") or 0)
        if exp <= int(time.time()):
            raise SecurityError(401, "Authentication token has expired.")

        user_id = str(payload.get("sub") or "")
        jti = str(payload.get("jti") or "")
        iat_us = int(payload.get("iat_us") or (int(payload.get("iat") or 0) * 1_000_000))
        if self._is_token_revoked(jti, user_id, iat_us):
            raise SecurityError(401, "Authentication token has been revoked. Please sign in again.")

        user = self._get_active_user_by_id(user_id)
        if user is None:
            raise SecurityError(401, "User account is inactive or no longer exists.")
        return {
            "sub": user["id"],
            "email": user["email"],
            "full_name": user["full_name"],
            "role": user["role"],
            "workspace_id": user["workspace_id"],
            "jti": jti,
            "authenticated": True,
        }

    def revoke_token(
        self,
        authorization_header: Optional[str],
        *,
        ip_address: str = "local",
    ) -> Dict[str, Any]:
        token = None
        if authorization_header and authorization_header.lower().startswith("bearer "):
            token = authorization_header[7:].strip()
        if not token:
            return {"revoked": False, "detail": "No bearer token supplied."}
        payload = self._decode_and_verify_payload(token)
        jti = str(payload.get("jti") or "")
        user_id = str(payload.get("sub") or "unknown")
        exp = int(payload.get("exp") or (int(time.time()) + self.token_ttl_seconds))
        email = str(payload.get("email") or "unknown")
        role = str(payload.get("role") or "viewer")
        ws_id = str(payload.get("workspace_id") or "ws-default")
        if jti:
            self._store_revocation(jti, user_id, revoked_before=0, expires_at=exp)
        else:
            self._revoke_all_user_tokens(user_id)
        self.record_audit(
            actor_email=email,
            actor_role=role,
            workspace_id=ws_id,
            action="auth.logout",
            resource=f"user:{user_id}",
            status="allowed",
            detail={"jti": jti or "legacy_cutoff"},
            ip_address=ip_address,
        )
        return {"revoked": True, "jti": jti, "user_id": user_id}

    def bootstrap_admin(
        self,
        *,
        email: str,
        full_name: str,
        password: str,
        workspace_name: str = "NASEER Engineering Organization",
        admin_passcode: Optional[str] = None,
        ip_address: str = "local",
    ) -> Tuple[Dict[str, Any], str]:
        normalized_email = (email or "").strip().lower()
        clean_name = (full_name or "").strip() or "Platform Administrator"
        if not EMAIL_PATTERN.match(normalized_email):
            raise SecurityError(422, "A valid administrator email address is required.")
        if len(password or "") < MIN_PASSWORD_LENGTH:
            raise SecurityError(422, f"Administrator password must be at least {MIN_PASSWORD_LENGTH} characters.")

        is_prod_env = (
            (os.getenv("NASEER_ENV") or "").strip().lower() == "production"
            or (os.getenv("NODE_ENV") or "").strip().lower() == "production"
        )
        required_passcode = (os.getenv("NASEER_ADMIN_PASSCODE") or "").strip()
        if is_prod_env:
            if not required_passcode or len(required_passcode) < 12 or _looks_like_placeholder_secret(required_passcode):
                raise SecurityError(
                    403,
                    "NASEER_ADMIN_PASSCODE must be configured with a strong non-placeholder secret in production before bootstrapping an administrator.",
                )
        if required_passcode:
            supplied = (admin_passcode or "").strip()
            if not hmac.compare_digest(supplied.encode("utf-8"), required_passcode.encode("utf-8")):
                raise SecurityError(403, "Invalid administrator bootstrap passcode.")

        pw_hash = hash_password(password)
        user_id = f"usr-{uuid.uuid4().hex[:12]}"
        now = _utcnow()

        bootstrap_lock = getattr(self, "_bootstrap_lock", None)
        if bootstrap_lock is None:
            bootstrap_lock = threading.Lock()
            self._bootstrap_lock = bootstrap_lock

        with bootstrap_lock:
            if self._use_sqlalchemy:
                with self.SessionLocal() as session:
                    existing_count = int(session.execute(select(func.count(User.id))).scalar_one() or 0)
                    if existing_count > 0:
                        raise SecurityError(
                            409,
                            "Administrator bootstrap is permanently locked because an account already exists.",
                        )
                    ws = session.execute(select(Workspace).where(Workspace.slug == "default")).scalar_one_or_none()
                    if ws is None:
                        ws = Workspace(id="ws-default", name=workspace_name.strip() or "NASEER Organization", slug="default")
                        session.add(ws)
                    elif workspace_name.strip():
                        ws.name = workspace_name.strip()[:128]
                    user = User(
                        id=user_id,
                        email=normalized_email,
                        full_name=clean_name[:128],
                        role="admin",
                        workspace_id=ws.id,
                        password_hash=pw_hash,
                        is_active=True,
                        created_at=now,
                    )
                    session.add(user)
                    session.commit()
                    user_dict = _serialize_user_dict(
                        user_id=user.id,
                        email=user.email,
                        full_name=user.full_name,
                        role=user.role,
                        workspace_id=user.workspace_id,
                        is_active=user.is_active,
                        created_at=user.created_at,
                    )
            else:
                ws_id = self._ensure_default_workspace()
                conn = self._sqlite_conn()
                conn.isolation_level = None
                try:
                    conn.execute("BEGIN IMMEDIATE")
                    existing_count = int(conn.execute("SELECT COUNT(id) FROM cae_users").fetchone()[0])
                    if existing_count > 0:
                        conn.execute("ROLLBACK")
                        raise SecurityError(
                            409,
                            "Administrator bootstrap is permanently locked because an account already exists.",
                        )
                    if workspace_name.strip():
                        conn.execute(
                            "UPDATE cae_workspaces SET name = ? WHERE slug = ?",
                            (workspace_name.strip()[:128], "default"),
                        )
                    conn.execute(
                        """
                        INSERT INTO cae_users (id, email, full_name, role, workspace_id, password_hash, is_active, created_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (user_id, normalized_email, clean_name[:128], "admin", ws_id, pw_hash, 1, now.isoformat()),
                    )
                    conn.execute("COMMIT")
                except SecurityError:
                    raise
                except sqlite3.IntegrityError as exc:
                    try:
                        conn.execute("ROLLBACK")
                    except Exception:
                        pass
                    raise SecurityError(
                        409,
                        "Administrator bootstrap is permanently locked because an account already exists.",
                    ) from exc
                except Exception:
                    try:
                        conn.execute("ROLLBACK")
                    except Exception:
                        pass
                    raise
                finally:
                    conn.close()
                user_dict = _serialize_user_dict(
                    user_id=user_id,
                    email=normalized_email,
                    full_name=clean_name[:128],
                    role="admin",
                    workspace_id=ws_id,
                    is_active=True,
                    created_at=now,
                )

        token = self.create_access_token(user_dict)
        self.record_audit(
            actor_email=user_dict["email"],
            actor_role=user_dict["role"],
            workspace_id=user_dict["workspace_id"],
            action="auth.bootstrap_admin",
            resource=f"user:{user_dict['id']}",
            status="allowed",
            detail={"workspace_id": user_dict["workspace_id"]},
            ip_address=ip_address,
        )
        return user_dict, token

    def _check_login_rate_limit(self, ip_address: str, normalized_email: str) -> None:
        key = ((ip_address or "local").strip(), normalized_email or "anonymous")
        now = time.monotonic()
        cutoff = now - self.login_window_seconds
        with self._login_lock:
            attempts = [ts for ts in self._login_failures.get(key, []) if ts > cutoff]
            if attempts:
                self._login_failures[key] = attempts
            else:
                self._login_failures.pop(key, None)
            if len(attempts) >= self.max_login_failures:
                retry_after = max(1, int(attempts[0] + self.login_window_seconds - now))
                self.record_audit(
                    actor_email=normalized_email or "anonymous",
                    actor_role="anonymous",
                    workspace_id="ws-default",
                    action="auth.rate_limited",
                    resource="session",
                    status="denied",
                    detail={"attempts": len(attempts), "retry_after_sec": retry_after},
                    ip_address=ip_address,
                )
                raise SecurityError(
                    429,
                    f"Too many failed login attempts. Please wait {retry_after}s before retrying.",
                )

    def _record_login_failure(self, ip_address: str, normalized_email: str) -> None:
        key = ((ip_address or "local").strip(), normalized_email or "anonymous")
        now = time.monotonic()
        cutoff = now - self.login_window_seconds
        with self._login_lock:
            attempts = [ts for ts in self._login_failures.get(key, []) if ts > cutoff]
            attempts.append(now)
            self._login_failures[key] = attempts

    def _clear_login_failures(self, ip_address: str, normalized_email: str) -> None:
        key = ((ip_address or "local").strip(), normalized_email or "anonymous")
        with self._login_lock:
            self._login_failures.pop(key, None)

    def authenticate(self, email: str, password: str, ip_address: str = "local") -> Tuple[Dict[str, Any], str]:
        normalized_email = (email or "").strip().lower()
        self._check_login_rate_limit(ip_address, normalized_email)
        found_user: Optional[Dict[str, Any]] = None
        stored_hash = ""
        is_active = False

        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                user = session.execute(select(User).where(User.email == normalized_email)).scalar_one_or_none()
                if user is not None:
                    stored_hash = user.password_hash
                    is_active = bool(user.is_active)
                    found_user = _serialize_user_dict(
                        user_id=user.id,
                        email=user.email,
                        full_name=user.full_name,
                        role=user.role,
                        workspace_id=user.workspace_id,
                        is_active=user.is_active,
                        created_at=user.created_at,
                    )
        else:
            with self._sqlite_conn() as conn:
                row = conn.execute(
                    "SELECT id, email, full_name, role, workspace_id, password_hash, is_active, created_at FROM cae_users WHERE email = ?",
                    (normalized_email,),
                ).fetchone()
                if row is not None:
                    stored_hash = row["password_hash"]
                    is_active = bool(row["is_active"])
                    found_user = _serialize_user_dict(
                        user_id=row["id"],
                        email=row["email"],
                        full_name=row["full_name"],
                        role=row["role"],
                        workspace_id=row["workspace_id"],
                        is_active=is_active,
                        created_at=row["created_at"],
                    )

        if found_user is None or not is_active or not verify_password(password or "", stored_hash):
            self._record_login_failure(ip_address, normalized_email)
            self.record_audit(
                actor_email=normalized_email or "anonymous",
                actor_role="anonymous",
                workspace_id="ws-default",
                action="auth.login",
                resource="session",
                status="denied",
                detail={"reason": "invalid_credentials"},
                ip_address=ip_address,
            )
            raise SecurityError(401, "Invalid email or password.")

        self._clear_login_failures(ip_address, normalized_email)
        token = self.create_access_token(found_user)
        self.record_audit(
            actor_email=found_user["email"],
            actor_role=found_user["role"],
            workspace_id=found_user["workspace_id"],
            action="auth.login",
            resource=f"user:{found_user['id']}",
            status="allowed",
            detail={"workspace_id": found_user["workspace_id"]},
            ip_address=ip_address,
        )
        return found_user, token

    def create_user(
        self,
        *,
        email: str,
        full_name: str,
        password: str,
        role: str,
        actor: Dict[str, Any],
        workspace_id: Optional[str] = None,
        ip_address: str = "local",
    ) -> Dict[str, Any]:
        normalized_email = (email or "").strip().lower()
        clean_role = (role or "engineer").strip().lower()
        if not EMAIL_PATTERN.match(normalized_email):
            raise SecurityError(422, "Valid email address is required.")
        if clean_role not in VALID_ROLES:
            raise SecurityError(422, f"Role must be one of: {', '.join(VALID_ROLES)}.")
        if len(password or "") < MIN_PASSWORD_LENGTH:
            raise SecurityError(422, f"Password must be at least {MIN_PASSWORD_LENGTH} characters.")

        pw_hash = hash_password(password)
        target_ws = workspace_id or actor.get("workspace_id") or self._ensure_default_workspace()
        user_id = f"usr-{uuid.uuid4().hex[:12]}"
        clean_name = (full_name or normalized_email.split("@")[0]).strip()[:128]
        now = _utcnow()

        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                existing = session.execute(select(User).where(User.email == normalized_email)).scalar_one_or_none()
                if existing is not None:
                    raise SecurityError(409, "A user with this email already exists.")
                if session.get(Workspace, target_ws) is None:
                    target_ws = self._ensure_default_workspace()
                user = User(
                    id=user_id,
                    email=normalized_email,
                    full_name=clean_name,
                    role=clean_role,
                    workspace_id=target_ws,
                    password_hash=pw_hash,
                    is_active=True,
                    created_at=now,
                )
                session.add(user)
                session.commit()
                user_dict = _serialize_user_dict(
                    user_id=user.id,
                    email=user.email,
                    full_name=user.full_name,
                    role=user.role,
                    workspace_id=user.workspace_id,
                    is_active=user.is_active,
                    created_at=user.created_at,
                )
        else:
            with self._sqlite_conn() as conn:
                existing = conn.execute("SELECT id FROM cae_users WHERE email = ?", (normalized_email,)).fetchone()
                if existing is not None:
                    raise SecurityError(409, "A user with this email already exists.")
                ws_row = conn.execute("SELECT id FROM cae_workspaces WHERE id = ?", (target_ws,)).fetchone()
                if ws_row is None:
                    target_ws = self._ensure_default_workspace()
                conn.execute(
                    """
                    INSERT INTO cae_users (id, email, full_name, role, workspace_id, password_hash, is_active, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (user_id, normalized_email, clean_name, clean_role, target_ws, pw_hash, 1, now.isoformat()),
                )
                user_dict = _serialize_user_dict(
                    user_id=user_id,
                    email=normalized_email,
                    full_name=clean_name,
                    role=clean_role,
                    workspace_id=target_ws,
                    is_active=True,
                    created_at=now,
                )

        self.record_audit(
            actor_email=actor.get("email", "local-workstation"),
            actor_role=actor.get("role", "admin"),
            workspace_id=target_ws,
            action="rbac.create_user",
            resource=f"user:{user_dict['email']}",
            status="allowed",
            detail={"assigned_role": clean_role, "user_id": user_dict["id"]},
            ip_address=ip_address,
        )
        return user_dict

    def list_users(self, workspace_id: Optional[str] = None) -> List[Dict[str, Any]]:
        clean_ws = (workspace_id or "").strip() if workspace_id is not None else None
        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                stmt = select(User)
                if clean_ws is not None:
                    stmt = stmt.where(User.workspace_id == clean_ws)
                rows = session.execute(stmt.order_by(User.created_at.asc())).scalars().all()
                return [
                    _serialize_user_dict(
                        user_id=r.id,
                        email=r.email,
                        full_name=r.full_name,
                        role=r.role,
                        workspace_id=r.workspace_id,
                        is_active=r.is_active,
                        created_at=r.created_at,
                    )
                    for r in rows
                ]
        with self._sqlite_conn() as conn:
            if clean_ws is not None:
                rows = conn.execute(
                    "SELECT id, email, full_name, role, workspace_id, is_active, created_at FROM cae_users WHERE workspace_id = ? ORDER BY created_at ASC",
                    (clean_ws,),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT id, email, full_name, role, workspace_id, is_active, created_at FROM cae_users ORDER BY created_at ASC"
                ).fetchall()
            return [
                _serialize_user_dict(
                    user_id=r["id"],
                    email=r["email"],
                    full_name=r["full_name"],
                    role=r["role"],
                    workspace_id=r["workspace_id"],
                    is_active=bool(r["is_active"]),
                    created_at=r["created_at"],
                )
                for r in rows
            ]

    def find_user_by_email(self, email: str, workspace_id: Optional[str] = None) -> Optional[Dict[str, Any]]:
        normalized = (email or "").strip().lower()
        if not normalized:
            return None
        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                stmt = select(User).where(User.email == normalized)
                if workspace_id is not None:
                    stmt = stmt.where(User.workspace_id == workspace_id)
                user = session.execute(stmt).scalar_one_or_none()
                if user is None:
                    return None
                return _serialize_user_dict(
                    user_id=user.id,
                    email=user.email,
                    full_name=user.full_name,
                    role=user.role,
                    workspace_id=user.workspace_id,
                    is_active=user.is_active,
                    created_at=user.created_at,
                )
        with self._sqlite_conn() as conn:
            if workspace_id is not None:
                row = conn.execute(
                    "SELECT id, email, full_name, role, workspace_id, is_active, created_at FROM cae_users WHERE email = ? AND workspace_id = ?",
                    (normalized, workspace_id),
                ).fetchone()
            else:
                row = conn.execute(
                    "SELECT id, email, full_name, role, workspace_id, is_active, created_at FROM cae_users WHERE email = ?",
                    (normalized,),
                ).fetchone()
            if row is None:
                return None
            return _serialize_user_dict(
                user_id=row["id"],
                email=row["email"],
                full_name=row["full_name"],
                role=row["role"],
                workspace_id=row["workspace_id"],
                is_active=bool(row["is_active"]),
                created_at=row["created_at"],
            )

    def update_user_role(
        self,
        *,
        user_id: str,
        new_role: str,
        actor: Dict[str, Any],
        workspace_id: Optional[str] = None,
        ip_address: str = "local",
    ) -> Dict[str, Any]:
        clean_role = (new_role or "").strip().lower()
        if clean_role not in VALID_ROLES:
            raise SecurityError(422, f"Role must be one of: {', '.join(VALID_ROLES)}.")

        target_ws = (workspace_id if workspace_id is not None else actor.get("workspace_id") or "").strip()

        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                user = session.get(User, user_id)
                if user is None or (target_ws and user.workspace_id != target_ws):
                    raise SecurityError(404, "User not found in workspace", code="USER_NOT_FOUND")
                previous_role = user.role
                user.role = clean_role
                session.commit()
                user_dict = _serialize_user_dict(
                    user_id=user.id,
                    email=user.email,
                    full_name=user.full_name,
                    role=user.role,
                    workspace_id=user.workspace_id,
                    is_active=user.is_active,
                    created_at=user.created_at,
                )
        else:
            with self._sqlite_conn() as conn:
                row = conn.execute(
                    "SELECT id, email, full_name, role, workspace_id, is_active, created_at FROM cae_users WHERE id = ?",
                    (user_id,),
                ).fetchone()
                if row is None or (target_ws and str(row["workspace_id"]) != target_ws):
                    raise SecurityError(404, "User not found in workspace", code="USER_NOT_FOUND")
                previous_role = row["role"]
                conn.execute("UPDATE cae_users SET role = ? WHERE id = ?", (clean_role, user_id))
                user_dict = _serialize_user_dict(
                    user_id=row["id"],
                    email=row["email"],
                    full_name=row["full_name"],
                    role=clean_role,
                    workspace_id=row["workspace_id"],
                    is_active=bool(row["is_active"]),
                    created_at=row["created_at"],
                )

        self.record_audit(
            actor_email=actor.get("email", "local-workstation"),
            actor_role=actor.get("role", "admin"),
            workspace_id=user_dict["workspace_id"],
            action="rbac.update_role",
            resource=f"user:{user_dict['email']}",
            status="allowed",
            detail={"previous_role": previous_role, "new_role": clean_role},
            ip_address=ip_address,
        )
        return user_dict

    def set_user_active(
        self,
        *,
        user_id: str,
        is_active: bool,
        actor: Dict[str, Any],
        workspace_id: Optional[str] = None,
        ip_address: str = "local",
    ) -> Dict[str, Any]:
        if actor.get("sub") == user_id and not is_active:
            raise SecurityError(400, "Administrators cannot deactivate their own active account.")

        target_ws = (workspace_id if workspace_id is not None else actor.get("workspace_id") or "").strip()

        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                user = session.get(User, user_id)
                if user is None or (target_ws and user.workspace_id != target_ws):
                    raise SecurityError(404, "User not found in workspace", code="USER_NOT_FOUND")
                user.is_active = bool(is_active)
                session.commit()
                user_dict = _serialize_user_dict(
                    user_id=user.id,
                    email=user.email,
                    full_name=user.full_name,
                    role=user.role,
                    workspace_id=user.workspace_id,
                    is_active=user.is_active,
                    created_at=user.created_at,
                )
        else:
            with self._sqlite_conn() as conn:
                row = conn.execute(
                    "SELECT id, email, full_name, role, workspace_id, is_active, created_at FROM cae_users WHERE id = ?",
                    (user_id,),
                ).fetchone()
                if row is None or (target_ws and str(row["workspace_id"]) != target_ws):
                    raise SecurityError(404, "User not found in workspace", code="USER_NOT_FOUND")
                conn.execute(
                    "UPDATE cae_users SET is_active = ? WHERE id = ?",
                    (1 if is_active else 0, user_id),
                )
                user_dict = _serialize_user_dict(
                    user_id=row["id"],
                    email=row["email"],
                    full_name=row["full_name"],
                    role=row["role"],
                    workspace_id=row["workspace_id"],
                    is_active=bool(is_active),
                    created_at=row["created_at"],
                )

        if not is_active:
            self._revoke_all_user_tokens(user_id)

        self.record_audit(
            actor_email=actor.get("email", "local-workstation"),
            actor_role=actor.get("role", "admin"),
            workspace_id=user_dict["workspace_id"],
            action="rbac.set_user_active",
            resource=f"user:{user_dict['email']}",
            status="allowed",
            detail={"is_active": bool(is_active)},
            ip_address=ip_address,
        )
        return user_dict

    def admin_reset_password(
        self,
        *,
        user_id: str,
        new_password: str,
        actor: Dict[str, Any],
        ip_address: str = "local",
    ) -> Dict[str, Any]:
        if actor.get("role") != "admin":
            raise SecurityError(403, "Administrator privileges are required to reset a user password.")
        try:
            new_hash = hash_password(new_password)
        except ValueError as exc:
            raise SecurityError(422, str(exc)) from exc

        actor_ws = str(actor.get("workspace_id") or "ws-default")
        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                user = session.get(User, user_id)
                if user is None or user.workspace_id != actor_ws:
                    raise SecurityError(404, "User not found in your workspace.")
                user.password_hash = new_hash
                session.commit()
                email = user.email
                ws_id = user.workspace_id
        else:
            with self._sqlite_conn() as conn:
                row = conn.execute(
                    "SELECT id, email, workspace_id FROM cae_users WHERE id = ?",
                    (user_id,),
                ).fetchone()
                if row is None or str(row["workspace_id"]) != actor_ws:
                    raise SecurityError(404, "User not found in your workspace.")
                conn.execute("UPDATE cae_users SET password_hash = ? WHERE id = ?", (new_hash, user_id))
                email = row["email"]
                ws_id = row["workspace_id"]

        self._revoke_all_user_tokens(user_id)
        self.record_audit(
            actor_email=actor.get("email", "local-workstation"),
            actor_role=actor.get("role", "admin"),
            workspace_id=ws_id,
            action="rbac.admin_reset_password",
            resource=f"user:{email}",
            status="allowed",
            detail={"target_user_id": user_id, "tokens_revoked": True},
            ip_address=ip_address,
        )
        return {
            "user_id": user_id,
            "email": email,
            "workspace_id": ws_id,
            "password_reset": True,
            "tokens_revoked": True,
        }

    def change_password(
        self,
        *,
        actor: Dict[str, Any],
        current_password: str,
        new_password: str,
        ip_address: str = "local",
    ) -> Dict[str, Any]:
        if not actor.get("authenticated") or not actor.get("sub"):
            raise SecurityError(401, "An authenticated user session is required to change password.")
        try:
            new_hash = hash_password(new_password)
        except ValueError as exc:
            raise SecurityError(422, str(exc)) from exc

        user_id = str(actor["sub"])
        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                user = session.get(User, user_id)
                if user is None or not user.is_active:
                    raise SecurityError(404, "Active user account not found.")
                if not verify_password(current_password, user.password_hash):
                    raise SecurityError(401, "Current password is incorrect.")
                user.password_hash = new_hash
                session.commit()
                email = user.email
                ws_id = user.workspace_id
        else:
            with self._sqlite_conn() as conn:
                row = conn.execute(
                    "SELECT id, email, workspace_id, password_hash, is_active FROM cae_users WHERE id = ?",
                    (user_id,),
                ).fetchone()
                if row is None or not bool(row["is_active"]):
                    raise SecurityError(404, "Active user account not found.")
                if not verify_password(current_password, row["password_hash"]):
                    raise SecurityError(401, "Current password is incorrect.")
                conn.execute("UPDATE cae_users SET password_hash = ? WHERE id = ?", (new_hash, user_id))
                email = row["email"]
                ws_id = row["workspace_id"]

        self._revoke_all_user_tokens(user_id)
        self.record_audit(
            actor_email=email,
            actor_role=actor.get("role", "engineer"),
            workspace_id=ws_id,
            action="auth.change_password",
            resource=f"user:{email}",
            status="allowed",
            ip_address=ip_address,
        )
        return {"email": email, "workspace_id": ws_id, "password_updated": True, "tokens_revoked": True}

    def resolve_actor(
        self,
        authorization_header: Optional[str],
        *,
        require_role: Optional[str] = None,
    ) -> Dict[str, Any]:
        token = None
        if authorization_header and authorization_header.lower().startswith("bearer "):
            token = authorization_header[7:].strip()

        if token:
            actor = self.verify_access_token(token)
        elif self.auth_mode() == "enforced":
            raise SecurityError(401, "Authentication required (NASEER_AUTH_MODE=enforced). Please sign in.")
        else:
            actor = {
                "sub": "local-workstation",
                "email": "local-workstation@naseer.local",
                "full_name": "Local Workstation Engineer",
                "role": "admin",
                "workspace_id": "ws-default",
                "authenticated": False,
            }

        if require_role:
            needed = ROLE_RANK.get(require_role, 99)
            actual = ROLE_RANK.get(actor.get("role", "viewer"), 0)
            if actual < needed:
                raise SecurityError(
                    403,
                    f"Insufficient role privileges: requires '{require_role}', current role is '{actor.get('role')}'.",
                )
        return actor

    def record_audit(
        self,
        *,
        actor_email: str,
        actor_role: str,
        action: str,
        resource: str,
        status: str = "allowed",
        detail: Optional[Dict[str, Any]] = None,
        workspace_id: str = "ws-default",
        ip_address: str = "local",
    ) -> Dict[str, Any]:
        payload_json = json.dumps(detail or {}, sort_keys=True, separators=(",", ":"), default=str)
        created = _utcnow()

        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                last = session.execute(select(AuditLog).order_by(AuditLog.id.desc()).limit(1)).scalar_one_or_none()
                prev_hash = last.entry_hash if last is not None else "GENESIS"
                chain_material = (
                    f"{prev_hash}|{created.isoformat()}|{actor_email}|{actor_role}|{workspace_id}|"
                    f"{action}|{resource}|{status}|{payload_json}"
                ).encode("utf-8")
                entry_hash = hashlib.sha256(chain_material).hexdigest()
                entry = AuditLog(
                    actor_email=actor_email[:255],
                    actor_role=actor_role[:32],
                    workspace_id=workspace_id[:64],
                    action=action[:96],
                    resource=resource[:255],
                    status=status[:32],
                    detail_json=payload_json,
                    ip_address=(ip_address or "local")[:64],
                    prev_hash=prev_hash,
                    entry_hash=entry_hash,
                    created_at=created,
                )
                session.add(entry)
                session.commit()
                session.refresh(entry)
                return _serialize_audit_dict(
                    entry_id=entry.id,
                    actor_email=entry.actor_email,
                    actor_role=entry.actor_role,
                    workspace_id=entry.workspace_id,
                    action=entry.action,
                    resource=entry.resource,
                    status=entry.status,
                    detail_json=entry.detail_json,
                    ip_address=entry.ip_address,
                    prev_hash=entry.prev_hash,
                    entry_hash=entry.entry_hash,
                    created_at=entry.created_at,
                )

        with self._sqlite_conn() as conn:
            last = conn.execute("SELECT entry_hash FROM cae_audit_logs ORDER BY id DESC LIMIT 1").fetchone()
            prev_hash = str(last["entry_hash"]) if last is not None else "GENESIS"
            chain_material = (
                f"{prev_hash}|{created.isoformat()}|{actor_email}|{actor_role}|{workspace_id}|"
                f"{action}|{resource}|{status}|{payload_json}"
            ).encode("utf-8")
            entry_hash = hashlib.sha256(chain_material).hexdigest()
            cur = conn.execute(
                """
                INSERT INTO cae_audit_logs
                    (actor_email, actor_role, workspace_id, action, resource, status, detail_json, ip_address, prev_hash, entry_hash, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    actor_email[:255],
                    actor_role[:32],
                    workspace_id[:64],
                    action[:96],
                    resource[:255],
                    status[:32],
                    payload_json,
                    (ip_address or "local")[:64],
                    prev_hash,
                    entry_hash,
                    created.isoformat(),
                ),
            )
            return _serialize_audit_dict(
                entry_id=int(cur.lastrowid or 0),
                actor_email=actor_email[:255],
                actor_role=actor_role[:32],
                workspace_id=workspace_id[:64],
                action=action[:96],
                resource=resource[:255],
                status=status[:32],
                detail_json=payload_json,
                ip_address=(ip_address or "local")[:64],
                prev_hash=prev_hash,
                entry_hash=entry_hash,
                created_at=created,
            )

    def list_audit_logs(self, limit: int = 100, workspace_id: Optional[str] = None) -> List[Dict[str, Any]]:
        safe_limit = max(1, min(int(limit), 500))
        clean_ws = (workspace_id or "").strip() if workspace_id is not None else None
        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                stmt = select(AuditLog)
                if clean_ws is not None:
                    stmt = stmt.where(AuditLog.workspace_id == clean_ws)
                rows = (
                    session.execute(stmt.order_by(AuditLog.id.desc()).limit(safe_limit))
                    .scalars()
                    .all()
                )
                return [
                    _serialize_audit_dict(
                        entry_id=r.id,
                        actor_email=r.actor_email,
                        actor_role=r.actor_role,
                        workspace_id=r.workspace_id,
                        action=r.action,
                        resource=r.resource,
                        status=r.status,
                        detail_json=r.detail_json,
                        ip_address=r.ip_address,
                        prev_hash=r.prev_hash,
                        entry_hash=r.entry_hash,
                        created_at=r.created_at,
                    )
                    for r in rows
                ]
        with self._sqlite_conn() as conn:
            if clean_ws is not None:
                rows = conn.execute(
                    """
                    SELECT id, actor_email, actor_role, workspace_id, action, resource, status,
                           detail_json, ip_address, prev_hash, entry_hash, created_at
                    FROM cae_audit_logs WHERE workspace_id = ? ORDER BY id DESC LIMIT ?
                    """,
                    (clean_ws, safe_limit),
                ).fetchall()
            else:
                rows = conn.execute(
                    """
                    SELECT id, actor_email, actor_role, workspace_id, action, resource, status,
                           detail_json, ip_address, prev_hash, entry_hash, created_at
                    FROM cae_audit_logs ORDER BY id DESC LIMIT ?
                    """,
                    (safe_limit,),
                ).fetchall()
            return [
                _serialize_audit_dict(
                    entry_id=r["id"],
                    actor_email=r["actor_email"],
                    actor_role=r["actor_role"],
                    workspace_id=r["workspace_id"],
                    action=r["action"],
                    resource=r["resource"],
                    status=r["status"],
                    detail_json=r["detail_json"],
                    ip_address=r["ip_address"],
                    prev_hash=r["prev_hash"],
                    entry_hash=r["entry_hash"],
                    created_at=r["created_at"],
                )
                for r in rows
            ]


class ProductionConfigError(RuntimeError):
    """Raised on startup when NASEER_ENV=production violates mandatory security invariants."""

    def __init__(self, failures: List[str]) -> None:
        self.failures = list(failures)
        joined = "; ".join(self.failures)
        super().__init__(f"Production configuration failed safety validation: {joined}")


_WEAK_SECRET_MARKERS = (
    "change-me",
    "changeme",
    "replace-me",
    "placeholder",
    "dev-secret",
    "test-secret",
    "naseer-dev",
    "default-secret",
    "supersecret",
    "your-secret",
    "example",
)


def _normalize_secret_for_marker_scan(value: str) -> str:
    """Lower-case and drop separators so CHANGE_ME / change-me / 'change me' all hit the same marker."""
    return re.sub(r"[\s_\-.]+", "", value.lower())


_WEAK_SECRET_MARKERS_NORMALIZED = tuple(_normalize_secret_for_marker_scan(m) for m in _WEAK_SECRET_MARKERS)


def _looks_like_placeholder_secret(value: str) -> bool:
    normalized = _normalize_secret_for_marker_scan(value)
    return any(marker in normalized for marker in _WEAK_SECRET_MARKERS_NORMALIZED)


_PRODUCTION_SECRET_ENV_VARS = (
    "POSTGRES_PASSWORD",
    "REDIS_PASSWORD",
    "MINIO_ROOT_PASSWORD",
    "NASEER_S3_SECRET_KEY",
    "NASEER_METRICS_TOKEN",
    "NASEER_ADMIN_PASSCODE",
)


def validate_production_config(env: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
    """Validate mandatory production security invariants when NASEER_ENV=production.

    Checks:
      1. NASEER_JWT_SECRET must be >= 32 chars and free of weak/placeholder strings.
      2. NASEER_AUTH_MODE must be strictly 'enforced' (never 'local_open').
      3. NASEER_ALLOWED_ORIGINS must be explicitly configured and never contain wildcard '*'.

    Returns a summary dict when valid (or when not in production mode).
    Raises ProductionConfigError listing every failed check in production mode.
    """
    source = os.environ if env is None else env
    env_name = str(source.get("NASEER_ENV") or "").strip().lower()
    if env_name != "production":
        return {"env": env_name or "development", "enforced_checks": False, "valid": True}

    failures: List[str] = []

    jwt_secret = str(source.get("NASEER_JWT_SECRET") or "").strip()
    jwt_lower = jwt_secret.lower()
    if len(jwt_secret) < 32:
        failures.append("NASEER_JWT_SECRET must be set and at least 32 characters long in production.")
    elif _looks_like_placeholder_secret(jwt_secret) or len(set(jwt_secret)) < 8:
        failures.append(
            "NASEER_JWT_SECRET appears to be a weak, repeated, or placeholder value; generate a high-entropy secret."
        )

    for secret_name in _PRODUCTION_SECRET_ENV_VARS:
        secret_value = str(source.get(secret_name) or "").strip()
        if secret_value and _looks_like_placeholder_secret(secret_value):
            failures.append(f"{secret_name} still holds a placeholder value; generate a real secret.")

    auth_mode = str(source.get("NASEER_AUTH_MODE") or "local_open").strip().lower()
    if auth_mode != "enforced":
        failures.append(
            f"NASEER_AUTH_MODE must be 'enforced' in production (got '{auth_mode or 'unset'}')."
        )

    raw_origins = str(source.get("NASEER_ALLOWED_ORIGINS") or "").strip()
    origins = [o.strip() for o in raw_origins.split(",") if o.strip()]
    if not origins:
        failures.append("NASEER_ALLOWED_ORIGINS must be explicitly configured in production.")
    elif any(o == "*" or "*" in o for o in origins):
        failures.append("NASEER_ALLOWED_ORIGINS must not contain wildcard '*' in production.")

    if failures:
        raise ProductionConfigError(failures)

    return {
        "env": "production",
        "enforced_checks": True,
        "valid": True,
        "auth_mode": auth_mode,
        "origins_count": len(origins),
    }

