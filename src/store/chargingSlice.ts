// Charging & Resource Management actions (logic owner: Kiệt): charging queue (ChargingScheduler),
// charging points and sessions (ChargingSessionManager), manual queue adjustments, capacity alerts
// (CapacityMonitor), vehicle dispatch between Hubs (VehicleDispatcher) and applying What-if
// recommendations (RES02RecommendationAdapter). Merged into useMobilityStore.
//
// Mapping to the Submission 3 design and the rules agreed in the Submission 4 build plan:
// - A submitted request only enters the queue; a charging point is assigned by the scheduler
//   (autoScheduleCharging) or by the operator (scheduleChargingRequest), never at submission time.
// - ASSIGNED holds the point; it becomes CHARGING only after the simulated vehicle connection.
// - A point held for a student's private EV waits until scheduledStart + 10 minutes (no-show → EXPIRED).
// - Every action validates against live state first and changes nothing when a check fails.
import type { StateCreator } from 'zustand'
import type {
  ChargingPoint, ChargingQueueAdjustment, ChargingRequest, DispatchOrder, Hub, SimulationRecommendation, Vehicle, VehicleStatus,
} from '../types'
import { adjustHub, HUB_ALERT_UTILIZATION, hubFreeSlots, hubUtilization, MINUTE, nextCode, updateById, type Fail } from './storeUtils'
import { isHeartbeatFresh, JOURNEY_RULES } from './vehicleJourneySlice'
import type { MobilityState } from './useMobilityStore'

export const CHARGING_RULES = {
  lowBattery: JOURNEY_RULES.minBattery, // battery ≤ 20% → high priority
  holdMinutes: 10, // a point held for a student waits until scheduledStart + 10 minutes
  lookaheadMinutes: 15, // the auto scheduler only books requests whose desired start is this close
  fullBattery: 100,
  autoStopBattery: 95, // the demo disconnects automatically within the design's 95–100% range
  minutesPerPercentAt7kW: 0.8, // demo charging speed used for the expected start/finish times
  minSessionMinutes: 5, // shortest charging session the estimate assumes
}

export const DISPATCH_RULES = {
  minSourceStock: 3, // the source Hub keeps at least 3 ready vehicles after a dispatch
  travelMinutes: 15,
  overdueGraceMinutes: 30, // an order still running 30 minutes after its ETA is flagged overdue
}

export const OPERATOR_NAME = 'Operator Minh'

const CHARGING_POINT_FAULT = 'ERR-CP-FAULT'

export type ScheduleResult =
  | { ok: true }
  | Fail<'NOT_FOUND' | 'POINT_NOT_AVAILABLE' | 'WRONG_HUB' | 'INVALID_STATE' | 'WINDOW_ENDED' | 'VEHICLE_NOT_READY' | 'VEHICLE_BUSY'>
export type ChargingActionResult = { ok: true } | Fail<'NOT_FOUND' | 'INVALID_STATE' | 'VEHICLE_NOT_READY' | 'HOLD_EXPIRED'>
export type MoveQueueResult = { ok: true } | Fail<'NOT_IN_QUEUE' | 'SAME_POSITION' | 'REASON_REQUIRED' | 'INVALID_POSITION'>
export type CreateDispatchResult =
  | { ok: true; orderId: string }
  | Fail<'SAME_HUB' | 'HUB_NOT_FOUND' | 'NO_VEHICLES' | 'BELOW_MIN_STOCK'>
  // TC-RES-13: the destination lost capacity since validation; maxFeasible is what still fits
  | { ok: false; reason: 'DESTINATION_FULL'; maxFeasible: number }
  | { ok: false; reason: 'VEHICLE_NOT_ELIGIBLE'; vehicleIds: string[] }
// Outcome of re-checking a What-if recommendation against live data (RES02RecommendationAdapter.apply)
export type RecommendationApplyResult =
  | { status: 'APPLIED'; orderId?: string; scheduledRequestIds?: string[]; note?: string }
  | { status: 'STALE'; reason: string }

export interface CreateDispatchInput {
  sourceHubId: string
  destinationHubId: string
  vehicleIds: string[]
  origin?: DispatchOrder['origin']
}

export interface ChargingSlice {
  chargingQueueOrder: string[]
  chargingQueueAdjustments: ChargingQueueAdjustment[]
  scheduleChargingRequest: (requestId: string, chargingPointId: string) => ScheduleResult
  autoScheduleCharging: (hubId?: string) => number
  moveChargingRequest: (requestId: string, toPosition: number, reason: string) => MoveQueueResult
  startCharging: (requestId: string) => ChargingActionResult
  tickChargingProgress: (now?: number) => number
  completeCharging: (requestId: string) => ChargingActionResult
  rescheduleChargingRequest: (requestId: string) => ChargingActionResult
  reportChargingPointFault: (chargingPointId: string, faultCode?: string) => string | undefined
  restoreChargingPoint: (chargingPointId: string) => void
  expireChargingRequests: (now?: number) => number
  createDispatchOrder: (input: CreateDispatchInput) => CreateDispatchResult
  completeDispatchOrder: (orderId: string) => ChargingActionResult
  cancelDispatchOrder: (orderId: string) => ChargingActionResult
  applyDispatchRecommendation: (recommendation: SimulationRecommendation) => RecommendationApplyResult
  applyChargingPriorityRecommendation: (recommendation: SimulationRecommendation) => RecommendationApplyResult
}

// ───────────────────────── Queue rule (ChargingScheduler) ─────────────────────────

// Only verified telemetry can qualify for the low-battery priority.
export const isHighPriority = (request: ChargingRequest) =>
  request.batteryVerified !== false && request.battery <= CHARGING_RULES.lowBattery

// Demo scheduler rule: verified low-battery requests first (lowest battery, then longest wait).
// All other requests, including unverified manual entries, are treated as normal priority by wait time.
export const compareQueueRule = (a: ChargingRequest, b: ChargingRequest) =>
  Number(isHighPriority(b)) - Number(isHighPriority(a))
  || (isHighPriority(a) && isHighPriority(b) ? a.battery - b.battery : 0)
  || a.createdAt.localeCompare(b.createdAt)
  || a.requestId.localeCompare(b.requestId)

// Effective queue: requests placed manually keep their order, new ones slot in by the rule
export const orderChargingQueue = (requests: ChargingRequest[], manualOrder: string[]) => {
  const waiting = requests.filter((request) => request.status === 'WAITING')
  const byId = new Map(waiting.map((request) => [request.requestId, request]))
  const ordered = manualOrder.filter((id) => byId.has(id)).map((id) => byId.get(id)!)
  const pinned = new Set(ordered.map((request) => request.requestId))
  for (const request of waiting.filter((item) => !pinned.has(item.requestId)).sort(compareQueueRule)) {
    const index = ordered.findIndex((other) => compareQueueRule(request, other) < 0)
    if (index < 0) ordered.push(request)
    else ordered.splice(index, 0, request)
  }
  return ordered
}

// Queue of one Hub with the position inside that Hub (the global order is kept)
export const hubChargingQueue = (requests: ChargingRequest[], manualOrder: string[], hubId: string) =>
  orderChargingQueue(requests, manualOrder).filter((request) => request.hubId === hubId)
    .map((request, index) => ({ request, position: index + 1 }))

// Minutes to bring a battery to full on a point of the given power
export const chargingMinutes = (battery: number, powerKw: number) =>
  Math.max(CHARGING_RULES.minSessionMinutes, Math.ceil((CHARGING_RULES.autoStopBattery - battery) * CHARGING_RULES.minutesPerPercentAt7kW * (7.4 / Math.max(powerKw, 1))))

// Until when a point stays held for a scheduled student request (no hold for SYSTEM vehicles already at the Hub)
export const chargingHoldUntil = (request: ChargingRequest) =>
  request.source === 'STUDENT' && request.status === 'SCHEDULED' && request.scheduledStart
    ? new Date(new Date(request.scheduledStart).getTime() + CHARGING_RULES.holdMinutes * MINUTE).toISOString()
    : undefined

// A request may only be scheduled before its desired window ends
const windowEnded = (request: ChargingRequest, now: number) => !!request.desiredEnd && now > new Date(request.desiredEnd).getTime()

// The auto scheduler waits for requests whose desired start is still far ahead, so no point is blocked for hours
export const isWithinLookahead = (request: ChargingRequest, now = Date.now()) =>
  !request.desiredStart || new Date(request.desiredStart).getTime() <= now + CHARGING_RULES.lookaheadMinutes * MINUTE

// A shared vehicle can be charged only when it is parked at the request Hub, waiting for charge and healthy.
// Private EVs (source STUDENT) have no fleet telemetry, so they are always accepted.
export const isChargingVehicleReady = (request: ChargingRequest, vehicles: Vehicle[], now = Date.now()) => {
  if (request.source === 'STUDENT') return true
  const vehicle = vehicles.find((item) => item.vehicleId === request.vehicleId)
  return !!vehicle && vehicle.hubId === request.hubId && vehicle.status === 'PENDING_CHARGING'
    && !vehicle.faultCode && isHeartbeatFresh(vehicle, now)
}

const vehicleOnOtherPoint = (points: ChargingPoint[], vehicleId: string, exceptPointId?: string) =>
  points.some((point) => point.vehicleId === vehicleId && point.chargingPointId !== exceptPointId
    && (point.status === 'ASSIGNED' || point.status === 'CHARGING'))

// Expected start of every waiting request: points free up in queue order (demo estimate, not stored)
export const estimateChargingStarts = (requests: ChargingRequest[], manualOrder: string[], points: ChargingPoint[], now = Date.now()) => {
  const estimates = new Map<string, string>()
  const byHub = new Map<string, ChargingRequest[]>()
  for (const request of orderChargingQueue(requests, manualOrder)) byHub.set(request.hubId, [...(byHub.get(request.hubId) ?? []), request])
  for (const [hubId, queue] of byHub) {
    const lanes = points.filter((point) => point.hubId === hubId && point.status !== 'ERROR').map((point) => {
      const current = requests.find((request) => request.chargingPointId === point.chargingPointId && (request.status === 'SCHEDULED' || request.status === 'CHARGING'))
      const start = current?.scheduledStart ? new Date(current.scheduledStart).getTime() : now
      // The demo does not simulate charging progress: a point that is still busy frees up no sooner than the minimum session
      const busyUntil = current ? Math.max(now + CHARGING_RULES.minSessionMinutes * MINUTE, start + chargingMinutes(current.battery, point.powerKw) * MINUTE) : now
      return { powerKw: point.powerKw, freeAt: busyUntil }
    })
    if (lanes.length === 0) continue
    for (const request of queue) {
      const lane = lanes.sort((a, b) => a.freeAt - b.freeAt || b.powerKw - a.powerKw)[0]
      const desired = request.desiredStart ? new Date(request.desiredStart).getTime() : now
      const start = Math.max(lane.freeAt, desired, now)
      estimates.set(request.requestId, new Date(start).toISOString())
      lane.freeAt = start + chargingMinutes(request.battery, lane.powerKw) * MINUTE
    }
  }
  return estimates
}

// ───────────────────────── Capacity (CapacityMonitor) ─────────────────────────

export interface ChargingPointSummary { total: number; available: number; assigned: number; charging: number; error: number }

export const chargingPointSummary = (points: ChargingPoint[], hubId?: string): ChargingPointSummary => {
  const list = hubId ? points.filter((point) => point.hubId === hubId) : points
  const count = (status: ChargingPoint['status']) => list.filter((point) => point.status === status).length
  return { total: list.length, available: count('AVAILABLE'), assigned: count('ASSIGNED'), charging: count('CHARGING'), error: count('ERROR') }
}

// Share of the Hub charging points that cannot take a new vehicle (assigned, charging or broken)
export const chargingUtilization = (points: ChargingPoint[], hubId: string) => {
  const summary = chargingPointSummary(points, hubId)
  return summary.total === 0 ? 0 : Math.round(((summary.total - summary.available) / summary.total) * 100)
}

export interface HubCapacityAlert {
  hubId: string
  kind: 'PARKING' | 'CHARGING'
  utilization: number
  severity: 'WARNING' | 'CRITICAL'
  // RES-02 for crowded parking, RES-03 for saturated charging points
  suggestedAction: 'REDISTRIBUTE_VEHICLES' | 'ADJUST_CHARGING_SCHEDULE'
}

// Hubs at or above the 85% design threshold; 100% is critical. Most severe first.
export const hubCapacityAlerts = (hubs: Hub[], points: ChargingPoint[]): HubCapacityAlert[] => {
  const alerts: HubCapacityAlert[] = []
  const severity = (value: number) => value >= 100 ? 'CRITICAL' as const : 'WARNING' as const
  for (const hub of hubs) {
    const parking = hubUtilization(hub)
    if (parking >= HUB_ALERT_UTILIZATION) alerts.push({ hubId: hub.hubId, kind: 'PARKING', utilization: parking, severity: severity(parking), suggestedAction: 'REDISTRIBUTE_VEHICLES' })
    if (points.some((point) => point.hubId === hub.hubId)) {
      const charging = chargingUtilization(points, hub.hubId)
      if (charging >= HUB_ALERT_UTILIZATION) alerts.push({ hubId: hub.hubId, kind: 'CHARGING', utilization: charging, severity: severity(charging), suggestedAction: 'ADJUST_CHARGING_SCHEDULE' })
    }
  }
  return alerts.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'CRITICAL' ? -1 : 1) || b.utilization - a.utilization)
}

// ───────────────────────── Dispatch (VehicleDispatcher) ─────────────────────────

export const isDispatchEligible = (vehicle: Vehicle, now = Date.now()) =>
  vehicle.status === 'AVAILABLE' && vehicle.battery > JOURNEY_RULES.minBattery && !vehicle.faultCode && isHeartbeatFresh(vehicle, now)

export const dispatchEta = (order: DispatchOrder) =>
  order.createdAt ? new Date(new Date(order.createdAt).getTime() + (order.etaMinutes ?? DISPATCH_RULES.travelMinutes) * MINUTE).toISOString() : undefined

export const isDispatchOverdue = (order: DispatchOrder, now = Date.now()) => {
  const eta = dispatchEta(order)
  return order.status === 'IN_PROGRESS' && !!eta && now > new Date(eta).getTime() + DISPATCH_RULES.overdueGraceMinutes * MINUTE
}

// Condition of a vehicle when it reaches the destination Hub (same priority as a return)
const arrivalStatus = (vehicle: Vehicle, now: number): { status: VehicleStatus; incident?: string } => {
  if (!isHeartbeatFresh(vehicle, now)) return { status: 'DISCONNECTED', incident: 'Mất heartbeat khi điều phối' }
  if (vehicle.faultCode) return { status: 'UNAVAILABLE', incident: `Xe báo lỗi ${vehicle.faultCode} khi điều phối` }
  if (vehicle.battery <= JOURNEY_RULES.minBattery) return { status: 'PENDING_CHARGING' }
  return { status: 'AVAILABLE' }
}

const OPEN_CHARGING_STATUSES: ChargingRequest['status'][] = ['NEEDS_VERIFICATION', 'WAITING', 'SCHEDULED', 'CHARGING']

export const createChargingSlice: StateCreator<MobilityState, [], [], ChargingSlice> = (set, get) => {
  const releasePoint = (chargingPointId?: string) => (points: ChargingPoint[]) => points.map((point) =>
    point.chargingPointId === chargingPointId && point.status !== 'ERROR' ? { ...point, status: 'AVAILABLE' as const, vehicleId: undefined } : point)

  const backToQueue = (request: ChargingRequest): ChargingRequest => ({
    ...request, status: 'WAITING', chargingPointId: undefined, scheduledStart: undefined,
    chargingStartedAt: undefined, chargingStartBattery: undefined,
  })

  return {
    chargingQueueOrder: [],
    chargingQueueAdjustments: [],

    scheduleChargingRequest: (requestId, chargingPointId) => {
      const state = get()
      const now = Date.now()
      const point = state.chargingPoints.find((item) => item.chargingPointId === chargingPointId)
      const request = state.chargingRequests.find((item) => item.requestId === requestId)
      if (!point || !request) return { ok: false, reason: 'NOT_FOUND' }
      if (request.status !== 'WAITING') return { ok: false, reason: 'INVALID_STATE' }
      if (point.hubId !== request.hubId) return { ok: false, reason: 'WRONG_HUB' }
      if (point.status !== 'AVAILABLE') return { ok: false, reason: 'POINT_NOT_AVAILABLE' }
      if (windowEnded(request, now)) return { ok: false, reason: 'WINDOW_ENDED' }
      if (!isChargingVehicleReady(request, state.vehicles, now)) return { ok: false, reason: 'VEHICLE_NOT_READY' }
      if (vehicleOnOtherPoint(state.chargingPoints, request.vehicleId)) return { ok: false, reason: 'VEHICLE_BUSY' }
      const desired = request.desiredStart ? new Date(request.desiredStart).getTime() : now
      set((current) => ({
        chargingPoints: updateById(current.chargingPoints, 'chargingPointId', chargingPointId, { status: 'ASSIGNED', vehicleId: request.vehicleId }),
        chargingRequests: updateById(current.chargingRequests, 'requestId', requestId, {
          status: 'SCHEDULED', chargingPointId, scheduledStart: new Date(Math.max(now, desired)).toISOString(),
        }),
      }))
      return { ok: true }
    },

    // ChargingScheduler.reschedule: clean up first, then give free points to the queue in order.
    // A request that cannot be served yet keeps its place; the ones behind it in another Hub still get points.
    autoScheduleCharging: (hubId) => {
      get().expireChargingRequests()
      const now = Date.now()
      let scheduled = 0
      for (const request of orderChargingQueue(get().chargingRequests, get().chargingQueueOrder)) {
        if ((hubId && request.hubId !== hubId) || !isWithinLookahead(request, now)) continue
        const point = get().chargingPoints.filter((item) => item.hubId === request.hubId && item.status === 'AVAILABLE')
          .sort((a, b) => b.powerKw - a.powerKw || a.chargingPointId.localeCompare(b.chargingPointId))[0]
        if (point && get().scheduleChargingRequest(request.requestId, point.chargingPointId).ok) scheduled += 1
      }
      return scheduled
    },

    // ChargingScheduler.overridePriority: mandatory reason, audit trail with actor and old/new position
    moveChargingRequest: (requestId, toPosition, reason) => {
      const queue = orderChargingQueue(get().chargingRequests, get().chargingQueueOrder)
      const from = queue.findIndex((request) => request.requestId === requestId)
      if (from < 0) return { ok: false, reason: 'NOT_IN_QUEUE' }
      if (!Number.isInteger(toPosition) || toPosition < 1 || toPosition > queue.length) return { ok: false, reason: 'INVALID_POSITION' }
      if (from === toPosition - 1) return { ok: false, reason: 'SAME_POSITION' }
      if (reason.trim().length < 5) return { ok: false, reason: 'REASON_REQUIRED' }
      const [moved] = queue.splice(from, 1)
      queue.splice(toPosition - 1, 0, moved)
      const now = Date.now()
      set((state) => ({
        chargingQueueOrder: queue.map((request) => request.requestId),
        chargingQueueAdjustments: [...state.chargingQueueAdjustments, {
          adjustmentId: nextCode('ADJ', state.chargingQueueAdjustments.map((item) => item.adjustmentId), now),
          requestId, fromPosition: from + 1, toPosition, reason: reason.trim(), actor: OPERATOR_NAME, at: new Date(now).toISOString(),
        }],
      }))
      return { ok: true }
    },

    // ChargingSessionManager.onVehiclePlugged: an ASSIGNED point only starts once the right vehicle is connected
    startCharging: (requestId) => {
      const state = get()
      const now = Date.now()
      const request = state.chargingRequests.find((item) => item.requestId === requestId)
      if (!request) return { ok: false, reason: 'NOT_FOUND' }
      const point = state.chargingPoints.find((item) => item.chargingPointId === request.chargingPointId)
      if (request.status !== 'SCHEDULED' || !point || point.status !== 'ASSIGNED' || point.vehicleId !== request.vehicleId) return { ok: false, reason: 'INVALID_STATE' }
      const holdUntil = chargingHoldUntil(request)
      if (holdUntil && now > new Date(holdUntil).getTime()) return { ok: false, reason: 'HOLD_EXPIRED' }
      if (!isChargingVehicleReady(request, state.vehicles, now)) return { ok: false, reason: 'VEHICLE_NOT_READY' }
      const connectedBattery = request.source === 'SYSTEM'
        ? state.vehicles.find((vehicle) => vehicle.vehicleId === request.vehicleId)?.battery
        : state.privateEVs.find((ev) => ev.evId === request.vehicleId)?.battery
      const startBattery = connectedBattery ?? request.battery
      set((current) => ({
        chargingRequests: updateById(current.chargingRequests, 'requestId', requestId, {
          status: 'CHARGING', chargingStartedAt: new Date(now).toISOString(), chargingStartBattery: startBattery,
        }),
        chargingPoints: updateById(current.chargingPoints, 'chargingPointId', point.chargingPointId, { status: 'CHARGING', vehicleId: request.vehicleId }),
      }))
      return { ok: true }
    },

    // Simulate battery progress using the same rate as estimateChargingStarts.
    tickChargingProgress: (now = Date.now()) => {
      const state = get()
      const at = new Date(now).toISOString()
      const updates = state.chargingRequests.flatMap((request) => {
        if (request.status !== 'CHARGING' || !request.chargingStartedAt || request.chargingStartBattery === undefined) return []
        const point = state.chargingPoints.find((item) => item.chargingPointId === request.chargingPointId)
        if (!point || point.status !== 'CHARGING' || point.vehicleId !== request.vehicleId) return []
        if (!isChargingVehicleReady(request, state.vehicles, now)) return []

        const elapsedMinutes = Math.max(0, now - new Date(request.chargingStartedAt).getTime()) / MINUTE
        const ratePerMinute = point.powerKw / 7.4 / CHARGING_RULES.minutesPerPercentAt7kW
        const battery = Math.min(CHARGING_RULES.autoStopBattery,
          Math.round((request.chargingStartBattery + elapsedMinutes * ratePerMinute) * 10) / 10)
        return battery > request.battery || battery >= CHARGING_RULES.autoStopBattery
          ? [{ requestId: request.requestId, vehicleId: request.vehicleId, source: request.source, battery,
          chargingPointId: point.chargingPointId, completed: battery >= CHARGING_RULES.autoStopBattery }] : []
      })
      if (updates.length === 0) return 0

      const batteryByRequest = new Map(updates.map((item) => [item.requestId, item.battery]))
      const batteryByVehicle = new Map(updates.map((item) => [item.vehicleId, item.battery]))
      const completedRequestIds = new Set(updates.filter((item) => item.completed).map((item) => item.requestId))
      const completedPointIds = new Set(updates.filter((item) => item.completed).map((item) => item.chargingPointId))
      const completedVehicleIds = new Set(updates.filter((item) => item.completed).map((item) => item.vehicleId))
      set((current) => ({
        chargingRequests: current.chargingRequests.map((request) => {
          const battery = batteryByRequest.get(request.requestId)
          if (battery === undefined) return request
          return { ...request, battery, batteryVerified: true, ...(completedRequestIds.has(request.requestId) ? { status: 'FULFILLED' as const } : {}) }
        }),
        chargingPoints: current.chargingPoints.map((point) => completedPointIds.has(point.chargingPointId)
          ? { ...point, status: 'AVAILABLE', vehicleId: undefined } : point),
        vehicles: current.vehicles.map((vehicle) => {
          const battery = batteryByVehicle.get(vehicle.vehicleId)
          if (battery === undefined) return vehicle
          return { ...vehicle, battery, lastHeartbeat: at,
            ...(completedVehicleIds.has(vehicle.vehicleId) && vehicle.status === 'PENDING_CHARGING' && !vehicle.faultCode
              ? { status: 'AVAILABLE' as const } : {}) }
        }),
        privateEVs: current.privateEVs.map((ev) => {
          const battery = batteryByVehicle.get(ev.evId)
          if (battery === undefined) return ev
          return { ...ev, battery, lastTelemetryAt: at }
        }),
      }))
      return updates.length
    },

    // ChargingSessionManager.onChargingCompleted: request fulfilled, point released, vehicle back in service
    completeCharging: (requestId) => {
      const request = get().chargingRequests.find((item) => item.requestId === requestId)
      if (!request) return { ok: false, reason: 'NOT_FOUND' }
      if (request.status !== 'CHARGING') return { ok: false, reason: 'INVALID_STATE' }
      const now = new Date().toISOString()
      set((state) => ({
        chargingRequests: updateById(state.chargingRequests, 'requestId', requestId, {
          status: 'FULFILLED', battery: CHARGING_RULES.fullBattery, batteryVerified: true,
        }),
        chargingPoints: releasePoint(request.chargingPointId)(state.chargingPoints),
        vehicles: state.vehicles.map((vehicle) => vehicle.vehicleId !== request.vehicleId ? vehicle : {
          ...vehicle, battery: CHARGING_RULES.fullBattery,
          status: vehicle.status === 'PENDING_CHARGING' && !vehicle.faultCode ? 'AVAILABLE' : vehicle.status,
        }),
        privateEVs: state.privateEVs.map((ev) => ev.evId === request.vehicleId ? { ...ev, battery: CHARGING_RULES.fullBattery, lastTelemetryAt: now } : ev),
      }))
      return { ok: true }
    },

    // Operator moves a scheduled request back to the queue and frees its point
    rescheduleChargingRequest: (requestId) => {
      const request = get().chargingRequests.find((item) => item.requestId === requestId)
      if (!request) return { ok: false, reason: 'NOT_FOUND' }
      if (request.status !== 'SCHEDULED') return { ok: false, reason: 'INVALID_STATE' }
      set((state) => ({
        chargingRequests: state.chargingRequests.map((item) => item.requestId === requestId ? backToQueue(item) : item),
        chargingPoints: releasePoint(request.chargingPointId)(state.chargingPoints),
      }))
      return { ok: true }
    },

    // Overheating / lost connection: the point goes to ERROR, its request goes back to the queue
    // keeping its creation time (so it does not lose its turn), and an incident is opened.
    reportChargingPointFault: (chargingPointId, faultCode = CHARGING_POINT_FAULT) => {
      const point = get().chargingPoints.find((item) => item.chargingPointId === chargingPointId)
      if (!point || point.status === 'ERROR') return undefined
      set((state) => ({
        chargingPoints: updateById(state.chargingPoints, 'chargingPointId', chargingPointId, { status: 'ERROR', vehicleId: undefined }),
        chargingRequests: state.chargingRequests.map((request) => request.chargingPointId === chargingPointId && (request.status === 'SCHEDULED' || request.status === 'CHARGING')
          ? backToQueue(request) : request),
      }))
      return get().raiseIncident({ assetId: chargingPointId, hubId: point.hubId, title: 'Cổng sạc báo lỗi', severity: 'HIGH', faultCode })
    },

    // Called by the incident flow once the technician confirmed the repair
    restoreChargingPoint: (chargingPointId) => set((state) => ({
      chargingPoints: state.chargingPoints.map((point) => point.chargingPointId === chargingPointId && point.status === 'ERROR'
        ? { ...point, status: 'AVAILABLE', vehicleId: undefined } : point),
    })),

    // Periodic charging job (run by the demo clock every few seconds):
    // 1. waiting requests whose desired window ended → EXPIRED
    // 2. a student who did not plug in within scheduledStart + 10 minutes → EXPIRED, point released
    // 3. a shared vehicle that became faulty, lost its heartbeat or left the Hub → back to the queue, point released
    expireChargingRequests: (now = Date.now()) => {
      const state = get()
      const expired = new Set<string>()
      const requeued = new Set<string>()
      for (const request of state.chargingRequests) {
        if ((request.status === 'WAITING' || request.status === 'NEEDS_VERIFICATION') && windowEnded(request, now)) expired.add(request.requestId)
        else if (request.status === 'SCHEDULED' && request.source === 'STUDENT') {
          const holdUntil = chargingHoldUntil(request)
          if (holdUntil && now > new Date(holdUntil).getTime()) expired.add(request.requestId)
        } else if ((request.status === 'SCHEDULED' || request.status === 'CHARGING') && !isChargingVehicleReady(request, state.vehicles, now)) {
          requeued.add(request.requestId)
        }
      }
      if (expired.size === 0 && requeued.size === 0) return 0
      const released = new Set(state.chargingRequests.filter((request) => (expired.has(request.requestId) || requeued.has(request.requestId)) && request.chargingPointId)
        .map((request) => request.chargingPointId!))
      set((current) => ({
        chargingRequests: current.chargingRequests.map((request) => expired.has(request.requestId) ? { ...request, status: 'EXPIRED' }
          : requeued.has(request.requestId) ? backToQueue(request) : request),
        chargingPoints: current.chargingPoints.map((point) => released.has(point.chargingPointId) && point.status !== 'ERROR'
          ? { ...point, status: 'AVAILABLE', vehicleId: undefined } : point),
      }))
      return expired.size + requeued.size
    },

    // VehicleDispatcher.validate + commit: every check runs on live data before anything changes
    createDispatchOrder: ({ sourceHubId, destinationHubId, vehicleIds, origin = 'MANUAL' }) => {
      const state = get()
      const now = Date.now()
      if (sourceHubId === destinationHubId) return { ok: false, reason: 'SAME_HUB' }
      const source = state.hubs.find((hub) => hub.hubId === sourceHubId)
      const destination = state.hubs.find((hub) => hub.hubId === destinationHubId)
      if (!source || !destination) return { ok: false, reason: 'HUB_NOT_FOUND' }
      const ids = [...new Set(vehicleIds)]
      if (ids.length === 0) return { ok: false, reason: 'NO_VEHICLES' }
      const notEligible = ids.filter((id) => {
        const vehicle = state.vehicles.find((item) => item.vehicleId === id)
        return !vehicle || vehicle.hubId !== sourceHubId || !isDispatchEligible(vehicle, now)
      })
      if (notEligible.length > 0) return { ok: false, reason: 'VEHICLE_NOT_ELIGIBLE', vehicleIds: notEligible }
      const readyAtSource = state.vehicles.filter((vehicle) => vehicle.hubId === sourceHubId && isDispatchEligible(vehicle, now)).length
      if (readyAtSource - ids.length < DISPATCH_RULES.minSourceStock) return { ok: false, reason: 'BELOW_MIN_STOCK' }
      if (hubFreeSlots(destination) < ids.length) {
        return { ok: false, reason: 'DESTINATION_FULL', maxFeasible: Math.max(0, Math.min(hubFreeSlots(destination), readyAtSource - DISPATCH_RULES.minSourceStock)) }
      }

      const order: DispatchOrder = {
        orderId: nextCode('DSP', state.dispatchOrders.map((item) => item.orderId), now),
        sourceHubId, destinationHubId, vehicleIds: ids, status: 'IN_PROGRESS',
        createdAt: new Date(now).toISOString(), etaMinutes: DISPATCH_RULES.travelMinutes, origin,
      }
      const moving = new Set(ids)
      set((current) => ({
        vehicles: current.vehicles.map((vehicle) => moving.has(vehicle.vehicleId) ? { ...vehicle, status: 'IN_TRANSIT' } : vehicle),
        hubs: adjustHub(adjustHub(current.hubs, sourceHubId, { occupiedSlots: -ids.length }), destinationHubId, { incomingReserved: ids.length }),
        dispatchOrders: [...current.dispatchOrders, order],
      }))
      return { ok: true, orderId: order.orderId }
    },

    // Operator confirms the hand-over at the destination Hub. Each vehicle is checked on arrival like a
    // return: lost heartbeat → DISCONNECTED, fault → UNAVAILABLE (both open an incident),
    // battery ≤ 20% → PENDING_CHARGING with one SYSTEM charging request, otherwise AVAILABLE.
    completeDispatchOrder: (orderId) => {
      const state = get()
      const order = state.dispatchOrders.find((item) => item.orderId === orderId)
      if (!order) return { ok: false, reason: 'NOT_FOUND' }
      if (order.status !== 'IN_PROGRESS') return { ok: false, reason: 'INVALID_STATE' }
      const now = Date.now()
      const arriving = state.vehicles.filter((vehicle) => order.vehicleIds.includes(vehicle.vehicleId) && vehicle.status === 'IN_TRANSIT')
      const outcomes = new Map(arriving.map((vehicle) => [vehicle.vehicleId, arrivalStatus(vehicle, now)]))
      const newRequests: ChargingRequest[] = []
      for (const vehicle of arriving) {
        const hasOpen = state.chargingRequests.some((request) => request.vehicleId === vehicle.vehicleId && OPEN_CHARGING_STATUSES.includes(request.status))
        if (outcomes.get(vehicle.vehicleId)!.status !== 'PENDING_CHARGING' || hasOpen) continue
        newRequests.push({
          requestId: nextCode('CR', [...state.chargingRequests, ...newRequests].map((item) => item.requestId), now), source: 'SYSTEM',
          vehicleId: vehicle.vehicleId, hubId: order.destinationHubId, battery: vehicle.battery, batteryVerified: true,
          status: 'WAITING', createdAt: new Date(now).toISOString(),
        })
      }
      set((current) => ({
        vehicles: current.vehicles.map((vehicle) => outcomes.has(vehicle.vehicleId)
          ? { ...vehicle, hubId: order.destinationHubId, status: outcomes.get(vehicle.vehicleId)!.status } : vehicle),
        hubs: adjustHub(current.hubs, order.destinationHubId, { incomingReserved: -order.vehicleIds.length, occupiedSlots: arriving.length }),
        dispatchOrders: updateById(current.dispatchOrders, 'orderId', orderId, { status: 'COMPLETED', completedAt: new Date(now).toISOString() }),
        chargingRequests: newRequests.length ? [...current.chargingRequests, ...newRequests] : current.chargingRequests,
      }))
      for (const vehicle of arriving) {
        const outcome = outcomes.get(vehicle.vehicleId)!
        if (outcome.incident) {
          get().raiseIncident({
            assetId: vehicle.vehicleId, hubId: order.destinationHubId, title: outcome.incident,
            severity: outcome.status === 'UNAVAILABLE' ? 'HIGH' : 'MEDIUM', faultCode: vehicle.faultCode ?? 'HB-TIMEOUT',
          })
        }
      }
      return { ok: true }
    },

    // Cancel before the hand-over: vehicles go back to the source Hub, the destination releases its reservation
    cancelDispatchOrder: (orderId) => {
      const state = get()
      const order = state.dispatchOrders.find((item) => item.orderId === orderId)
      if (!order) return { ok: false, reason: 'NOT_FOUND' }
      if (order.status !== 'IN_PROGRESS') return { ok: false, reason: 'INVALID_STATE' }
      const returning = new Set(state.vehicles.filter((vehicle) => order.vehicleIds.includes(vehicle.vehicleId) && vehicle.status === 'IN_TRANSIT')
        .map((vehicle) => vehicle.vehicleId))
      set((current) => ({
        vehicles: current.vehicles.map((vehicle) => returning.has(vehicle.vehicleId) ? { ...vehicle, status: 'AVAILABLE' } : vehicle),
        hubs: adjustHub(adjustHub(current.hubs, order.sourceHubId, { occupiedSlots: returning.size }), order.destinationHubId, { incomingReserved: -order.vehicleIds.length }),
        dispatchOrders: updateById(current.dispatchOrders, 'orderId', orderId, { status: 'CANCELLED' }),
      }))
      return { ok: true }
    },

    // RES02RecommendationAdapter.apply for a DISPATCH recommendation: re-check the preview against live
    // data, keep the previewed vehicles that are still eligible and top up with other eligible ones.
    // STALE changes nothing.
    applyDispatchRecommendation: (recommendation) => {
      const state = get()
      const now = Date.now()
      const hubName = (hubId?: string) => state.hubs.find((hub) => hub.hubId === hubId)?.name ?? hubId ?? '—'
      if (recommendation.kind !== 'DISPATCH' || !recommendation.sourceHubId || !recommendation.destinationHubId) {
        return { status: 'STALE', reason: 'Khuyến nghị không phải lệnh điều phối hợp lệ' }
      }
      const need = recommendation.vehicleIds?.length ?? 0
      if (need === 0) return { status: 'STALE', reason: 'Khuyến nghị không có xe nào để điều phối' }
      const eligible = state.vehicles.filter((vehicle) => vehicle.hubId === recommendation.sourceHubId && isDispatchEligible(vehicle, now))
      const minSource = recommendation.minSourceAvailable ?? need + DISPATCH_RULES.minSourceStock
      if (eligible.length < minSource) {
        return { status: 'STALE', reason: `${hubName(recommendation.sourceHubId)}: cần ít nhất ${minSource} xe, hiện còn ${eligible.length}` }
      }
      const destination = state.hubs.find((hub) => hub.hubId === recommendation.destinationHubId)
      const minFree = recommendation.minDestinationFree ?? need
      if (!destination || hubFreeSlots(destination) < minFree) {
        return { status: 'STALE', reason: `${hubName(recommendation.destinationHubId)}: cần ${minFree} chỗ trống, hiện còn ${destination ? hubFreeSlots(destination) : 0}` }
      }
      const stillOk = (recommendation.vehicleIds ?? []).filter((id) => eligible.some((vehicle) => vehicle.vehicleId === id))
      const extra = eligible.filter((vehicle) => !stillOk.includes(vehicle.vehicleId))
        .sort((a, b) => b.battery - a.battery || a.vehicleId.localeCompare(b.vehicleId)).map((vehicle) => vehicle.vehicleId)
      const result = get().createDispatchOrder({
        sourceHubId: recommendation.sourceHubId, destinationHubId: recommendation.destinationHubId,
        vehicleIds: [...stillOk, ...extra].slice(0, need), origin: 'SIMULATION',
      })
      return result.ok ? { status: 'APPLIED', orderId: result.orderId } : { status: 'STALE', reason: `Không tạo được lệnh điều phối (${result.reason})` }
    },

    // RES02RecommendationAdapter.apply for a CHARGING_PRIORITY recommendation (TC-RES-11): requests that are
    // no longer waiting or ready are dropped with a warning and the rest are booked in the recommended order
    // on the Hub's free points. STALE (nothing changes) only when no request can be booked.
    applyChargingPriorityRecommendation: (recommendation) => {
      const state = get()
      const now = Date.now()
      const hubId = recommendation.destinationHubId
      const hubName = state.hubs.find((hub) => hub.hubId === hubId)?.name ?? hubId ?? '—'
      if (recommendation.kind !== 'CHARGING_PRIORITY' || !hubId || !recommendation.requestIds?.length) {
        return { status: 'STALE', reason: 'Khuyến nghị không phải ưu tiên sạc hợp lệ' }
      }
      const listed = recommendation.requestIds.map((id) => ({ id, request: state.chargingRequests.find((request) => request.requestId === id) }))
      const valid = listed.flatMap(({ request }) => request && request.status === 'WAITING' && request.hubId === hubId
        && !windowEnded(request, now) && isChargingVehicleReady(request, state.vehicles, now) ? [request] : [])
      const dropped = listed.filter(({ id }) => !valid.some((request) => request.requestId === id)).map(({ id, request }) => request?.vehicleId ?? id)
      if (valid.length === 0) return { status: 'STALE', reason: `${dropped.join(', ')} không còn ở trạng thái chờ sạc` }
      const freePoints = state.chargingPoints.filter((point) => point.hubId === hubId && point.status === 'AVAILABLE')
        .sort((a, b) => b.powerKw - a.powerKw || a.chargingPointId.localeCompare(b.chargingPointId))
      if (freePoints.length === 0) return { status: 'STALE', reason: `${hubName} không còn cổng trống` }
      const booked = valid.slice(0, freePoints.length)
      const noPoint = valid.slice(freePoints.length).map((request) => request.vehicleId)
      const plan = new Map(booked.map((request, index) => [request.requestId, freePoints[index]]))
      const startOf = (request: ChargingRequest) => new Date(Math.max(now, request.desiredStart ? new Date(request.desiredStart).getTime() : now)).toISOString()
      set((current) => ({
        chargingRequests: current.chargingRequests.map((request) => plan.has(request.requestId)
          ? { ...request, status: 'SCHEDULED', chargingPointId: plan.get(request.requestId)!.chargingPointId, scheduledStart: startOf(request) } : request),
        chargingPoints: current.chargingPoints.map((point) => {
          const owner = booked.find((request) => plan.get(request.requestId)?.chargingPointId === point.chargingPointId)
          return owner ? { ...point, status: 'ASSIGNED', vehicleId: owner.vehicleId } : point
        }),
      }))
      const notes = [
        dropped.length ? `bỏ ${dropped.join(', ')} vì không còn chờ sạc` : '',
        noPoint.length ? `${noPoint.join(', ')} chờ cổng tiếp theo (${hubName} hết cổng trống)` : '',
      ].filter(Boolean)
      return { status: 'APPLIED', scheduledRequestIds: [...plan.keys()], note: notes.length ? `Đã áp dụng một phần: ${notes.join('; ')}.` : undefined }
    },
  }
}
