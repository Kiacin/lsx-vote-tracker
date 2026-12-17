import json
import os
import threading
import time
from flask import Flask, jsonify, render_template, request
from flask_cors import CORS
import requests

from history_store import HistoryStore

BASE_DIR = os.path.dirname(os.path.abspath(__file__))

app = Flask(
    __name__,
    template_folder=os.path.join(BASE_DIR, "templates"),
    static_folder=os.path.join(BASE_DIR, "static"),
)
CORS(app)

API_URL = (
    os.environ.get("VOTE_API_URL", "").strip()
    or "https://eventista-platform-api.1vote.vn/v2/tenants/nIm2rm/candidates"
)
# Mặc định chỉ lấy hạng mục Nữ (EVENT_jufqd); đặt VOTE_EVENT_ID=all để lấy tất cả
DEFAULT_EVENT_ID = os.environ.get("VOTE_EVENT_ID", "").strip() or "EVENT_jufqd"
EVENT_LABELS = {
    "EVENT_jufqd": "Bảng Nữ",
    "EVENT_WigVk": "Bảng Nam",
}
STATE_FILE = os.path.join(BASE_DIR, "vote_state.json")
HISTORY_DB_FILE = os.environ.get("VOTE_DB_PATH", "").strip() or os.path.join(BASE_DIR, "vote_history.db")
LOCAL_HISTORY_JSON = os.path.join(BASE_DIR, "data", "history.json")
HISTORY_JSON_URL = os.environ.get("HISTORY_JSON_URL", "").strip()

POLL_INTERVAL_SEC = 5.0
BG_POLL_SEC = float(os.environ.get("BG_POLL_SEC", "10"))
HISTORY_SAMPLE_SEC = int(os.environ.get("HISTORY_SAMPLE_SEC", "20"))
HISTORY_SYNC_SEC = int(os.environ.get("HISTORY_SYNC_SEC", "300"))

# Tùy chọn: dán JWT (không kèm "Bearer ") vào biến môi trường VOTE_TOKEN nếu API yêu cầu
AUTH_TOKEN = os.getenv("VOTE_TOKEN", "").strip()

HEADERS = {
    "Accept": "application/json",
    "Origin": "https://lansongxanh.1vote.vn",
    "Referer": "https://lansongxanh.1vote.vn/",
    "User-Agent": "Mozilla/5.0",
}
if AUTH_TOKEN and not AUTH_TOKEN.startswith("DÁN_") and AUTH_TOKEN.isascii():
    HEADERS["Authorization"] = f"Bearer {AUTH_TOKEN}"

lock = threading.Lock()
last_fetch_at = 0.0
last_history_sync_at = 0.0
last_error = None
is_stale = False
cached_groups = []

# Cấu trúc baselines:
# { "<eventId>:<cid>": { "points": int, "timestamp": float } }
baselines = {}

history_store = HistoryStore(HISTORY_DB_FILE)
_bg_started = False
_bg_lock = threading.Lock()


def load_state():
    """Khôi phục dữ liệu baseline, cache gần nhất và nhập dữ liệu history.json nếu có."""
    global baselines, cached_groups, last_history_sync_at
    if os.path.exists(STATE_FILE):
        try:
            with open(STATE_FILE, "r", encoding="utf-8") as f:
                raw = json.load(f)
            if isinstance(raw, dict):
                baselines = raw.get("baselines") or {}
                cached_groups = raw.get("groups") or []
        except (OSError, json.JSONDecodeError) as err:
            print(f"[WARN] Không đọc được {STATE_FILE}: {err}")

    history_store.import_from_file(LOCAL_HISTORY_JSON)
    if HISTORY_JSON_URL:
        history_store.import_from_url(HISTORY_JSON_URL)
        last_history_sync_at = time.time()


def save_state():
    """Lưu an toàn trạng thái baseline và cache ra file JSON bằng atomic replace."""
    tmp_file = f"{STATE_FILE}.tmp"
    payload = {
        "baselines": baselines,
        "groups": cached_groups,
    }
    try:
        with open(tmp_file, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, indent=2)
        os.replace(tmp_file, STATE_FILE)
    except OSError as err:
        print(f"[WARN] Không lưu được {STATE_FILE}: {err}")


def safe_int(val):
    """Chuyển giá trị số sang int an toàn, trả về None nếu không hợp lệ."""
    if val is None or isinstance(val, bool):
        return None
    try:
        return int(val)
    except (ValueError, TypeError):
        return None


def parse_groups(raw_json, now_ts):
    """Chuẩn hóa danh sách hạng mục và ứng viên từ API upstream, tính delta theo baseline."""
    if not isinstance(raw_json, dict):
        raise ValueError("Phản hồi JSON không hợp lệ")

    error_code = raw_json.get("errorCode")
    if error_code not in (None, 0, "0"):
        msg = raw_json.get("message") or "Lỗi từ API nguồn"
        raise ValueError(f"API nguồn báo: {msg} (errorCode={error_code})")

    if not isinstance(raw_json.get("data"), list):
        raise ValueError("Cấu trúc JSON không khớp (thiếu mảng 'data')")

    groups = []
    for group in raw_json["data"]:
        if not isinstance(group, dict):
            continue
        event_id = str(group.get("eventId") or "")
        event_name = str(
            group.get("eventName")
            or group.get("name")
            or group.get("title")
            or EVENT_LABELS.get(event_id, "")
        )
        raw_candidates = group.get("candidates")
        if not isinstance(raw_candidates, list):
            continue

        items = []
        for c in raw_candidates:
            if not isinstance(c, dict):
                continue
            cid = str(c.get("id") or "")
            name = str(c.get("name") or "")
            avatar = str(c.get("avatar") or "")
            points = safe_int(c.get("points"))

            key = f"{event_id}:{cid}"
            prev = baselines.get(key)

            delta = None
            elapsed_sec = None
            has_baseline = False

            if points is not None and prev is not None:
                prev_pts = safe_int(prev.get("points"))
                prev_ts = prev.get("timestamp")
                if prev_pts is not None and isinstance(prev_ts, (int, float)):
                    delta = points - prev_pts
                    elapsed_sec = max(1, round(now_ts - prev_ts))
                    has_baseline = True

            # Chỉ cập nhật mốc baseline khi có điểm hợp lệ và thực sự thay đổi
            # (hoặc chưa có baseline) để mốc thời gian phản ánh đúng chu kỳ biến động
            if points is not None:
                if prev is None or safe_int(prev.get("points")) != points:
                    baselines[key] = {
                        "points": points,
                        "timestamp": now_ts,
                    }

            items.append({
                "id": cid,
                "name": name,
                "avatar": avatar,
                "eventId": event_id,
                "points": points,
                "delta": delta,
                "elapsed_sec": elapsed_sec,
                "has_baseline": has_baseline,
            })

        items.sort(key=lambda x: x["points"] if x["points"] is not None else -1, reverse=True)
        groups.append({
            "eventId": event_id,
            "eventName": event_name,
            "candidates": items,
        })

    if not groups:
        raise ValueError("Dữ liệu 'data' rỗng hoặc không có nhóm ứng viên hợp lệ")

    return groups


def refresh_from_upstream(now_ts):
    """Gọi API 1vote để cập nhật cache, lưu baseline và ghi snapshot lịch sử."""
    global last_fetch_at, last_error, is_stale, cached_groups
    try:
        res = requests.get(API_URL, headers=HEADERS, timeout=10)
        res.raise_for_status()
        raw_json = res.json()
        new_groups = parse_groups(raw_json, now_ts)

        cached_groups = new_groups
        last_fetch_at = now_ts
        last_error = None
        is_stale = False
        save_state()
        history_store.record_groups(new_groups, now_ts, min_interval_sec=HISTORY_SAMPLE_SEC)
    except Exception as err:
        last_error = str(err)
        is_stale = True
        print(f"[ERROR] Fetch upstream thất bại: {err}")


def maybe_sync_remote_history(now_ts):
    """Đồng bộ thêm lịch sử từ HISTORY_JSON_URL theo chu kỳ nếu có cấu hình."""
    global last_history_sync_at
    if not HISTORY_JSON_URL:
        return
    if (now_ts - last_history_sync_at) < HISTORY_SYNC_SEC:
        return
    last_history_sync_at = now_ts
    history_store.import_from_url(HISTORY_JSON_URL)


def _background_poll_loop():
    """Luồng chạy nền tự thu thập điểm định kỳ ngay cả khi không mở trình duyệt."""
    while True:
        now_ts = time.time()
        try:
            with lock:
                if (not cached_groups) or ((now_ts - last_fetch_at) >= (BG_POLL_SEC - 0.5)):
                    refresh_from_upstream(now_ts)
            maybe_sync_remote_history(now_ts)
        except Exception as err:
            print(f"[WARN] Lỗi vòng lặp nền: {err}")
        time.sleep(max(2.0, min(BG_POLL_SEC, 15.0)))


def start_background_poller():
    """Khởi động luồng poll nền đúng một lần nếu chưa tắt bằng DISABLE_BG_POLLER."""
    global _bg_started
    if os.environ.get("DISABLE_BG_POLLER") == "1":
        return
    with _bg_lock:
        if _bg_started:
            return
        load_state()
        worker = threading.Thread(target=_background_poll_loop, name="vote-bg-poller", daemon=True)
        worker.start()
        _bg_started = True


def _enrich_groups_with_windows(groups, now_ts):
    """Bổ sung mức tăng 1h/3h/12h/24h và history_span_sec cho từng hạng mục."""
    enriched = []
    max_span_sec = 0
    for group in groups:
        ev_id = group.get("eventId") or ""
        cands = group.get("candidates") or []
        span_sec, window_map = history_store.compute_window_stats(ev_id, cands, now_ts)
        max_span_sec = max(max_span_sec, span_sec)

        new_cands = []
        for cand in cands:
            cid = str(cand.get("id") or "")
            item = dict(cand)
            item["window_deltas"] = window_map.get(cid, {})
            new_cands.append(item)

        enriched.append({
            "eventId": ev_id,
            "eventName": group.get("eventName") or "",
            "history_span_sec": span_sec,
            "candidates": new_cands,
        })
    return enriched, max_span_sec


@app.route("/")
def index():
    """Phục vụ trang giao diện theo dõi bình chọn trực tiếp."""
    start_background_poller()
    return render_template("index.html")


@app.route("/api/votes")
def get_votes():
    """Trả về bảng xếp hạng, biến động gần nhất và biến động 1h/3h/12h/24h."""
    start_background_poller()
    now_ts = time.time()
    event_id = request.args.get("eventId")
    target_event_id = event_id if event_id is not None else DEFAULT_EVENT_ID

    with lock:
        should_refresh = (not cached_groups) or ((now_ts - last_fetch_at) >= (POLL_INTERVAL_SEC - 0.5))
        if should_refresh:
            refresh_from_upstream(now_ts)

        groups = cached_groups
        if target_event_id and target_event_id.lower() != "all":
            groups = [g for g in cached_groups if g["eventId"] == target_event_id]

        enriched_groups, max_span_sec = _enrich_groups_with_windows(groups, now_ts)

        payload = {
            "updated_at": time.strftime("%H:%M:%S", time.localtime(last_fetch_at)) if last_fetch_at else "",
            "last_fetch_ts": last_fetch_at,
            "poll_interval_sec": POLL_INTERVAL_SEC,
            "history_span_sec": max_span_sec,
            "stale": is_stale,
            "error": last_error,
            "groups": enriched_groups,
        }

    # Trả 200 kèm dữ liệu cache + trạng thái lỗi để frontend hiển thị cảnh báo mềm,
    # tránh làm gãy vòng lặp polling phía client.
    return jsonify(payload), 200


RANGE_SECONDS = {
    "30m": 30 * 60,
    "1h": 3600,
    "3h": 3 * 3600,
    "12h": 12 * 3600,
    "24h": 24 * 3600,
    "all": None,
}


@app.route("/api/history")
def get_history():
    """Trả về chuỗi lịch sử điểm theo thời gian để vẽ biểu đồ tăng trưởng."""
    start_background_poller()
    now_ts = time.time()
    event_id = request.args.get("eventId")
    target_event_id = (event_id if event_id is not None else DEFAULT_EVENT_ID) or "EVENT_jufqd"
    if target_event_id.lower() == "all":
        target_event_id = DEFAULT_EVENT_ID

    range_key = (request.args.get("range") or "all").lower()
    range_sec = RANGE_SECONDS.get(range_key, None)

    with lock:
        if not cached_groups:
            refresh_from_upstream(now_ts)
        group = next((g for g in cached_groups if g["eventId"] == target_event_id), None)
        if group is None and cached_groups:
            group = cached_groups[0]
            target_event_id = group["eventId"]

        candidates = group.get("candidates", []) if group else []
        span_sec, timestamps, series_map = history_store.get_history_series(
            target_event_id,
            candidates,
            now_ts,
            range_sec=range_sec,
        )

        chart_candidates = []
        for idx, cand in enumerate(candidates):
            cid = str(cand.get("id") or "")
            vals = series_map.get(cid, [])
            first_v = next((v for v in vals if v is not None), None)
            last_v = next((v for v in reversed(vals) if v is not None), None)
            gain = (last_v - first_v) if (first_v is not None and last_v is not None) else 0
            chart_candidates.append({
                "id": cid,
                "rank": idx + 1,
                "name": cand.get("name") or "",
                "avatar": cand.get("avatar") or "",
                "points": cand.get("points"),
                "gain": gain,
                "series": vals,
            })

    return jsonify({
        "eventId": target_event_id,
        "eventName": group.get("eventName", "") if group else "",
        "range": range_key,
        "history_span_sec": span_sec,
        "timestamps": timestamps,
        "candidates": chart_candidates,
    }), 200


if __name__ == "__main__":
    load_state()
    start_background_poller()
    port = int(os.environ.get("PORT", "5000"))
    app.run(host="127.0.0.1", port=port, debug=False, threaded=True)
