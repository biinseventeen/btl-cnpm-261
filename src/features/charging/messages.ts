// Operator-facing text for the failure reasons returned by chargingSlice actions
import type { ChargingActionResult, ScheduleResult } from '../../store/chargingSlice'

type Reason = Exclude<ScheduleResult, { ok: true }>['reason'] | Exclude<ChargingActionResult, { ok: true }>['reason']

const reasonText: Record<Reason, string> = {
  NOT_FOUND: 'Không tìm thấy yêu cầu sạc.',
  POINT_NOT_AVAILABLE: 'Cổng đã chọn không còn trống.',
  WRONG_HUB: 'Cổng thuộc Hub khác với yêu cầu.',
  INVALID_STATE: 'Thao tác không hợp lệ với trạng thái hiện tại của yêu cầu hoặc cổng.',
  WINDOW_ENDED: 'Khung giờ sạc mong muốn đã kết thúc.',
  VEHICLE_NOT_READY: 'Xe không còn ở Hub, đang lỗi hoặc mất kết nối.',
  VEHICLE_BUSY: 'Xe đã được gán ở cổng khác.',
  HOLD_EXPIRED: 'Đã quá 10 phút giữ cổng, yêu cầu sẽ hết hạn.',
}

export const chargingFailureText = (result: { ok: false; reason: Reason }) => reasonText[result.reason]
