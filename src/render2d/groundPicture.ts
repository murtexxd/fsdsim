import { clamp } from '../core/math.ts';
import type { Pose } from '../core/vehicle.ts';
import type { SteadyScene } from '../neural/steadyScene.ts';
import { VIEW } from '../sensors/viewGrid.ts';

/** Во сколько раз сетка сети увеличивается перед рисованием. */
const SMOOTH = 4;
const CELLS = VIEW.rows * VIEW.cols;
const WIDTH = VIEW.cols * SMOOTH;
const HEIGHT = VIEW.rows * SMOOTH;

/** Дорога и разметка сверху, повёрнутые под то место, где машина сейчас. Одна картинка на все экраны сети. */
export class GroundPicture {
  /** Строка 0 в VIEW.ahead метрах впереди, ширина от -VIEW.side до VIEW.side. */
  readonly canvas = sheet();
  private readonly ctx = this.canvas.getContext('2d')!;
  private readonly image = new ImageData(WIDTH, HEIGHT);
  private last = { canvas: sheet(), pose: {} as Pose };
  private before = { canvas: sheet(), pose: {} as Pose };
  private painted = -1;

  update(scene: SteadyScene): void {
    if (!scene.thought || !scene.changed) return;
    if (scene.answers !== this.painted) {
      this.painted = scene.answers;
      [this.before, this.last] = [this.last, this.before];
      this.paint(scene.ground);
      this.last.canvas.getContext('2d')!.putImageData(this.image, 0, 0);
      this.last.pose = { ...scene.groundPose };
    }
    const { ctx } = this;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, WIDTH, HEIGHT);
    // Сложение, а не наложение: сумма двух долей не темнеет посередине перехода.
    ctx.globalCompositeOperation = 'lighter';
    const blend = scene.groundBlend;
    if (blend < 1) this.place(this.before, scene.pose, 1 - blend);
    this.place(this.last, scene.pose, blend);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
  }

  /** Кладёт картинку, снятую в одной позе машины, так, как она видна из другой. */
  private place({ canvas, pose }: { canvas: HTMLCanvasElement; pose: Pose }, now: Pose, alpha: number): void {
    const cos = Math.cos(pose.heading - now.heading);
    const sin = Math.sin(pose.heading - now.heading);
    const dx = pose.x - now.x;
    const dy = pose.y - now.y;
    const forward = dx * Math.cos(now.heading) + dy * Math.sin(now.heading);
    const right = dy * Math.cos(now.heading) - dx * Math.sin(now.heading);
    const k = SMOOTH / VIEW.cell;
    const { ahead, side } = VIEW;
    this.ctx.globalAlpha = alpha;
    this.ctx.setTransform(cos, sin, -sin, cos, k * (right + side + ahead * sin - side * cos), k * (ahead - forward - ahead * cos - side * sin));
    this.ctx.drawImage(canvas, 0, 0);
  }

  /** Превращает вероятности дороги и разметки в гладкую картинку сверху. */
  private paint(view: Float32Array): void {
    const { data } = this.image;
    for (let y = 0, o = 0; y < HEIGHT; y++) {
      const v = clamp((y + 0.5) / SMOOTH - 0.5, 0, VIEW.rows - 1.001);
      const r = Math.floor(v);
      const fy = v - r;
      // К дальнему краю картинка растворяется.
      const fade = clamp(y / (HEIGHT * 0.15), 0, 1);
      for (let x = 0; x < WIDTH; x++, o += 4) {
        const u = clamp((x + 0.5) / SMOOTH - 0.5, 0, VIEW.cols - 1.001);
        const c = Math.floor(u);
        const fx = u - c;
        const i = r * VIEW.cols + c;
        const mix = (k: number) =>
          (view[k] * (1 - fx) + view[k + 1] * fx) * (1 - fy) + (view[k + VIEW.cols] * (1 - fx) + view[k + VIEW.cols + 1] * fx) * fy;
        const road = mix(i);
        const surface = smoothstep(0.34, 0.54, road);
        const edge = surface * (1 - smoothstep(0.6, 0.82, road));
        const mark = smoothstep(0.35, 0.68, mix(i + CELLS));
        const light = Math.max(edge * 0.5, mark);
        data[o] = 46 + light * 190;
        data[o + 1] = 53 + light * 184;
        data[o + 2] = 60 + light * 176;
        data[o + 3] = 255 * fade * Math.max(surface, mark);
      }
    }
  }
}

function sheet(): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  return canvas;
}

function smoothstep(lo: number, hi: number, v: number): number {
  const t = clamp((v - lo) / (hi - lo), 0, 1);
  return t * t * (3 - 2 * t);
}
