"""Script thu thập 1 mốc điểm từ 1vote.vn và lưu vào data/history.json (dùng cho GitHub Actions 0đ)."""
import json
import os
import time
import requests

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_FILE = os.path.join(BASE_DIR, "data", "history.json")
API_URL = (
    os.environ.get("VOTE_API_URL", "").strip()
    or "https://eventista-platform-api.1vote.vn/v2/tenants/nIm2rm/candidates"
)
TARGET_EVENT_ID = os.environ.get("VOTE_EVENT_ID", "").strip() or "EVENT_jufqd"
RETENTION_SEC = 48 * 3600

AUTH_TOKEN = os.getenv("VOTE_TOKEN", "").strip()
HEADERS = {
    "Accept": "application/json",
    "Origin": "https://lansongxanh.1vote.vn",
    "Referer": "https://lansongxanh.1vote.vn/",
    "User-Agent": "Mozilla/5.0",
}
if AUTH_TOKEN and not AUTH_TOKEN.startswith("DÁN_") and AUTH_TOKEN.isascii():
    HEADERS["Authorization"] = f"Bearer {AUTH_TOKEN}"


def load_existing(path):
    if not os.path.exists(path):
        return {"updated_at": 0, "events": {}}
    try:
        with open(path, "r", encoding="utf-8") as f:
            raw = json.load(f)
        if isinstance(raw, dict) and isinstance(raw.get("events"), dict):
            return raw
    except (OSError, json.JSONDecodeError):
        pass
    return {"updated_at": 0, "events": {}}


def collect_once(now_ts=None):
    now_int = int(now_ts if now_ts is not None else time.time())
    cutoff = now_int - RETENTION_SEC

    res = requests.get(API_URL, headers=HEADERS, timeout=15)
    res.raise_for_status()
    raw_json = res.json()

    if raw_json.get("errorCode") not in (0, None):
        raise RuntimeError(f"API errorCode={raw_json.get('errorCode')}: {raw_json.get('message')}")

    groups = raw_json.get("data")
    if not isinstance(groups, list):
        raise RuntimeError("Phản hồi API thiếu mảng data")

    store = load_existing(DATA_FILE)
    events = store.setdefault("events", {})

    recorded_events = 0
    for group in groups:
        if not isinstance(group, dict):
            continue
        ev_id = str(group.get("eventId") or "")
        if not ev_id:
            continue
        if TARGET_EVENT_ID and TARGET_EVENT_ID.lower() != "all" and ev_id != TARGET_EVENT_ID:
            continue

        points_map = {}
        for c in group.get("candidates") or []:
            if not isinstance(c, dict):
                continue
            cid = str(c.get("id") or "")
            pts = c.get("points")
            if cid and isinstance(pts, (int, float)) and not isinstance(pts, bool):
                points_map[cid] = int(pts)

        buckets = events.get(ev_id)
        if not isinstance(buckets, list):
            buckets = []
        buckets = [
            b for b in buckets
            if isinstance(b, dict) and isinstance(b.get("ts"), (int, float)) and int(b["ts"]) >= cutoff
        ]
        buckets.append({"ts": now_int, "p": points_map})
        events[ev_id] = buckets
        recorded_events += 1

    store["updated_at"] = now_int
    os.makedirs(os.path.dirname(DATA_FILE), exist_ok=True)
    tmp_file = f"{DATA_FILE}.tmp"
    with open(tmp_file, "w", encoding="utf-8") as f:
        json.dump(store, f, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp_file, DATA_FILE)
    return recorded_events, DATA_FILE


if __name__ == "__main__":
    count, out_path = collect_once()
    print(f"[OK] Đã ghi {count} hạng mục vào {out_path}")
