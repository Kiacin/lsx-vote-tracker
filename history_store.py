from contextlib import contextmanager
import json
import os
import sqlite3
import threading
import time
import requests

WINDOWS = (
    ("1h", 3600),
    ("3h", 3 * 3600),
    ("12h", 12 * 3600),
    ("24h", 24 * 3600),
)

DEFAULT_RETENTION_SEC = 48 * 3600


def _window_tolerance(window_sec):
    """Sai số cho phép khi tìm mốc lịch sử (tối đa 15 phút hoặc 15% độ dài khung)."""
    return min(900, int(window_sec * 0.15))


class HistoryStore:
    """Lưu chuỗi điểm theo thời gian bằng SQLite và hỗ trợ đồng bộ qua JSON."""

    def __init__(self, db_path, retention_sec=DEFAULT_RETENTION_SEC):
        self.db_path = db_path
        self.retention_sec = retention_sec
        self._lock = threading.Lock()
        self._init_db()

    @contextmanager
    def _connect(self):
        conn = sqlite3.connect(self.db_path, check_same_thread=False, timeout=15)
        try:
            conn.execute("PRAGMA journal_mode=WAL;")
            conn.execute("PRAGMA synchronous=NORMAL;")
            with conn:
                yield conn
        finally:
            conn.close()

    def _init_db(self):
        parent = os.path.dirname(os.path.abspath(self.db_path))
        if parent:
            os.makedirs(parent, exist_ok=True)
        with self._lock, self._connect() as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS snapshots (
                    event_id TEXT NOT NULL,
                    cid TEXT NOT NULL,
                    ts INTEGER NOT NULL,
                    points INTEGER NOT NULL,
                    PRIMARY KEY (event_id, cid, ts)
                )
                """
            )
            conn.execute(
                """
                CREATE INDEX IF NOT EXISTS idx_snapshots_event_ts
                ON snapshots (event_id, ts)
                """
            )

    def record_groups(self, groups, now_ts, min_interval_sec=60):
        """Ghi snapshot điểm của các nhóm nếu đủ chu kỳ hoặc có thay đổi điểm."""
        ts_int = int(now_ts)
        cutoff = ts_int - self.retention_sec

        with self._lock, self._connect() as conn:
            rows_to_insert = []
            for group in groups:
                event_id = str(group.get("eventId") or "")
                if not event_id:
                    continue

                latest_rows = conn.execute(
                    """
                    SELECT s.cid, s.ts, s.points
                    FROM snapshots s
                    INNER JOIN (
                        SELECT cid, MAX(ts) AS max_ts
                        FROM snapshots
                        WHERE event_id = ?
                        GROUP BY cid
                    ) latest
                    ON s.cid = latest.cid AND s.ts = latest.max_ts
                    WHERE s.event_id = ?
                    """,
                    (event_id, event_id),
                ).fetchall()
                latest_map = {cid: (ts, pts) for cid, ts, pts in latest_rows}

                for cand in group.get("candidates") or []:
                    cid = str(cand.get("id") or "")
                    pts = cand.get("points")
                    if not cid or pts is None or isinstance(pts, bool):
                        continue
                    prev = latest_map.get(cid)
                    if prev is None:
                        rows_to_insert.append((event_id, cid, ts_int, int(pts)))
                    else:
                        prev_ts, prev_pts = prev
                        if prev_pts != int(pts) or (ts_int - prev_ts) >= min_interval_sec:
                            rows_to_insert.append((event_id, cid, ts_int, int(pts)))

            if rows_to_insert:
                conn.executemany(
                    """
                    INSERT OR REPLACE INTO snapshots (event_id, cid, ts, points)
                    VALUES (?, ?, ?, ?)
                    """,
                    rows_to_insert,
                )
            conn.execute("DELETE FROM snapshots WHERE ts < ?", (cutoff,))

    def import_json_history(self, json_payload):
        """Nhập các bucket lịch sử từ file/URL history.json vào SQLite."""
        if not isinstance(json_payload, dict):
            return 0
        cutoff = int(time.time()) - self.retention_sec

        # Hỗ trợ định dạng mới (events map) lẫn đơn giản (event_id + buckets)
        events_data = []
        if isinstance(json_payload.get("events"), dict):
            for ev_id, buckets in json_payload["events"].items():
                if isinstance(buckets, list):
                    events_data.append((str(ev_id), buckets))
        elif json_payload.get("event_id") and isinstance(json_payload.get("buckets"), list):
            events_data.append((str(json_payload["event_id"]), json_payload["buckets"]))

        rows = []
        for ev_id, buckets in events_data:
            for bucket in buckets:
                if not isinstance(bucket, dict):
                    continue
                ts = bucket.get("ts")
                points_map = bucket.get("p")
                if not isinstance(ts, (int, float)) or not isinstance(points_map, dict):
                    continue
                ts_int = int(ts)
                if ts_int < cutoff:
                    continue
                for cid, pts in points_map.items():
                    if isinstance(pts, (int, float)) and not isinstance(pts, bool):
                        rows.append((ev_id, str(cid), ts_int, int(pts)))

        if not rows:
            return 0

        with self._lock, self._connect() as conn:
            conn.executemany(
                """
                INSERT OR IGNORE INTO snapshots (event_id, cid, ts, points)
                VALUES (?, ?, ?, ?)
                """,
                rows,
            )
            conn.execute("DELETE FROM snapshots WHERE ts < ?", (cutoff,))
        return len(rows)

    def import_from_file(self, path):
        if not path or not os.path.exists(path):
            return 0
        try:
            with open(path, "r", encoding="utf-8") as f:
                data = json.load(f)
            return self.import_json_history(data)
        except (OSError, json.JSONDecodeError) as err:
            print(f"[WARN] Không đọc được history JSON {path}: {err}")
            return 0

    def import_from_url(self, url, timeout=10):
        if not url:
            return 0
        try:
            res = requests.get(url, timeout=timeout)
            res.raise_for_status()
            return self.import_json_history(res.json())
        except Exception as err:
            print(f"[WARN] Không đồng bộ được history từ URL: {err}")
            return 0

    def compute_window_stats(self, event_id, candidates, now_ts):
        """Tính mức tăng 1h/3h/12h/24h cho danh sách ứng viên và độ dài lịch sử đã có."""
        now_int = int(now_ts)
        window_results = {}

        with self._lock, self._connect() as conn:
            bounds = conn.execute(
                "SELECT MIN(ts), MAX(ts) FROM snapshots WHERE event_id = ?",
                (event_id,),
            ).fetchone()
            min_ts, max_ts = bounds if bounds else (None, None)
            history_span_sec = max(0, now_int - min_ts) if min_ts is not None else 0

            # Lấy toàn bộ snapshot của event trong 24h + tolerance để tra nhanh trên RAM
            max_window = WINDOWS[-1][1] + _window_tolerance(WINDOWS[-1][1])
            raw_rows = conn.execute(
                """
                SELECT cid, ts, points
                FROM snapshots
                WHERE event_id = ? AND ts >= ?
                ORDER BY ts ASC
                """,
                (event_id, now_int - max_window - 600),
            ).fetchall()

        series_by_cid = {}
        for cid, ts, pts in raw_rows:
            series_by_cid.setdefault(cid, []).append((ts, pts))

        for cand in candidates:
            cid = str(cand.get("id") or "")
            cur_pts = cand.get("points")
            series = series_by_cid.get(cid, [])
            deltas = {}

            for label, window_sec in WINDOWS:
                tolerance = _window_tolerance(window_sec)
                target_ts = now_int - window_sec

                if cur_pts is None or not series:
                    deltas[label] = {"ready": False, "delta": None, "ref_age_sec": None}
                    continue

                earliest_ts = series[0][0]
                # Cần có dữ liệu kéo dài tối thiểu (window_sec - tolerance)
                if earliest_ts > target_ts + tolerance:
                    deltas[label] = {"ready": False, "delta": None, "ref_age_sec": None}
                    continue

                # Chọn snapshot gần target_ts nhất (ưu tiên <= target_ts nếu bằng khoảng cách)
                best_ts, best_pts = min(
                    series,
                    key=lambda item: (abs(item[0] - target_ts), 0 if item[0] <= target_ts else 1),
                )
                if abs(best_ts - target_ts) > tolerance and best_ts > target_ts:
                    deltas[label] = {"ready": False, "delta": None, "ref_age_sec": None}
                    continue

                deltas[label] = {
                    "ready": True,
                    "delta": int(cur_pts) - int(best_pts),
                    "ref_age_sec": max(1, now_int - best_ts),
                }

            window_results[cid] = deltas

        return history_span_sec, window_results
