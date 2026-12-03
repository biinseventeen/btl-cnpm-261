# Smart E-Mobility Hub — L01-N8

MVP frontend cho đồ án CO3001. Ứng dụng dùng mock data và Zustand để minh họa các luồng xe điện, sạc, bãi đỗ và vận hành. Dữ liệu chỉ lưu trong bộ nhớ trình duyệt và được khởi tạo lại khi tải trang.

## Công nghệ

- React 19, Vite 7, TypeScript
- Tailwind CSS v4, React Router v7, Zustand v5, Lucide React
- Yêu cầu Node.js 22.12+ và npm

## Hướng dẫn chạy

1. Cài Node.js 22.12 trở lên (kiểm tra bằng `node -v`).
2. Mở terminal tại thư mục dự án và cài thư viện (chỉ cần làm lần đầu hoặc khi `package-lock.json` đổi):

   ```bash
   npm install
   ```

3. Chạy bản phát triển:

   ```bash
   npm run dev
   ```

   Mở địa chỉ Vite in ra (mặc định http://localhost:5173). Trang mở vào `/student/vehicles`.
4. Chạy test logic (vitest, 88 test cho store của 4 module):

   ```bash
   npm test
   ```

5. Build bản production và chạy thử:

   ```bash
   npm run build
   npm run preview
   ```

   Bản build nằm trong `dist/`, mở địa chỉ `preview` in ra (mặc định http://localhost:4173).

### Lưu ý khi demo

- Dữ liệu chỉ nằm trong bộ nhớ. Tải lại trang (F5, gõ lại URL) sẽ về dữ liệu mẫu, nên khi demo hãy chuyển màn bằng menu và nút trong app. Muốn làm lại từ đầu thì bấm **Nạp lại dữ liệu demo** ở cuối sidebar.
- Đồng hồ demo chạy mỗi 5 giây: cập nhật telemetry, tín hiệu cảm biến ô đỗ, hết hạn giữ xe / giữ chỗ / giữ cổng sạc.
- Nút **Chuyển sang Vận hành / Chuyển sang Sinh viên** trên thanh trên cùng đổi vai trò. Sinh viên demo là Minh Anh (`S-02`).
- Các khối viền đứt "Demo" trên màn hình là nút mô phỏng sự kiện thay cho thiết bị thật (xe báo lỗi, mất heartbeat, sinh viên khác giữ xe, hết hạn…).
- Chuông thông báo: sinh viên thấy cập nhật về phiếu xe, chỗ đỗ, yêu cầu sạc; vận hành thấy các sự cố chưa xử lý xong.

### Các màn hình

| Vai trò | Route | Màn hình |
|---|---|---|
| Sinh viên | `/student/vehicles` | Tìm xe & Hub, chi tiết xe, đặt trước xe (`/:vehicleId/reserve`) |
| Sinh viên | `/student/trips` | Phiếu đặt xe, nhận xe bằng QR (`/pickup`), chuyến đi, trả xe |
| Sinh viên | `/student/parking` | Đặt chỗ đỗ, check-in tại Hub (`/:reservationId`) |
| Sinh viên | `/student/private-ev` | Xe cá nhân, gửi yêu cầu sạc, chi tiết yêu cầu (`/:requestId`) |
| Vận hành | `/operator` | Tổng quan mạng lưới, cảnh báo sức chứa 85% |
| Vận hành | `/operator/hubs` | Hub & quản lý sạc |
| Vận hành | `/operator/charging-queue` | Hàng đợi sạc, gán cổng, bắt đầu / kết thúc sạc |
| Vận hành | `/operator/dispatch` | Điều phối xe giữa các Hub |
| Vận hành | `/operator/incidents` | Sự cố vận hành |
| Vận hành | `/operator/parking-slots` | Bảng mô phỏng cảm biến ô đỗ |
| Vận hành | `/operator/simulation` | Mô phỏng What-if, kết quả ở `/simulation/result` |

### Kịch bản demo gợi ý

1. **Thuê xe (VJ):** Tìm xe & Hub → chọn xe → Đặt trước xe này → Xác nhận đặt xe → Quét mã QR để nhận xe → Quét mã trên xe → Xác nhận nhận xe → Trả xe, chọn Hub còn chỗ, khóa xe → kết thúc.
   Ngoại lệ: "Sinh viên khác vừa giữ xe" (VJ-03e), "Mô phỏng hết hạn 15 phút" (VJ-03f), "Mở khóa lỗi", "Báo lỗi xe" khi nhận, Hub trả đầy.
2. **Sạc xe dùng chung:** trong chuyến đi bấm "Pin xe còn 15%" rồi trả xe → xe Chờ sạc, có yêu cầu sạc SYSTEM → Vận hành / Hàng đợi sạc → gán cổng → Bắt đầu sạc → Kết thúc sạc → xe sẵn sàng 100%.
3. **Đặt chỗ đỗ:** Đặt chỗ đỗ → chọn giờ trong 2 tiếng tới → Xác nhận → Check-in khi đến Hub → được cấp ô → Vận hành / Giám sát ô đỗ bấm "Xe vào" ở ô đó → Đã đến.
   Ngoại lệ: chọn Hub hết chỗ (H3), giờ đến quá 2 tiếng, đặt mọi ô trống của Hub sang "Mất tín hiệu" rồi check-in → thất bại và tạo sự cố.
4. **Xe cá nhân:** Xe cá nhân & lịch sạc → nhập pin tay, tích xác nhận → Gửi yêu cầu sạc → hệ thống xếp lịch, chuông báo có lịch.
5. **Sự cố:** "Xe báo lỗi ERR-MOTOR-02" hoặc trả xe lỗi → Vận hành / Sự cố → nhận xử lý → hoàn tất → xe trở lại sẵn sàng.
6. **Mô phỏng What-if:** Mô phỏng → Kiểm tra tham số → Chạy mô phỏng → Áp dụng khuyến nghị. Thử mức tăng nhu cầu âm (E1), thời gian giả lập 120 phút (E2), và nút "7 xe … vừa được thuê" trước khi áp dụng để thấy khuyến nghị bị từ chối (STALE).

## Cấu trúc và quyền sở hữu

```text
src/
  app/                         # App root và route definitions
  components/layout/            # App shell và navigation
  components/shared/            # UI dùng chung
  data/mockData.ts              # Seed data dùng chung
  features/
    vehicle-journey/            # UI: Lợi; business logic: Khải
    charging/                   # UI: Lợi; business logic: Kiệt
    parking/                    # UI: Lợi; business logic: Thịnh
    operation/                  # UI: Lợi; business logic: Thịnh
  store/useMobilityStore.ts     # Shared state và store actions
  types/index.ts                # Shared data contracts
```

Lợi phụ trách mọi page/presentation `.tsx`, shared components, layout, routing, styles và nối UI với store actions. Khải phụ trách logic Vehicle Journey; Kiệt phụ trách logic Charging; Thịnh phụ trách logic Parking/Private EV và Operation/Simulation, cùng shared types, store, mock data và integration.

Danh sách route ở mục "Các màn hình" phía trên. Không tạo app hoặc bản sao dữ liệu riêng cho từng feature. UI đọc/cập nhật domain state qua `useMobilityStore`; thay đổi shared types/store/mock data cần được thống nhất và cập nhật các consumer liên quan.

## Git workflow để làm việc và tự push

Nhánh chuẩn của nhóm: `main` (ổn định), `integration` (tích hợp), `feat/thinh-business-logic`, `feat/vehicle-journey-logic`, `feat/charging-logic`, `feat/frontend`. Tạo nhánh công việc từ `integration`, chỉ sửa phần thuộc trách nhiệm của mình, rồi mở PR vào `integration`.

Lệnh bắt đầu một nhánh Thịnh mới:

```bash
git status --short --branch
git switch integration
git pull --ff-only origin integration
git switch -c feat/thinh-business-logic
```

Sau khi sửa và build thành công, stage đúng các file bạn đã xem lại rồi commit và push nhánh feature:

```bash
npm run build
git status --short
git add README.md src/features/operation/README.md src/features/parking/README.md src/features/charging/README.md src/features/vehicle-journey/README.md
git commit -m "docs(workflow): align repository guidance with AGENTS.md"
git push -u origin feat/thinh-business-logic
```

Nếu nhánh feature đã tồn tại, không chạy lại `switch -c`. Cập nhật nhánh trước khi push bằng:

```bash
git fetch origin
git merge origin/integration
git push
```

Để giảm xung đột, không làm trực tiếp trên `main`/`integration`, không sửa file ngoài phạm vi ownership nếu chưa phối hợp, và báo trước khi thay đổi `src/types/index.ts`, `src/store/useMobilityStore.ts`, `src/data/mockData.ts`, routes hoặc shared UI. Nếu Git báo conflict, dừng lại xử lý và kiểm tra từng file trước khi commit; không dùng `reset`, force-push hoặc ghi đè thay đổi của người khác. Workflow này giảm khả năng xung đột nhưng không thể bảo đảm tuyệt đối khi nhiều người cùng sửa một file.

## Quy ước commit

Dùng Conventional Commits: `<type>(<scope>): <mô tả ngắn>`. Ví dụ:

- `feat(parking): add reservation check-in flow`
- `fix(operation): revalidate dispatch capacity`
- `chore(store): keep demo seed data deterministic`
- `docs(workflow): align repository guidance with AGENTS.md`

Các type thường dùng: `feat`, `fix`, `docs`, `refactor`, `chore`. Không commit file build, secrets hoặc `.env`.

## Phạm vi MVP

Đây là frontend demo dùng mock data; chưa có backend, database, authentication, MQTT hay kết nối IoT thật. Store hiện tại chạy trong bộ nhớ và reset khi reload.

MVP tracks active charging through `ChargingRequest` and `ChargingPoint`; a shared vehicle keeps `PENDING_CHARGING` while its charging point is `CHARGING`. A separate vehicle-level `CHARGING` status is not modeled until the Charging owner and shared-contract owner agree to add it.
