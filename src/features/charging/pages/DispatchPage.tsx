// Điều phối phương tiện giữa các Hub (Figma Operations_Redistribution_Screen 112:330)
import { useState } from 'react'
import { Check, X } from 'lucide-react'
import { useMobilityStore } from '../../../store/useMobilityStore'
import { DISPATCH_RULES, dispatchEta, isDispatchEligible, isDispatchOverdue, type CreateDispatchResult } from '../../../store/chargingSlice'
import { hubFreeSlots, hubUtilization, nextCode } from '../../../store/storeUtils'
import { Button, Card, CardTitle, DetailRow, KpiCard, Notice, PageHeader, Pill, SmallLabel, inputClass, tableHeadClass } from '../../../components/shared/ui'
import { formatTime } from '../../../lib/format'
import { hubName } from '../../../lib/labels'
import { useNow } from '../../../lib/useNow'

const createError = (result: Exclude<CreateDispatchResult, { ok: true }>) => {
  switch (result.reason) {
    case 'SAME_HUB': return 'Hub nguồn và Hub đích phải khác nhau.'
    case 'HUB_NOT_FOUND': return 'Không tìm thấy Hub.'
    case 'NO_VEHICLES': return 'Chọn ít nhất một xe để điều phối.'
    case 'DESTINATION_FULL': return result.maxFeasible > 0
      ? `Hub đích vừa thay đổi sức chứa, chỉ còn nhận tối đa ${result.maxFeasible} xe. Bỏ bớt xe rồi xác nhận lại.`
      : 'Hub đích không còn chỗ trống. Chọn Hub đích khác.'
    case 'BELOW_MIN_STOCK': return `Hub nguồn phải giữ lại tối thiểu ${DISPATCH_RULES.minSourceStock} xe sẵn sàng.`
    case 'VEHICLE_NOT_ELIGIBLE': return `Xe ${result.vehicleIds.join(', ')} không còn đủ điều kiện (đã được thuê, pin thấp hoặc mất kết nối). Danh sách đã được làm mới.`
  }
}

export default function DispatchPage() {
  const now = useNow()
  const hubs = useMobilityStore((s) => s.hubs)
  const vehicles = useMobilityStore((s) => s.vehicles)
  const orders = useMobilityStore((s) => s.dispatchOrders)
  const create = useMobilityStore((s) => s.createDispatchOrder)
  const complete = useMobilityStore((s) => s.completeDispatchOrder)
  const cancel = useMobilityStore((s) => s.cancelDispatchOrder)
  // Default suggestion: the most loaded Hub sends to the least loaded one
  const byLoad = [...hubs].sort((a, b) => hubUtilization(b) - hubUtilization(a))
  const [sourceId, setSourceId] = useState(byLoad[0]?.hubId ?? '')
  const [destinationId, setDestinationId] = useState(byLoad.at(-1)?.hubId ?? '')
  const [picked, setPicked] = useState<string[]>([])
  const [message, setMessage] = useState<{ tone: 'success' | 'danger'; text: string }>()

  const destination = hubs.find((hub) => hub.hubId === destinationId)
  const eligible = vehicles.filter((vehicle) => vehicle.hubId === sourceId && isDispatchEligible(vehicle, now)).sort((a, b) => b.battery - a.battery)
  const chosen = picked.filter((id) => eligible.some((vehicle) => vehicle.vehicleId === id))
  const maxMovable = Math.max(0, eligible.length - DISPATCH_RULES.minSourceStock)
  const destinationFree = destination ? hubFreeSlots(destination) : 0
  const checks = [
    { ok: sourceId !== destinationId, text: 'Hub nguồn khác Hub đích' },
    { ok: chosen.length > 0, text: `Đã chọn ${chosen.length} xe` },
    { ok: eligible.length - chosen.length >= DISPATCH_RULES.minSourceStock, text: `Hub nguồn còn ${eligible.length - chosen.length} xe sẵn sàng (tối thiểu ${DISPATCH_RULES.minSourceStock})` },
    { ok: destinationFree >= chosen.length, text: `Hub đích còn ${destinationFree} chỗ trống` },
  ]
  const running = orders.filter((order) => order.status === 'IN_PROGRESS')
  const finished = orders.filter((order) => order.status !== 'IN_PROGRESS').slice(-5).reverse()
  const readyAtSource = vehicles.filter((vehicle) => vehicle.hubId === sourceId && vehicle.status === 'AVAILABLE').length
  const readyAtDestination = vehicles.filter((vehicle) => vehicle.hubId === destinationId && vehicle.status === 'AVAILABLE').length
  const routeReady = checks.filter((check) => check !== checks[1]).every((check) => check.ok)
  const draftCode = nextCode('DSP', orders.map((order) => order.orderId), now)
  const hubLabel = (id: string) => `${id} · ${hubName(hubs, id)}`

  const changeSource = (id: string) => { setSourceId(id); setPicked([]); setMessage(undefined) }
  const toggle = (id: string) => setPicked((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id])
  const submit = () => {
    const result = create({ sourceHubId: sourceId, destinationHubId: destinationId, vehicleIds: chosen })
    if (result.ok) { setMessage({ tone: 'success', text: `Đã tạo lệnh ${result.orderId}: ${chosen.length} xe ${hubName(hubs, sourceId)} → ${hubName(hubs, destinationId)}. Xe chuyển sang Đang điều phối.` }); setPicked([]) }
    else setMessage({ tone: 'danger', text: createError(result) })
  }

  return <div className="space-y-6">
    <PageHeader now={now} clockSuffix="Làm mới mỗi 5s" eyebrow="Điều phối thực tế · RES-02" title="Điều phối phương tiện giữa các Hub"
      subtitle="Chọn Hub nguồn, Hub đích và các xe đủ điều kiện để tạo lệnh điều phối thực tế." />

    <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
      <KpiCard label={`Xe sẵn sàng tại ${sourceId}`} value={readyAtSource} hint="Đủ điều kiện để xem xét điều phối" hintTone="neutral" />
      <KpiCard label={`Chỗ trống tại ${destinationId}`} value={destinationFree} hint={`Xe khả dụng hiện tại: ${readyAtDestination}`} hintTone="neutral" />
      <KpiCard label="Xe đủ điều kiện" value={eligible.length} hint={`Pin trên 20% · Không có đặt trước · tối đa điều ${maxMovable} xe`} hintTone="neutral" />
      <KpiCard label="Lệnh chờ xác nhận" value={running.length} hint={running.length ? `${running.reduce((sum, order) => sum + order.vehicleIds.length, 0)} xe đang trên đường` : 'Chưa có điều phối nào được gửi'} hintTone="neutral" />
    </div>

    <Card className="grid items-end gap-4 md:grid-cols-[1fr_1fr_1fr_auto]">
      <label className="text-[11px] font-semibold uppercase text-[#5f716c]">Hub nguồn<select value={sourceId} onChange={(event) => changeSource(event.target.value)} className={`${inputClass} mt-2 font-semibold normal-case`}>{hubs.map((hub) => <option key={hub.hubId} value={hub.hubId}>{hubLabel(hub.hubId)} · {hubUtilization(hub)}%</option>)}</select></label>
      <label className="text-[11px] font-semibold uppercase text-[#5f716c]">Hub đích<select value={destinationId} onChange={(event) => { setDestinationId(event.target.value); setMessage(undefined) }} className={`${inputClass} mt-2 font-semibold normal-case`}>{hubs.map((hub) => <option key={hub.hubId} value={hub.hubId}>{hubLabel(hub.hubId)} · còn {hubFreeSlots(hub)} chỗ</option>)}</select></label>
      <div><SmallLabel>Tuyến dự kiến</SmallLabel><p className="mt-2 py-2.5 text-sm font-semibold text-[#17332f]">{sourceId} → {destinationId} · khoảng {DISPATCH_RULES.travelMinutes} phút</p></div>
      <Pill tone={routeReady ? 'success' : 'warn'} className="mb-2 uppercase">{routeReady ? 'Đã kiểm tra điều kiện' : 'Chưa đạt điều kiện'}</Pill>
    </Card>

    {message && <Notice tone={message.tone} title={message.text} />}

    <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_400px]">
      <div className="min-w-0 space-y-6">
        <Card>
          <CardTitle title="Chọn phương tiện điều phối" subtitle="Chỉ hiện xe Sẵn sàng, pin >20%, không có đặt trước hoặc phiên sử dụng."
            action={eligible.length > 0 && <button type="button" onClick={() => setPicked(eligible.slice(0, maxMovable).map((vehicle) => vehicle.vehicleId))} className="text-sm font-semibold text-[#087f6a] hover:underline">Chọn tối đa ({maxMovable})</button>} />
          {eligible.length === 0 ? <p className="text-sm text-[#5f716c]">Hub này không có xe đủ điều kiện.</p> :
            <div className="overflow-x-auto"><table className="w-full min-w-[560px] text-sm">
              <thead className={tableHeadClass}><tr><th className="rounded-l-lg px-3 py-3">Chọn</th><th>Phương tiện</th><th>Pin</th><th>Hub hiện tại</th><th className="rounded-r-lg">Điều kiện</th></tr></thead>
              <tbody>{eligible.map((vehicle) => <tr key={vehicle.vehicleId} onClick={() => toggle(vehicle.vehicleId)} className={`cursor-pointer border-b border-[#e4ece9] last:border-0 ${chosen.includes(vehicle.vehicleId) ? 'bg-[#e6f4ef]' : 'hover:bg-[#f9fbfa]'}`}>
                <td className="px-3 py-3"><input type="checkbox" readOnly checked={chosen.includes(vehicle.vehicleId)} aria-label={`Chọn ${vehicle.vehicleId}`} className="h-4 w-4 accent-[#087f6a]" /></td>
                <td className="font-semibold">{vehicle.vehicleId}</td><td>{vehicle.battery}%</td><td className="text-[#5f716c]">{vehicle.hubId}</td><td><Pill tone="success">Đủ điều kiện</Pill></td>
              </tr>)}</tbody>
            </table></div>}
          <p className="mt-4 text-xs leading-5 text-[#5f716c]">Không thể điều phối xe Đã đặt, Đang sử dụng, Chờ sạc, Đang sạc, Đang điều phối, Bảo trì/lỗi hoặc Mất kết nối.</p>
          <p className="mt-2 text-xs leading-5 text-[#5f716c]">Sau khi điều phối, Hub nguồn phải duy trì tối thiểu {DISPATCH_RULES.minSourceStock} xe sẵn sàng theo cấu hình vận hành.</p>
        </Card>

        <Card>
          <CardTitle title="Lệnh điều phối đang chạy" subtitle="Xác nhận bàn giao khi xe đã tới Hub đích" />
          {running.length === 0 ? <p className="text-sm text-[#5f716c]">Chưa có lệnh nào đang chạy.</p> :
            <ul>{running.map((order) => <li key={order.orderId} className="flex flex-wrap items-center justify-between gap-3 border-b border-[#e4ece9] py-4 last:border-0">
              <div><p className="font-semibold text-[#17332f]">{order.orderId} {order.origin === 'SIMULATION' && <Pill tone="purple">Từ mô phỏng</Pill>} {isDispatchOverdue(order, now) && <Pill tone="danger">Quá hạn ETA</Pill>}</p>
                <p className="mt-1 text-sm text-[#5f716c]">{hubName(hubs, order.sourceHubId)} → {hubName(hubs, order.destinationHubId)} · {order.vehicleIds.length} xe · dự kiến tới {formatTime(dispatchEta(order))}</p>
                <p className="mt-1 text-xs text-[#5f716c]">{order.vehicleIds.join(', ')}</p></div>
              <div className="flex gap-2">
                <button type="button" onClick={() => { complete(order.orderId); setMessage({ tone: 'success', text: `${order.orderId}: đã bàn giao ${order.vehicleIds.length} xe tại ${hubName(hubs, order.destinationHubId)}.` }) }} className="inline-flex items-center gap-1 rounded-lg bg-[#087f6a] px-3 py-2 text-xs font-semibold text-white hover:bg-[#066b59]"><Check size={14} /> Xác nhận bàn giao</button>
                <button type="button" onClick={() => { cancel(order.orderId); setMessage({ tone: 'success', text: `${order.orderId} đã hủy, xe trở lại Hub nguồn.` }) }} className="inline-flex items-center gap-1 rounded-lg border border-[#d7e2de] px-3 py-2 text-xs font-semibold text-[#b42318] hover:bg-[#fde8e6]"><X size={14} /> Hủy</button>
              </div>
            </li>)}</ul>}
          {finished.length > 0 && <div className="mt-4 border-t border-[#e4ece9] pt-4"><SmallLabel>Gần đây</SmallLabel>
            {finished.map((order) => <DetailRow key={order.orderId} label={`${order.orderId} · ${hubName(hubs, order.sourceHubId)} → ${hubName(hubs, order.destinationHubId)}`} value={order.status === 'COMPLETED' ? `Đã bàn giao ${formatTime(order.completedAt)}` : 'Đã hủy'} />)}</div>}
        </Card>
      </div>

      <aside className="min-w-0">
        <Card>
          <h3 className="text-lg font-semibold text-[#17332f]">Tóm tắt điều phối</h3>
          <Pill tone="blue" className="mt-3 uppercase">Bản nháp</Pill>
          <p className="mt-4 border-b border-[#e4ece9] pb-4 text-base font-semibold text-[#17332f]">{draftCode}</p>
          <dl className="mt-4 space-y-4 border-b border-[#e4ece9] pb-4 text-sm font-semibold text-[#17332f]">
            <div><dt><SmallLabel>Hub nguồn</SmallLabel></dt><dd className="mt-1">{hubLabel(sourceId)}</dd></div>
            <div><dt><SmallLabel>Hub đích</SmallLabel></dt><dd className="mt-1">{hubLabel(destinationId)}</dd></div>
            <div><dt><SmallLabel>Phương tiện được chọn</SmallLabel></dt><dd className="mt-1">{chosen.length ? `${chosen.length} xe · ${chosen.join(', ')}` : 'Chưa chọn xe'}</dd></div>
            <div><dt><SmallLabel>Thời gian ước tính</SmallLabel></dt><dd className="mt-1">{DISPATCH_RULES.travelMinutes} phút · dự kiến đến {formatTime(new Date(now + DISPATCH_RULES.travelMinutes * 60000).toISOString())}</dd></div>
          </dl>
          <SmallLabel><span className="mt-4 block">Kiểm tra trước khi xác nhận</span></SmallLabel>
          <div className="mt-3 flex flex-col items-start gap-2">{checks.map((check) => <Pill key={check.text} tone={check.ok ? 'success' : 'danger'}>{check.ok ? <Check size={13} className="mr-1.5" /> : <X size={13} className="mr-1.5" />}{check.text}</Pill>)}</div>
          <Button className="mt-6" disabled={!checks.every((check) => check.ok)} onClick={submit}>Xác nhận điều phối {chosen.length} xe</Button>
          <p className="mt-4 text-xs leading-5 text-[#5f716c]">Sau xác nhận: xe chuyển sang Đang điều phối; khi đến Hub đích, Operator xác nhận bàn giao để chuyển về Sẵn sàng.</p>
        </Card>
      </aside>
    </div>
  </div>
}
