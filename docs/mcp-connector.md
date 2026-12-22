# MCP connector: "đưa app lên testflight" từ Claude

Server có sẵn một **MCP server** (Model Context Protocol) tại `/mcp`. Khi thêm nó làm
*custom connector* trên claude.ai (hoặc `claude mcp add` trong Claude Code), Claude ở **bất kỳ
project nào** có thể build APK rồi đẩy lên MyTestflight chỉ với một câu như
"đưa app lên testflight", sau đó trả lại link mở app, link cài đặt và link dashboard.

```text
Claude (project khác) ── OAuth ──► /oauth/*        (đăng nhập bằng management key, 1 lần)
        │
        ├─ tools/call prepare_upload ──► /mcp       (nhận link upload 1 lần, 30 phút)
        ├─ curl --data-binary @app.apk ──► /mcp/uploads/<id>   (APK đi thẳng, không qua Claude)
        └─ tools/call list_apps/get_app ──► /mcp    (link cài đặt, dashboard)
```

APK không đi qua hội thoại: tool `prepare_upload` trả về một lệnh `curl` có URL dùng một lần,
Claude chạy lệnh đó trong shell nơi APK vừa được build. Nếu APK đã nằm ở một URL https công khai
(GitHub Release, artifact có link ký sẵn), dùng `import_apk_from_url` và server tự tải về.

## Tools

| Tool | Làm gì | Ghi |
|---|---|---|
| `list_apps` | Danh sách app, bản mới nhất, link cài đặt + dashboard | đọc |
| `get_app` | Các bản build của một app (mới nhất trước), link theo ABI; `includeDrafts` | đọc |
| `prepare_upload` | Tạo link upload một lần + lệnh `curl`; nhận `releaseNotes`, `appId`, `version`, ... | ghi |
| `import_apk_from_url` | Server tải APK từ URL https rồi publish | ghi |
| `update_build` | Sửa release notes / thời điểm publish của một bản | ghi |
| `delete_build` | Xóa hẳn một version (đánh dấu `destructiveHint`) | ghi |

Mọi tool ghi dùng chung đường `POST /api/v1/import`: package/version/minSdk được đọc và kiểm tra
từ chính APK, app được tự tạo theo package (giống dashboard). `allowMismatch` chỉ nên dùng khi
người dùng yêu cầu.

Kết quả upload (JSON mà `curl` in ra) có `links.openInApp` (mở thẳng app MyTestflight, nên đưa
cho người dùng trước), `links.deepLink` (`testflight://apps/<appId>`), `links.install` (tải APK),
`links.dashboard`. Link dashboard chỉ có khi đặt `DASHBOARD_URL`.

## Triển khai

MCP chạy cùng process với API, không cần container riêng. Chỉ cần:

1. **HTTPS công khai.** claude.ai gọi connector từ cloud của Anthropic (dải IP
   `160.79.104.0/21`), nên server phải truy cập được qua `https://` từ Internet. Cách nhanh
   nhất khi server ở mạng nhà/LAN là Cloudflare Tunnel hoặc Tailscale Funnel; nếu đã có reverse
   proxy (Caddy, Nginx, Traefik) thì chỉ cần trỏ domain vào cổng 8080.
2. **Biến môi trường:**

   | Biến | Ví dụ | Ghi chú |
   |---|---|---|
   | `PUBLIC_BASE_URL` | `https://tf.example.com` | Nên đặt. Dùng cho OAuth metadata, link upload và link cài đặt. Không đặt thì suy ra từ `Host`/`X-Forwarded-*`. |
   | `DASHBOARD_URL` | `https://ngominhtoan.github.io/MyTestflightDashboard` | Tùy chọn; tool trả `<DASHBOARD_URL>/#/apps/<appId>`. |
   | `MCP_IMPORT_ALLOW_PRIVATE` | `1` | Tùy chọn; cho `import_apk_from_url` tải từ IP nội bộ/LAN và `http://`. Mặc định chặn (chống SSRF). |

   Ví dụ Docker:

   ```bash
   docker run -d --name testflight -p 8080:8080 -v "$PWD/data:/data" \
     -e PUBLIC_BASE_URL=https://tf.example.com \
     -e DASHBOARD_URL=https://ngominhtoan.github.io/MyTestflightDashboard \
     ghcr.io/ngominhtoan/mytestflightserver:latest
   ```

   Hoặc trong `docker-compose.yml` của workspace, thêm hai biến trên vào `environment:` của
   service `server` rồi `docker compose up -d --build`.

   Reverse proxy cần chuyển tiếp header `Authorization` và cho phép body lớn (APK, mặc định tới
   512 MiB: Nginx `client_max_body_size 512m;`). Cloudflare free giới hạn body 100 MB; APK lớn hơn
   thì dùng `import_apk_from_url` hoặc Tailscale Funnel.
3. **Kiểm tra:**

   ```bash
   curl -i https://tf.example.com/mcp -X POST -H 'content-type: application/json' -d '{}'
   # 401 + WWW-Authenticate: Bearer resource_metadata="https://tf.example.com/.well-known/oauth-protected-resource/mcp"
   curl https://tf.example.com/.well-known/oauth-authorization-server
   ```

## Thêm vào claude.ai (custom connector)

1. claude.ai → **Settings → Connectors → Add custom connector**.
2. **URL:** `https://tf.example.com/mcp`. Để trống phần OAuth Client ID/Secret (server hỗ trợ
   đăng ký tự động — Dynamic Client Registration).
3. Bấm **Connect**. Một trang "Cho phép kết nối MyTestflight" mở ra: dán **management key**
   (`docker compose exec server cat /data/config.json`) rồi bấm **Cho phép**.
4. Trong project bất kỳ, bật connector ở menu công cụ của cuộc trò chuyện. Thử:
   *"Liệt kê các app trên testflight"* hoặc *"Build bản release rồi đưa app lên testflight"*.

Tổ chức có tính năng *Request headers* (beta) có thể bỏ qua OAuth: thêm header
`Authorization: Bearer <management_key>`.

## Claude Code (CLI, cloud session)

```bash
# OAuth (mở trình duyệt để nhập management key)
claude mcp add --transport http testflight https://tf.example.com/mcp

# Hoặc header tĩnh, hợp cho CI / máy không có trình duyệt
claude mcp add --transport http testflight https://tf.example.com/mcp \
  --header "Authorization: Bearer $TESTFLIGHT_MANAGEMENT_KEY"
```

Với cloud session (claude.ai/code), bước `curl` upload chạy trong container của session, nên
**network policy của environment phải cho phép domain server** (ví dụ thêm `tf.example.com` vào
allowlist). Nếu không, Claude sẽ dùng `import_apk_from_url` khi APK có URL công khai.

## Bảo mật

- Chỉ người biết **management key** mới cấp quyền được cho một client. Mọi thứ phát hành
  (client_id, code, access token 1 giờ, refresh token 30 ngày) đều là token ký HMAC bằng khóa suy
  ra từ management key, không lưu gì thêm trên volume.
- **Thu hồi tất cả:** đổi `management_key` trong `config.json` (có hiệu lực ngay, không cần
  restart). Mọi connector phải kết nối lại.
- Authorization code và link upload chỉ dùng một lần. Link upload sống 30 phút, nằm trong RAM
  (restart server thì xin link mới); upload lỗi (APK hỏng, lệch metadata) vẫn thử lại được bằng
  cùng lệnh, chỉ bị "đốt" sau khi publish thành công.
- PKCE `S256` bắt buộc; redirect URI phải là `https://` hoặc loopback `http://localhost`.
- `/mcp` cũng nhận `X-Management-Key` hoặc `Authorization: Bearer <management_key>` trực tiếp.
- `import_apk_from_url` chỉ nhận `https://`, kiểm tra từng bước redirect và từ chối IP
  private/loopback/link-local trừ khi bật `MCP_IMPORT_ALLOW_PRIVATE`.

## Giao thức

- Streamable HTTP, **stateless**, trả `application/json` (không mở SSE): `POST /mcp`.
  `GET`/`DELETE /mcp` trả `405`.
- Phiên bản giao thức: `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`.
- OAuth: `/.well-known/oauth-protected-resource[/mcp]` (RFC 9728),
  `/.well-known/oauth-authorization-server` (RFC 8414), `/oauth/register` (RFC 7591),
  `/oauth/authorize`, `/oauth/token` (`authorization_code`, `refresh_token`, client public `none`).
- Đã kiểm thử với `@modelcontextprotocol/sdk` 1.32 (discovery, DCR, PKCE, tools, upload).
