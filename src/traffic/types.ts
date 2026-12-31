import type { Vehicle } from '../core/vehicle.ts';
import type { Route } from '../world/route.ts';
import type { Signals } from '../world/signals.ts';
import type { Pedestrian } from './pedestrian.ts';

/** Машина на дороге: и наша (id 0), и из трафика. */
export interface RoadUser {
  readonly id: number;
  readonly vehicle: Vehicle;
  readonly route: Route;
}

/** Точная обстановка вокруг. Доступна только автопилоту по правилам, не нейросети. */
export interface Surroundings {
  readonly time: number;
  readonly signals: Signals;
  readonly users: readonly RoadUser[];
  readonly pedestrians: readonly Pedestrian[];
  readonly yieldZone: YieldZone | null;
}

/** Круг, где наша машина маневрирует: остальные ждут снаружи. */
export interface YieldZone {
  x: number;
  y: number;
  radius: number;
}

export interface TrafficOptions {
  /** Сколько машин и пешеходов держать вокруг нашей машины. */
  cars: number;
  pedestrians: number;
  /** То же число машин, но когда мы за городом: на автобане и Landstraße. Не задано: столько же, сколько в городе. */
  far?: number;
  /** Во сколько раз машины едут быстрее обычного. */
  pace?: number;
  /** Доля наглых водителей, 0..1: едут быстрее, ближе и влезают в узкие просветы. */
  bold?: number;
  /** Множитель частоты внезапных торможений: 0 нет, 1 редко, 4 часто. */
  jolts?: number;
  /** Множитель частоты нарушений: 0 нет, 1 редко, 4 часто. */
  violations: number;
  /** Трафик для шашек: на шоссе машины держат полосу и едут в шахматном порядке, никто не въезжает и не съезжает. */
  slalom?: SlalomFlow | null;
}

export const NO_TRAFFIC: TrafficOptions = { cars: 0, pedestrians: 0, violations: 0 };
export const DEFAULT_TRAFFIC: TrafficOptions = { cars: 24, pedestrians: 60, violations: 1 };

/** Готовые наборы для окна «Трафик»: сколько машин в городе и на шоссе, сколько за городом и сколько людей. */
export const CROWDS = {
  none: { cars: 0, far: 0, pedestrians: 0 },
  normal: { cars: 24, far: 24, pedestrians: 60 },
  heavy: { cars: 45, far: 70, pedestrians: 110 },
  rush: { cars: 80, far: 140, pedestrians: 150 },
} as const satisfies Record<string, Partial<TrafficOptions>>;

/** Поток для шашек. Его можно менять на ходу: машины сразу перестроятся под новые числа. */
export interface SlalomFlow {
  /** Расстояние между соседними рядами: в каждом ряду занята одна полоса, м. */
  row: number;
  /** Средняя скорость потока, м/с. */
  speed: number;
}

export const SLALOM: Readonly<SlalomFlow> = { row: 24, speed: 15 };

/** Внезапное торможение: сколько раз в секунду на машину, как сильно и сколько секунд. */
export const JOLT = { rate: 0.008, brake: 0.6, seconds: [0.8, 2] } as const;

/** Базовая частота нарушений. */
export const VIOLATION = {
  /** Выезд на встречку, на машину в секунду. */
  wrongWay: 0.002,
  /** Проезд на красный, на перекрёсток. */
  redLight: 0.03,
  /** Переход вне перехода, на пешехода в секунду. */
  jaywalk: 0.006,
  /** Переход на красный, на ожидающего пешехода в секунду. */
  walkOnRed: 0.01,
};
