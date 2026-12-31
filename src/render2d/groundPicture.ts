import { clamp } from '../core/math.ts';
import type { Pose } from '../core/vehicle.ts';
import { PAINT_CELL } from '../neural/paintMap.ts';
import type { PaintPicture, PaintRequest } from '../neural/paintWorker.ts';
import type { SteadyScene } from '../neural/steadyScene.ts';
import { SENSOR_LENSES } from '../render3d/cameraRig.ts';
import { FAR, VIEW } from '../sensors/viewGrid.ts';

/** Во сколько раз сетка сети увеличивается перед рисованием. */
const SMOOTH = 4;
const CELLS = VIEW.rows * VIEW.cols;
const WIDTH = VIEW.cols * SMOOTH;
const HEIGHT = VIEW.rows * SMOOTH;
/** Во сколько раз общая картинка подробнее: разметка с камер тоньше клеток сети. */
const FINE = 2;
type Grid = typeof VIEW | typeof FAR;

/** Что лежит в общей картинке, м от машины: и впереди, и там, где уже проехали. */
export const GROUND = { ahead: VIEW.ahead, behind: 50, side: 32 };
/** Точек на метр в общей картинке. */
const SHARP = (SMOOTH / VIEW.cell) * FINE;
/** Память о дороге: кусок города вокруг машины, м, точек на метр и как далеко машина отъезжает от середины, прежде чем он сдвинется. */
const MEMORY = { size: 144, sharp: 6, shift: 8 };
const BACK = [16, 19, 22];

/** Дорога и разметка сверху, повёрнутые под то место, где машина сейчас. Одна картинка на все экраны сети. */
export class GroundPicture {
  /** Строка 0 в GROUND.ahead метрах впереди, ширина от -GROUND.side до GROUND.side. */
  readonly canvas = sheet(GROUND.side * 2 * SHARP, (GROUND.ahead + GROUND.behind) * SHARP);
  private readonly ctx = this.canvas.getContext('2d')!;
  /** То же для дальней сетки, крупнее: лежит под ближней картинкой. null, если модель вдаль не смотрит. */
  far: HTMLCanvasElement | null = null;
  private readonly wide = { canvas: sheet(FAR.cols * SMOOTH, FAR.rows * SMOOTH), image: new ImageData(FAR.cols * SMOOTH, FAR.rows * SMOOTH), last: sheet(FAR.cols * SMOOTH, FAR.rows * SMOOTH), pose: {} as Pose };
  private readonly image = new ImageData(WIDTH, HEIGHT);
  /** Последний ответ сети с растворёнными краями и поза, в которой он получен. */
  private readonly last = sheet(WIDTH, HEIGHT);
  private readonly mask = softMask();
  private readonly pose: Pose = { x: 0, y: 0, heading: 0, steer: 0 };
  /** Дорога, которую сеть уже видела. Закреплена в городе: x, y это её угол, м. */
  private memory = { canvas: sheet(MEMORY.size * MEMORY.sharp, MEMORY.size * MEMORY.sharp), x: 0, y: 0 };
  private spare = sheet(MEMORY.size * MEMORY.sharp, MEMORY.size * MEMORY.sharp);
  private trip = -1;
  private painted = -1;
  private blended = 0;
  private readonly finder = new Worker(new URL('../neural/paintWorker.ts', import.meta.url), { type: 'module' });
  private busy = false;
  private lines: PaintPicture | null = null;

  constructor() {
    this.finder.onmessage = ({ data }: MessageEvent<PaintPicture>) => {
      this.lines?.bitmap.close();
      this.lines = data;
      this.busy = false;
    };
  }

  update(scene: SteadyScene): void {
    if (!scene.thought || !scene.changed) return;
    if (scene.answers !== this.painted) {
      this.painted = scene.answers;
      this.blended = 0;
      paint(this.image, scene.ground, !scene.soft, VIEW);
      const last = this.last.getContext('2d')!;
      last.putImageData(this.image, 0, 0);
      last.globalCompositeOperation = 'destination-in';
      last.drawImage(this.mask, 0, 0);
      last.globalCompositeOperation = 'source-over';
      Object.assign(this.pose, scene.groundPose);
      if (scene.farGround) {
        paint(this.wide.image, scene.farGround, true, FAR);
        this.wide.last.getContext('2d')!.putImageData(this.wide.image, 0, 0);
        this.wide.pose = { ...scene.groundPose };
      }
      this.follow(scene);
      if (scene.soft) this.findLines(scene);
    }
    this.remember(scene.groundBlend);
    this.far = scene.farGround ? this.wide.canvas : null;
    if (this.far) {
      const under = this.far.getContext('2d')!;
      under.setTransform(1, 0, 0, 1, 0, 0);
      under.clearRect(0, 0, this.far.width, this.far.height);
      placeFar(under, this.wide.last, this.wide.pose, scene.pose);
    }
    const { ctx, canvas, memory } = this;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    this.lay(memory.canvas, memory.x, memory.y, 1 / MEMORY.sharp, scene.pose);
    // Краска ложится только поверх того, что сеть уже видела.
    ctx.globalCompositeOperation = 'source-atop';
    if (scene.soft && this.lines?.trip === scene.trips) this.lay(this.lines.bitmap, this.lines.column * PAINT_CELL, this.lines.row * PAINT_CELL, PAINT_CELL, scene.pose);
    this.softenEdges();
  }

  /** Держит память вокруг машины. Сдвиг на целое число точек, поэтому картинка не мылится. */
  private follow({ trips, soft }: SteadyScene): void {
    const { memory, pose } = this;
    const { size, sharp, shift } = MEMORY;
    const [x, y] = [pose.x, pose.y].map((v) => Math.round((v - size / 2) * sharp) / sharp);
    // Без сглаживания показываем только последний ответ, как он есть.
    if (trips !== this.trip || !soft) {
      this.trip = trips;
      const ctx = memory.canvas.getContext('2d')!;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, memory.canvas.width, memory.canvas.height);
      Object.assign(memory, { x, y });
    } else if (Math.max(Math.abs(x - memory.x), Math.abs(y - memory.y)) > shift) {
      const ctx = this.spare.getContext('2d')!;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, this.spare.width, this.spare.height);
      ctx.drawImage(memory.canvas, Math.round((memory.x - x) * sharp), Math.round((memory.y - y) * sharp));
      [this.memory, this.spare] = [{ canvas: this.spare, x, y }, memory.canvas];
    }
  }

  /** Подмешивает последний ответ в память. blend: какая его доля уже должна быть видна. */
  private remember(blend: number): void {
    const share = this.blended >= 1 ? 0 : 1 - (1 - blend) / (1 - this.blended);
    this.blended = blend;
    if (share <= 0) return;
    const { memory, pose } = this;
    const { sharp } = MEMORY;
    const ctx = memory.canvas.getContext('2d')!;
    const cos = Math.cos(pose.heading);
    const sin = Math.sin(pose.heading);
    const k = (sharp * VIEW.cell) / SMOOTH;
    ctx.setTransform(-sin * k, cos * k, -cos * k, -sin * k, sharp * (pose.x - memory.x + VIEW.ahead * cos + VIEW.side * sin), sharp * (pose.y - memory.y + VIEW.ahead * sin - VIEW.side * cos));
    ctx.globalAlpha = share;
    // Сначала убираем долю старого, потом добавляем столько же нового: там, где новый ответ не достаёт, старое остаётся.
    ctx.globalCompositeOperation = 'destination-out';
    ctx.drawImage(this.mask, 0, 0);
    ctx.globalCompositeOperation = 'lighter';
    ctx.drawImage(this.last, 0, 0);
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
  }

  /** Кладёт кусок города так, как он виден из машины. x, y: его угол, cell: размер точки, м. */
  private lay(image: CanvasImageSource, x: number, y: number, cell: number, now: Pose): void {
    const cos = Math.cos(now.heading);
    const sin = Math.sin(now.heading);
    // Вправо по картинке это вправо от машины, вниз это назад.
    const dx = x - now.x;
    const dy = y - now.y;
    const c = SHARP * cell;
    this.ctx.setTransform(-sin * c, -cos * c, cos * c, -sin * c, SHARP * (GROUND.side - dx * sin + dy * cos), SHARP * (GROUND.ahead - dx * cos - dy * sin));
    this.ctx.drawImage(image, 0, 0);
  }

  /** Далеко позади и по бокам память тает. */
  private softenEdges(): void {
    const { ctx } = this;
    const { width: w, height: h } = this.canvas;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = 'destination-out';
    fade(ctx, w, h, [[0, h * 0.86, 0, h], [w * 0.08, 0, 0, 0], [w * 0.92, 0, w, 0]]);
    ctx.globalCompositeOperation = 'source-over';
  }

  /** Отдаёт кадры в отдельный поток: он дополнит карту линий и вернёт картинку, а экран его не ждёт. */
  private findLines({ thought, blockers, trips }: SteadyScene): void {
    if (this.busy || !thought?.view) return;
    this.busy = true;
    const { inputs, view, pose } = thought;
    this.finder.postMessage({ lenses: SENSOR_LENSES, inputs, view: view.slice(0, CELLS * 2), pose, things: blockers, trip: trips } satisfies PaintRequest);
  }
}

/** Кладёт дальнюю картинку, снятую в одной позе машины, так, как она видна из другой. */
function placeFar(ctx: CanvasRenderingContext2D, canvas: HTMLCanvasElement, pose: Pose, now: Pose): void {
  const { ahead, side, cell } = FAR;
  const cos = Math.cos(pose.heading - now.heading);
  const sin = Math.sin(pose.heading - now.heading);
  const dx = pose.x - now.x;
  const dy = pose.y - now.y;
  const forward = dx * Math.cos(now.heading) + dy * Math.sin(now.heading);
  const right = dy * Math.cos(now.heading) - dx * Math.sin(now.heading);
  const k = SMOOTH / cell;
  ctx.setTransform(cos, sin, -sin, cos, k * (right + side + ahead * sin - side * cos), k * (ahead - forward - ahead * cos - side * sin));
  ctx.drawImage(canvas, 0, 0);
}

/** Насколько верить ответу сети в каждой точке: к краям он тает, и под ним проступает память или дальняя картинка. */
function softMask(): HTMLCanvasElement {
  const mask = sheet(WIDTH, HEIGHT);
  const ctx = mask.getContext('2d')!;
  ctx.fillRect(0, 0, WIDTH, HEIGHT);
  ctx.globalCompositeOperation = 'destination-out';
  fade(ctx, WIDTH, HEIGHT, [[0, HEIGHT * 0.15, 0, 0], [0, HEIGHT * 0.95, 0, HEIGHT], [WIDTH * 0.08, 0, 0, 0], [WIDTH * 0.92, 0, WIDTH, 0]]);
  return mask;
}

/** Растворяет картинку от первой точки каждого отрезка ко второй. */
function fade(ctx: CanvasRenderingContext2D, width: number, height: number, sides: [number, number, number, number][]): void {
  for (const [x0, y0, x1, y1] of sides) {
    const g = ctx.createLinearGradient(x0, y0, x1, y1);
    g.addColorStop(0, 'rgba(0,0,0,0)');
    g.addColorStop(1, '#000');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, width, height);
  }
}

/**
 * Превращает вероятности дороги в гладкую картинку сверху. marks: добавить и разметку, как её отметила сама сеть.
 * Дальняя картинка вокруг дороги прозрачна, а ближняя закрашена фоном: там сеть точно знает, что дороги нет.
 */
function paint({ data, width, height }: ImageData, ground: Float32Array, marks: boolean, grid: Grid): void {
  const { rows, cols } = grid;
  const cells = rows * cols;
  const view = marks && grid === VIEW ? ground : evenRoad(ground, grid);
  // В метровых клетках линия выходит втрое толще настоящей, поэтому рисуем её бледнее.
  const bright = grid === VIEW ? 1 : 0.4;
  const solid = grid === VIEW;
  /** Клетка, на которую приходится каждая точка строки. */
  const at = Array.from({ length: width }, (_, x) => clamp((x + 0.5) / SMOOTH - 0.5, 0, cols - 1.001));
  for (let y = 0, o = 0; y < height; y++) {
    const v = clamp((y + 0.5) / SMOOTH - 0.5, 0, rows - 1.001);
    const r = Math.floor(v);
    const fy = v - r;
    // К дальнему краю картинка растворяется. У ближней это делает маска.
    const fade = clamp(y / (height * 0.15), 0, 1);
    for (let x = 0; x < width; x++, o += 4) {
      const c = Math.floor(at[x]);
      const fx = at[x] - c;
      const i = r * cols + c;
      const a = view[i];
      const b = view[i + 1];
      const d = view[i + cols];
      const e = view[i + cols + 1];
      const m = marks ? i + cells : -1;
      const plain = m < 0 || (view[m] < 0.35 && view[m + 1] < 0.35 && view[m + cols] < 0.35 && view[m + cols + 1] < 0.35);
      let shown = 0;
      let light = 0;
      // Почти везде сплошной асфальт или сплошной фон, там считать нечего.
      if (plain && a > 0.82 && b > 0.82 && d > 0.82 && e > 0.82) shown = 1;
      else if (!plain || a > 0.34 || b > 0.34 || d > 0.34 || e > 0.34) {
        const road = (a * (1 - fx) + b * fx) * (1 - fy) + (d * (1 - fx) + e * fx) * fy;
        const surface = smoothstep(0.34, 0.54, road);
        // Светлая кромка только там, где дорога резко кончается. Где сеть просто не уверена, кромки нет, иначе вышло бы серое пятно.
        const across = (b - a) * (1 - fy) + (e - d) * fy;
        const along = (d - a) * (1 - fx) + (e - b) * fx;
        const edge = surface * (1 - smoothstep(0.6, 0.82, road)) * smoothstep(0.05, 0.16, Math.sqrt(across * across + along * along));
        const mark = plain ? 0 : smoothstep(0.35, 0.68, (view[m] * (1 - fx) + view[m + 1] * fx) * (1 - fy) + (view[m + cols] * (1 - fx) + view[m + cols + 1] * fx) * fy) * bright;
        light = Math.max(edge * 0.5, mark);
        shown = Math.max(surface, mark);
      }
      const over = solid ? shown : 1;
      data[o] = BACK[0] * (1 - over) + (46 + light * 190) * over;
      data[o + 1] = BACK[1] * (1 - over) + (53 + light * 184) * over;
      data[o + 2] = BACK[2] * (1 - over) + (60 + light * 176) * over;
      data[o + 3] = solid ? 255 : 255 * fade * shown;
    }
  }
}

/** Сглаживает край дороги: сеть отвечает клетками, и без этого он идёт зубцами. */
function evenRoad(ground: Float32Array, { rows, cols }: Grid): Float32Array {
  const out = ground.slice();
  const line = new Float32Array(rows);
  for (let c = 0; c < cols; c++) {
    for (let r = 0; r < rows; r++) line[r] = ground[r * cols + c];
    for (let r = 0; r < rows; r++) {
      let sum = 0;
      for (let k = -3; k <= 3; k++) sum += line[clamp(r + k, 0, rows - 1)] * (4 - Math.abs(k));
      out[r * cols + c] = sum / 16;
    }
  }
  return out;
}

function sheet(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function smoothstep(lo: number, hi: number, v: number): number {
  const t = clamp((v - lo) / (hi - lo), 0, 1);
  return t * t * (3 - 2 * t);
}
