# Hướng dẫn chạy 24/7 với chi phí 0đ (không cần thẻ Visa, không cần treo máy)

Hệ thống chia làm 2 phần để tránh bị mất dữ liệu khi host miễn phí "ngủ":

1. **GitHub Actions (0đ)**: Chạy tự động mỗi 5 phút trên máy chủ GitHub, lưu lịch sử điểm 48 giờ gần nhất vào `data/history.json` để tính chính xác **+1h, +3h, +12h, +24h**.
2. **Web server miễn phí (Render Free hoặc Hugging Face Spaces)**: Phục vụ giao diện web + tự động tải lịch sử từ `HISTORY_JSON_URL` (link raw GitHub tới `data/history.json`), đồng thời lấy điểm real-time 5 giây/lần khi bạn mở web.

---

## Bước 1: Đẩy code lên GitHub (Repo Public để GitHub Actions chạy 0đ không giới hạn)

1. Tạo một repository mới trên GitHub (chọn **Public**).
2. Đẩy toàn bộ thư mục dự án lên nhánh `main`:
   ```powershell
   git init
   git add .
   git commit -m "init vote tracker"
   git branch -M main
   git remote add origin https://github.com/<TEN_GITHUB>/<TEN_REPO>.git
   git push -u origin main
   ```
3. Vào tab **Actions** trên GitHub → chọn workflow **Collect 1vote Snapshots** → bấm **Enable** (và có thể bấm **Run workflow** để chạy thử ngay lập tức).
   - Sau khi chạy xong, GitHub sẽ tự tạo file `data/history.json` trong repo.
   - Link raw của file đó sẽ là:
     `https://raw.githubusercontent.com/<TEN_GITHUB>/<TEN_REPO>/main/data/history.json`

> **Lưu ý:** Nếu cuộc thi yêu cầu JWT token, vào **Settings → Secrets and variables → Actions → New repository secret**, thêm secret tên `VOTE_TOKEN`.

---

## Bước 2: Đưa web lên miễn phí (chọn 1 trong 2)

### Lựa chọn A: Render.com (Free, không cần thẻ)
1. Đăng ký tài khoản **Render** bằng GitHub.
2. Chọn **New → Web Service** → kết nối tới repo GitHub vừa tạo (Render tự nhận `render.yaml` / `Procfile`).
3. Trong phần **Environment Variables**, thêm biến:
   - `HISTORY_JSON_URL` = `https://raw.githubusercontent.com/<TEN_GITHUB>/<TEN_REPO>/main/data/history.json`
4. Bấm **Create Web Service** và đợi build xong là có link `https://...onrender.com` để mở trên điện thoại/máy tính.

### Lựa chọn B: Hugging Face Spaces (Docker Free, lâu ngủ hơn Render)
1. Đăng ký **Hugging Face**, chọn **New Space** → SDK chọn **Docker** → **Blank**.
2. Kết nối hoặc upload code lên Space (đã có sẵn `Dockerfile` mở cổng `7860`).
3. Trong **Settings → Variables and secrets** của Space, thêm:
   - `HISTORY_JSON_URL` = `https://raw.githubusercontent.com/<TEN_GITHUB>/<TEN_REPO>/main/data/history.json`
   - `VOTE_EVENT_ID` = `EVENT_jufqd`

---

## Mẹo dùng ngay trên máy bạn không cần mở cloud
Nếu bạn chỉ chạy ở máy cá nhân sau khi đã bật GitHub Actions ở Bước 1, vẫn giữ được dữ liệu `1h/3h/12h/24h` lúc tắt máy bằng cách truyền `HISTORY_JSON_URL` khi mở web:

```powershell
$env:HISTORY_JSON_URL = "https://raw.githubusercontent.com/<TEN_GITHUB>/<TEN_REPO>/main/data/history.json"
& "C:\Users\ADMIN\.gemini\antigravity\scratch\lansongxanh-vote-tracker\.venv\Scripts\python.exe" "C:\Users\ADMIN\.gemini\antigravity\scratch\lansongxanh-vote-tracker\app.py"
```
