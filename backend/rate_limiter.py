"""Commercial Sliding-Window API Rate Limiter (Directive 12).

Uses Redis sorted sets when Redis is reachable, with an automatic thread-safe
in-memory sliding-window fallback when Redis is unavailable or in unit tests.
"""

from __future__ import annotations

import math
import os
import sys
import threading
import time
import uuid
from collections import deque
from dataclasses import dataclass
from typing import Any, Callable, Deque, Dict, Optional

try:
    import redis as redis_lib
except ImportError:  # pragma: no cover - bare Python environments
    redis_lib = None  # type: ignore[assignment]


DEFAULT_WINDOW_SECONDS = 60

DEFAULT_BUCKET_LIMITS: Dict[str, int] = {
    "auth": 15,
    "compute": 30,
    "api": 240,
}

_AUTH_PATHS = {
    "/api/enterprise/auth/login",
    "/api/enterprise/auth/register",
    "/api/enterprise/auth/bootstrap",
    "/api/enterprise/auth/change-password",
}

_COMPUTE_EXACT_PATHS = {
    "/api/run-simulation",
    "/api/parametric-sweep",
    "/api/mesh-generate",
    "/api/mesh-study",
    "/api/vv/run",
    "/api/cad/extract-fluid",
    "/api/cad/prepare-assembly",
    "/api/optimization/studies",
    "/api/optimization/adjoint",
    "/api/surrogate/train",
}

_EXEMPT_PATHS = {
    "/api/health",
    "/api/health/ready",
    "/api/metrics",
}


@dataclass(frozen=True)
class RateLimitDecision:
    allowed: bool
    bucket: str
    limit: int
    remaining: int
    retry_after_sec: int
    backend: str


def _parse_positive_int(raw: Optional[str], default: int) -> int:
    if raw is None or not str(raw).strip():
        return default
    try:
        parsed = int(str(raw).strip())
        return parsed if parsed > 0 else default
    except ValueError:
        return default


def resolve_bucket_limits() -> Dict[str, int]:
    """Read live per-minute bucket limits from environment variables."""
    return {
        "auth": _parse_positive_int(os.getenv("NASEER_RATE_LIMIT_AUTH_PER_MIN"), DEFAULT_BUCKET_LIMITS["auth"]),
        "compute": _parse_positive_int(
            os.getenv("NASEER_RATE_LIMIT_COMPUTE_PER_MIN"), DEFAULT_BUCKET_LIMITS["compute"]
        ),
        "api": _parse_positive_int(os.getenv("NASEER_RATE_LIMIT_API_PER_MIN"), DEFAULT_BUCKET_LIMITS["api"]),
    }


def is_rate_limit_enabled() -> bool:
    """Determine whether HTTP rate limiting middleware is active."""
    explicit = os.getenv("NASEER_RATE_LIMIT_ENABLED")
    if explicit is not None and explicit.strip() != "":
        return explicit.strip().lower() in {"1", "true", "yes", "on"}
    if os.getenv("PYTEST_CURRENT_TEST") or os.getenv("UNITTEST") or "unittest" in sys.modules:
        return False
    return True


def classify_rate_limit_bucket(method: str, path: str) -> Optional[str]:
    """Classify an HTTP request into a rate-limit bucket, or None if exempt."""
    upper_method = (method or "GET").upper()
    if upper_method == "OPTIONS":
        return None
    clean_path = (path or "").split("?")[0].rstrip("/") or "/"
    if clean_path in _EXEMPT_PATHS or not clean_path.startswith("/api/"):
        return None
    if clean_path in _AUTH_PATHS and upper_method == "POST":
        return "auth"
    if upper_method == "POST":
        if clean_path in _COMPUTE_EXACT_PATHS:
            return "compute"
        if clean_path.startswith("/api/jobs/") and (
            clean_path.endswith("/resume") or clean_path.endswith("/diagnostics/apply-fix")
        ):
            return "compute"
        if clean_path.startswith("/api/optimization/studies/") and clean_path.endswith("/verify-best"):
            return "compute"
        if clean_path.startswith("/api/surrogate/") and clean_path.endswith(("/verify", "/verify-point")):
            return "compute"
    return "api"


class SlidingWindowRateLimiter:
    """Thread-safe sliding-window rate limiter with Redis primary + in-memory fallback."""

    def __init__(
        self,
        *,
        window_seconds: int = DEFAULT_WINDOW_SECONDS,
        redis_client_factory: Optional[Callable[[], Any]] = None,
        limits_override: Optional[Dict[str, int]] = None,
    ) -> None:
        self.window_seconds = max(1, int(window_seconds))
        self._redis_client_factory = redis_client_factory
        self._limits_override = dict(limits_override) if limits_override else None
        self._lock = threading.Lock()
        self._memory_windows: Dict[str, Deque[float]] = {}
        self._max_memory_keys = 10000

    def get_limit(self, bucket: str) -> int:
        if self._limits_override and bucket in self._limits_override:
            return max(1, int(self._limits_override[bucket]))
        limits = resolve_bucket_limits()
        return max(1, int(limits.get(bucket, DEFAULT_BUCKET_LIMITS["api"])))

    def reset(self) -> None:
        """Clear in-memory rate limit state (useful for deterministic testing)."""
        with self._lock:
            self._memory_windows.clear()

    def check(self, bucket: str, client_key: str, *, now: Optional[float] = None) -> RateLimitDecision:
        limit = self.get_limit(bucket)
        now_ts = time.time() if now is None else float(now)

        # Try Redis sliding window first if factory is provided
        if self._redis_client_factory is not None:
            decision = self._check_redis(bucket, client_key, limit, now_ts)
            if decision is not None:
                return decision

        return self._check_memory(bucket, client_key, limit, now_ts)

    def _check_redis(self, bucket: str, client_key: str, limit: int, now_ts: float) -> Optional[RateLimitDecision]:
        client = None
        try:
            client = self._redis_client_factory()
            if client is None:
                return None
            key = f"naseer:ratelimit:{bucket}:{client_key}"
            cutoff = now_ts - self.window_seconds
            pipe = client.pipeline()
            pipe.zremrangebyscore(key, 0, cutoff)
            pipe.zcard(key)
            _, current_count = pipe.execute()
            current_count = int(current_count or 0)
            if current_count >= limit:
                oldest = client.zrange(key, 0, 0, withscores=True)
                retry_after = self.window_seconds
                if oldest:
                    oldest_ts = float(oldest[0][1])
                    retry_after = max(1, int(math.ceil(self.window_seconds - (now_ts - oldest_ts))))
                return RateLimitDecision(
                    allowed=False,
                    bucket=bucket,
                    limit=limit,
                    remaining=0,
                    retry_after_sec=retry_after,
                    backend="redis",
                )
            member = f"{now_ts:.6f}:{uuid.uuid4().hex[:8]}"
            pipe2 = client.pipeline()
            pipe2.zadd(key, {member: now_ts})
            pipe2.expire(key, self.window_seconds + 5)
            pipe2.execute()
            remaining = max(0, limit - (current_count + 1))
            return RateLimitDecision(
                allowed=True,
                bucket=bucket,
                limit=limit,
                remaining=remaining,
                retry_after_sec=0,
                backend="redis",
            )
        except Exception:
            return None
        finally:
            if client is not None:
                try:
                    client.close()
                except Exception:
                    pass

    def _check_memory(self, bucket: str, client_key: str, limit: int, now_ts: float) -> RateLimitDecision:
        key = f"{bucket}:{client_key}"
        cutoff = now_ts - self.window_seconds
        with self._lock:
            # Periodic opportunistic eviction to bound memory growth
            if len(self._memory_windows) > self._max_memory_keys:
                stale_keys = [
                    k for k, dq in self._memory_windows.items() if not dq or dq[-1] <= cutoff
                ]
                for sk in stale_keys:
                    self._memory_windows.pop(sk, None)

            dq = self._memory_windows.get(key)
            if dq is None:
                dq = deque()
                self._memory_windows[key] = dq

            while dq and dq[0] <= cutoff:
                dq.popleft()

            if len(dq) >= limit:
                oldest_ts = dq[0]
                retry_after = max(1, int(math.ceil(self.window_seconds - (now_ts - oldest_ts))))
                return RateLimitDecision(
                    allowed=False,
                    bucket=bucket,
                    limit=limit,
                    remaining=0,
                    retry_after_sec=retry_after,
                    backend="memory",
                )

            dq.append(now_ts)
            remaining = max(0, limit - len(dq))
            return RateLimitDecision(
                allowed=True,
                bucket=bucket,
                limit=limit,
                remaining=remaining,
                retry_after_sec=0,
                backend="memory",
            )
