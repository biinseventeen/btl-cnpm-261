// Top-bar notification bell (Figma: "Thanh công cụ"). Notifications are derived from store data, nothing new is stored:
//   student  - private EV charging request events, vehicle holds and trips, parking reservations of the demo student
//   operator - incidents that are not resolved yet
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router'
import { Bell } from 'lucide-react'
import { useMobilityStore } from '../../store/useMobilityStore'
import { DEMO_STUDENT_ID } from '../../lib/demoUser'
import { formatTime } from '../../lib/format'
import { hubName, severityView } from '../../lib/labels'
import { failureMessage } from '../../features/parking/format'
import type { ChargingRequestEventType, Hub } from '../../types'

type Role = 'student' | 'operator'
type Tone = 'success' | 'warn' | 'danger' | 'info'

interface NotificationItem { id: string; at: string; title: string; detail: string; to: string; tone: Tone }

const toneDot: Record<Tone, string> = { success: 'bg-[#087f6a]', warn: 'bg-[#b54708]', danger: 'bg-[#b42318]', info: 'bg-[#175cd3]' }

const chargingEventView: Record<ChargingRequestEventType, { title: string; tone: Tone }> = {
  SUBMITTED: { title: 'Đã gửi yêu cầu sạc', tone: 'info' },
  SCHEDULED: { title: 'Yêu cầu sạc đã có lịch', tone: 'success' },
  SCHEDULE_CHANGED: { title: 'Lịch sạc đã thay đổi', tone: 'warn' },
  RESCHEDULED: { title: 'Lịch sạc đã thay đổi · đang xếp lại', tone: 'warn' },
  CHARGING: { title: 'Xe đang được sạc', tone: 'success' },
  FULFILLED: { title: 'Đã sạc xong', tone: 'success' },
  EXPIRED: { title: 'Yêu cầu sạc hết hạn', tone: 'danger' },
  CANCELLED: { title: 'Yêu cầu sạc đã hủy', tone: 'warn' },
}

// Read marker per role, kept for the session so switching workspaces does not mark everything unread again
const lastSeenAt: Record<Role, number> = { student: 0, operator: 0 }

function useStudentNotifications(hubs: Hub[]): NotificationItem[] {
  const chargingRequests = useMobilityStore((s) => s.chargingRequests)
  const chargingEvents = useMobilityStore((s) => s.chargingRequestEvents)
  const vehicleReservations = useMobilityStore((s) => s.vehicleReservations)
  const parkingReservations = useMobilityStore((s) => s.parkingReservations)

  return useMemo(() => {
    const items: NotificationItem[] = []
    const myRequests = new Map(chargingRequests.filter((request) => request.requesterId === DEMO_STUDENT_ID).map((request) => [request.requestId, request]))
    for (const event of chargingEvents) {
      const request = myRequests.get(event.requestId)
      if (!request) continue
      const view = chargingEventView[event.type]
      const slot = event.chargingPointId ? `Cổng ${event.chargingPointId} lúc ${formatTime(event.scheduledStart)}` : hubName(hubs, request.hubId)
      items.push({ id: event.eventId, at: event.at, title: view.title, detail: `${request.requestId} · ${slot}`, to: `/student/private-ev/${request.requestId}`, tone: view.tone })
    }
    for (const reservation of vehicleReservations) {
      if (reservation.studentId !== DEMO_STUDENT_ID) continue
      const base = { to: '/student/trips', detail: `Xe ${reservation.vehicleId} · ${hubName(hubs, reservation.hubId)}` }
      if (reservation.status === 'RESERVED') items.push({ ...base, id: `${reservation.reservationId}-held`, at: reservation.createdAt, title: `Đang giữ xe đến ${formatTime(reservation.expiresAt)}`, tone: 'info' })
      if (reservation.status === 'EXPIRED') items.push({ ...base, id: `${reservation.reservationId}-expired`, at: reservation.expiresAt, title: 'Phiếu giữ xe đã hết hạn', tone: 'danger' })
      if (reservation.status === 'COMPLETED' && reservation.returnedAt) items.push({ ...base, id: `${reservation.reservationId}-returned`, at: reservation.returnedAt,
        title: reservation.returnOutcome === 'PENDING_CHARGING' ? 'Đã trả xe · xe chuyển sang Chờ sạc' : reservation.returnOutcome === 'UNAVAILABLE' || reservation.returnOutcome === 'DISCONNECTED' ? 'Đã trả xe · xe được chuyển kiểm tra' : 'Đã kết thúc hành trình',
        detail: `Xe ${reservation.vehicleId} · trả tại ${hubName(hubs, reservation.returnHubId)}`, tone: reservation.returnOutcome === 'AVAILABLE' || !reservation.returnOutcome ? 'success' : 'warn' })
      if (reservation.status === 'CANCELLED' && reservation.cancelReason === 'VEHICLE_FAULT') items.push({ ...base, id: `${reservation.reservationId}-fault`, at: reservation.pickedUpAt ?? reservation.createdAt, title: 'Phiếu bị hủy do xe gặp lỗi', tone: 'danger' })
    }
    for (const reservation of parkingReservations) {
      if (reservation.studentId !== DEMO_STUDENT_ID) continue
      const base = { to: `/student/parking/${reservation.reservationId}`, detail: `${reservation.reservationId} · ${hubName(hubs, reservation.hubId)}` }
      if (reservation.status === 'SLOT_ASSIGNED') items.push({ ...base, id: `${reservation.reservationId}-slot`, at: reservation.checkedInAt ?? reservation.createdAt, title: `Đã cấp ô ${reservation.slotId ?? ''}`.trim(), tone: 'success' })
      if (reservation.status === 'ARRIVED' || reservation.status === 'COMPLETED') items.push({ ...base, id: `${reservation.reservationId}-arrived`, at: reservation.checkedInAt ?? reservation.createdAt, title: `Check-in hoàn tất tại ô ${reservation.slotId ?? ''}`.trim(), tone: 'success' })
      if (reservation.status === 'CHECK_IN_FAILED') items.push({ ...base, id: `${reservation.reservationId}-failed`, at: reservation.checkedInAt ?? reservation.createdAt, title: reservation.failureReason ? failureMessage[reservation.failureReason] : 'Không cấp được ô', tone: 'danger' })
      if (reservation.status === 'EXPIRED') items.push({ ...base, id: `${reservation.reservationId}-expired`, at: reservation.slotHoldExpiresAt ?? reservation.expiresAt, title: 'Chỗ đỗ đã hết hạn giữ', tone: 'danger' })
    }
    return items
  }, [chargingRequests, chargingEvents, vehicleReservations, parkingReservations, hubs])
}

function useOperatorNotifications(hubs: Hub[]): NotificationItem[] {
  const incidents = useMobilityStore((s) => s.incidents)
  return useMemo(() => incidents
    .filter((incident) => incident.status !== 'RESOLVED')
    .map((incident) => ({
      id: incident.incidentId,
      at: incident.createdAt,
      title: `${incident.incidentId} · ${incident.title}`,
      detail: `${severityView[incident.severity].label} · ${incident.assetId} · ${hubName(hubs, incident.hubId)}${incident.status === 'IN_PROGRESS' ? ' · Đang xử lý' : ''}`,
      to: `/operator/incidents?incidentId=${incident.incidentId}`,
      tone: incident.severity === 'CRITICAL' || incident.severity === 'HIGH' ? 'danger' as const : 'warn' as const,
    })), [incidents, hubs])
}

export function NotificationBell({ role }: { role: Role }) {
  const hubs = useMobilityStore((s) => s.hubs)
  const studentItems = useStudentNotifications(hubs)
  const operatorItems = useOperatorNotifications(hubs)
  const items = useMemo(() => [...(role === 'student' ? studentItems : operatorItems)].sort((a, b) => b.at.localeCompare(a.at)), [role, studentItems, operatorItems])
  const [open, setOpen] = useState(false)
  const [seenAt, setSeenAt] = useState(() => lastSeenAt[role])
  const rootRef = useRef<HTMLDivElement>(null)

  // Operator badge keeps meaning "incidents still open"; student badge counts what arrived since the panel was last opened
  const isUnread = (item: NotificationItem) => new Date(item.at).getTime() > seenAt
  const badge = role === 'operator' ? items.length : items.filter(isUnread).length

  // Every way of closing the panel marks what was listed as read; unread rows stay highlighted while it is open
  const close = () => {
    lastSeenAt[role] = Date.now()
    setSeenAt(lastSeenAt[role])
    setOpen(false)
  }
  const toggle = () => open ? close() : setOpen(true)

  const closeRef = useRef(close)
  closeRef.current = close
  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => { if (!rootRef.current?.contains(event.target as Node)) closeRef.current() }
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape') closeRef.current() }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  const label = role === 'operator' ? `${badge} sự cố đang mở` : badge > 0 ? `${badge} thông báo mới` : 'Thông báo'

  return <div ref={rootRef} className="relative">
    <button type="button" onClick={toggle} aria-label={`Thông báo, ${label}`} aria-expanded={open} aria-haspopup="dialog" title={label}
      className={`relative grid place-items-center rounded-md p-1 hover:bg-[#f4f7f6] hover:text-[#087f6a] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#087f6a] ${open ? 'bg-[#e6f4ef] text-[#087f6a]' : 'text-[#5f716c]'}`}>
      <Bell size={18} />
      {badge > 0 && <span className="absolute -right-1.5 -top-1.5 grid h-4 min-w-4 place-items-center rounded-full bg-[#b42318] px-1 text-[10px] font-semibold text-white">{badge > 9 ? '9+' : badge}</span>}
    </button>
    {open && <div role="dialog" aria-label="Thông báo"
      className="absolute right-0 top-full z-50 mt-2 w-[min(360px,calc(100vw-2rem))] overflow-hidden rounded-xl border border-[#e4ece9] bg-white text-left shadow-lg">
      <div className="flex items-center justify-between border-b border-[#e4ece9] px-4 py-3">
        <p className="text-sm font-semibold text-[#17332f]">{role === 'operator' ? 'Sự cố cần xử lý' : 'Thông báo'}</p>
        <span className="text-xs text-[#5f716c]">{label}</span>
      </div>
      {items.length === 0
        ? <p className="px-4 py-8 text-center text-sm text-[#5f716c]">{role === 'operator' ? 'Không có sự cố nào đang mở.' : 'Chưa có thông báo nào.'}</p>
        : <ul className="max-h-[360px] divide-y divide-[#eef3f1] overflow-y-auto">
          {items.map((item) => <li key={item.id}>
            <Link to={item.to} onClick={close} className={`flex gap-3 px-4 py-3 hover:bg-[#f4f7f6] ${role === 'student' && isUnread(item) ? 'bg-[#f3faf7]' : ''}`}>
              <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${toneDot[item.tone]}`} />
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium text-[#17332f]">{item.title}</span>
                <span className="block truncate text-xs text-[#5f716c]">{item.detail}</span>
              </span>
              <span className="shrink-0 text-xs text-[#5f716c]">{formatTime(item.at)}</span>
            </Link>
          </li>)}
        </ul>}
      {role === 'operator' && <Link to="/operator/incidents" onClick={close} className="block border-t border-[#e4ece9] px-4 py-3 text-center text-sm font-semibold text-[#087f6a] hover:bg-[#f4f7f6]">Xem tất cả sự cố</Link>}
    </div>}
  </div>
}
