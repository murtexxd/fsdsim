import type { Vehicle } from '../core/vehicle.ts';
import type { SpatialGrid } from '../world/spatialGrid.ts';

/** Лучи-дальномеры по кругу. Луч 0 смотрит вперёд, дальше по часовой стрелке. */
export class Lidar {
  readonly rays: number;
  readonly range: number;
  /** Последние измерения, м. */
  readonly distances: Float32Array;

  constructor(rays = 24, range = 50) {
    this.rays = rays;
    this.range = range;
    this.distances = new Float32Array(rays).fill(range);
  }

  angle(ray: number): number {
    return (ray / this.rays) * Math.PI * 2;
  }

  scan(vehicle: Vehicle, grid: SpatialGrid): Float32Array {
    for (let i = 0; i < this.rays; i++) {
      const a = vehicle.heading + this.angle(i);
      this.distances[i] = grid.raycast(vehicle.x, vehicle.y, Math.cos(a), Math.sin(a), this.range);
    }
    return this.distances;
  }
}
