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

/** Дорога и разметка сверху, повёрнутые под то место, где машина сейчас. Одна картинка на все экраны сети. */
export class GroundPicture {
  /** Строка 0 в VIEW.ahead метрах впереди, ширина от -VIEW.side до VIEW.side. */
  readonly canvas = sheet(WIDTH * FINE, HEIGHT * FINE);
  private readonly ctx = this.canvas.getContext('2d')!;
  /** То же для дальней сетки, крупнее: лежит под ближней картинкой. null, если модель вдаль не смотрит. */
  far: HTMLCanvasElement | null = null;
  private readonly wide = { canvas: sheet(FAR.cols * SMOOTH, FAR.rows * SMOOTH), image: new ImageData(FAR.cols * SMOOTH, FAR.rows * SMOOTH), last: sheet(FAR.cols * SMOOTH, FAR.rows * SMOOTH), pose: {} as Pose };
  private readonly image = new ImageData(WIDTH, HEIGHT);
  private last = { canvas: sheet(), pose: {} as Pose };
  private before = { canvas: sheet(), pose: {} as Pose };
  private painted = -1;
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
      [this.before, this.last] = [this.last, this.before];
      paint(this.image, scene.ground, !scene.soft, VIEW);
      if (scene.farGround) {
        paint(this.wide.image, scene.farGround, true, FAR);
        this.wide.last.getContext('2d')!.putImageData(this.wide.image, 0, 0);
        this.wide.pose = { ...scene.groundPose };
      }
      this.last.canvas.getContext('2d')!.putImageData(this.image, 0, 0);
      this.last.pose = { ...scene.groundPose };
      if (scene.soft) this.findLines(scene);
    }
    this.far = scene.farGround ? this.wide.canvas : null;
    if (this.far) {
      const under = this.far.getContext('2d')!;
      under.setTransform(1, 0, 0, 1, 0, 0);
      under.clearRect(0, 0, this.far.width, this.far.height);
      place(under, this.wide.last, this.wide.pose, scene.pose, FAR, 1);
    }
    const { ctx } = this;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, WIDTH * FINE, HEIGHT * FINE);
    // Сложение, а не наложение: сумма двух долей не темнеет посередине перехода.
    ctx.globalCompositeOperation = 'lighter';
    const blend = scene.groundBlend;
    if (blend < 1) this.place(this.before, scene.pose, 1 - blend);
    this.place(this.last, scene.pose, blend);
    ctx.globalAlpha = 1;
    // Краска ложится только поверх нарисованной дороги и вместе с ней тает вдали.
    ctx.globalCompositeOperation = 'source-atop';
    if (scene.soft && this.lines?.trip === scene.trips) this.placeLines(this.lines, scene.pose);
    ctx.globalCompositeOperation = 'source-over';
    if (this.far) this.softenEdges();
  }

  /** Края ближней картинки тают, чтобы под ними без шва проступила дальняя. Верхний край тает и так. */
  private softenEdges(): void {
    const { ctx } = this;
    const [w, h] = [WIDTH * FINE, HEIGHT * FINE];
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = 'destination-out';
    for (const [x0, y0, x1, y1] of [[0, h * 0.92, 0, h], [w * 0.06, 0, 0, 0], [w * 0.94, 0, w, 0]]) {
      const fade = ctx.createLinearGradient(x0, y0, x1, y1);
      fade.addColorStop(0, 'rgba(0,0,0,0)');
      fade.addColorStop(1, '#000');
      ctx.fillStyle = fade;
      ctx.fillRect(0, 0, w, h);
    }
    ctx.globalCompositeOperation = 'source-over';
  }

  private place({ canvas, pose }: { canvas: HTMLCanvasElement; pose: Pose }, now: Pose, alpha: number): void {
    this.ctx.globalAlpha = alpha;
    place(this.ctx, canvas, pose, now, VIEW, FINE);
  }

  /** Карта краски стоит в городе, поэтому между ответами сети она просто едет назад и не мигает. */
  private placeLines({ bitmap, column, row }: PaintPicture, now: Pose): void {
    const k = (SMOOTH / VIEW.cell) * FINE;
    const cos = Math.cos(now.heading);
    const sin = Math.sin(now.heading);
    // Вправо по картинке это вправо от машины, вниз это назад.
    const dx = column * PAINT_CELL - now.x;
    const dy = row * PAINT_CELL - now.y;
    const c = k * PAINT_CELL;
    this.ctx.setTransform(-sin * c, -cos * c, cos * c, -sin * c, k * (VIEW.side - dx * sin + dy * cos), k * (VIEW.ahead - dx * cos - dy * sin));
    this.ctx.drawImage(bitmap, 0, 0);
  }

  /** Отдаёт кадры в отдельный поток: он дополнит карту линий и вернёт картинку, а экран его не ждёт. */
  private findLines({ thought, blockers, trips }: SteadyScene): void {
    if (this.busy || !thought?.view) return;
    this.busy = true;
    const { inputs, view, pose } = thought;
    this.finder.postMessage({ lenses: SENSOR_LENSES, inputs, view: view.slice(0, CELLS * 2), pose, things: blockers, trip: trips } satisfies PaintRequest);
  }
}

/** Кладёт картинку, снятую в одной позе машины, так, как она видна из другой. fine: во сколько раз холст подробнее картинки. */
function place(ctx: CanvasRenderingContext2D, canvas: HTMLCanvasElement, pose: Pose, now: Pose, { ahead, side, cell }: Grid, fine: number): void {
  const cos = Math.cos(pose.heading - now.heading);
  const sin = Math.sin(pose.heading - now.heading);
  const dx = pose.x - now.x;
  const dy = pose.y - now.y;
  const forward = dx * Math.cos(now.heading) + dy * Math.sin(now.heading);
  const right = dy * Math.cos(now.heading) - dx * Math.sin(now.heading);
  const k = (SMOOTH / cell) * fine;
  ctx.setTransform(cos * fine, sin * fine, -sin * fine, cos * fine, k * (right + side + ahead * sin - side * cos), k * (ahead - forward - ahead * cos - side * sin));
  ctx.drawImage(canvas, 0, 0);
}

/** Превращает вероятности дороги в гладкую картинку сверху. marks: добавить и разметку, как её отметила сама сеть. */
function paint({ data, width, height }: ImageData, ground: Float32Array, marks: boolean, grid: Grid): void {
  const { rows, cols } = grid;
  const cells = rows * cols;
  const view = marks && grid === VIEW ? ground : evenRoad(ground, grid);
  // В метровых клетках линия выходит втрое толще настоящей, поэтому рисуем её бледнее.
  const bright = grid === VIEW ? 1 : 0.4;
  for (let y = 0, o = 0; y < height; y++) {
    const v = clamp((y + 0.5) / SMOOTH - 0.5, 0, rows - 1.001);
    const r = Math.floor(v);
    const fy = v - r;
    // К дальнему краю картинка растворяется.
    const fade = clamp(y / (height * 0.15), 0, 1);
    for (let x = 0; x < width; x++, o += 4) {
      const u = clamp((x + 0.5) / SMOOTH - 0.5, 0, cols - 1.001);
      const c = Math.floor(u);
      const fx = u - c;
      const i = r * cols + c;
      const mix = (k: number) => (view[k] * (1 - fx) + view[k + 1] * fx) * (1 - fy) + (view[k + cols] * (1 - fx) + view[k + cols + 1] * fx) * fy;
      const road = mix(i);
      const surface = smoothstep(0.34, 0.54, road);
      const edge = surface * (1 - smoothstep(0.6, 0.82, road));
      const mark = marks ? smoothstep(0.35, 0.68, mix(i + cells)) * bright : 0;
      const light = Math.max(edge * 0.5, mark);
      data[o] = 46 + light * 190;
      data[o + 1] = 53 + light * 184;
      data[o + 2] = 60 + light * 176;
      data[o + 3] = 255 * fade * Math.max(surface, mark);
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

function sheet(width = WIDTH, height = HEIGHT): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function smoothstep(lo: number, hi: number, v: number): number {
  const t = clamp((v - lo) / (hi - lo), 0, 1);
  return t * t * (3 - 2 * t);
}
