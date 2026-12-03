import { useMobilityStore } from '../store/useMobilityStore'

// Browser stand-in for the background jobs of the design (ParkingExpiryJob, reservation expiry,
// charging request expiry, charging progress) and vehicle IoT feed (heartbeats and trip battery drain).
const TICK_MS = 5000
let started = false

export function startDemoClock() {
  if (started || typeof window === 'undefined') return
  started = true
  window.setInterval(() => {
    const store = useMobilityStore.getState()
    store.tickVehicleTelemetry()
    store.tickChargingProgress()
    store.tickParkingSensors()
    store.sweepParkingExpiry()
    store.sweepVehicleReservations()
    store.expireChargingRequests()
    store.generateDailyOperationsReport()
  }, TICK_MS)
}
