import json
import os
import tempfile
import unittest
from unittest.mock import Mock, patch

os.environ["DISABLE_BG_POLLER"] = "1"

import app as vote_app
import collect_snapshot
from history_store import HistoryStore


class VoteTrackerTests(unittest.TestCase):
    def setUp(self):
        self.tmp_dir = tempfile.TemporaryDirectory()
        self.orig_state_file = vote_app.STATE_FILE
        self.orig_history_store = vote_app.history_store
        self.orig_local_json = vote_app.LOCAL_HISTORY_JSON

        vote_app.STATE_FILE = os.path.join(self.tmp_dir.name, "vote_state.json")
        vote_app.LOCAL_HISTORY_JSON = os.path.join(self.tmp_dir.name, "missing_history.json")
        vote_app.history_store = HistoryStore(os.path.join(self.tmp_dir.name, "test_history.db"))
        vote_app.baselines = {}
        vote_app.cached_groups = []
        vote_app.last_fetch_at = 0.0
        vote_app.last_error = None
        vote_app.is_stale = False
        self.client = vote_app.app.test_client()

    def tearDown(self):
        vote_app.STATE_FILE = self.orig_state_file
        vote_app.history_store = self.orig_history_store
        vote_app.LOCAL_HISTORY_JSON = self.orig_local_json
        self.tmp_dir.cleanup()

    def test_index_route_returns_html(self):
        res = self.client.get("/")
        self.assertEqual(res.status_code, 200)
        html = res.get_data(as_text=True)
        self.assertIn("Làn Sóng Xanh", html)
        self.assertIn("statTotalMoney", html)
        self.assertIn("tabMinutesBtn", html)
        self.assertNotIn("tabHourlyBtn", html)
        self.assertIn("voteLineCanvas", html)
        self.assertNotIn("pollProgressBar", html)
        self.assertIn("/static/styles.css", html)
        self.assertIn("/static/app.js", html)

    def test_parse_groups_and_delta_tracking(self):
        payload_t1 = {
            "data": [
                {
                    "eventId": "ev1",
                    "eventName": "Ca khúc của năm",
                    "candidates": [
                        {"id": "c1", "name": "Ứng viên A", "avatar": "", "points": 100},
                        {"id": "c2", "name": "Ứng viên B", "avatar": "", "points": 250},
                    ],
                }
            ]
        }
        groups_t1 = vote_app.parse_groups(payload_t1, 1000.0)
        self.assertEqual(len(groups_t1), 1)
        cands_t1 = groups_t1[0]["candidates"]
        self.assertEqual([c["id"] for c in cands_t1], ["c2", "c1"])
        self.assertFalse(cands_t1[0]["has_baseline"])

        payload_t2 = {
            "data": [
                {
                    "eventId": "ev1",
                    "eventName": "Ca khúc của năm",
                    "candidates": [
                        {"id": "c1", "name": "Ứng viên A", "avatar": "", "points": 130},
                        {"id": "c2", "name": "Ứng viên B", "avatar": "", "points": 250},
                    ],
                }
            ]
        }
        groups_t2 = vote_app.parse_groups(payload_t2, 1005.0)
        by_id = {c["id"]: c for c in groups_t2[0]["candidates"]}
        self.assertEqual(by_id["c1"]["delta"], 30)
        self.assertEqual(by_id["c1"]["elapsed_sec"], 5)
        self.assertTrue(by_id["c1"]["has_baseline"])
        self.assertEqual(by_id["c2"]["delta"], 0)
        self.assertEqual(vote_app.baselines["ev1:c2"]["timestamp"], 1000.0)
        self.assertEqual(vote_app.baselines["ev1:c1"]["timestamp"], 1005.0)

    def test_upstream_error_code_raises_descriptive_error(self):
        with self.assertRaises(ValueError) as ctx:
            vote_app.parse_groups(
                {"errorCode": 100404, "message": "Không tìm thấy cuộc thi", "data": {}},
                1000.0,
            )
        self.assertIn("Không tìm thấy cuộc thi", str(ctx.exception))

    @patch("app.requests.get")
    def test_api_votes_caches_and_filters_event_id(self, mock_get):
        mock_res = Mock()
        mock_res.raise_for_status.return_value = None
        mock_res.json.return_value = {
            "data": [
                {
                    "eventId": "ev1",
                    "candidates": [{"id": "1", "name": "A", "points": 50}],
                },
                {
                    "eventId": "ev2",
                    "candidates": [{"id": "2", "name": "B", "points": 80}],
                },
            ]
        }
        mock_get.return_value = mock_res

        res = self.client.get("/api/votes?eventId=ev2")
        self.assertEqual(res.status_code, 200)
        body = res.get_json()
        self.assertFalse(body["stale"])
        self.assertEqual(len(body["groups"]), 1)
        self.assertEqual(body["groups"][0]["eventId"], "ev2")
        self.assertIn("window_deltas", body["groups"][0]["candidates"][0])
        self.assertIn("history_span_sec", body)

        mock_get.side_effect = RuntimeError("timeout")
        vote_app.last_fetch_at = 0.0
        res2 = self.client.get("/api/votes?eventId=all")
        self.assertEqual(res2.status_code, 200)
        body2 = res2.get_json()
        self.assertTrue(body2["stale"])
        self.assertIn("timeout", body2["error"])
        self.assertEqual(len(body2["groups"]), 2)

    @patch("app.requests.get")
    def test_default_event_id_filters_to_female_category(self, mock_get):
        mock_res = Mock()
        mock_res.raise_for_status.return_value = None
        mock_res.json.return_value = {
            "data": [
                {
                    "eventId": "EVENT_WigVk",
                    "candidates": [{"id": "1", "name": "Nam A", "points": 500}],
                },
                {
                    "eventId": "EVENT_jufqd",
                    "candidates": [{"id": "2", "name": "Nữ B", "points": 300}],
                },
            ]
        }
        mock_get.return_value = mock_res

        res = self.client.get("/api/votes")
        self.assertEqual(res.status_code, 200)
        body = res.get_json()
        self.assertEqual(len(body["groups"]), 1)
        self.assertEqual(body["groups"][0]["eventId"], "EVENT_jufqd")
        self.assertEqual(body["groups"][0]["eventName"], "Bảng Nữ")

    def test_history_store_window_deltas_1h_3h_12h_24h(self):
        store = vote_app.history_store
        now = 2_000_000_000

        # Nhập bucket lịch sử giả lập tại các mốc -24h, -12h, -3h, -1h
        buckets = [
            {"ts": now - 24 * 3600, "p": {"u1": 1000}},
            {"ts": now - 12 * 3600, "p": {"u1": 1500}},
            {"ts": now - 3 * 3600, "p": {"u1": 1800}},
            {"ts": now - 1 * 3600, "p": {"u1": 1950}},
            {"ts": now - 30 * 60, "p": {"u1": 2000}},
            {"ts": now - 10 * 60, "p": {"u1": 2050}},
            {"ts": now - 5 * 60, "p": {"u1": 2070}},
            {"ts": now - 60, "p": {"u1": 2090}},
        ]
        inserted = store.import_json_history({"events": {"EVENT_jufqd": buckets}})
        self.assertEqual(inserted, 8)

        span_sec, stats = store.compute_window_stats(
            "EVENT_jufqd",
            [{"id": "u1", "points": 2100}],
            now,
        )
        self.assertGreaterEqual(span_sec, 24 * 3600)
        u1 = stats["u1"]
        self.assertEqual(u1["1m"]["delta"], 10)
        self.assertFalse(u1["1m"]["partial"])
        self.assertEqual(u1["5m"]["delta"], 30)
        self.assertEqual(u1["10m"]["delta"], 50)
        self.assertEqual(u1["30m"]["delta"], 100)
        self.assertTrue(u1["1h"]["ready"])
        self.assertEqual(u1["1h"]["delta"], 150)
        self.assertTrue(u1["3h"]["ready"])
        self.assertEqual(u1["3h"]["delta"], 300)
        self.assertTrue(u1["12h"]["ready"])
        self.assertEqual(u1["12h"]["delta"], 600)
        self.assertTrue(u1["24h"]["ready"])
        self.assertEqual(u1["24h"]["delta"], 1100)

    def test_history_store_uses_earliest_partial_baseline_when_short_history(self):
        store = vote_app.history_store
        now = 2_000_000_000
        store.record_groups(
            [{"eventId": "EVENT_jufqd", "candidates": [{"id": "u1", "points": 500}]}],
            now - 1800,  # chỉ mới ghi 30 phút trước
        )
        span_sec, stats = store.compute_window_stats(
            "EVENT_jufqd",
            [{"id": "u1", "points": 550}],
            now,
        )
        self.assertEqual(span_sec, 1800)
        self.assertTrue(stats["u1"]["1h"]["ready"])
        self.assertTrue(stats["u1"]["1h"]["partial"])
        self.assertEqual(stats["u1"]["1h"]["delta"], 50)
        self.assertEqual(stats["u1"]["1h"]["ref_age_sec"], 1800)
        self.assertTrue(stats["u1"]["24h"]["partial"])
        self.assertEqual(stats["u1"]["24h"]["delta"], 50)

    def test_short_windows_never_pick_stale_37m_snapshot_across_gap(self):
        store = vote_app.history_store
        now = 2_000_000_000
        # Mô phỏng dữ liệu GitHub Actions cách 37 phút + mới chạy live được 3 phút
        buckets = [
            {"ts": now - 37 * 60, "p": {"u1": 1000}},
            {"ts": now - 180, "p": {"u1": 2400}},
            {"ts": now - 60, "p": {"u1": 2440}},
        ]
        store.import_json_history({"events": {"EVENT_jufqd": buckets}})
        _, stats = store.compute_window_stats(
            "EVENT_jufqd",
            [{"id": "u1", "points": 2450}],
            now,
        )
        u1 = stats["u1"]
        # 1P lấy đúng mốc 60s -> +10
        self.assertFalse(u1["1m"]["partial"])
        self.assertEqual(u1["1m"]["delta"], 10)
        # 5P/10P/30P lấy mốc 3p (180s), KHÔNG bao giờ nhảy ngược về mốc 37p!
        self.assertTrue(u1["5m"]["partial"])
        self.assertEqual(u1["5m"]["ref_age_sec"], 180)
        self.assertEqual(u1["5m"]["delta"], 50)
        self.assertEqual(u1["10m"]["ref_age_sec"], 180)
        self.assertEqual(u1["30m"]["ref_age_sec"], 180)
        # Trong khi 1H/3H/12H/24H vẫn tính từ mốc 37p -> +1450
        self.assertEqual(u1["1h"]["delta"], 1450)
        self.assertEqual(u1["1h"]["ref_age_sec"], 37 * 60)

    @patch("app.requests.get")
    def test_api_history_endpoint_returns_chart_series(self, mock_get):
        now = int(vote_app.time.time())
        vote_app.history_store.import_json_history({
            "events": {
                "EVENT_jufqd": [
                    {"ts": now - 600, "p": {"u1": 1000, "u2": 800}},
                    {"ts": now - 300, "p": {"u1": 1050, "u2": 860}},
                ]
            }
        })
        mock_res = Mock()
        mock_res.raise_for_status.return_value = None
        mock_res.json.return_value = {
            "data": [
                {
                    "eventId": "EVENT_jufqd",
                    "candidates": [
                        {"id": "u1", "name": "LYHAN", "points": 1100},
                        {"id": "u2", "name": "Phương Mỹ Chi", "points": 900},
                    ],
                }
            ]
        }
        mock_get.return_value = mock_res

        res = self.client.get("/api/history?range=all")
        self.assertEqual(res.status_code, 200)
        body = res.get_json()
        self.assertEqual(body["eventId"], "EVENT_jufqd")
        self.assertGreaterEqual(len(body["timestamps"]), 2)
        self.assertEqual(len(body["candidates"]), 2)
        self.assertEqual(body["candidates"][0]["gain"], 100)

    @patch("collect_snapshot.requests.get")
    def test_collect_snapshot_writes_compact_json(self, mock_get):
        orig_data_file = collect_snapshot.DATA_FILE
        try:
            collect_snapshot.DATA_FILE = os.path.join(self.tmp_dir.name, "history.json")
            mock_res = Mock()
            mock_res.raise_for_status.return_value = None
            mock_res.json.return_value = {
                "errorCode": 0,
                "data": [
                    {
                        "eventId": "EVENT_jufqd",
                        "candidates": [{"id": "uEts", "name": "LYHAN", "points": 19200}],
                    },
                    {
                        "eventId": "EVENT_WigVk",
                        "candidates": [{"id": "yUPR", "name": "Nam", "points": 80000}],
                    },
                ],
            }
            mock_get.return_value = mock_res

            count, out_path = collect_snapshot.collect_once(now_ts=2_000_000_000)
            self.assertEqual(count, 1)
            with open(out_path, "r", encoding="utf-8") as f:
                saved = json.load(f)
            self.assertIn("EVENT_jufqd", saved["events"])
            self.assertNotIn("EVENT_WigVk", saved["events"])
            self.assertEqual(saved["events"]["EVENT_jufqd"][0]["p"]["uEts"], 19200)
        finally:
            collect_snapshot.DATA_FILE = orig_data_file

    def test_empty_env_vars_fall_back_to_defaults(self):
        with patch.dict(os.environ, {"VOTE_API_URL": "", "VOTE_EVENT_ID": ""}):
            import importlib
            importlib.reload(collect_snapshot)
            self.assertTrue(collect_snapshot.API_URL.startswith("https://"))
            self.assertEqual(collect_snapshot.TARGET_EVENT_ID, "EVENT_jufqd")


if __name__ == "__main__":
    unittest.main()
