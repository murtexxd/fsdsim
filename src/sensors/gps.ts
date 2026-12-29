import { Rng, wrapAngle } from '../core/math.ts';
import type { Vehicle } from '../core/vehicle.ts';

export const GPS = {
  /** Замеров в секунду. */
  rate: 5,
  /** Медленно плывущая ошибка: отклонение по каждой оси, м, и время, за которое она меняется, с. */
  drift: 2,
  driftTime: 25,
  /** Быстрый шум положения, м. */
  jitter: 0.3,
  speedNoise: 0.15,
  /** Шум курса на скорости 1 м/с, рад; чем быстрее едем, тем он точнее. */
  courseNoise: 0.15,
  /** Ниже этой скорости приёмник не знает курс и держит прошлый, м/с. */
  minCourseSpeed: 1,
  /** Вероятность потерять сигнал, в секунду. */
  dropout: 0.01,
};

/** Приёмник GPS с реалистичными ошибками. Точных координат наружу не отдаёт. */
export class Gps {
  x = 0;
  y = 0;
  speed = 0;
  course = 0;
  hasFix = true;
  /** Типичная ошибка, которую показал бы навигатор, м. */
  readonly accuracy = Math.round(Math.SQRT2 * GPS.drift * 1.4);
  private rng = new Rng(0);
  private driftX = 0;
  private driftY = 0;
  private lostFor = 0;

  reset(vehicle: Vehicle, seed: number): void {
    this.rng = new Rng(seed ^ 0x1b873593);
    this.driftX = this.rng.normal() * GPS.drift;
    this.driftY = this.rng.normal() * GPS.drift;
    this.lostFor = 0;
    this.course = wrapAngle(vehicle.heading + this.rng.normal() * GPS.courseNoise);
    // Сигнал может пропасть уже на первом замере, тогда останется это место, а не точка из прошлой поездки.
    this.x = vehicle.x + this.driftX;
    this.y = vehicle.y + this.driftY;
    this.speed = 0;
    this.measure(vehicle);
  }

  /** Вызывается GPS.rate раз в секунду. */
  measure(vehicle: Vehicle): void {
    const { rng } = this;
    const dt = 1 / GPS.rate;
    const keep = Math.exp(-dt / GPS.driftTime);
    const kick = GPS.drift * Math.sqrt(1 - keep * keep);
    this.driftX = this.driftX * keep + rng.normal() * kick;
    this.driftY = this.driftY * keep + rng.normal() * kick;

    this.lostFor -= dt;
    if (this.lostFor <= 0 && rng.chance(GPS.dropout * dt)) this.lostFor = rng.range(1, 3);
    this.hasFix = this.lostFor <= 0;
    if (!this.hasFix) return;

    this.x = vehicle.x + this.driftX + rng.normal() * GPS.jitter;
    this.y = vehicle.y + this.driftY + rng.normal() * GPS.jitter;
    this.speed = Math.max(Math.abs(vehicle.speed) + rng.normal() * GPS.speedNoise, 0);
    if (vehicle.speed > GPS.minCourseSpeed) {
      this.course = wrapAngle(vehicle.heading + (rng.normal() * GPS.courseNoise) / vehicle.speed);
    }
  }
}
