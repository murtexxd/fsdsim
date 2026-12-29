import type { WeaveSettings } from './weaver.ts';

/** Как вести машину. Обе величины от 0 до 1. */
export interface DrivingStyle {
  /** Скорость, резкость, дистанция и перестроения. */
  aggression: number;
  /** Превышение скорости и проезд на красный, когда поперёк никого нет. Людей пропускаем при любом значении. */
  violations: number;
}

export const CALM: DrivingStyle = { aggression: 0, violations: 0 };

export const STYLES = {
  calm: CALM,
  brisk: { aggression: 0.5, violations: 0 },
  hurry: { aggression: 1, violations: 1 },
} as const satisfies Record<string, DrivingStyle>;

export interface Manners {
  /** м/с */
  cruiseSpeed: number;
  highwaySpeed: number;
  /** Боковое ускорение в поворотах и торможение, на которые рассчитываем, м/с². */
  lateralAccel: number;
  brakeAccel: number;
  /** Просвет до машины впереди в потоке, м. */
  gap: number;
  /** Скорость перестроения вбок, м/с. */
  laneRate: number;
}

export function manners({ aggression: a, violations: v }: DrivingStyle): Manners {
  return {
    cruiseSpeed: 10 + 3.5 * a + 2.5 * v,
    highwaySpeed: 27 + 2.5 * a + 3.5 * v,
    lateralAccel: 3 + 1.2 * a,
    brakeAccel: 2.5 + 2 * a,
    gap: 2.2 - 0.7 * a,
    laneRate: 2 + 1.5 * a,
  };
}

/** Шашки: на шоссе быстро, вплотную и с резкими перестроениями, какой бы стиль ни был выбран. */
export function weaveManners({ speed, gap, rate }: WeaveSettings): Manners {
  return { ...manners(STYLES.hurry), highwaySpeed: speed, gap: gap + 0.4, laneRate: rate, lateralAccel: 5.2 };
}

/** С какой агрессивности водитель выбирает ту полосу, которая быстрее, а не только объезжает медленных. */
export const WEAVING = 0.35;
