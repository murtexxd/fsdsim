import { clamp } from '../core/math.ts';
import { DEFAULT_VEHICLE } from '../core/vehicle.ts';
import type { WeaveState } from '../control/weaver.ts';
import type { Thought } from '../neural/neuralDriver.ts';
import { PathGuess } from '../neural/pathGuess.ts';
import { readScene, type Blob, type Scene, type SeenLight } from '../neural/perception.ts';
import type { SeenSlot } from '../neural/slotFinder.ts';
import { COLORS, LIGHTS } from '../render/palette.ts';
import { VIEW } from '../sensors/viewGrid.ts';

const SCREEN = { back: '#101316', car: '#a9b4bd', person: '#ffb347', path: '76 154 255', slot: '110 176 255', chosen: '72 214 130', text: '#e9ebec', muted: '#98a0a6' };
/** Во сколько раз сглаживается сетка сети перед рисованием. */
const SMOOTH = 4;
const CELLS = VIEW.rows * VIEW.cols;
/** Воображаемая камера позади и выше машины: метры и наклон вниз. */
const EYE = { back: 13, height: 9, pitch: 0.42 };
const PITCH_COS = Math.cos(EYE.pitch);
const PITCH_SIN = Math.sin(EYE.pitch);
const LIGHT_NAMES = ['', 'red', 'yellow', 'green'] as const;
/** Размер, которым рисуется свободное место, м: сеть закрашивает только его середину. */
const SLOT_SIZE = { across: [4.8, 2.4], parallel: [5.9, 2.1] } as const;

/** Что показать поверх ответа сети: ход автопарковки в координатах машины. */
export interface ParkingOverlay {
  target: { forward: number; right: number; angle: number; parallel: boolean } | null;
  path: { forward: number; right: number }[];
  message: string;
}

/** Шашка, которую задумал автопилот, в координатах машины. */
export interface WeaveOverlay {
  state: WeaveState;
  path: { forward: number; right: number }[];
}

const WEAVE_LOOK: Record<WeaveState, { color: string; text: string }> = {
  go: { color: '72 214 130', text: 'Ныряю' },
  wait: { color: '255 196 61', text: 'Готовлю нырок' },
  tight: { color: '255 92 80', text: 'Занято сбоку' },
  cruise: { color: '76 154 255', text: 'Ищу просвет' },
};

/** Что рисовать на экране. Сама сеть от этого не меняется. */
export type EyeLayers = Record<'ground' | 'cars' | 'people' | 'slots' | 'lights' | 'path', boolean>;

type Point = [number, number];

/**
 * Экран «Глазами сети». Рисует только ответ нейросети: ни одно число здесь
 * не берётся из симулятора, поэтому её ошибки видны как есть.
 * Исключение: путь автопарковки и шашки автопилота, они рисуются поверх.
 */
export class PerceptionView {
  private readonly canvas: HTMLCanvasElement;
  private readonly onPick: (slot: SeenSlot, thought: Thought) => void;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly ground = document.createElement('canvas');
  private readonly groundCtx: CanvasRenderingContext2D;
  private readonly image: ImageData;
  private thought: Thought | null = null;
  private scene: Scene = { cars: [], people: [], slots: [], lights: [] };
  /** Место под курсором. */
  private hover: SeenSlot | null = null;
  private layers: EyeLayers = { ground: true, cars: true, people: true, slots: true, lights: true, path: true };
  private readonly path = new PathGuess();
  /** Надпись, которая сейчас на экране вместо картинки. */
  private missing: string | null = null;
  private width = 0;
  private height = 0;
  private focus = 0;

  /** onPick: щелчок по свободному месту, которое нашла сеть. */
  constructor(canvas: HTMLCanvasElement, onPick: (slot: SeenSlot, thought: Thought) => void) {
    this.canvas = canvas;
    this.onPick = onPick;
    this.ctx = canvas.getContext('2d')!;
    this.ground.width = VIEW.cols * SMOOTH;
    this.ground.height = VIEW.rows * SMOOTH;
    this.groundCtx = this.ground.getContext('2d')!;
    this.image = this.groundCtx.createImageData(this.ground.width, this.ground.height);
    canvas.addEventListener('pointermove', (e) => {
      this.hover = this.slotAt(e.offsetX, e.offsetY);
      canvas.style.cursor = this.hover ? 'pointer' : '';
    });
    canvas.addEventListener('pointerleave', () => (this.hover = null));
    canvas.addEventListener('pointerdown', (e) => {
      this.pick(e.offsetX, e.offsetY);
    });
  }

  setLayers(layers: EyeLayers): void {
    this.layers = layers;
    this.thought = null; // перерисовать даже на паузе
  }

  /** Щелчок по точке экрана. */
  pick(x: number, y: number): void {
    const slot = this.slotAt(x, y);
    if (slot && this.thought) this.onPick(slot, this.thought);
  }

  private slotAt(x: number, y: number): SeenSlot | null {
    const [forward, right] = this.unproject(x, y);
    let best: SeenSlot | null = null;
    let bestDist = 1;
    for (const s of this.thought ? this.scene.slots : []) {
      const [length, width] = SLOT_SIZE[s.parallel ? 'parallel' : 'across'];
      const df = forward - s.forward;
      const dr = right - s.right;
      // 1 на границе места; попасть можно и чуть мимо.
      const along = Math.abs(df * Math.cos(s.angle) + dr * Math.sin(s.angle)) / (length / 2 + 0.3);
      const side = Math.abs(dr * Math.cos(s.angle) - df * Math.sin(s.angle)) / (width / 2 + 0.3);
      if (Math.max(along, side) < bestDist) {
        bestDist = Math.max(along, side);
        best = s;
      }
    }
    return best;
  }

  /** Размер нужно указать, если холста нет на странице. */
  resize({ width, height }: { width: number; height: number } = this.canvas.getBoundingClientRect(), ratio = Math.min(devicePixelRatio, 2)): void {
    this.width = width;
    this.height = height;
    this.focus = Math.min(height * 1.05, width * 1.25);
    this.canvas.width = Math.round(width * ratio);
    this.canvas.height = Math.round(height * ratio);
    this.thought = null;
    this.missing = null;
    this.message('');
  }

  /** Ведёт ли машину сама сеть. Иначе она только смотрит. */
  netDrives = true;

  /** missing: что написать, если показывать нечего. Возвращает true, если картинка изменилась. */
  draw(thought: Thought | null, missing: string, overlay: ParkingOverlay | null, weave: WeaveOverlay | null = null): boolean {
    if (this.width < 1) return false;
    if (!thought?.view) {
      if (this.missing === missing) return false;
      this.thought = null;
      this.message(missing);
      this.missing = missing;
      return true;
    }
    if (thought === this.thought) return false; // сеть отвечает 10 раз в секунду, чаще рисовать незачем
    this.thought = thought;
    this.missing = null;
    this.paintGround(thought.view);
    this.scene = readScene(thought.view);
    // Сеть ответила заново, а курсор мог не двигаться: ищем место рядом с прежним.
    const { hover } = this;
    if (hover) this.hover = this.scene.slots.find((s) => Math.hypot(s.forward - hover.forward, s.right - hover.right) < 1.5) ?? null;

    const { layers } = this;
    if (!layers.slots) this.scene.slots = [];
    this.clear();
    if (layers.ground) this.drawGround();
    for (const s of this.scene.slots) this.drawSlot(s, s.parallel, s === this.hover ? 'hover' : 'free');
    if (overlay) this.drawParking(overlay);
    else if (weave) this.drawWeave(weave);
    else if (layers.path) this.drawPath(thought);
    // Дальние предметы рисуются первыми, ближние их перекрывают.
    const things = [
      ...(layers.cars ? this.scene.cars : []).map((b) => ({ at: b.forward, draw: () => this.drawCar(b, SCREEN.car) })),
      ...(layers.people ? this.scene.people : []).map((b) => ({ at: b.forward, draw: () => this.drawPerson(b) })),
      ...(layers.lights ? this.scene.lights : []).map((b) => ({ at: b.forward, draw: () => this.drawLight(b) })),
      { at: 0, draw: () => this.drawCar({ forward: 0, right: 0, angle: 0, length: DEFAULT_VEHICLE.length, width: DEFAULT_VEHICLE.width }, COLORS.car) },
    ].sort((a, b) => b.at - a.at);
    for (const t of things) t.draw();
    this.drawStatus(thought);
    if (weave && !overlay) this.drawWeaveText(weave.state);
    return true;
  }

  private clear(): void {
    const { ctx } = this;
    const ratio = this.canvas.width / this.width;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.fillStyle = SCREEN.back;
    ctx.fillRect(0, 0, this.width, this.height);
  }

  private message(text: string): void {
    this.clear();
    const { ctx } = this;
    ctx.fillStyle = SCREEN.muted;
    ctx.font = '14px system-ui, sans-serif';
    ctx.textAlign = 'center';
    const lines: string[] = [];
    for (const paragraph of text.split('\n')) {
      let line = '';
      for (const word of paragraph.split(' ')) {
        const longer = line ? `${line} ${word}` : word;
        if (line && ctx.measureText(longer).width > this.width - 16) {
          lines.push(line);
          line = word;
        } else line = longer;
      }
      lines.push(line);
    }
    lines.forEach((line, i) => ctx.fillText(line, this.width / 2, this.height / 2 + i * 20));
    ctx.textAlign = 'left';
  }

  /** Точка в метрах относительно машины -> пиксели экрана. */
  private project(forward: number, right: number, up = 0): Point {
    const f = forward + EYE.back;
    const h = up - EYE.height;
    const depth = Math.max(f * PITCH_COS - h * PITCH_SIN, 0.5);
    const rise = f * PITCH_SIN + h * PITCH_COS;
    return [this.width / 2 + (right / depth) * this.focus, this.height * 0.45 - (rise / depth) * this.focus];
  }

  /** Обратно: пиксель экрана -> точка на земле. */
  private unproject(x: number, y: number): Point {
    const slope = (this.height * 0.45 - y) / this.focus;
    const f = (EYE.height * (PITCH_COS + slope * PITCH_SIN)) / Math.max(PITCH_SIN - slope * PITCH_COS, 1e-3);
    const depth = f * PITCH_COS + EYE.height * PITCH_SIN;
    return [f - EYE.back, ((x - this.width / 2) / this.focus) * depth];
  }

  /** Превращает вероятности дороги и разметки в гладкую картинку сверху. */
  private paintGround(view: Float32Array): void {
    const { data, width, height } = this.image;
    for (let y = 0, o = 0; y < height; y++) {
      const v = clamp((y + 0.5) / SMOOTH - 0.5, 0, VIEW.rows - 1.001);
      const r = Math.floor(v);
      const fy = v - r;
      // К дальнему краю картинка растворяется.
      const fade = clamp(y / (height * 0.12), 0, 1);
      for (let x = 0; x < width; x++, o += 4) {
        const u = clamp((x + 0.5) / SMOOTH - 0.5, 0, VIEW.cols - 1.001);
        const c = Math.floor(u);
        const fx = u - c;
        const i = r * VIEW.cols + c;
        const mix = (k: number) =>
          (view[k] * (1 - fx) + view[k + 1] * fx) * (1 - fy) + (view[k + VIEW.cols] * (1 - fx) + view[k + VIEW.cols + 1] * fx) * fy;
        const road = mix(i);
        const surface = smoothstep(0.42, 0.5, road);
        const edge = surface * (1 - smoothstep(0.62, 0.78, road));
        const mark = smoothstep(0.45, 0.65, mix(i + CELLS));
        const light = Math.max(edge * 0.55, mark);
        data[o] = 46 + light * 190;
        data[o + 1] = 53 + light * 184;
        data[o + 2] = 60 + light * 176;
        data[o + 3] = 255 * fade * Math.max(surface, mark);
      }
    }
    this.groundCtx.putImageData(this.image, 0, 0);
  }

  /** Кладёт картинку сверху на землю в перспективе, полосами по два пикселя. */
  private drawGround(): void {
    const { ctx, ground } = this;
    const metersToPixels = ground.height / (VIEW.rows * VIEW.cell);
    const behind = VIEW.rows * VIEW.cell - VIEW.ahead;
    const top = Math.max(this.project(VIEW.ahead, 0)[1], 0);
    for (let y = Math.floor(top); y < this.height; y += 2) {
      const [forward] = this.unproject(0, y + 1);
      if (forward > VIEW.ahead || forward < -behind) continue;
      const row = clamp((VIEW.ahead - forward) * metersToPixels, 0, ground.height - 1);
      const left = this.project(forward, -VIEW.side)[0];
      const right = this.project(forward, VIEW.side)[0];
      ctx.drawImage(ground, 0, row, ground.width, 1, left, y, right - left, 2.5);
    }
  }

  /** Куда сеть собирается ехать; длина по желаемой скорости. */
  private drawPath({ steer, speed, targetSpeed, view }: Thought): void {
    const { ctx } = this;
    const reach = targetSpeed * 2;
    if (reach < 1 || !view) return;
    const left: Point[] = [];
    const right: Point[] = [];
    for (const { forward: f, right: r, heading } of this.path.find(view, steer, speed, reach)) {
      left.push(this.project(f + Math.sin(heading) * 0.7, r - Math.cos(heading) * 0.7));
      right.push(this.project(f - Math.sin(heading) * 0.7, r + Math.cos(heading) * 0.7));
    }
    if (left.length < 2) return;
    const fill = ctx.createLinearGradient(0, left[0][1], 0, left[left.length - 1][1]);
    fill.addColorStop(0, `rgb(${SCREEN.path} / 0.75)`);
    fill.addColorStop(1, `rgb(${SCREEN.path} / 0.1)`);
    this.polygon([...left, ...right.reverse()], fill);
  }

  private drawSlot(b: { forward: number; right: number; angle: number }, parallel: boolean, state: 'free' | 'hover' | 'chosen'): void {
    const { ctx } = this;
    const [length, width] = SLOT_SIZE[parallel ? 'parallel' : 'across'];
    const cos = Math.cos(b.angle);
    const sin = Math.sin(b.angle);
    const corners = [[1, -1], [1, 1], [-1, 1], [-1, -1]].map(([a, s]): Point => {
      const f = (a * length) / 2;
      const r = (s * width) / 2;
      return this.project(b.forward + f * cos - r * sin, b.right + f * sin + r * cos);
    });
    const color = state === 'chosen' ? SCREEN.chosen : SCREEN.slot;
    this.polygon(corners, `rgb(${color} / ${state === 'free' ? 0.18 : 0.45})`);
    ctx.strokeStyle = `rgb(${color})`;
    ctx.lineWidth = state === 'free' ? 1.5 : 2.5;
    ctx.stroke();
    const [x, y] = this.project(b.forward, b.right);
    const size = Math.abs(this.project(b.forward - 0.6, b.right)[1] - this.project(b.forward + 0.6, b.right)[1]) * 1.3;
    if (size < 7) return;
    ctx.fillStyle = SCREEN.text;
    ctx.font = `600 ${size}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.fillText('P', x, y + size * 0.36);
    ctx.textAlign = 'left';
  }

  /** Выбранное место и путь к нему, который построила автопарковка. */
  private drawParking({ target, path, message }: ParkingOverlay): void {
    const { ctx } = this;
    if (target) this.drawSlot(target, target.parallel, 'chosen');
    if (path.length > 1) {
      ctx.strokeStyle = `rgb(${SCREEN.chosen})`;
      ctx.lineWidth = 4;
      ctx.lineJoin = 'round';
      ctx.beginPath();
      path.forEach(({ forward, right }, i) => {
        const [x, y] = this.project(forward, right);
        if (i) ctx.lineTo(x, y);
        else ctx.moveTo(x, y);
      });
      ctx.stroke();
    }
    if (!message || this.width < 260) return;
    ctx.fillStyle = SCREEN.text;
    ctx.font = '600 16px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(message, this.width / 2, this.height - 24);
    ctx.textAlign = 'left';
  }

  /** Коридор шириной с машину и стрелка: по нему видно, пролезает ли она между соседями. */
  private drawWeave({ state, path }: WeaveOverlay): void {
    const { color } = WEAVE_LOOK[state];
    const half = DEFAULT_VEHICLE.width / 2;
    const seen = path.filter((p) => p.forward > 0 && p.forward < VIEW.ahead);
    if (seen.length < 3) return;
    const left: Point[] = [];
    const right: Point[] = [];
    seen.forEach((p, i) => {
      const a = seen[Math.max(i - 1, 0)];
      const b = seen[Math.min(i + 1, seen.length - 1)];
      const angle = Math.atan2(b.right - a.right, b.forward - a.forward);
      // К концу коридор сходится в стрелку.
      const w = half * Math.min((seen.length - 1 - i) / 2, 1);
      left.push(this.project(p.forward + Math.sin(angle) * w, p.right - Math.cos(angle) * w));
      right.push(this.project(p.forward - Math.sin(angle) * w, p.right + Math.cos(angle) * w));
    });
    const { ctx } = this;
    this.polygon([...left, ...right.reverse()], `rgb(${color} / ${state === 'go' ? 0.6 : 0.3})`);
    ctx.strokeStyle = `rgb(${color})`;
    ctx.lineWidth = this.width < 260 ? 1.5 : 2.5;
    ctx.setLineDash(state === 'go' || state === 'cruise' ? [] : [7, 6]);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  private drawWeaveText(state: WeaveState): void {
    const { ctx } = this;
    const small = this.width < 420;
    const { color, text } = WEAVE_LOOK[state];
    ctx.fillStyle = `rgb(${color})`;
    ctx.font = `600 ${small ? 13 : 18}px system-ui, sans-serif`;
    // Сверху слева лежат кнопки, снизу маленького экрана подпись.
    if (small) ctx.fillText(text, 12, 60);
    else {
      ctx.textAlign = 'center';
      ctx.fillText(text, this.width / 2, this.height - 24);
      ctx.textAlign = 'left';
    }
  }

  /** Светофор висит там, где его видит сеть: стойка, корпус и три огня. */
  private drawLight(b: SeenLight): void {
    const { ctx } = this;
    const [x, foot] = this.project(b.forward, b.right);
    const [, top] = this.project(b.forward, b.right, 4.5);
    const [, bottom] = this.project(b.forward, b.right, 2.3);
    const h = bottom - top;
    const w = h * 0.42;
    ctx.strokeStyle = '#5b646c';
    ctx.lineWidth = Math.max(h * 0.06, 1);
    ctx.beginPath();
    ctx.moveTo(x, foot);
    ctx.lineTo(x, bottom);
    ctx.stroke();
    ctx.fillStyle = '#23282d';
    ctx.strokeStyle = '#5b646c';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(x - w / 2, top, w, h, w * 0.25);
    ctx.fill();
    ctx.stroke();
    (['red', 'yellow', 'green'] as const).forEach((name, k) => {
      const on = name === b.color;
      ctx.fillStyle = LIGHTS[name];
      ctx.globalAlpha = on ? 1 : 0.13;
      ctx.shadowColor = LIGHTS[name];
      ctx.shadowBlur = on ? h * 0.35 : 0;
      ctx.beginPath();
      ctx.arc(x, top + h * (0.19 + k * 0.31), h * 0.12, 0, Math.PI * 2);
      ctx.fill();
    });
    ctx.globalAlpha = 1;
    ctx.shadowBlur = 0;
  }

  private drawCar(b: Blob, color: string): void {
    const cos = Math.cos(b.angle);
    const sin = Math.sin(b.angle);
    const ring = (length: number, width: number, up: number, shift = 0): Point[] =>
      [[1, -1], [1, 1], [-1, 1], [-1, -1]].map(([a, s]) => {
        const f = (a * length) / 2 + shift;
        const r = (s * width) / 2;
        return this.project(b.forward + f * cos - r * sin, b.right + f * sin + r * cos, up);
      });
    this.box(ring(b.length, b.width, 0.2), ring(b.length, b.width, 0.85), color);
    this.box(ring(b.length * 0.5, b.width * 0.82, 0.85, -0.15), ring(b.length * 0.4, b.width * 0.7, 1.4, -0.15), color, 0.55);
  }

  private box(bottom: Point[], top: Point[], color: string, brightness = 1): void {
    const area = (p: Point[]) => p.reduce((sum, [x, y], i) => sum + x * p[(i + 1) % 4][1] - p[(i + 1) % 4][0] * y, 0);
    const facing = Math.sign(area(top));
    for (let i = 0; i < 4; i++) {
      const j = (i + 1) % 4;
      const side = [bottom[i], bottom[j], top[j], top[i]];
      if (Math.sign(area(side)) !== facing) continue; // отвернутая от нас сторона
      this.polygon(side, shade(color, brightness * (i % 2 ? 0.55 : 0.7)));
    }
    this.polygon(top, shade(color, brightness));
  }

  private drawPerson({ forward, right }: Blob): void {
    const { ctx } = this;
    const [x, feet] = this.project(forward, right);
    const [, head] = this.project(forward, right, 1.7);
    const size = feet - head;
    ctx.fillStyle = 'rgb(255 179 71 / 0.25)';
    ctx.beginPath();
    ctx.ellipse(x, feet, size * 0.45, size * 0.2, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = SCREEN.person;
    ctx.beginPath();
    ctx.roundRect(x - size * 0.16, head + size * 0.27, size * 0.32, size * 0.73, size * 0.12);
    ctx.arc(x, head + size * 0.13, size * 0.12, 0, Math.PI * 2);
    ctx.fill();
  }

  private drawStatus({ light, targetSpeed, speed, lane, left }: Thought): void {
    const { ctx, width } = this;
    const small = width < 260;
    const x = width - (small ? 22 : 34);
    const r = small ? 6 : 10;
    const top = small ? 14 : 24;
    ctx.fillStyle = '#23282d';
    ctx.beginPath();
    ctx.roundRect(x - r * 1.6, top - r * 0.4, r * 3.2, r * 8.2, r * 0.9);
    ctx.fill();
    for (let k = 1; k < 4; k++) {
      const name = LIGHT_NAMES[k] as keyof typeof LIGHTS;
      ctx.fillStyle = LIGHTS[name];
      ctx.globalAlpha = 0.1 + 0.9 * clamp(light?.[k] ?? 0, 0, 1);
      ctx.beginPath();
      ctx.arc(x, top + r * (1.1 + (k - 1) * 2.6), r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    ctx.fillStyle = SCREEN.text;
    ctx.textAlign = 'right';
    ctx.font = `600 ${small ? 15 : 24}px system-ui, sans-serif`;
    // Когда ведёт не сеть, крупно показываем настоящую скорость, а желание сети подписью.
    const shown = this.netDrives ? targetSpeed : Math.abs(speed);
    ctx.fillText(`${Math.round(shown * 3.6)} км/ч`, x + r * 1.6, top + r * 8.2 + (small ? 18 : 32));
    ctx.fillStyle = SCREEN.muted;
    ctx.font = `${small ? 11 : 13}px system-ui, sans-serif`;
    ctx.fillText(this.netDrives ? 'хочет ехать' : `сеть ехала бы ${Math.round(targetSpeed * 3.6)}`, x + r * 1.6, top + r * 8.2 + (small ? 32 : 52));
    // На маленьком экране эту строку закрыла бы подпись.
    if (lane !== null && !small) {
      const wish = lane > 0.6 !== left && Math.abs(lane - 0.5) > 0.1 ? (left ? 'хочет вправо' : 'хочет влево') : left ? 'левая полоса' : 'правая полоса';
      ctx.fillText(wish, x + r * 1.6, top + r * 8.2 + 72);
    }
    ctx.textAlign = 'left';
  }

  private polygon(points: Point[], fill: string | CanvasGradient): void {
    const { ctx } = this;
    ctx.fillStyle = fill;
    ctx.beginPath();
    points.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.closePath();
    ctx.fill();
  }
}

function smoothstep(lo: number, hi: number, v: number): number {
  const t = clamp((v - lo) / (hi - lo), 0, 1);
  return t * t * (3 - 2 * t);
}

function shade(hex: string, k: number): string {
  const n = parseInt(hex.slice(1), 16);
  return `rgb(${Math.round(((n >> 16) & 255) * k)} ${Math.round(((n >> 8) & 255) * k)} ${Math.round((n & 255) * k)})`;
}
