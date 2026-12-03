import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useMobilityStore } from './useMobilityStore'
import {
  chargingHoldUntil, chargingPointSummary, DISPATCH_RULES, estimateChargingStarts, hubCapacityAlerts, isDispatchEligible, isDispatchOverdue, orderChargingQueue,
} from './chargingSlice'
import type { ChargingRequest, SimulationRecommendation } from '../types'

const S = () => useMobilityStore.getState()
const request = (id: string) => S().chargingRequests.find((item) => item.requestId === id)!
const point = (id: string) => S().chargingPoints.find((item) => item.chargingPointId === id)!
const hub = (id: string) => S().hubs.find((item) => item.hubId === id)!
const vehicle = (id: string) => S().vehicles.find((item) => item.vehicleId === id)!
const queueIds = () => orderChargingQueue(S().chargingRequests, S().chargingQueueOrder).map((item) => item.requestId)
const eligibleAt = (hubId: string) => S().vehicles.filter((item) => item.hubId === hubId && isDispatchEligible(item)).map((item) => item.vehicleId)

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-26T08:00:00+07:00'))
  S().resetDemo()
})
afterEach(() => vi.useRealTimers())

describe('hàng đợi sạc', () => {
  it('pin thấp xếp trước, pin nhập tay chưa xác minh không được ưu tiên cao', () => {
    const base = { source: 'STUDENT', hubId: 'H1', status: 'WAITING', createdAt: new Date().toISOString() } as const
    const requests: ChargingRequest[] = [
      { ...base, requestId: 'A', vehicleId: 'A', battery: 10, batteryVerified: false },
      { ...base, requestId: 'B', vehicleId: 'B', battery: 15, batteryVerified: true },
      { ...base, requestId: 'C', vehicleId: 'C', battery: 15, batteryVerified: true, createdAt: new Date(Date.now() - 60000).toISOString() },
      { ...base, requestId: 'D', vehicleId: 'D', battery: 60, batteryVerified: true, createdAt: new Date(Date.now() - 120000).toISOString() },
    ]
    expect(orderChargingQueue(requests, []).map((item) => item.requestId)).toEqual(['C', 'B', 'D', 'A'])
  })

  it('điều chỉnh thủ công bắt buộc có lý do và được ghi audit', () => {
    const [first, second] = queueIds()
    expect(S().moveChargingRequest(second, 1, '  ')).toEqual({ ok: false, reason: 'REASON_REQUIRED' })
    expect(S().moveChargingRequest(second, 2, 'lý do đủ dài')).toEqual({ ok: false, reason: 'SAME_POSITION' })
    expect(S().moveChargingRequest(second, 1, 'Xe cần chạy ca sáng')).toEqual({ ok: true })
    expect(queueIds().slice(0, 2)).toEqual([second, first])
    expect(S().chargingQueueAdjustments.at(-1)).toMatchObject({ requestId: second, fromPosition: 2, toPosition: 1, actor: 'Operator Minh' })
  })

  it('gán cổng: phải cùng Hub, cổng phải trống; ASSIGNED → CHARGING → FULFILLED', () => {
    expect(S().scheduleChargingRequest('CR-001', 'CP-H1-01')).toEqual({ ok: false, reason: 'WRONG_HUB' })
    expect(S().scheduleChargingRequest('CR-001', 'CP-H2-02')).toEqual({ ok: false, reason: 'POINT_NOT_AVAILABLE' })
    expect(S().scheduleChargingRequest('CR-001', 'CP-H2-01')).toEqual({ ok: true })
    expect(point('CP-H2-01').status).toBe('ASSIGNED')
    expect(S().completeCharging('CR-001')).toEqual({ ok: false, reason: 'INVALID_STATE' })
    S().startCharging('CR-001')
    expect(point('CP-H2-01').status).toBe('CHARGING')
    S().completeCharging('CR-001')
    expect(request('CR-001').status).toBe('FULFILLED')
    expect(point('CP-H2-01').status).toBe('AVAILABLE')
    expect(vehicle('SM-019')).toMatchObject({ battery: 100, status: 'AVAILABLE' })
  })

  it('cổng báo lỗi đưa yêu cầu đang sạc về hàng đợi và tạo sự cố', () => {
    const incidentId = S().reportChargingPointFault('CP-H1-02')
    expect(incidentId).toMatch(/^INC-/)
    expect(point('CP-H1-02').status).toBe('ERROR')
    expect(request('CR-002')).toMatchObject({ status: 'WAITING', chargingPointId: undefined })
  })

  it('xếp lịch tự động chỉ dùng cổng trống cùng Hub', () => {
    const scheduled = S().autoScheduleCharging()
    expect(scheduled).toBeGreaterThan(0)
    for (const item of S().chargingRequests.filter((entry) => entry.status === 'SCHEDULED')) {
      expect(point(item.chargingPointId!).hubId).toBe(item.hubId)
    }
  })
})

describe('điều phối xe', () => {
  it('giữ tối thiểu 3 xe tại Hub nguồn và không vượt chỗ Hub đích', () => {
    const ids = eligibleAt('H2')
    expect(S().createDispatchOrder({ sourceHubId: 'H2', destinationHubId: 'H2', vehicleIds: ids.slice(0, 1) })).toEqual({ ok: false, reason: 'SAME_HUB' })
    expect(S().createDispatchOrder({ sourceHubId: 'H2', destinationHubId: 'H5', vehicleIds: ids.slice(0, ids.length - DISPATCH_RULES.minSourceStock + 1) })).toEqual({ ok: false, reason: 'BELOW_MIN_STOCK' })
    expect(S().createDispatchOrder({ sourceHubId: 'H2', destinationHubId: 'H3', vehicleIds: ids.slice(0, 1) })).toEqual({ ok: false, reason: 'DESTINATION_FULL', maxFeasible: 0 })
    expect(S().createDispatchOrder({ sourceHubId: 'H2', destinationHubId: 'H5', vehicleIds: ['SM-011'] })).toEqual({ ok: false, reason: 'VEHICLE_NOT_ELIGIBLE', vehicleIds: ['SM-011'] })
  })

  it('tạo lệnh rồi bàn giao cập nhật đúng bộ đếm Hub', () => {
    const ids = eligibleAt('H2').slice(0, 4)
    const h2 = hub('H2').occupiedSlots
    const h5 = { ...hub('H5') }
    const result = S().createDispatchOrder({ sourceHubId: 'H2', destinationHubId: 'H5', vehicleIds: ids })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(ids.every((id) => vehicle(id).status === 'IN_TRANSIT')).toBe(true)
    expect(hub('H2').occupiedSlots).toBe(h2 - 4)
    expect(hub('H5').incomingReserved).toBe(h5.incomingReserved + 4)
    S().completeDispatchOrder(result.orderId)
    expect(ids.every((id) => vehicle(id).hubId === 'H5' && vehicle(id).status === 'AVAILABLE')).toBe(true)
    expect(hub('H5')).toMatchObject({ incomingReserved: h5.incomingReserved, occupiedSlots: h5.occupiedSlots + 4 })
  })

  it('hủy lệnh trả xe và bộ đếm về như cũ', () => {
    const ids = eligibleAt('H2').slice(0, 2)
    const before = { h2: { ...hub('H2') }, h5: { ...hub('H5') } }
    const result = S().createDispatchOrder({ sourceHubId: 'H2', destinationHubId: 'H5', vehicleIds: ids })
    if (!result.ok) throw new Error(result.reason)
    S().cancelDispatchOrder(result.orderId)
    expect(hub('H2')).toEqual(before.h2)
    expect(hub('H5')).toEqual(before.h5)
    expect(ids.every((id) => vehicle(id).status === 'AVAILABLE' && vehicle(id).hubId === 'H2')).toBe(true)
  })
})

const MIN = 60 * 1000
const advance = (minutes: number) => vi.setSystemTime(Date.now() + minutes * MIN)
// The app sends vehicle heartbeats every 5 seconds (demo clock); step minute by minute to keep them alive
const advanceLive = (minutes: number) => {
  for (let step = 0; step < minutes; step += 1) {
    advance(1)
    S().tickVehicleTelemetry()
    S().tickChargingProgress()
  }
}
const inMinutes = (minutes: number) => new Date(Date.now() + minutes * MIN).toISOString()
const submitPrivate = (desiredStartMinutes: number, desiredEndMinutes = desiredStartMinutes + 90) => {
  const result = S().submitPrivateEvChargingRequest({ studentId: 'S-02', evId: 'PE-021', hubId: 'H1', desiredStart: inMinutes(desiredStartMinutes), desiredEnd: inMinutes(desiredEndMinutes) })
  if (!result.ok) throw new Error(result.reason)
  return result.requestId
}

describe('tiến độ phiên sạc', () => {
  it('tăng pin xe dùng chung theo thời gian và công suất cổng', () => {
    expect(S().scheduleChargingRequest('CR-001', 'CP-H2-01').ok).toBe(true)
    expect(S().startCharging('CR-001').ok).toBe(true)

    advanceLive(2)

    // CP-H2-01 is 11 kW, so the rate is scaled from the 7.4 kW baseline.
    expect(request('CR-001')).toMatchObject({ status: 'CHARGING', battery: 15.7, batteryVerified: true })
    expect(vehicle('SM-019')).toMatchObject({ battery: 15.7, status: 'PENDING_CHARGING' })
    expect(point('CP-H2-01').status).toBe('CHARGING')
  })

  it('cập nhật pin và telemetry của xe cá nhân trong phiên sạc', () => {
    const id = submitPrivate(0)
    expect(S().scheduleChargingRequest(id, 'CP-H1-01').ok).toBe(true)
    expect(S().startCharging(id).ok).toBe(true)

    advanceLive(2)

    expect(request(id)).toMatchObject({ status: 'CHARGING', battery: 37.5, batteryVerified: true })
    expect(S().privateEVs.find((ev) => ev.evId === 'PE-021')?.battery).toBe(37.5)
  })

  it('automatically stops a session at 95%, releases the point, and returns a healthy fleet vehicle to service', () => {
    expect(S().scheduleChargingRequest('CR-001', 'CP-H2-01').ok).toBe(true)
    expect(S().startCharging('CR-001').ok).toBe(true)

    advanceLive(60)

    expect(request('CR-001')).toMatchObject({ status: 'FULFILLED', battery: 95, batteryVerified: true })
    expect(vehicle('SM-019')).toMatchObject({ status: 'AVAILABLE', battery: 95 })
    expect(point('CP-H2-01')).toMatchObject({ status: 'AVAILABLE', vehicleId: undefined })
  })
})

describe('lập lịch theo thiết kế (UC-RES-03)', () => {
  it('gửi yêu cầu không gán cổng; bộ lập lịch gán cổng công suất cao nhất cùng Hub', () => {
    const id = submitPrivate(5)
    expect(request(id).status).toBe('WAITING')
    expect(request(id).chargingPointId).toBeUndefined()
    expect(S().chargingPoints.filter((item) => item.status === 'ASSIGNED')).toHaveLength(0)
    S().autoScheduleCharging('H1')
    // CR-004 (pin 15%) đứng trước xe cá nhân 35% nên lấy cổng 11 kW
    expect(request('CR-004')).toMatchObject({ status: 'SCHEDULED', chargingPointId: 'CP-H1-03' })
    expect(request(id)).toMatchObject({ status: 'SCHEDULED', chargingPointId: 'CP-H1-01', scheduledStart: inMinutes(5) })
    expect(request('CR-001').status).toBe('WAITING') // chỉ xếp lịch Hub được chọn
  })

  it('yêu cầu có giờ mong muốn còn xa chưa giữ cổng; vào khung 15 phút mới được xếp', () => {
    const id = submitPrivate(60)
    S().autoScheduleCharging()
    expect(request(id).status).toBe('WAITING')
    advanceLive(46)
    S().autoScheduleCharging()
    expect(request(id).status).toBe('SCHEDULED')
  })

  it('không xếp lịch xe chia sẻ đang lỗi / mất kết nối, không gán hai cổng cho một xe, không xếp sau khi hết khung giờ', () => {
    S().setVehicleTelemetry('SM-019', { faultCode: 'ERR-BAT-09' })
    expect(S().scheduleChargingRequest('CR-001', 'CP-H2-01')).toEqual({ ok: false, reason: 'VEHICLE_NOT_READY' })
    useMobilityStore.setState((state) => ({ chargingRequests: [...state.chargingRequests, { ...request('CR-003'), requestId: 'CR-DUP' }] }))
    expect(S().scheduleChargingRequest('CR-003', 'CP-H2-01')).toEqual({ ok: true })
    expect(S().scheduleChargingRequest('CR-DUP', 'CP-H2-03')).toEqual({ ok: false, reason: 'VEHICLE_BUSY' })
    const id = submitPrivate(5, 20)
    advance(21)
    expect(S().scheduleChargingRequest(id, 'CP-H1-01')).toEqual({ ok: false, reason: 'WINDOW_ENDED' })
  })

  it('ước tính giờ bắt đầu: Hub còn cổng trống bắt đầu ngay, H3 phải chờ cổng đang sạc', () => {
    // SM-048 (55%) reaches the 95% auto-stop target in 32 minutes at 7.4 kW.
    useMobilityStore.setState((state) => ({ chargingRequests: state.chargingRequests.map((item) => item.requestId === 'CR-007' ? { ...item, scheduledStart: inMinutes(0) } : item) }))
    const id = submitPrivate(30)
    const starts = estimateChargingStarts(S().chargingRequests, S().chargingQueueOrder, S().chargingPoints)
    expect(starts.get('CR-001')).toBe(inMinutes(0))
    expect(starts.get('CR-005')).toBe(inMinutes(32))
    expect(starts.get(id)).toBe(inMinutes(30)) // không sớm hơn giờ sinh viên mong muốn
  })
})

describe('ước tính giờ bắt đầu khi cổng còn bận', () => {
  it('cổng vẫn đang sạc quá thời lượng dự kiến không được coi là trống ngay', () => {
    // CR-007 trên CP-H3-02 bắt đầu 45 phút trước, theo tốc độ demo lẽ ra đã xong nhưng cổng vẫn CHARGING
    const start = new Date(estimateChargingStarts(S().chargingRequests, S().chargingQueueOrder, S().chargingPoints).get('CR-005')!).getTime()
    expect(start - Date.now()).toBeGreaterThanOrEqual(5 * 60 * 1000)
  })
})

describe('phiên sạc và giữ cổng (UC-OP-02)', () => {
  it('sinh viên không cắm sạc trong 10 phút sau giờ bắt đầu → hết hạn, nhả cổng, ghi lịch sử', () => {
    const id = submitPrivate(5)
    S().scheduleChargingRequest(id, 'CP-H1-01')
    expect(chargingHoldUntil(request(id))).toBe(inMinutes(15))
    advanceLive(16)
    expect(S().startCharging(id)).toEqual({ ok: false, reason: 'HOLD_EXPIRED' })
    expect(S().expireChargingRequests()).toBe(1)
    expect(request(id).status).toBe('EXPIRED')
    expect(point('CP-H1-01')).toMatchObject({ status: 'AVAILABLE', vehicleId: undefined })
    expect(S().chargingRequestEvents.filter((event) => event.requestId === id).map((event) => event.type)).toEqual(['SUBMITTED', 'SCHEDULED', 'EXPIRED'])
  })

  it('xe chia sẻ báo lỗi khi đang chờ cắm hoặc đang sạc → về hàng đợi, nhả cổng', () => {
    S().scheduleChargingRequest('CR-001', 'CP-H2-01')
    S().setVehicleTelemetry('SM-019', { faultCode: 'ERR-BAT-09' })
    S().setVehicleTelemetry('SM-021', { heartbeatLost: true })
    expect(S().expireChargingRequests()).toBe(2)
    expect(request('CR-001')).toMatchObject({ status: 'WAITING', chargingPointId: undefined })
    expect(request('CR-006')).toMatchObject({ status: 'WAITING', chargingPointId: undefined })
    expect(point('CP-H2-01').status).toBe('AVAILABLE')
    expect(point('CP-H2-02').status).toBe('AVAILABLE')
    expect(S().autoScheduleCharging('H2')).toBe(1) // chỉ CR-003 còn đủ điều kiện
  })

  it('cổng lỗi: yêu cầu giữ thời điểm tạo nên không mất lượt', () => {
    const createdAt = request('CR-002').createdAt
    S().reportChargingPointFault('CP-H1-02', 'OVERHEAT')
    expect(request('CR-002').createdAt).toBe(createdAt)
    expect(S().incidents.at(-1)).toMatchObject({ assetId: 'CP-H1-02', faultCode: 'OVERHEAT', severity: 'HIGH' })
    expect(S().reportChargingPointFault('CP-H1-02')).toBeUndefined() // không mở trùng sự cố
  })
})

describe('cảnh báo sức chứa (UC-RES-01)', () => {
  it('H3 đầy chỗ và hết cổng là CRITICAL, H2 vượt 85% là WARNING', () => {
    const alerts = hubCapacityAlerts(S().hubs, S().chargingPoints)
    expect(alerts[0]).toMatchObject({ severity: 'CRITICAL' })
    expect(alerts).toEqual(expect.arrayContaining([
      expect.objectContaining({ hubId: 'H3', kind: 'PARKING', severity: 'CRITICAL', suggestedAction: 'REDISTRIBUTE_VEHICLES' }),
      expect.objectContaining({ hubId: 'H3', kind: 'CHARGING', utilization: 100, suggestedAction: 'ADJUST_CHARGING_SCHEDULE' }),
      expect.objectContaining({ hubId: 'H2', kind: 'PARKING', severity: 'WARNING' }),
    ]))
    expect(alerts.some((alert) => alert.hubId === 'H5')).toBe(false)
    expect(chargingPointSummary(S().chargingPoints, 'H3')).toEqual({ total: 2, available: 0, assigned: 0, charging: 1, error: 1 })
  })
})

describe('điều phối: tới Hub đích và khuyến nghị (UC-RES-02)', () => {
  it('xe lỗi hoặc pin thấp khi tới nơi không được mở cho thuê', () => {
    const [a, b, c] = eligibleAt('H2')
    const result = S().createDispatchOrder({ sourceHubId: 'H2', destinationHubId: 'H5', vehicleIds: [a, b, c] })
    if (!result.ok) throw new Error(result.reason)
    S().setVehicleTelemetry(a, { faultCode: 'ERR-MOT-01' })
    S().setVehicleTelemetry(b, { battery: 18 })
    const h5 = { ...hub('H5') }
    S().completeDispatchOrder(result.orderId)
    expect(vehicle(a)).toMatchObject({ hubId: 'H5', status: 'UNAVAILABLE' })
    expect(vehicle(b)).toMatchObject({ hubId: 'H5', status: 'PENDING_CHARGING' })
    expect(vehicle(c)).toMatchObject({ hubId: 'H5', status: 'AVAILABLE' })
    expect(S().incidents.at(-1)).toMatchObject({ assetId: a, severity: 'HIGH' })
    expect(S().chargingRequests.filter((item) => item.vehicleId === b && item.status === 'WAITING')).toHaveLength(1)
    expect(hub('H5')).toMatchObject({ occupiedSlots: h5.occupiedSlots + 3, incomingReserved: h5.incomingReserved - 3 })
    expect(S().completeDispatchOrder(result.orderId)).toEqual({ ok: false, reason: 'INVALID_STATE' })
  })

  it('khuyến nghị điều phối còn đúng thì APPLIED, dữ liệu đổi thì STALE và không đổi gì', () => {
    const ids = eligibleAt('H2').slice(0, 2)
    const recommendation: SimulationRecommendation = {
      recommendationId: 'KN-1', kind: 'DISPATCH', title: '', description: '', precheck: '', status: 'PROPOSED',
      sourceHubId: 'H2', destinationHubId: 'H5', vehicleIds: ids, minSourceAvailable: 2 + DISPATCH_RULES.minSourceStock, minDestinationFree: 2,
    }
    S().simulateWalkInRentals('H2', eligibleAt('H2').length - 3)
    const before = JSON.stringify({ vehicles: S().vehicles, hubs: S().hubs, orders: S().dispatchOrders })
    const stale = S().applyDispatchRecommendation(recommendation)
    expect(stale.status).toBe('STALE')
    expect(JSON.stringify({ vehicles: S().vehicles, hubs: S().hubs, orders: S().dispatchOrders })).toBe(before)
    S().resetDemo()
    const applied = S().applyDispatchRecommendation(recommendation)
    expect(applied).toMatchObject({ status: 'APPLIED' })
    expect(S().dispatchOrders.at(-1)).toMatchObject({ origin: 'SIMULATION', vehicleIds: ids })
  })

  it('khuyến nghị ưu tiên sạc đã cũ: bỏ yêu cầu hỏng, áp dụng phần còn lại (TC-RES-11)', () => {
    const recommendation: SimulationRecommendation = {
      recommendationId: 'KN-2', kind: 'CHARGING_PRIORITY', title: '', description: '', precheck: '', status: 'PROPOSED',
      destinationHubId: 'H2', requestIds: ['CR-001', 'CR-003'],
    }
    S().setVehicleTelemetry('SM-011', { faultCode: 'ERR-BAT-09' })
    const partial = S().applyChargingPriorityRecommendation(recommendation)
    expect(partial).toMatchObject({ status: 'APPLIED', scheduledRequestIds: ['CR-001'] })
    expect(partial.status === 'APPLIED' && partial.note).toContain('SM-011')
    expect(request('CR-001')).toMatchObject({ status: 'SCHEDULED', chargingPointId: 'CP-H2-01' })
    expect(point('CP-H2-01')).toMatchObject({ status: 'ASSIGNED', vehicleId: 'SM-019' })
    expect(request('CR-003').status).toBe('WAITING')
    expect(request('CR-003').chargingPointId).toBeUndefined()
  })

  it('khuyến nghị ưu tiên sạc STALE và không đổi gì khi không còn yêu cầu nào hợp lệ', () => {
    const recommendation: SimulationRecommendation = {
      recommendationId: 'KN-3', kind: 'CHARGING_PRIORITY', title: '', description: '', precheck: '', status: 'PROPOSED',
      destinationHubId: 'H2', requestIds: ['CR-003'],
    }
    S().setVehicleTelemetry('SM-011', { faultCode: 'ERR-BAT-09' })
    const pointsBefore = S().chargingPoints
    expect(S().applyChargingPriorityRecommendation(recommendation).status).toBe('STALE')
    expect(S().chargingPoints).toBe(pointsBefore)
    S().setVehicleTelemetry('SM-011', { faultCode: null })
    expect(S().applyChargingPriorityRecommendation(recommendation)).toEqual({ status: 'APPLIED', scheduledRequestIds: ['CR-003'], note: undefined })
  })

  it('Hub đích mất chỗ giữa lúc kiểm tra và xác nhận: trả số xe tối đa còn khả thi, không đổi gì (TC-RES-13)', () => {
    const ready = eligibleAt('H2')
    const free = 2
    useMobilityStore.setState((state) => ({ hubs: state.hubs.map((item) => item.hubId === 'H5' ? { ...item, occupiedSlots: item.totalSlots - item.heldSlots - item.incomingReserved - free } : item) }))
    const vehiclesBefore = S().vehicles
    const incomingBefore = hub('H5').incomingReserved
    const result = S().createDispatchOrder({ sourceHubId: 'H2', destinationHubId: 'H5', vehicleIds: ready.slice(0, 4) })
    expect(result).toEqual({ ok: false, reason: 'DESTINATION_FULL', maxFeasible: free })
    expect(S().vehicles).toBe(vehiclesBefore)
    expect(hub('H5').incomingReserved).toBe(incomingBefore)
  })

  it('lệnh quá ETA + 30 phút được đánh dấu quá hạn', () => {
    const result = S().createDispatchOrder({ sourceHubId: 'H2', destinationHubId: 'H5', vehicleIds: eligibleAt('H2').slice(0, 1) })
    if (!result.ok) throw new Error(result.reason)
    const order = () => S().dispatchOrders.find((item) => item.orderId === result.orderId)!
    advance(44)
    expect(isDispatchOverdue(order())).toBe(false)
    advance(2)
    expect(isDispatchOverdue(order())).toBe(true)
  })
})
