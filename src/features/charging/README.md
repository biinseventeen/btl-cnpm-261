# Charging & Resource Management

- **UI (`pages/`, `components/`):** Lợi, theo AGENTS.md.
- **Logic (`src/store/chargingSlice.ts`):** Kiệt. Bản nháp đầu do Lợi viết khi dựng UI; Kiệt đã viết lại theo thiết kế Submission 3, giữ nguyên chữ ký mọi action mà UI đang gọi (chỉ thêm lý do lỗi và tham số tùy chọn).

Phân hệ gồm UC-RES-01 (giám sát sức chứa, cảnh báo 85%), UC-RES-02 (điều phối xe giữa Hub, áp dụng khuyến nghị What-if), UC-RES-03 (hàng đợi và lập lịch sạc) và phần cổng sạc của UC-OP-02/OP-03.

## Route

| Route | Màn hình | Frame Figma |
|---|---|---|
| `/operator/hubs` | Theo dõi xe và cổng sạc theo Hub, thao tác cổng | `112:4` |
| `/operator/charging-queue` | Hàng đợi sạc, điều chỉnh thủ công có lý do, gán cổng | `112:621` |
| `/operator/dispatch` | Tạo và bàn giao lệnh điều phối xe giữa Hub | `112:330` |

`/charging` chuyển về `/operator/charging-queue`.

## Ánh xạ với thiết kế Submission 3

| Thiết kế (CD v2 / SD) | Action hoặc hàm trong `chargingSlice.ts` |
|---|---|
| `ChargingScheduler.reschedule` | `autoScheduleCharging(hubId?)`; gán thủ công `scheduleChargingRequest(requestId, pointId)` |
| `ChargingScheduler.overridePriority` | `moveChargingRequest(requestId, toPosition, reason)` |
| `ChargingSessionManager.onVehiclePlugged` | `startCharging(requestId)` |
| `ChargingSessionManager.onChargingCompleted` | `completeCharging(requestId)` |
| `ChargingSessionManager.onPointFault` / khôi phục | `reportChargingPointFault(pointId, faultCode?)` / `restoreChargingPoint(pointId)` (gọi từ luồng Sự cố) |
| Job hết hạn giữ cổng, hết khung giờ | `expireChargingRequests(now?)` (đồng hồ demo gọi mỗi 5 giây) |
| `CapacityMonitor.evaluate` | `hubCapacityAlerts(hubs, points)`, `chargingUtilization`, `chargingPointSummary` |
| `VehicleDispatcher.validate` + `commit` | `createDispatchOrder(input)` |
| Bàn giao / hủy lệnh | `completeDispatchOrder(orderId)` / `cancelDispatchOrder(orderId)`; `isDispatchOverdue(order)` |
| `RES02RecommendationAdapter.apply` | `applyDispatchRecommendation(rec)`, `applyChargingPriorityRecommendation(rec)` → `APPLIED` / `STALE` |

## Quy tắc

**Hàng đợi và lập lịch**
- Gửi yêu cầu (trả xe pin thấp ở Vehicle Journey, xe cá nhân ở Private EV) chỉ đưa vào hàng đợi `WAITING`, **không gán cổng**. Cổng được gán khi Operator bấm "Xếp lịch tự động" / "Gán cổng", hoặc khi áp dụng khuyến nghị ưu tiên sạc.
- Thứ tự: yêu cầu có pin **đã xác minh ≤ 20%** đứng trước (pin thấp hơn trước, rồi chờ lâu hơn); các yêu cầu còn lại, gồm pin nhập tay chưa xác minh, là ưu tiên thường và xếp theo thời gian chờ rồi mã yêu cầu. Giá trị pin nhập tay không tự nhận ưu tiên pin thấp.
- `moveChargingRequest` bắt buộc lý do ≥ 5 ký tự, lưu người thao tác, thời điểm, thứ tự cũ/mới.
- Chỉ gán cổng `AVAILABLE`, cùng Hub. Ưu tiên cổng công suất cao. Từ chối khi: khung giờ mong muốn đã kết thúc (`WINDOW_ENDED`); xe chia sẻ không còn ở Hub, không ở `PENDING_CHARGING`, có mã lỗi hoặc mất heartbeat (`VEHICLE_NOT_READY`); xe đã có cổng khác (`VEHICLE_BUSY`).
- Xếp lịch tự động chỉ giữ cổng cho yêu cầu có giờ mong muốn trong vòng 15 phút tới, để không chặn cổng hàng giờ. Gán thủ công thì Operator tự quyết.
- `scheduledStart = max(bây giờ, desiredStart)`. `estimateChargingStarts(...)` ước tính giờ bắt đầu cho các yêu cầu còn chờ (tốc độ demo 0,8 phút/1% ở 7,4 kW). Cổng đang sạc được coi là rảnh sớm nhất sau `CHARGING_RULES.minSessionMinutes` (5 phút).
- Trong phiên `CHARGING`, demo clock cập nhật pin mỗi 5 giây theo cùng tốc độ 0,8 phút/1% ở 7,4 kW, tỷ lệ thuận với công suất cổng. Phiên tự hoàn tất và nhả cổng ở ngưỡng demo 95%; Operator vẫn có thể kết thúc phiên thủ công sớm, thao tác này mô phỏng pin đầy 100%.

**Phiên sạc**
- `ASSIGNED` là giữ chỗ; chỉ sang `CHARGING` khi đúng xe kết nối (`startCharging`). Xe chia sẻ vẫn ở `PENDING_CHARGING` trong lúc sạc (theo hợp đồng dữ liệu hiện tại); Dashboard nhận biết xe đang sạc qua cổng `CHARGING`.
- Cổng giữ cho xe cá nhân đến `scheduledStart + 10 phút` (`chargingHoldUntil`). Quá hạn mà chưa cắm: yêu cầu `EXPIRED`, cổng trả về `AVAILABLE`; sinh viên thấy sự kiện "Hết hạn" trong lịch sử.
- Phiên tự hoàn tất ở 95%: yêu cầu `FULFILLED`, cổng `AVAILABLE`, pin được giữ ở 95%, xe chia sẻ khỏe mạnh về `AVAILABLE`. `completeCharging` thủ công mô phỏng kết thúc ở 100%.
- `reportChargingPointFault`: cổng `ERROR`, yêu cầu đang dùng cổng quay lại hàng đợi và **giữ nguyên thời điểm tạo** (không mất lượt), mở incident mức HIGH; báo lỗi lần hai trên cổng đã lỗi không mở trùng. Khôi phục qua màn Sự cố (`restoreIncidentAsset` → `restoreChargingPoint`).
- `expireChargingRequests` chạy định kỳ: yêu cầu chờ quá `desiredEnd` → `EXPIRED`; sinh viên không đến → `EXPIRED`; xe chia sẻ đang chờ cắm hoặc đang sạc mà báo lỗi / mất heartbeat / rời Hub → về hàng đợi, nhả cổng.

**Cảnh báo sức chứa**
- `hubCapacityAlerts`: Hub có tỷ lệ chỗ đỗ (đang đỗ + giữ + sắp đến) hoặc tỷ lệ cổng sạc bận (đã gán + đang sạc + lỗi) ≥ 85% → `WARNING`, 100% → `CRITICAL`. Hành động gợi ý: chỗ đỗ → `REDISTRIBUTE_VEHICLES` (màn Điều phối), cổng sạc → `ADJUST_CHARGING_SCHEDULE` (màn Hàng đợi).

**Điều phối**
- Chỉ xe `AVAILABLE`, pin > 20%, không lỗi, heartbeat còn hiệu lực (xe Đã đặt, Đang dùng, Chờ sạc, Đang điều phối, Lỗi, Mất kết nối bị loại). Hub nguồn giữ tối thiểu 3 xe sẵn sàng; Hub đích phải đủ chỗ (tính cả chỗ đang giữ và xe sắp đến) ngay lúc tạo lệnh. Mọi kiểm tra chạy trên dữ liệu hiện tại, sai một điều kiện thì không đổi gì.
- Tạo lệnh: xe `IN_TRANSIT`, nguồn `occupied − n`, đích `incomingReserved + n`. Hủy: hoàn lại.
- Bàn giao: đích `incomingReserved − n`, `occupied + số xe tới`. Từng xe được kiểm tra khi tới như khi trả xe: mất heartbeat → `DISCONNECTED`, có lỗi → `UNAVAILABLE` (cả hai mở incident), pin ≤ 20% → `PENDING_CHARGING` kèm đúng một yêu cầu sạc `SYSTEM`, còn lại → `AVAILABLE`.
- Lệnh chạy quá ETA (15 phút) thêm 30 phút → `isDispatchOverdue` trả `true` để UI cảnh báo.

**Áp dụng khuyến nghị What-if**
- `applyDispatchRecommendation(rec)`: kiểm tra lại số xe đủ điều kiện ở nguồn (`minSourceAvailable`) và chỗ trống ở đích (`minDestinationFree`), giữ các xe trong bản xem trước còn hợp lệ, bổ sung xe khác nếu thiếu, tạo lệnh `origin: 'SIMULATION'`. Không còn đúng → `{ status: 'STALE', reason }`, không thay đổi dữ liệu.
- `applyChargingPriorityRecommendation(rec)`: áp dụng một phần (TC-RES-11). Bỏ các yêu cầu không còn `WAITING` hoặc xe không còn sẵn sàng, gán các yêu cầu còn hợp lệ vào cổng trống theo công suất, trả `APPLIED` kèm `note` ("Đã áp dụng một phần: …"). Chỉ `STALE` khi không còn yêu cầu hợp lệ nào hoặc Hub hết cổng trống.
- `createDispatchOrder` trả `DESTINATION_FULL` kèm `maxFeasible` = min(chỗ trống ở đích, xe sẵn sàng ở nguồn − tồn tối thiểu) để UI gợi ý số xe tối đa (TC-RES-13).

## Dữ liệu mẫu dùng cho demo

| Hub | Hàng đợi | Cổng | Ngoại lệ minh họa |
|---|---|---|---|
| H1 | `CR-004` (SM-033, 15%) | `CP-H1-01`, `CP-H1-03` trống; `CP-H1-02` đang sạc SM-036 | Báo lỗi cổng đang sạc |
| H2 | `CR-001` (SM-019, 12%), `CR-003` (SM-011, 18%) | 3 cổng trống; `CP-H2-02` đang sạc SM-021 | Hub 87% → cảnh báo chỗ đỗ |
| H3 | `CR-005` (SM-042, 19%) | `CP-H3-01` lỗi (INC-001), `CP-H3-02` đang sạc | Hub đầy, không còn cổng sạc trống |
| H5 | — | 3 cổng trống | Hub đích nhiều chỗ để điều phối |

## Kiểm thử

`npm test` → `src/store/chargingSlice.test.ts` (25 test): thứ tự hàng đợi, điều chỉnh có lý do, gán cổng và các lỗi, không gán khi gửi, khung 15 phút, tiến độ pin xe dùng chung/xe cá nhân, giữ cổng 10 phút, xe lỗi khi đang sạc, cổng lỗi giữ lượt, cảnh báo 85%, ước tính giờ bắt đầu, điều phối và bàn giao có kiểm tra xe, hủy lệnh, khuyến nghị `APPLIED` một phần/`STALE`, `maxFeasible` khi Hub đích đầy, lệnh quá hạn.

## Ghi chú cho UI (Lợi)

Các action mới trả thêm lý do lỗi; UI hiện chỉ kiểm tra `ok` nên vẫn chạy, nhưng nên hiển thị đúng lý do:

| Lý do | Gợi ý thông báo |
|---|---|
| `WINDOW_ENDED` | Khung giờ sạc mong muốn đã kết thúc. |
| `VEHICLE_NOT_READY` | Xe không còn ở Hub, đang lỗi hoặc mất kết nối. |
| `VEHICLE_BUSY` | Xe đã được gán ở cổng khác. |
| `HOLD_EXPIRED` | Đã quá 10 phút giữ cổng, yêu cầu sẽ hết hạn. |

Bảng lý do trên được dịch sẵn trong `features/charging/messages.ts` (`chargingFailureText`), dùng ở màn Hàng đợi và Hub & quản lý sạc.

Có thể dùng thêm: `estimateChargingStarts` (cột "Dự kiến" trong hàng đợi), `chargingHoldUntil` (giờ hết giữ cổng), `hubCapacityAlerts` (khối cảnh báo sức chứa ở màn Hub & quản lý sạc theo Figma), `isDispatchOverdue` (lệnh quá hạn).

## Giới hạn

- Dữ liệu trong bộ nhớ, tải lại trang sẽ về dữ liệu mẫu (`resetDemo`).
- Lệnh điều phối bàn giao theo cả lệnh (hợp đồng `DispatchOrder` chưa có trạng thái từng xe).
- Thứ tự hàng đợi tính trên toàn mạng lưới; vị trí theo từng Hub lấy bằng `hubChargingQueue`.
