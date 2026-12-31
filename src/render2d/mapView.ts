import { curvedLand } from '../world/outline.ts';
import { clamp, type Vec2 } from '../core/math.ts';
import type { Simulation } from '../core/simulation.ts';
import type { Pose, Vehicle, VehicleParams } from '../core/vehicle.ts';
import { BUILDINGS, CARS, COLORS, LIGHTS, PEDESTRIANS, pick, TREES } from '../render/palette.ts';
import type { Lidar } from '../sensors/lidar.ts';
import type { City } from '../world/city.ts';
import { crosswalkStripes, stopLines } from '../world/markings.ts';
import type { Country } from '../world/country.ts';
import { HIGHWAY } from '../world/highway.ts';
import type { Line } from '../world/line.ts';
import { ROAD } from '../world/roadNetwork.ts';

interface CountryPicture {
  roads: { path: Path2D; width: number }[];
  median: Path2D;
  paint: { path: Path2D; width: number; dash: number; gap: number }[];
}

const countryPictures = new WeakMap<Country, CountryPicture>();

/** Линии загорода не меняются, поэтому готовятся один раз. Сверху то, что идёт по мосту. */
function tracePaths(country: Country): CountryPicture {
  const trace = (line: Line) => {
    const path = new Path2D();
    for (const { x, y } of line.points) path.lineTo(x, y);
    return path;
  };
  const order = ['turn', 'ramp', 'autobahn', 'land'];
  const sorted = [...country.ribbons].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
  return {
    roads: sorted.map((r) => ({ path: trace(r.line), width: r.left + r.right })),
    median: trace(country.autobahn),
    paint: country.stripes.map(({ line, width, dash, gap }) => ({ path: trace(line), width, dash, gap })),
  };
}

/** 2D-карта, которая следит за машиной. Рисует только видимую часть города. */
export class MapView {
  showLidar = false;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  /** Пикселей на метр. */
  private scale: number;
  private width = 0;
  private height = 0;
  /** Точка города в середине карты. */
  private readonly center = { x: 0, y: 0 };
  /** Карта едет за машиной, пока её не сдвинули мышью. */
  /** Цвет нашей машины. */
  carColor: string = COLORS.car;
  private follows = true;
  private drag: { id: number; x: number; y: number; moved: boolean; pin: boolean } | null = null;
  /** Метка под мышью, пока её перетаскивают. */
  private draggedPin: Vec2 | null = null;
  /** Где метка нарисована на экране. */
  private pinAt: Vec2 | null = null;
  private readonly onPoint: (point: Vec2) => void;

  /** onPoint: человек щёлкнул по карте или перетащил метку. */
  constructor(canvas: HTMLCanvasElement, scale: number, onPoint: (point: Vec2) => void) {
    this.canvas = canvas;
    this.onPoint = onPoint;
    this.ctx = canvas.getContext('2d')!;
    this.scale = scale;
    canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        this.zoomBy(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.002)), e.offsetX, e.offsetY);
      },
      { passive: false },
    );
    canvas.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || this.drag) return;
      canvas.setPointerCapture(e.pointerId);
      this.drag = { id: e.pointerId, x: e.offsetX, y: e.offsetY, moved: false, pin: this.overPin(e.offsetX, e.offsetY) };
    });
    canvas.addEventListener('pointermove', (e) => this.move(e));
    canvas.addEventListener('pointerup', (e) => {
      const { drag } = this;
      if (drag?.id !== e.pointerId) return;
      const point = drag.pin ? this.draggedPin : drag.moved ? null : this.pick(e.offsetX, e.offsetY);
      this.release();
      if (point) this.onPoint(point);
    });
    canvas.addEventListener('pointercancel', () => this.release());
  }

  get following(): boolean {
    return this.follows;
  }

  /** Снова ехать за машиной. */
  recenter(): void {
    this.follows = true;
    this.release();
  }

  /** Точка под курсором остаётся на месте; если карта едет за машиной, то на месте остаётся машина. */
  zoomBy(factor: number, x = this.width / 2, y = this.height / 2): void {
    const before = this.pick(x, y);
    this.scale = clamp(this.scale * factor, 0.4, 20);
    if (this.follows) return;
    const after = this.pick(x, y);
    this.center.x += before.x - after.x;
    this.center.y += before.y - after.y;
  }

  private move(e: PointerEvent): void {
    const { drag, canvas } = this;
    if (!drag) {
      canvas.style.cursor = this.overPin(e.offsetX, e.offsetY) ? 'pointer' : '';
      return;
    }
    if (drag.id !== e.pointerId) return;
    const dx = e.offsetX - drag.x;
    const dy = e.offsetY - drag.y;
    // Рука при щелчке чуть дрожит, это ещё не перетаскивание.
    if (!drag.moved && Math.hypot(dx, dy) < 5) return;
    drag.moved = true;
    canvas.style.cursor = 'grabbing';
    if (drag.pin) {
      this.draggedPin = this.pick(e.offsetX, e.offsetY);
      return;
    }
    this.follows = false;
    this.center.x -= dx / this.scale;
    this.center.y -= dy / this.scale;
    drag.x = e.offsetX;
    drag.y = e.offsetY;
  }

  private release(): void {
    this.drag = this.draggedPin = null;
    this.canvas.style.cursor = '';
  }

  private overPin(x: number, y: number): boolean {
    const { pinAt } = this;
    return pinAt !== null && Math.abs(x - pinAt.x) < 14 && y > pinAt.y - 36 && y < pinAt.y + 5;
  }

  resize(): void {
    const { width, height } = this.canvas.getBoundingClientRect();
    const ratio = Math.min(devicePixelRatio, 2);
    this.width = width;
    this.height = height;
    this.canvas.width = Math.round(width * ratio);
    this.canvas.height = Math.round(height * ratio);
  }

  /** Точка города в точке холста. */
  private pick(x: number, y: number): Vec2 {
    return { x: this.center.x + (x - this.width / 2) / this.scale, y: this.center.y + (y - this.height / 2) / this.scale };
  }

  draw(sim: Simulation, lidar: Lidar, pose: Pose, pin: Vec2 | null = null, slot: Vec2 | null = null): void {
    const { ctx, scale, center } = this;
    if (this.follows) {
      center.x = pose.x;
      center.y = pose.y;
    }
    // За край города карту не утащить.
    const { minX, minY, maxX, maxY } = sim.city.world;
    center.x = clamp(center.x, minX, maxX);
    center.y = clamp(center.y, minY, maxY);
    if (this.width < 1) return;
    const ratio = this.canvas.width / this.width;
    const w = this.width / scale;
    const h = this.height / scale;
    const left = center.x - w / 2;
    const top = center.y - h / 2;

    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.fillStyle = COLORS.grass;
    ctx.fillRect(0, 0, this.width, this.height);
    // Дальше все координаты в метрах.
    ctx.setTransform(scale * ratio, 0, 0, scale * ratio, -left * scale * ratio, -top * scale * ratio);

    this.drawRoads(sim.city, left, top, w, h);
    this.drawParking(sim.city, center, Math.max(w, h) / 2);
    this.drawObstacles(sim.city, left, top, w, h);
    this.drawJunctions(sim, center, Math.max(w, h) / 2);
    this.drawRoute(sim, pose);
    this.drawTraffic(sim);
    if (this.showLidar) this.drawLidar(lidar, pose);
    this.drawCar(pose, sim.vehicle.params, this.carColor, true);
    if (slot) this.drawSlot(slot);
    this.pinAt = null;
    const mark = this.draggedPin ?? pin;
    if (mark) this.drawPin(mark, left, top, w, h);
  }

  private drawSlot({ x, y }: Vec2): void {
    const { ctx } = this;
    ctx.strokeStyle = COLORS.route;
    ctx.lineWidth = Math.max(0.4, 2.5 / this.scale);
    ctx.beginPath();
    ctx.arc(x, y, Math.max(3, 8 / this.scale), 0, Math.PI * 2);
    ctx.stroke();
  }

  /** Метка поездки: размер на экране не зависит от масштаба, а за краем карты она прижата к рамке. */
  private drawPin(pin: Vec2, left: number, top: number, w: number, h: number): void {
    const { ctx } = this;
    const px = 1 / this.scale;
    const x = clamp(pin.x, left + 16 * px, left + w - 16 * px);
    const y = clamp(pin.y, top + 36 * px, top + h - 6 * px);
    this.pinAt = { x: (x - left) * this.scale, y: (y - top) * this.scale };
    ctx.fillStyle = COLORS.route;
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 2 * px;
    ctx.beginPath();
    ctx.arc(x, y - 20 * px, 10 * px, Math.PI * 0.85, Math.PI * 0.15);
    ctx.lineTo(x, y);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ctx.arc(x, y - 20 * px, 3.5 * px, 0, Math.PI * 2);
    ctx.fill();
  }

  private drawRoads(city: City, left: number, top: number, w: number, h: number): void {
    const { ctx } = this;
    const { roads, blockSize, options } = city;
    const { pitch, size } = options;
    const first = (v: number) => clamp(Math.floor(v / pitch) - 1, 0, size);
    const last = (v: number) => clamp(Math.ceil(v / pitch) + 1, 0, size);
    const c0 = first(left);
    const c1 = last(left + w);
    const r0 = first(top);
    const r1 = last(top + h);
    const half = ROAD.halfWidth;
    const { land, curved } = curvedLand(city);

    ctx.fillStyle = COLORS.asphalt;
    ctx.fillRect(-half, -half, size * pitch + half * 2, size * pitch + half * 2);

    for (let r = r0; r < Math.min(r1 + 1, size); r++) {
      for (let c = c0; c < Math.min(c1 + 1, size); c++) {
        const block = city.blocks[r * size + c];
        if (curved.has(r * size + c)) continue;
        if (block.cut) {
          ctx.fillStyle = COLORS.grass;
          ctx.fillRect(block.x - pitch / 2 - (c === 0 ? half : -half), block.y - pitch / 2 - (r === 0 ? half : -half), pitch, pitch);
          continue;
        }
        ctx.fillStyle = COLORS.sidewalk;
        ctx.beginPath();
        ctx.roundRect(block.x - blockSize / 2, block.y - blockSize / 2, blockSize, blockSize, ROAD.cornerRadius);
        ctx.fill();
        ctx.fillStyle = block.park ? COLORS.grass : COLORS.yard;
        ctx.fillRect(block.x - blockSize / 2 + 3, block.y - blockSize / 2 + 3, blockSize - 6, blockSize - 6);
      }
    }

    const reach = pitch * 1.5;
    const near = land.filter(({ slab: [p] }) => p.x > left - reach && p.x < left + w + reach && p.y > top - reach && p.y < top + h + reach);
    const fill = (points: { x: number; y: number }[], color: string) => {
      ctx.fillStyle = color;
      ctx.beginPath();
      for (const p of points) ctx.lineTo(p.x, p.y);
      ctx.fill();
    };
    for (const { slab, yard, green } of near) {
      fill(slab, COLORS.sidewalk);
      fill(yard, green ? COLORS.grass : COLORS.yard);
    }

    ctx.strokeStyle = COLORS.marking;
    ctx.lineWidth = 0.25;
    ctx.setLineDash([2.5, 3.5]);
    ctx.beginPath();
    const inset = ROAD.turnInset + 1;
    const curves: { x: number; y: number }[][] = [];
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        const x = c * pitch;
        const y = r * pitch;
        const n = roads.node(c, r);
        const wide = half + ROAD.cornerRadius;
        ctx.fillStyle = COLORS.grass;
        curves.push(...roads.axisLines(n).filter((line) => line.length > 2));
        if (roads.hasRoad(n, 0)) {
          if (!roads.isHighway(n * 4) && !roads.isCurved(n * 4)) {
            ctx.moveTo(x + inset, y);
            ctx.lineTo(x + pitch - inset, y);
          }
        } else if (c < size) ctx.fillRect(x + half, y - (r > 0 ? wide : half), blockSize, wide + (r > 0 ? wide : half));
        if (roads.hasRoad(n, 1)) {
          if (!roads.isHighway(n * 4 + 1) && !roads.isCurved(n * 4 + 1)) {
            ctx.moveTo(x, y + inset);
            ctx.lineTo(x, y + pitch - inset);
          }
        } else if (r < size) ctx.fillRect(x - (c > 0 ? wide : half), y + half, wide + (c > 0 ? wide : half), blockSize);
      }
    }
    for (const line of curves) line.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
    ctx.stroke();
    ctx.setLineDash([]);
    if (roads.highway) this.drawHighway(size * pitch);
    if (roads.country) this.drawCountry(roads.country);
  }

  private drawCountry(country: Country): void {
    const { ctx } = this;
    let picture = countryPictures.get(country);
    if (!picture) countryPictures.set(country, (picture = tracePaths(country)));
    ctx.lineCap = 'butt';
    for (const { path, width } of picture.roads) {
      ctx.strokeStyle = COLORS.asphalt;
      ctx.lineWidth = width;
      ctx.stroke(path);
    }
    ctx.strokeStyle = COLORS.barrier;
    ctx.lineWidth = 0.6;
    ctx.stroke(picture.median);
    // Издалека штрихи сливаются, рисовать их незачем.
    if (this.scale < 1.2) return;
    ctx.strokeStyle = COLORS.marking;
    for (const { path, width, dash, gap } of picture.paint) {
      ctx.lineWidth = Math.max(width, 0.25);
      ctx.setLineDash(dash ? [dash, gap] : []);
      ctx.stroke(path);
    }
    ctx.setLineDash([]);
  }

  private drawHighway(side: number): void {
    const { ctx } = this;
    const { shift, radius, halfWidth } = HIGHWAY;
    const ring = (d: number, width: number, color: string) => {
      const out = shift + d;
      ctx.strokeStyle = color;
      ctx.lineWidth = Math.max(width, width < 1 ? 0.6 / this.scale : 0);
      ctx.beginPath();
      ctx.roundRect(-out, -out, side + out * 2, side + out * 2, radius + d);
      ctx.stroke();
    };
    ring(0, halfWidth * 2, COLORS.asphalt);
    ring(0, 0.6, COLORS.barrier);
    ctx.setLineDash([4, 8]);
    ring(5, 0.25, COLORS.marking);
    ring(-5, 0.25, COLORS.marking);
    ctx.setLineDash([]);
  }

  /** Асфальт, линии и синяя «P» на свободных местах. */
  private drawParking({ parking }: City, center: Vec2, range: number): void {
    const { ctx } = this;
    for (const bay of parking.near(center.x, center.y, range + 5)) {
      ctx.fillStyle = COLORS.sidewalk;
      ctx.fillRect(bay.minX - 1.2, bay.minY - 1.2, bay.maxX - bay.minX + 2.4, bay.maxY - bay.minY + 2.4);
    }
    for (const bay of parking.near(center.x, center.y, range + 5)) {
      ctx.fillStyle = COLORS.asphalt;
      ctx.fillRect(bay.minX, bay.minY, bay.maxX - bay.minX, bay.maxY - bay.minY);
      ctx.fillStyle = COLORS.marking;
      for (const k of bay.marks) ctx.fillRect(k.x - k.w / 2, k.y - k.d / 2, k.w, k.d);
      ctx.fillStyle = COLORS.parking;
      ctx.font = 'bold 2px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (const s of bay.slots) if (!s.car) ctx.fillText('P', s.x, s.y);
    }
  }

  private drawObstacles(city: City, left: number, top: number, w: number, h: number): void {
    const { ctx } = this;
    const { grid, obstacles } = city;
    const c1 = grid.col(left + w);
    const r1 = grid.row(top + h);
    for (let r = grid.row(top); r <= r1; r++) {
      for (let c = grid.col(left); c <= c1; c++) {
        const cell = r * grid.cols + c;
        for (let k = grid.cellStart[cell]; k < grid.cellStart[cell + 1]; k++) {
          const o = obstacles[grid.cellItems[k]];
          if (o.kind === 'tree') {
            ctx.fillStyle = pick(TREES, o.tint);
            ctx.beginPath();
            ctx.arc((o.minX + o.maxX) / 2, (o.minY + o.maxY) / 2, o.height * 0.3, 0, Math.PI * 2);
            ctx.fill();
          } else {
            ctx.fillStyle = o.kind === 'building' ? pick(BUILDINGS, o.tint) : o.kind === 'parked' ? pick(CARS, o.tint) : COLORS[o.kind];
            ctx.fillRect(o.minX, o.minY, o.maxX - o.minX, o.maxY - o.minY);
          }
        }
      }
    }
  }

  /** Зебры и светофоры: цвет стоп-линии показывает сигнал. */
  private drawJunctions({ city, traffic }: Simulation, center: Vec2, range: number): void {
    const { ctx } = this;
    const { roads, signals } = city;
    for (const n of signals.near(center.x, center.y, range + 12)) {
      ctx.fillStyle = COLORS.marking;
      if (this.scale > 3) for (const k of crosswalkStripes(roads, n)) ctx.fillRect(k.x - k.w / 2, k.y - k.d / 2, k.w, k.d);
      for (const k of stopLines(roads, signals, n)) {
        const axis = k.w < k.d ? 0 : 1;
        ctx.fillStyle = LIGHTS[signals.light(n, axis, traffic.time)];
        const grow = Math.max(0.5, 1.2 / this.scale);
        ctx.fillRect(k.x - k.w / 2 - grow, k.y - k.d / 2, k.w + grow * 2, k.d);
        if (axis === 1) ctx.fillRect(k.x - k.w / 2, k.y - k.d / 2 - grow, k.w, k.d + grow * 2);
      }
    }
  }

  private drawTraffic({ traffic }: Simulation): void {
    const { ctx } = this;
    for (const { vehicle, tint } of traffic.cars) this.drawCar(vehicle, vehicle.params, pick(CARS, tint), false);
    const radius = Math.max(0.4, 1.3 / this.scale);
    for (const p of traffic.pedestrians) {
      ctx.fillStyle = pick(PEDESTRIANS, p.tint);
      ctx.beginPath();
      ctx.arc(p.x, p.y, radius, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  private drawRoute(sim: Simulation, pose: Pose): void {
    const { ctx } = this;
    ctx.strokeStyle = COLORS.route;
    ctx.lineWidth = Math.max(0.5, 2.5 / this.scale);
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(pose.x, pose.y);
    sim.route.forEachAhead(sim.destinationLeft + 1, (x, y) => ctx.lineTo(x, y));
    ctx.stroke();
  }

  private drawLidar(lidar: Lidar, pose: Pose): void {
    const { ctx } = this;
    ctx.strokeStyle = COLORS.lidar;
    ctx.lineWidth = 1 / this.scale;
    ctx.beginPath();
    for (let i = 0; i < lidar.rays; i++) {
      const a = pose.heading + lidar.angle(i);
      ctx.moveTo(pose.x, pose.y);
      ctx.lineTo(pose.x + Math.cos(a) * lidar.distances[i], pose.y + Math.sin(a) * lidar.distances[i]);
    }
    ctx.stroke();
  }

  private drawCar(pose: Pose | Vehicle, { length: L, width: W }: VehicleParams, color: string, outlined: boolean): void {
    const { ctx } = this;
    // На мелком масштабе машина рисуется крупнее, чтобы её было видно.
    const zoom = Math.max(1, (outlined ? 14 : 8) / (L * this.scale));
    ctx.save();
    ctx.translate(pose.x, pose.y);
    ctx.rotate(pose.heading);
    ctx.scale(zoom, zoom);
    if (outlined) {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(-L / 2 - 0.25, -W / 2 - 0.25, L + 0.5, W + 0.5);
    }
    ctx.fillStyle = color;
    ctx.fillRect(-L / 2, -W / 2, L, W);
    ctx.fillStyle = COLORS.carDark;
    ctx.fillRect(-L * 0.28, -W * 0.38, L * 0.45, W * 0.76);
    ctx.restore();
  }
}
