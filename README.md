# Làn Sóng Xanh · Live Vote Tracker

Ứng dụng web Flask theo dõi bảng xếp hạng và tốc độ tăng vote theo thời gian thực từ API 1vote.

## Cấu trúc dự án

- `app.py`: Backend Flask (`/api/votes` + phục vụ trang chủ `/`), tự động đồng bộ mỗi 5 giây và lưu mốc vào `vote_state.json`.
- `templates/index.html`: Giao diện web hiển thị bảng xếp hạng, Top 3, lọc theo hạng mục, tìm kiếm, sắp xếp theo tốc độ tăng.
- `static/styles.css` & `static/app.js`: Giao diện và vòng lặp polling phía client.
- `test_app.py`: Bộ kiểm thử cho route, tính toán `delta`, xử lý lỗi API nguồn và lọc `eventId`.

## Cách chạy

```powershell
.\.venv\Scripts\python.exe app.py
```

Sau đó mở trình duyệt tại: `http://127.0.0.1:5000`

Nếu muốn trỏ sang một cuộc thi khác trên 1vote, đặt biến môi trường `VOTE_API_URL` trước khi chạy:

```powershell
$env:VOTE_API_URL = "https://eventista-platform-api.1vote.vn/v2/tenants/<tenant_moi>/candidates"
.\.venv\Scripts\python.exe app.py
```
