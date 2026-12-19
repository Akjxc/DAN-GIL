"""Server-timed reports. File-backed workers share one SQLite transaction boundary."""

import hashlib
import hmac
import json
import os
import re
import sqlite3
from contextlib import closing, contextmanager
from datetime import UTC, datetime, timedelta
from functools import lru_cache
from pathlib import Path
from threading import Lock
from typing import Literal
from urllib.parse import urlsplit
from uuid import uuid4

import httpx
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, TypeAdapter

from backend.restrictions import Restriction, known_edge_ids

TTL = timedelta(hours=2)
LIMIT = 10
UNVERIFIED = "실시간 통제 제보를 확인하지 못했습니다. 현장 통행 가능 여부를 확인해 주세요."


class ReportRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)
    target_type: Literal["node", "edge"]
    target_id: str = Field(min_length=1, max_length=200, strict=True)
    reason: Literal["폐쇄", "고장", "공사", "침수"]

    def known_target(self, graph):
        if self.target_type == "node":
            return self.target_id in graph
        return known_edge_ids(graph, [self.target_id])


class Report(ReportRequest):
    id: str
    reported_at: AwareDatetime
    expires_at: AwareDatetime

    def restriction(self):
        return Restriction(**self.model_dump(exclude={"id", "reported_at"}))


class StoreUnavailable(Exception):
    pass


class RateLimited(Exception):
    pass


def utc_now():
    return datetime.now(UTC)


class SQLiteStore:
    def __init__(self, path, clock=None):
        self.path = path
        self.clock = clock or utc_now

    def connection(self):
        # Losing a mount must not silently create a fresh, empty database.
        return closing(sqlite3.connect(Path(self.path).as_uri() + "?mode=rw", uri=True, timeout=2))

    @contextmanager
    def transaction(self):
        try:
            with self.connection() as db, db:
                db.execute("BEGIN IMMEDIATE")
                now = self.clock()
                if now.utcoffset() is None:
                    raise StoreUnavailable
                stamp = now.astimezone(UTC).isoformat()
                db.execute("""CREATE TABLE IF NOT EXISTS reports (
                    kind TEXT, target TEXT, reason TEXT, expires TEXT, payload TEXT,
                    PRIMARY KEY (kind, target, reason))""")
                db.execute("CREATE TABLE IF NOT EXISTS attempts (client TEXT, submitted TEXT)")
                db.execute("DELETE FROM reports WHERE expires <= ?", (stamp,))
                db.execute("DELETE FROM attempts WHERE submitted <= ?",
                           ((now.astimezone(UTC) - timedelta(minutes=1)).isoformat(),))
                yield db, now.astimezone(UTC)
        except (sqlite3.Error, ValueError, OverflowError) as exc:
            raise StoreUnavailable from exc

    def register(self, request: ReportRequest, client: str) -> Report:
        key = (request.target_type, request.target_id, request.reason)
        digest = hashlib.sha256(client.encode()).hexdigest()
        with self.transaction() as (db, now):
            count, = db.execute("SELECT count(*) FROM attempts WHERE client=?", (digest,)).fetchone()
            if count >= LIMIT:
                raise RateLimited
            db.execute("INSERT INTO attempts VALUES (?, ?)", (digest, now.isoformat()))
            row = db.execute("SELECT payload FROM reports WHERE kind=? AND target=? AND reason=?",
                             key).fetchone()
            if row:
                return Report.model_validate_json(row[0])
            report = Report(**request.model_dump(), id=uuid4().hex,
                            reported_at=now, expires_at=now + TTL)
            db.execute("INSERT INTO reports VALUES (?, ?, ?, ?, ?)",
                       (*key, report.expires_at.isoformat(), report.model_dump_json()))
            return report

    def active(self) -> list[Report]:
        with self.transaction() as (db, _):
            return [Report.model_validate_json(payload) for payload, in
                    db.execute("SELECT payload FROM reports ORDER BY rowid")]


class MemoryStore(SQLiteStore):
    """One isolated database per local app/test, never shared across processes."""

    def __init__(self, clock=utc_now):
        super().__init__(":memory:", clock)
        self.db = sqlite3.connect(":memory:", check_same_thread=False)
        self.lock = Lock()

    @contextmanager
    def connection(self):
        with self.lock:
            yield self.db


class RemoteStore:
    """Forward only report operations to a trusted persistent DAN-GIL backend."""

    def __init__(self, url, token):
        try:
            origin = httpx.URL(url)
        except httpx.InvalidURL as exc:
            raise StoreUnavailable from exc
        if (origin.scheme != "https" or not origin.host or origin.userinfo or
                origin.path != "/" or origin.query or origin.fragment or not token):
            raise StoreUnavailable
        self.origin = origin
        self.token = token

    def send(self, method, path, *, body=None, client=None):
        headers = {"Authorization": f"Bearer {self.token}", "Cache-Control": "no-store"}
        if client:
            headers["X-Report-Client"] = hmac.digest(self.token.encode(), client.encode(), "sha256").hex()
        try:
            response = httpx.request(method, self.origin.join(path), headers=headers, json=body,
                                     timeout=3, follow_redirects=False, trust_env=False)
            if method == "POST" and response.status_code == 429:
                raise RateLimited
            if response.status_code != 200:
                raise StoreUnavailable
            if method == "GET":
                return TypeAdapter(list[Report]).validate_json(response.content)
            report = Report.model_validate_json(response.content)
            if report.model_dump(include=set(body)) != body:
                raise StoreUnavailable
            return report
        except (httpx.HTTPError, ValueError) as exc:
            raise StoreUnavailable from exc

    def register(self, request: ReportRequest, client: str) -> Report:
        return self.send("POST", "/api/reports", body=request.model_dump(), client=client)

    def active(self) -> list[Report]:
        return self.send("GET", "/api/blocks")


RATE_LIMITED = "RATE_LIMITED"
EPOCH = datetime(1970, 1, 1, tzinfo=UTC)

# Each script is one atomic Redis command. Expired reports are purged inside the script;
# report keys never get a TTL so an active report can not vanish early.
PURGE_LUA = """
local now = tonumber(ARGV[1])
local stale = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', now)
for _, field in ipairs(stale) do redis.call('HDEL', KEYS[1], field) end
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)
"""
REGISTER_LUA = PURGE_LUA + """
redis.call('ZREMRANGEBYSCORE', KEYS[3], '-inf', now - tonumber(ARGV[6]))
if redis.call('ZCARD', KEYS[3]) >= tonumber(ARGV[5]) then return 'RATE_LIMITED' end
redis.call('ZADD', KEYS[3], now, ARGV[4])
redis.call('PEXPIRE', KEYS[3], 65000)
local current = redis.call('HGET', KEYS[1], ARGV[3])
if current then return current end
redis.call('HSET', KEYS[1], ARGV[3], ARGV[7])
redis.call('ZADD', KEYS[2], ARGV[2], ARGV[3])
return ARGV[7]
"""
ACTIVE_LUA = PURGE_LUA + """
local out = {}
local z = redis.call('ZRANGE', KEYS[2], 0, -1, 'WITHSCORES')
for i = 1, #z, 2 do
  local field = z[i]
  local payload = redis.call('HGET', KEYS[1], field)
  if not payload then return redis.error_reply('missing report payload') end
  out[#out + 1] = {field, z[i + 1], payload}
end
return out
"""


class UpstashRedisStore:
    """Shared reports in Upstash Redis REST; one atomic EVAL per operation."""

    def __init__(self, url, token, prefix, clock=None):
        self.url = url
        self.token = token
        self.prefix = prefix
        self.clock = clock or utc_now

    def now(self):
        now = self.clock()
        if now.utcoffset() is None:
            raise StoreUnavailable
        now = now.astimezone(UTC)
        return now, (now - EPOCH) // timedelta(milliseconds=1)

    def evaluate(self, script, keys, args):
        command = ["EVAL", script, len(keys), *keys, *map(str, args)]
        headers = {"Authorization": f"Bearer {self.token}", "Content-Type": "application/json",
                   "Cache-Control": "no-store"}
        try:
            response = httpx.post(self.url, headers=headers, json=command, timeout=3,
                                  follow_redirects=False, trust_env=False)
            if response.status_code != 200:
                raise StoreUnavailable
            body = response.json()
        except (httpx.HTTPError, ValueError) as exc:
            raise StoreUnavailable from exc
        if not isinstance(body, dict) or "error" in body or "result" not in body:
            raise StoreUnavailable
        return body["result"]

    def register(self, request: ReportRequest, client: str) -> Report:
        now, now_ms = self.now()
        digest = hmac.digest(self.token.encode(), client.encode(), "sha256").hex()
        field = json.dumps([request.target_type, request.target_id, request.reason])
        candidate = Report(**request.model_dump(), id=uuid4().hex, reported_at=now,
                           expires_at=now + TTL)
        expires_ms = (candidate.expires_at - EPOCH) // timedelta(milliseconds=1)
        keys = [f"{self.prefix}reports:data", f"{self.prefix}reports:exp",
                f"{self.prefix}attempts:{digest}"]
        result = self.evaluate(REGISTER_LUA, keys, [
            now_ms, expires_ms, field, f"{now_ms}:{uuid4().hex}", LIMIT, 60000,
            candidate.model_dump_json()])
        if result == RATE_LIMITED:
            raise RateLimited
        if not isinstance(result, str):
            raise StoreUnavailable
        try:
            report = Report.model_validate_json(result)
        except ValueError as exc:
            raise StoreUnavailable from exc
        if (report.model_dump(include=set(request.model_dump())) != request.model_dump() or
                (report.expires_at.astimezone(UTC) - EPOCH) // timedelta(milliseconds=1) <= now_ms):
            raise StoreUnavailable
        return report

    def active(self) -> list[Report]:
        _, now_ms = self.now()
        result = self.evaluate(ACTIVE_LUA, [f"{self.prefix}reports:data", f"{self.prefix}reports:exp"],
                               [now_ms])
        if not isinstance(result, list) or not all(
                isinstance(item, list) and len(item) == 3 and all(isinstance(x, str) for x in item)
                for item in result):
            raise StoreUnavailable
        reports = []
        try:
            for field, score, payload in result:
                report = Report.model_validate_json(payload)
                expires_ms = (report.expires_at.astimezone(UTC) - EPOCH) // timedelta(milliseconds=1)
                if (field != json.dumps([report.target_type, report.target_id, report.reason]) or
                        int(score) != expires_ms or expires_ms <= now_ms):
                    raise StoreUnavailable
                reports.append(report)
        except ValueError as exc:
            raise StoreUnavailable from exc
        return reports


CONFLICTING = ("DANGIL_REPORTS_DB", "DANGIL_REPORTS_URL", "DANGIL_REPORTS_TOKEN",
               "DANGIL_REPORTS_ORIGIN_TOKEN")
UPSTASH = ("UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN")


def reports_disabled():
    return bool(os.getenv("VERCEL")) and not any(key in os.environ for key in CONFLICTING + UPSTASH)


def upstash_prefix():
    # Only deployment-controlled variables may pick the namespace, never a request.
    env = os.getenv("VERCEL_ENV")
    if env == "production":
        return "dangil:production:"
    branch = os.getenv("VERCEL_GIT_COMMIT_REF")
    if env != "preview" or not branch or re.search(r"[\s\x00-\x1f\x7f]", branch):
        raise StoreUnavailable
    if branch == "minjun":
        return "dangil:preview:minjun:"
    if re.fullmatch(r"[A-Za-z0-9._-]{1,64}", branch):
        return f"dangil:preview:{branch}:"
    return f"dangil:preview:ref:{hashlib.sha256(branch.encode()).hexdigest()[:16]}:"


def upstash_store():
    url = os.environ.get("UPSTASH_REDIS_REST_URL")
    token = os.environ.get("UPSTASH_REDIS_REST_TOKEN")
    if any(key in os.environ for key in CONFLICTING) or not url or not token:
        raise StoreUnavailable
    if re.search(r"[\s\x00-\x1f\x7f]", token) or re.search(r"[\s\x00-\x1f\x7f?#]", url):
        raise StoreUnavailable
    try:
        parts = urlsplit(url)
        parts.port
    except ValueError as exc:
        raise StoreUnavailable from exc
    if (parts.scheme != "https" or not parts.hostname or "@" in parts.netloc or
            parts.path not in ("", "/")):
        raise StoreUnavailable
    return UpstashRedisStore(f"https://{parts.netloc}/", token, upstash_prefix())


@lru_cache(maxsize=1)
def local_store():
    return MemoryStore()


def get_store():
    if any(key in os.environ for key in UPSTASH):
        return upstash_store()
    path = os.getenv("DANGIL_REPORTS_DB")
    url = os.getenv("DANGIL_REPORTS_URL")
    token = os.getenv("DANGIL_REPORTS_TOKEN")
    origin_token = os.getenv("DANGIL_REPORTS_ORIGIN_TOKEN")
    if url is not None or token is not None:
        if path is not None or origin_token is not None:
            raise StoreUnavailable
        return RemoteStore(url or "", token)
    if os.getenv("VERCEL") or (origin_token is not None and (not origin_token or not path)):
        raise StoreUnavailable
    if path is not None:
        if not Path(path).is_absolute():
            raise StoreUnavailable
        return SQLiteStore(path)
    if os.getenv("DANGIL_ENV", "local") != "local":
        raise StoreUnavailable
    return local_store()
