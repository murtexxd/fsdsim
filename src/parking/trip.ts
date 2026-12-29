import { throttleFor } from '../control/controller.ts';
import type { Vec2 } from '../core/math.ts';
import type { Simulation } from '../core/simulation.ts';
import type { Action } from '../core/vehicle.ts';
import type { ParkingSlot } from '../world/parking.ts';
import type { ParkingAssist } from './parkingAssist.ts';

/** На сколько метров вокруг метки искать место. */
const SEARCH_RADIUS = 140;
/** Останавливается чуть раньше места, чтобы было откуда заезжать, м. */
const BEFORE_SLOT = 6;
const STOP_BRAKE = 2;
const TRIES = 4;

export type TripPhase = 'idle' | 'leaving' | 'driving' | 'parking' | 'parked' | 'failed';

/** Кто ведёт машину: выбранный водитель или автопарковка. */
export interface TripHost {
  drive(): void;
  park(slot: ParkingSlot): void;
}

/** Поездка к метке на карте: найти рядом с ней свободное место, доехать любым водителем и встать. */
export class Trip {
  phase: TripPhase = 'idle';
  message = '';
  target: Vec2 | null = null;
  slot: ParkingSlot | null = null;
  private readonly parking: ParkingAssist;
  private readonly host: TripHost;
  private readonly refused = new Set<ParkingSlot>();

  constructor(parking: ParkingAssist, host: TripHost) {
    this.parking = parking;
    this.host = host;
  }

  get active(): boolean {
    return this.phase === 'leaving' || this.phase === 'driving' || this.phase === 'parking';
  }

  /** parked: машина стоит на парковке или заезжает, сначала надо вернуться на дорогу. */
  start(sim: Simulation, target: Vec2, parked: boolean): void {
    this.cancel(sim);
    this.target = target;
    this.refused.clear();
    if (parked) {
      this.phase = 'leaving';
      this.parking.leave();
    } else this.setOff(sim);
  }

  cancel(sim: Simulation): void {
    this.phase = 'idle';
    this.message = '';
    this.target = this.slot = null;
    sim.clearDestination();
  }

  /** Вызывать после каждого шага. */
  update(sim: Simulation): void {
    const { parking } = this;
    if (this.phase === 'leaving') {
      this.message = 'Выезжаю на дорогу';
      if (!parking.busy) this.setOff(sim);
    } else if (this.phase === 'driving') {
      const left = sim.destinationLeft;
      this.message = left < 60 ? `Подъезжаю к месту, ${Math.max(Math.round(left), 0)} м` : `Еду к метке, осталось ${Math.round(left / 10) * 10} м`;
      if (left < 1.5) {
        this.phase = 'parking';
        this.host.park(this.slot!);
      }
    } else if (this.phase === 'parking') {
      this.message = parking.message;
      if (parking.state === 'parked') this.phase = 'parked';
      else if (parking.state === 'failed') {
        this.refused.add(this.slot!);
        this.host.drive();
        this.search(sim);
      }
    }
  }

  /** Останавливает у места любого водителя: и автопилот, и сеть. */
  limit(sim: Simulation, action: Action): Action {
    if (this.phase !== 'driving') return action;
    const target = Math.sqrt(2 * STOP_BRAKE * Math.max(sim.destinationLeft - 1, 0)) + 0.8;
    const throttle = Math.min(action.throttle, throttleFor(target, sim.vehicle.speed));
    return throttle === action.throttle ? action : { steer: action.steer, throttle };
  }

  private setOff(sim: Simulation): void {
    this.phase = 'driving';
    this.host.drive();
    this.search(sim);
  }

  /** Выбирает место до поездки, чтобы маршрут вёл сразу к нему. Если сперва ехать к метке, место часто остаётся позади. */
  private search(sim: Simulation): void {
    const { x, y } = this.target!;
    const { roads, parking } = sim.city;
    let best: { slot: ParkingSlot; lane: number; offset: number } | null = null;
    if (this.refused.size < TRIES) {
      for (let radius = SEARCH_RADIUS; !best && radius < SEARCH_RADIUS * 5; radius *= 2) {
        let bestScore = Infinity;
        for (const bay of parking.near(x, y, radius)) {
          for (const slot of bay.slots) {
            const dist = Math.hypot(slot.x - x, slot.y - y);
            if (slot.car || dist > radius || this.refused.has(slot)) continue;
            const at = roads.nearestLane(slot.x, slot.y, (bay.dir * Math.PI) / 2);
            const offset = roads.clampOffset(at.lane, at.offset - BEFORE_SLOT);
            // Лучше чуть дальше от метки, чем объезжать ради места целый квартал.
            const score = dist + sim.costTo(at.lane, offset) * 0.3;
            if (score < bestScore) [bestScore, best] = [score, { slot, lane: at.lane, offset }];
          }
        }
      }
    }
    if (!best || !sim.driveTo(best.lane, best.offset)) return this.fail(sim, 'Рядом нет свободного места');
    this.slot = best.slot;
    this.phase = 'driving';
  }

  private fail(sim: Simulation, message: string): void {
    this.cancel(sim);
    this.phase = 'failed';
    this.message = message;
  }
}
