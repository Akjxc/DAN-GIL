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
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, TypeAdapter, model_validator

from backend.restrictions import Restriction, known_edge_ids

TTL = timedelta(hours=2)
RETENTION_TTL = timedelta(hours=24)
REPORT_REASONS = ("폐쇄", "고장", "공사", "침수")
LIMIT = 10
UNVERIFIED = "실시간 통제 제보를 확인하지 못했습니다. 현장 통행 가능 여부를 확인해 주세요."


class ReportTarget(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)
    target_type: Literal["node", "edge"]
    target_id: str = Field(min_length=1, max_length=200, strict=True)

    def known_target(self, graph):
        if self.target_type == "node":
            return self.target_id in graph
        return known_edge_ids(graph, [self.target_id])


class ReportRequest(ReportTarget):
    reason: Literal["폐쇄", "고장", "공사", "침수"]


class ResolveReportRequest(ReportTarget):
    reason: Literal["폐쇄", "고장", "공사", "침수"] | None = None


class Report(ReportRequest):
    id: str
    reported_at: AwareDatetime
    expires_at: AwareDatetime
    retained_until: AwareDatetime
    resolved_at: AwareDatetime | None = None
    status: Literal["active", "advisory", "resolved"] = "active"

    @model_validator(mode="before")
    @classmethod
    def legacy_retention(cls, data):
        if isinstance(data, dict) and "retained_until" not in data:
            return {**data, "retained_until": data.get("expires_at")}
        return data

    def is_blocking(self, now: datetime) -> bool:
        return self.resolved_at is None and self.expires_at > now

    def with_status(self, now: datetime) -> "Report":
        status = "resolved" if self.resolved_at else "active" if self.is_blocking(now) else "advisory"
        return self.model_copy(update={"status": status})

    def restriction(self) -> Restriction:
        return Restriction(target_type=self.target_type, target_id=self.target_id,
                           reason=self.reason, expires_at=self.expires_at)


def new_report(request, now):
    return Report(**request.model_dump(), id=uuid4().hex, reported_at=now,
                  expires_at=now + TTL, retained_until=now + RETENTION_TTL)


class ReportNotFound(Exception):
    pass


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

    @staticmethod
    def record_attempt(db, now, client):
        digest = hashlib.sha256(client.encode()).hexdigest()
        count, = db.execute("SELECT count(*) FROM attempts WHERE client=?", (digest,)).fetchone()
        if count >= LIMIT:
            raise RateLimited
        db.execute("INSERT INTO attempts VALUES (?, ?)", (digest, now.isoformat()))

    def register(self, request: ReportRequest, client: str) -> Report:
        key = (request.target_type, request.target_id, request.reason)
        with self.transaction() as (db, now):
            self.record_attempt(db, now, client)
            row = db.execute("SELECT payload FROM reports WHERE kind=? AND target=? AND reason=?",
                             key).fetchone()
            if row:
                report = Report.model_validate_json(row[0])
                if report.is_blocking(now):
                    return report.with_status(now)
            report = new_report(request, now)
            db.execute("INSERT OR REPLACE INTO reports VALUES (?, ?, ?, ?, ?)",
                       (*key, report.retained_until.isoformat(), report.model_dump_json()))
            return report

    def resolve(self, request: ResolveReportRequest, client: str) -> list[Report]:
        updated = []
        with self.transaction() as (db, now):
            self.record_attempt(db, now, client)
            rows = db.execute("""SELECT rowid, payload FROM reports WHERE kind=? AND target=?
                                 AND (? IS NULL OR reason=?) ORDER BY rowid""",
                              (request.target_type, request.target_id, request.reason, request.reason))
            for rowid, payload in rows.fetchall():
                report = Report.model_validate_json(payload)
                if report.resolved_at is None and report.retained_until > now:
                    report = report.model_copy(update={"resolved_at": now, "status": "resolved"})
                    db.execute("UPDATE reports SET payload=? WHERE rowid=?", (report.model_dump_json(), rowid))
                    updated.append(report)
        # Commit the attempt even when there was no match.
        if not updated:
            raise ReportNotFound
        return updated

    def recent(self) -> list[Report]:
        with self.transaction() as (db, now):
            reports = (Report.model_validate_json(payload) for payload, in
                       db.execute("SELECT payload FROM reports ORDER BY rowid"))
            return [r.with_status(now) for r in reports if r.retained_until > now]

    def active(self) -> list[Report]:
        return [r for r in self.recent() if r.status == "active"]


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
            if path == "/api/reports/resolve" and response.status_code == 404:
                raise ReportNotFound
            if response.status_code != 200:
                raise StoreUnavailable
            if path == "/api/reports/resolve":
                reports = TypeAdapter(list[Report]).validate_json(response.content)
                if not reports or any(r.resolved_at is None or r.target_type != body["target_type"]
                                      or r.target_id != body["target_id"]
                                      or (body["reason"] and r.reason != body["reason"]) for r in reports):
                    raise StoreUnavailable
                return [r.model_copy(update={"status": "resolved"}) for r in reports]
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

    def resolve(self, request: ResolveReportRequest, client: str) -> list[Report]:
        return self.send("POST", "/api/reports/resolve", body=request.model_dump(), client=client)

    def recent(self) -> list[Report]:
        return self.send("GET", "/api/blocks")

    def active(self) -> list[Report]:
        return self.send("GET", "/api/blocks?active_only=true")


RATE_LIMITED = "RATE_LIMITED"
EPOCH = datetime(1970, 1, 1, tzinfo=UTC)

# Each script is one atomic Redis command. Expired reports are purged inside the script;
# report keys never get a TTL so an active report can not vanish early.
PURGE_LUA = """
local now = tonumber(ARGV[1])
local stale = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', now)
for _, field in ipairs(stale) do
  redis.call('HDEL', KEYS[1], field)
  redis.call('ZREM', KEYS[3], field)
  redis.call('HDEL', KEYS[4], field)
end
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)
redis.call('ZREMRANGEBYSCORE', KEYS[3], '-inf', now)
"""
WRITE_LUA = PURGE_LUA + """
redis.call('ZREMRANGEBYSCORE', KEYS[5], '-inf', now - tonumber(ARGV[5]))
if redis.call('ZCARD', KEYS[5]) >= tonumber(ARGV[4]) then return 'RATE_LIMITED' end
redis.call('ZADD', KEYS[5], now, ARGV[2])
redis.call('PEXPIRE', KEYS[5], 65000)
"""
REGISTER_LUA = WRITE_LUA + """
local field = ARGV[3]
if redis.call('ZSCORE', KEYS[3], field) and redis.call('HEXISTS', KEYS[4], field) == 0 then
  return redis.call('HGET', KEYS[1], field)
end
redis.call('HSET', KEYS[1], field, ARGV[6])
redis.call('HDEL', KEYS[4], field)
redis.call('ZADD', KEYS[2], ARGV[7], field)
redis.call('ZADD', KEYS[3], ARGV[8], field)
return ARGV[6]
"""
RESOLVE_LUA = WRITE_LUA + """
local out = {}
for i = 6, #ARGV do
  local field = ARGV[i]
  if redis.call('HEXISTS', KEYS[1], field) == 1 and redis.call('HEXISTS', KEYS[4], field) == 0 then
    redis.call('ZREM', KEYS[3], field)
    redis.call('HSET', KEYS[4], field, ARGV[3])
    out[#out + 1] = {field, redis.call('HGET', KEYS[1], field), ARGV[3]}
  end
end
return out
"""
ACTIVE_LUA = PURGE_LUA + """
local out = {}
local z = redis.call('ZRANGE', KEYS[2], 0, -1, 'WITHSCORES')
for i = 1, #z, 2 do
  local field = z[i]
  local payload = redis.call('HGET', KEYS[1], field)
  if not payload then return redis.error_reply('missing report payload') end
  out[#out + 1] = {field, z[i + 1], payload, redis.call('HGET', KEYS[4], field) or ''}
end
return out
"""


def milliseconds(stamp):
    return (stamp - EPOCH) // timedelta(milliseconds=1)


def report_field(target, reason=None):
    return json.dumps([target.target_type, target.target_id, reason or target.reason])


def check_rows(result, width):
    if not isinstance(result, list) or not all(
            isinstance(row, list) and len(row) == width and all(isinstance(x, str) for x in row)
            for row in result) or len({row[0] for row in result}) != len(result):
        raise StoreUnavailable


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
        return now, milliseconds(now)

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

    def keys(self):
        return [f"{self.prefix}reports:{key}" for key in ("data", "exp", "block", "resolved")]

    def write(self, script, client, now_ms, value, *extra):
        digest = hmac.digest(self.token.encode(), client.encode(), "sha256").hex()
        keys = [*self.keys(), f"{self.prefix}attempts:{digest}"]
        result = self.evaluate(script, keys, [now_ms, uuid4().hex, value, LIMIT, 60000, *extra])
        if result == RATE_LIMITED:
            raise RateLimited
        return result

    def register(self, request: ReportRequest, client: str) -> Report:
        now, now_ms = self.now()
        candidate = new_report(request, now)
        field = report_field(request)
        result = self.write(REGISTER_LUA, client, now_ms, field, candidate.model_dump_json(),
                            milliseconds(candidate.retained_until), milliseconds(candidate.expires_at))
        if not isinstance(result, str):
            raise StoreUnavailable
        try:
            report = Report.model_validate_json(result)
        except ValueError as exc:
            raise StoreUnavailable from exc
        if (report_field(report) != field or report.resolved_at is not None or
                milliseconds(report.expires_at) <= now_ms or report.retained_until < report.expires_at):
            raise StoreUnavailable
        return report.with_status(now)

    def resolve(self, request: ResolveReportRequest, client: str) -> list[Report]:
        now, now_ms = self.now()
        reasons = [request.reason] if request.reason else REPORT_REASONS
        fields = [report_field(request, reason) for reason in reasons]
        result = self.write(RESOLVE_LUA, client, now_ms, now.isoformat(), *fields)
        check_rows(result, 3)
        if not result:
            raise ReportNotFound
        reports = []
        try:
            for field, payload, stamp in result:
                report = Report.model_validate_json(payload)
                if (field not in fields or report_field(report) != field or stamp != now.isoformat()
                        or report.resolved_at is not None or milliseconds(report.retained_until) <= now_ms):
                    raise StoreUnavailable
                reports.append(report.model_copy(update={"resolved_at": now, "status": "resolved"}))
        except ValueError as exc:
            raise StoreUnavailable from exc
        return reports

    def recent(self) -> list[Report]:
        now, now_ms = self.now()
        result = self.evaluate(ACTIVE_LUA, self.keys(), [now_ms])
        check_rows(result, 4)
        reports = []
        try:
            for field, score, payload, stamp in result:
                report = Report.model_validate_json(payload)
                if (field != report_field(report) or int(score) != milliseconds(report.retained_until)
                        or int(score) <= now_ms or report.retained_until < report.expires_at
                        or report.resolved_at is not None):
                    raise StoreUnavailable
                if stamp:
                    resolved = datetime.fromisoformat(stamp)
                    if resolved.utcoffset() is None or not report.reported_at <= resolved <= now:
                        raise StoreUnavailable
                    report = report.model_copy(update={"resolved_at": resolved})
                reports.append(report.with_status(now))
        except (ValueError, OverflowError) as exc:
            raise StoreUnavailable from exc
        return reports

    def active(self) -> list[Report]:
        return [r for r in self.recent() if r.status == "active"]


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
