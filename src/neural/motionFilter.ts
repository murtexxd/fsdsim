/** Насколько можно верить измерению и как резко предмет меняет скорость. */
export interface Trust {
  /** Обычная ошибка измерения: вдоль луча зрения и поперёк него, м. */
  along: number;
  across: number;
  /** Обычное ускорение предмета, м/с². 0: предмет стоит всегда. */
  agility: number;
}

/**
 * Фильтр Калмана для одного предмета: место и скорость в городе. Каждый ответ сети чуть ошибается, а машина не умеет прыгать,
 * поэтому новое место принимается ровно настолько, насколько ему можно верить. Камера хуже всего знает расстояние,
 * поэтому ошибка вдоль луча зрения и поперёк него разная.
 */
export class MotionFilter {
  x: number;
  y: number;
  vx = 0;
  vy = 0;
  /** Неуверенность: ковариация [x, y, vx, vy] по строкам. */
  private readonly p = new Float64Array(16);

  /** speed: насколько скорость неизвестна вначале, м/с. */
  constructor(x: number, y: number, { along, across }: Trust, speed: number) {
    this.x = x;
    this.y = y;
    this.p[0] = this.p[5] = (along ** 2 + across ** 2) / 2;
    this.p[10] = this.p[15] = speed ** 2;
  }

  /** Прошло dt секунд: предмет проехал дальше, а уверенности стало меньше. */
  advance(dt: number, agility: number): void {
    if (dt <= 0) return;
    this.x += this.vx * dt;
    this.y += this.vy * dt;
    const { p } = this;
    for (let c = 0; c < 4; c++) for (const r of [0, 1]) p[r * 4 + c] += dt * p[(r + 2) * 4 + c];
    for (let r = 0; r < 4; r++) for (const c of [0, 1]) p[r * 4 + c] += dt * p[r * 4 + c + 2];
    const q = agility ** 2 * dt;
    for (const a of [0, 1]) {
      p[a * 5] += (q * dt * dt) / 3 + 1e-4 * dt;
      p[a * 4 + a + 2] += (q * dt) / 2;
      p[(a + 2) * 4 + a] += (q * dt) / 2;
      p[(a + 2) * 5] += q;
    }
  }

  /** Насколько измерение (x, y) не похоже на ожидаемое, в обычных ошибках. bearing: направление луча зрения в городе, рад. */
  surprise(x: number, y: number, bearing: number, trust: Trust): number {
    let sum = 0;
    for (const [ux, uy, sigma] of axes(bearing, trust)) sum += (ux * (x - this.x) + uy * (y - this.y)) ** 2 / (this.spread(ux, uy) + sigma ** 2);
    return Math.sqrt(sum);
  }

  /** Учитывает новое место предмета. */
  measure(x: number, y: number, bearing: number, trust: Trust): void {
    for (const [ux, uy, sigma] of axes(bearing, trust)) this.correct([ux, uy, 0, 0], ux * x + uy * y, sigma);
  }

  /** Сеть сама назвала скорость. sigma: её обычная ошибка, м/с. */
  measureSpeed(vx: number, vy: number, sigma: number): void {
    this.correct([0, 0, 1, 0], vx, sigma);
    this.correct([0, 0, 0, 1], vy, sigma);
  }

  private spread(ux: number, uy: number): number {
    const { p } = this;
    return ux * ux * p[0] + 2 * ux * uy * p[1] + uy * uy * p[5];
  }

  private correct(h: [number, number, number, number], value: number, sigma: number): void {
    const { p } = this;
    const ph = [0, 1, 2, 3].map((r) => p[r * 4] * h[0] + p[r * 4 + 1] * h[1] + p[r * 4 + 2] * h[2] + p[r * 4 + 3] * h[3]);
    const total = h[0] * ph[0] + h[1] * ph[1] + h[2] * ph[2] + h[3] * ph[3] + sigma ** 2;
    const miss = value - (h[0] * this.x + h[1] * this.y + h[2] * this.vx + h[3] * this.vy);
    this.x += (ph[0] / total) * miss;
    this.y += (ph[1] / total) * miss;
    this.vx += (ph[2] / total) * miss;
    this.vy += (ph[3] / total) * miss;
    for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) p[r * 4 + c] -= (ph[r] * ph[c]) / total;
  }
}

function axes(bearing: number, { along, across }: Trust): [number, number, number][] {
  const cos = Math.cos(bearing);
  const sin = Math.sin(bearing);
  return [
    [cos, sin, along],
    [-sin, cos, across],
  ];
}
