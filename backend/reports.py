"""Server-timed reports. File-backed workers share one SQLite transaction boundary."""

import hashlib
import hmac
import os
import sqlite3
from contextlib import closing, contextmanager
from datetime import UTC, datetime, timedelta
from functools import lru_cache
from pathlib import Path
from threading import Lock
from typing import Literal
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


def reports_disabled():
    return bool(os.getenv("VERCEL")) and not any(key in os.environ for key in (
        "DANGIL_REPORTS_DB", "DANGIL_REPORTS_URL", "DANGIL_REPORTS_TOKEN", "DANGIL_REPORTS_ORIGIN_TOKEN"))


@lru_cache(maxsize=1)
def local_store():
    return MemoryStore()


def get_store():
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
