import { DEFAULT_VEHICLE } from '../core/vehicle.ts';
import type { City } from '../world/city.ts';

/** Положение задней оси. */
export interface Rear {
  x: number;
  y: number;
  heading: number;
}

/** От задней оси до центра кузова, м. */
export const REAR_TO_CENTER = DEFAULT_VEHICLE.wheelbase / 2;
const HALF_LENGTH = DEFAULT_VEHICLE.length / 2;
const HALF_WIDTH = DEFAULT_VEHICLE.width / 2;
/** На столько кузов может свеситься за бордюр, м. */
const CURB_SLACK = 0.12;

/** Точки кузова, которые обязаны оставаться на асфальте. */
const OUTLINE = [-1, -0.33, 0.33, 1].flatMap((f) => [-1, 1].map((s) => [f * (HALF_LENGTH - CURB_SLACK), s * (HALF_WIDTH - CURB_SLACK)]));

/** Неподвижная обстановка вокруг места парковки: как у парктроников, только препятствия рядом. */
export class Space {
  private readonly city: City;
  private readonly boxes: number[][] = [];

  constructor(city: City, x: number, y: number, range: number) {
    this.city = city;
    for (const o of city.obstacles) {
      if (o.maxX > x - range && o.minX < x + range && o.maxY > y - range && o.minY < y + range) {
        this.boxes.push([(o.minX + o.maxX) / 2, (o.minY + o.maxY) / 2, (o.maxX - o.minX) / 2, (o.maxY - o.minY) / 2]);
      }
    }
  }

  /** Помещается ли машина, если держать margin метров до препятствий. */
  fits({ x, y, heading }: Rear, margin: number): boolean {
    const cos = Math.cos(heading);
    const sin = Math.sin(heading);
    const cx = x + cos * REAR_TO_CENTER;
    const cy = y + sin * REAR_TO_CENTER;
    for (const [f, s] of OUTLINE) if (!this.city.isPaved(cx + cos * f - sin * s, cy + sin * f + cos * s)) return false;

    const hl = HALF_LENGTH + margin;
    const hw = HALF_WIDTH + margin;
    const ac = Math.abs(cos);
    const as = Math.abs(sin);
    for (const [bx, by, hx, hy] of this.boxes) {
      const dx = Math.abs(bx - cx);
      const dy = Math.abs(by - cy);
      if (dx > hx + hl * ac + hw * as || dy > hy + hl * as + hw * ac) continue;
      const along = Math.abs((bx - cx) * cos + (by - cy) * sin);
      const side = Math.abs((by - cy) * cos - (bx - cx) * sin);
      if (along > hl + hx * ac + hy * as || side > hw + hx * as + hy * ac) continue;
      return false;
    }
    return true;
  }
}
