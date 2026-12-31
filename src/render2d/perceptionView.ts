import { clamp, lerp, wrapAngle } from '../core/math.ts';
import { DEFAULT_VEHICLE } from '../core/vehicle.ts';
import type { WeaveState } from '../control/weaver.ts';
import type { EyeCamera } from '../neural/eyeCamera.ts';
import type { Thought } from '../neural/neuralDriver.ts';
import type { PathPoint } from '../neural/pathGuess.ts';
import type { Blob } from '../neural/perception.ts';
import type { SeenSlot } from '../neural/slotFinder.ts';
import type { Readings, SteadyScene, Track } from '../neural/steadyScene.ts';
import { COLORS, LIGHTS } from '../render/palette.ts';
import { FAR } from '../sensors/viewGrid.ts';
import { drawOver, drawUnder, tint, type Pen } from './assistantView.ts';
import { GROUND, type GroundPicture } from './groundPicture.ts';

const SCREEN = { back: '#101316', car: '#a9b4bd', person: '#ffb347', path: '76 154 255', brake: [255, 160, 50], slot: '110 176 255', chosen: '72 214 130', text: '#e9ebec', muted: '#98a0a6' };
/** Воображаемая камера. top и bottom: на какой доле экрана лежат дальний и ближний края показанной дороги; axis: где на экране ось взгляда. */
const EYE = { top: 0.07, bottom: 0.94, axis: 0.45 };
const LIGHT_NAMES = ['red', 'yellow', 'green'] as const;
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

/** Слои тени под машиной: насколько слой шире машины, м, и его темнота. */
const SHADOW = Array.from({ length: 7 }, (_, i) => [0.9 - i * 0.14, 0.03 + i * 0.012] as const);

type Point = [number, number];

/**
 * Где камера: метры позади, над машиной и правее неё, косинус и синус наклона. yaw: куда повёрнут взгляд, рад вправо от носа;
 * back и side считаются вдоль него. focus: пикселей на метр в метре от камеры.
 */
export interface Eye {
  back: number;
  height: number;
  side: number;
  cos: number;
  sin: number;
  yaw: number;
  focus: number;
}

/** Рисует нашу машину так, как её видно этой камерой. x и y: где на экране ось взгляда. */
export interface OwnCar {
  draw(ctx: CanvasRenderingContext2D, eye: Eye, x: number, y: number, steer: number): void;
}

/** Повёрнутая картинка дороги: сколько видно в каждую сторону, м, и точек на метр. */
const TURNED = { reach: 56, sharp: 10 };
let turned: HTMLCanvasElement | null = null;
/** Полосы, по которым машина поедет задом: сколько метров за бампером и каким цветом. */
const TRAIL = [[1, '255 92 80'], [3, '255 196 61'], [7, '72 214 130']] as const;

/**
 * Экран «Глазами сети». Рисует ответ нейросети, а линии разметки уточнены по тем же кадрам камер (PaintMap): ни одно число здесь
 * не берётся из симулятора. Ответы приходят уже сглаженными, это делает SteadyScene.
 * Исключение: путь автопарковки и шашки автопилота, они рисуются поверх.
 */
export class PerceptionView {
  private readonly canvas: HTMLCanvasElement;
  private readonly onPick: (slot: SeenSlot, thought: Thought) => void;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly scene: SteadyScene;
  private readonly ground: GroundPicture;
  /** Перерисовать, даже если картина не изменилась. */
  private stale = true;
  /** Место под курсором. */
  private hover: Track | null = null;
  private layers: EyeLayers = { ground: true, cars: true, people: true, slots: true, lights: true, path: true };
  /** Скорость на экране: цифра меняется, только когда сдвиг заметен. */
  private shownSpeed = 0;
  private shownWish = 0;
  /** Надпись, которая сейчас на экране вместо картинки. */
  private missing: string | null = null;
  private width = 0;
  private height = 0;
  private focus = 0;
  private eye: Eye = { back: 13, height: 9, side: 0, cos: 1, sin: 0, yaw: 0, focus: 1 };
  /** Наша машина. null: рисуем её такой же коробкой, как чужие. */
  ownCar: OwnCar | null = null;

  /** onPick: щелчок по свободному месту, которое нашла сеть. */
  constructor(canvas: HTMLCanvasElement, scene: SteadyScene, ground: GroundPicture, onPick: (slot: SeenSlot, thought: Thought) => void) {
    this.canvas = canvas;
    this.scene = scene;
    this.ground = ground;
    this.onPick = onPick;
    this.ctx = canvas.getContext('2d')!;
    canvas.addEventListener('pointermove', (e) => {
      this.hover = this.slotAt(e.offsetX, e.offsetY);
      this.stale = true;
      canvas.style.cursor = this.hover ? 'pointer' : '';
    });
    canvas.addEventListener('pointerleave', () => {
      this.hover = null;
      this.stale = true;
    });
    canvas.addEventListener('pointerdown', (e) => {
      this.pick(e.offsetX, e.offsetY);
    });
  }

  /** Нарисовать заново в следующем кадре, даже если ничего не изменилось. */
  refresh(): void {
    this.stale = true;
  }

  setLayers(layers: EyeLayers): void {
    this.layers = layers;
    this.stale = true;
  }

  /** Щелчок по точке экрана. */
  pick(x: number, y: number): void {
    const slot = this.slotAt(x, y);
    // Место берём из последнего ответа сети, а не со сглаженной картинки.
    if (slot) this.onPick(slot.seen as SeenSlot, slot.thought);
  }

  private slotAt(x: number, y: number): Track | null {
    const [forward, right] = this.unproject(x, y);
    let best: Track | null = null;
    let bestDist = 1;
    for (const s of this.scene.thought && this.layers.slots ? this.scene.things.slots : []) {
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
    this.stale = true;
    this.missing = null;
    this.message('');
  }

  /** Ведёт ли машину сама сеть. Иначе она только смотрит. */
  netDrives = true;

  /** missing: что написать, если показывать нечего. Возвращает true, если картинка изменилась. */
  draw(missing: string, overlay: ParkingOverlay | null, weave: WeaveOverlay | null = null): boolean {
    if (this.width < 1) return false;
    const { scene, layers } = this;
    if (!scene.thought) {
      if (this.missing === missing) return false;
      this.message(missing);
      this.missing = missing;
      return true;
    }
    if (!scene.changed && !this.stale) return false;
    this.stale = false;
    this.missing = null;
    const { cars, people, slots, lights } = scene.things;
    if (this.hover && !slots.includes(this.hover)) this.hover = null;

    this.aim(scene.camera);
    this.clear();
    if (layers.ground) this.drawGround();
    if (layers.slots) for (const s of slots) this.faded(s, () => this.drawSlot(s, s.parallel, s === this.hover ? 'hover' : 'free'));
    const { bye, yaw } = scene.camera;
    const { ctx } = this;
    const { assistants } = scene;
    if (overlay) this.drawParking(overlay, 1 - bye.value);
    else if (scene.camera.reversing) this.drawTrail(scene.steer, 1 - Math.abs(wrapAngle(yaw.value - Math.PI)) / 0.8);
    else if (weave) this.drawWeave(weave);
    else if (layers.path) this.drawPath(scene.path.visible, assistants.braking);
    if (assistants.busy) drawUnder(this.pen, assistants);
    const own = () => {
      if (this.ownCar) this.ownCar.draw(ctx, this.eye, this.width / 2, this.height * EYE.axis, scene.steer);
      else this.drawCar({ forward: 0, right: 0, angle: 0, length: DEFAULT_VEHICLE.length, width: DEFAULT_VEHICLE.width }, COLORS.car);
    };
    // Дальние предметы рисуются первыми, ближние их перекрывают.
    const things = [
      ...(layers.cars ? cars : []).map((b) => ({ at: this.along(b), draw: () => this.faded(b, () => this.drawCar(b, tint(assistants, b, SCREEN.car))) })),
      ...(layers.people ? people : []).map((b) => ({ at: this.along(b), draw: () => this.faded(b, () => this.drawPerson(b, tint(assistants, b, SCREEN.person))) })),
      ...(layers.lights ? lights : []).map((b) => ({ at: this.along(b), draw: () => this.faded(b, () => this.drawLight(b)) })),
      { at: 0, draw: own },
    ].sort((a, b) => b.at - a.at);
    for (const t of things) t.draw();
    if (bye.value < 0.95) this.drawStatus(scene.readings, 1 - clamp(bye.value, 0, 1));
    if (weave && !overlay) this.drawWeaveText(weave.state);
    if (bye.value < 0.5) drawOver(this.pen, assistants);
    return true;
  }

  /** Холст и камера для ассистентов. */
  private get pen(): Pen {
    const { ctx, width, height } = this;
    return {
      ctx,
      width,
      height,
      project: (forward, right, up) => this.project(forward, right, up),
      scale: (forward, right) => {
        const depth = this.depth(this.along({ forward, right }));
        return depth < 1.5 ? 0 : this.focus / depth;
      },
    };
  }

  /** Ставит камеру так, чтобы на экран попало ровно столько дороги, сколько просят, под нужным наклоном. */
  private aim({ ahead, behind, tilt, side, low, yaw }: EyeCamera): void {
    const up = Math.atan(((EYE.axis - EYE.top) * this.height) / this.focus);
    const down = Math.atan(((EYE.bottom - EYE.axis) * this.height) / this.focus);
    // Наклон от вида сзади, где дальний край у самого горизонта, до взгляда прямо вниз.
    const pitch = lerp(low.value + up, Math.PI / 2, clamp(tilt.value, 0, 1));
    const far = 1 / Math.tan(pitch - up);
    const near = 1 / Math.tan(pitch + down);
    const height = (ahead.value + behind.value) / (far - near);
    this.eye = { back: behind.value + height * near, height, side: side.value, cos: Math.cos(pitch), sin: Math.sin(pitch), yaw: yaw.value, focus: this.focus };
  }

  /** Сколько метров от машины до точки по земле в ту сторону, куда смотрит камера. */
  private along({ forward, right }: { forward: number; right: number }): number {
    const { yaw } = this.eye;
    return forward * Math.cos(yaw) + right * Math.sin(yaw);
  }

  /** Сколько метров от камеры до точки вдоль взгляда. along: как в along(). */
  private depth(along: number, up = 0): number {
    const { back, height, cos, sin } = this.eye;
    return (along + back) * cos - (up - height) * sin;
  }

  private faded(track: Track, draw: () => void): void {
    const at = this.along(track);
    // За камерой перспектива выворачивается.
    if (this.depth(at) < 3) return;
    // На прощальном виде соседи не заслоняют машину.
    this.ctx.globalAlpha = track.alpha * (at < -1 ? 1 - 0.9 * clamp(this.scene.camera.bye.value, 0, 1) : 1);
    draw();
    this.ctx.globalAlpha = 1;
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
    const { yaw } = this.eye;
    const [c, s] = [Math.cos(yaw), Math.sin(yaw)];
    return this.place(forward * c + right * s, right * c - forward * s, up);
  }

  /** То же, но метры считаются вдоль взгляда камеры и вправо от него. */
  private place(along: number, across: number, up = 0): Point {
    const { back, height, side, cos, sin } = this.eye;
    const depth = Math.max(this.depth(along, up), 0.5);
    const rise = (along + back) * sin + (up - height) * cos;
    return [this.width / 2 + ((across - side) / depth) * this.focus, this.height * EYE.axis - (rise / depth) * this.focus];
  }

  /** Обратно: пиксель экрана -> точка на земле. */
  private unproject(x: number, y: number): Point {
    const { yaw } = this.eye;
    const [along, across] = this.locate(x, y);
    const [c, s] = [Math.cos(yaw), Math.sin(yaw)];
    return [along * c - across * s, along * s + across * c];
  }

  private locate(x: number, y: number): Point {
    const { back, height, side, cos, sin } = this.eye;
    const slope = (this.height * EYE.axis - y) / this.focus;
    const f = (height * (cos + slope * sin)) / Math.max(sin - slope * cos, 1e-3);
    const depth = f * cos + height * sin;
    return [f - back, ((x - this.width / 2) / this.focus) * depth + side];
  }

  /** Кладёт картинку сверху на землю в перспективе, тонкими полосами. Они ложатся точно в пиксели и не перекрываются, иначе края дороги идут зубчиками. */
  private drawGround(): void {
    const { far } = this.ground;
    const turn = Math.abs(this.eye.yaw);
    // Дальняя картинка нужна, только пока смотрим вперёд.
    if (far && turn < 0.12) {
      this.ctx.globalAlpha = 1 - turn / 0.12;
      this.lay(far, FAR.ahead, FAR.rows * FAR.cell - FAR.ahead, FAR.side);
      this.ctx.globalAlpha = 1;
    }
    if (turn < 0.002) this.lay(this.ground.canvas, GROUND.ahead, GROUND.behind, GROUND.side);
    else this.lay(this.turnGround(), TURNED.reach, TURNED.reach, TURNED.reach);
    // Фон картинки от многих наложений чуть темнеет. Темнее фона экрана на дороге ничего нет, поэтому выравниваем по нему.
    const { ctx } = this;
    ctx.globalCompositeOperation = 'lighten';
    ctx.fillStyle = SCREEN.back;
    ctx.fillRect(0, 0, this.width, this.height);
    ctx.globalCompositeOperation = 'source-over';
  }

  /** Поворачивает дорогу туда, куда смотрит камера: полосами кладётся только то, что лежит поперёк взгляда. */
  private turnGround(): HTMLCanvasElement {
    const { reach, sharp } = TURNED;
    const size = reach * 2 * sharp;
    if (!turned) {
      turned = document.createElement('canvas');
      turned.width = turned.height = size;
    }
    const ctx = turned.getContext('2d')!;
    const { yaw } = this.eye;
    const [c, s] = [Math.cos(yaw), Math.sin(yaw)];
    const put = (image: HTMLCanvasElement, ahead: number, behind: number, side: number) => {
      const k = (sharp * (ahead + behind)) / image.height;
      ctx.setTransform(k * c, -k * s, k * s, k * c, sharp * (reach - side * c - ahead * s), sharp * (reach - ahead * c + side * s));
      ctx.drawImage(image, 0, 0);
    };
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, size, size);
    const { far, canvas } = this.ground;
    if (far) put(far, FAR.ahead, FAR.rows * FAR.cell - FAR.ahead, FAR.side);
    put(canvas, GROUND.ahead, GROUND.behind, GROUND.side);
    // К краям дорога тает.
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    const edge = ctx.createRadialGradient(size / 2, size / 2, size * 0.36, size / 2, size / 2, size / 2);
    edge.addColorStop(0, 'rgba(0,0,0,0)');
    edge.addColorStop(1, '#000');
    ctx.globalCompositeOperation = 'destination-out';
    ctx.fillStyle = edge;
    ctx.fillRect(0, 0, size, size);
    ctx.globalCompositeOperation = 'source-over';
    return turned;
  }

  private lay(ground: HTMLCanvasElement, ahead: number, behind: number, side: number): void {
    const { ctx } = this;
    const metersToPixels = ground.height / (ahead + behind);
    const top = Math.max(this.place(ahead, 0)[1], 0);
    const ratio = this.canvas.height / this.height;
    const step = Math.max(Math.round(ratio), 1) / ratio;
    for (let y = Math.floor(top / step) * step; y < this.height; y += step) {
      const [forward] = this.locate(0, y + step / 2);
      if (forward > ahead) continue;
      if (forward < -behind) break;
      const row = clamp((ahead - forward) * metersToPixels, 0, ground.height - 1);
      const left = this.place(forward, -side)[0];
      const right = this.place(forward, side)[0];
      ctx.drawImage(ground, 0, row, ground.width, 1, left, y, right - left, step);
    }
  }

  /** Куда сеть собирается ехать; длина по желаемой скорости. braking: хочет тормозить, линия желтеет. */
  private drawPath(points: readonly PathPoint[], braking: number): void {
    const { ctx } = this;
    const left: Point[] = [];
    const right: Point[] = [];
    for (const { forward: f, right: r, heading } of points) {
      left.push(this.project(f + Math.sin(heading) * 0.7, r - Math.cos(heading) * 0.7));
      right.push(this.project(f - Math.sin(heading) * 0.7, r + Math.cos(heading) * 0.7));
    }
    if (left.length < 2) return;
    const [from, to] = [points[0], points[points.length - 1]].map((p) => this.project(p.forward, p.right));
    const fill = ctx.createLinearGradient(...from, ...to);
    const color = SCREEN.path.split(' ').map((v, i) => Math.round(lerp(+v, SCREEN.brake[i], braking))).join(' ');
    fill.addColorStop(0, `rgb(${color} / 0.75)`);
    fill.addColorStop(1, `rgb(${color} / 0)`);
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
    const size = (1.56 * this.focus * this.eye.sin) / Math.max(this.depth(this.along(b)), 0.5);
    if (size < 7) return;
    ctx.fillStyle = SCREEN.text;
    ctx.font = `600 ${size}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.fillText('P', x, y + size * 0.36);
    ctx.textAlign = 'left';
  }

  /** Выбранное место и путь к нему, который построила автопарковка. */
  private drawParking({ target, path, message }: ParkingOverlay, opacity: number): void {
    const { ctx } = this;
    ctx.globalAlpha = clamp(opacity, 0, 1);
    if (target) this.drawSlot(target, target.parallel, 'chosen');
    ctx.globalAlpha = 1;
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

  /** Куда машина поедет задом при таком повороте руля: полосы красная, жёлтая и зелёная, как у камеры заднего вида. */
  private drawTrail(steer: number, opacity: number): void {
    if (opacity <= 0) return;
    const { ctx } = this;
    const { wheelbase, length, width } = DEFAULT_VEHICLE;
    const bend = Math.tan(steer) / wheelbase;
    const bumper = (length - wheelbase) / 2;
    const step = 0.25;
    let [forward, right, turn] = [-wheelbase / 2, 0, 0];
    let k = 0;
    let [left, side]: [Point[], Point[]] = [[], []];
    ctx.globalAlpha = opacity;
    ctx.lineJoin = 'round';
    ctx.lineWidth = this.width < 260 ? 2 : 3.5;
    for (let s = 0; k < TRAIL.length; s += step) {
      const [c, n] = [Math.cos(turn) * (width / 2), Math.sin(turn) * (width / 2)];
      if (s >= bumper) {
        left.push(this.project(forward + n, right - c));
        side.push(this.project(forward - n, right + c));
      }
      if (s - bumper >= TRAIL[k][0]) {
        ctx.strokeStyle = `rgb(${TRAIL[k][1]})`;
        ctx.beginPath();
        [...left, ...side.reverse()].forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
        ctx.stroke();
        side.reverse();
        [left, side] = [left.slice(-1), side.slice(-1)];
        k++;
      }
      forward -= Math.cos(turn) * step;
      right -= Math.sin(turn) * step;
      turn -= bend * step;
    }
    ctx.globalAlpha = 1;
  }

  /** Коридор шириной с машину и стрелка: по нему видно, пролезает ли она между соседями. */
  private drawWeave({ state, path }: WeaveOverlay): void {
    const { color } = WEAVE_LOOK[state];
    const half = DEFAULT_VEHICLE.width / 2;
    const seen = path.filter((p) => p.forward > 0 && p.forward < FAR.ahead);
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
  private drawLight(b: Track): void {
    const { ctx } = this;
    const [x, foot] = this.project(b.forward, b.right);
    const [, bottom] = this.project(b.forward, b.right, 2.3);
    // Сверху от светофора осталась бы одна точка, поэтому он всегда стоит к нам лицом.
    const h = (2.2 * this.focus) / this.depth(this.along(b), 3.4);
    const top = bottom - h;
    const w = h * 0.42;
    ctx.globalAlpha = b.alpha;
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
    LIGHT_NAMES.forEach((name, k) => {
      const on = b.lamps[k];
      ctx.fillStyle = LIGHTS[name];
      ctx.globalAlpha = b.alpha * (0.13 + 0.87 * on);
      ctx.shadowColor = LIGHTS[name];
      ctx.shadowBlur = on * h * 0.35;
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
    this.drawShadow(b);
    const ring = (length: number, width: number, up: number, shift = 0): Point[] =>
      [[1, -1], [1, 1], [-1, 1], [-1, -1]].map(([a, s]) => {
        const f = (a * length) / 2 + shift;
        const r = (s * width) / 2;
        return this.project(b.forward + f * cos - r * sin, b.right + f * sin + r * cos, up);
      });
    this.box(ring(b.length, b.width, 0.2), ring(b.length, b.width, 0.85), color);
    this.box(ring(b.length * 0.5, b.width * 0.82, 0.85, -0.15), ring(b.length * 0.4, b.width * 0.7, 1.4, -0.15), color, 0.55);
  }

  /** Мягкая тень под машиной: без неё она будто висит над дорогой. */
  private drawShadow(b: Blob): void {
    for (const [grow, alpha] of SHADOW) {
      const points: Point[] = [];
      for (let i = 0; i < 24; i++) {
        const a = (i / 24) * Math.PI * 2;
        // Прямоугольник с сильно скруглёнными углами.
        const f = Math.sign(Math.cos(a)) * Math.sqrt(Math.abs(Math.cos(a))) * (b.length / 2 + grow);
        const r = Math.sign(Math.sin(a)) * Math.sqrt(Math.abs(Math.sin(a))) * (b.width / 2 + grow);
        points.push(this.project(b.forward + f * Math.cos(b.angle) - r * Math.sin(b.angle), b.right + f * Math.sin(b.angle) + r * Math.cos(b.angle)));
      }
      this.polygon(points, `rgb(0 0 0 / ${alpha})`);
    }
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

  private drawPerson(b: Blob, color: string): void {
    const { ctx } = this;
    const [x, feet] = this.project(b.forward, b.right);
    // Сверху человек остался бы точкой, поэтому рисуем его чуть лежащим.
    const size = (1.7 * Math.max(this.eye.cos, 0.95 * this.eye.sin) * this.focus) / this.depth(this.along(b));
    const head = feet - size;
    ctx.fillStyle = `${color}40`;
    ctx.beginPath();
    ctx.ellipse(x, feet, size * 0.45, size * 0.2, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.roundRect(x - size * 0.16, head + size * 0.27, size * 0.32, size * 0.73, size * 0.12);
    ctx.arc(x, head + size * 0.13, size * 0.12, 0, Math.PI * 2);
    ctx.fill();
  }

  private drawStatus({ light, targetSpeed, speed, lane, row }: Readings, opacity: number): void {
    const { ctx, width } = this;
    const small = width < 260;
    const x = width - (small ? 22 : 34);
    const r = small ? 6 : 10;
    const top = small ? 14 : 24;
    ctx.globalAlpha = opacity;
    ctx.fillStyle = '#23282d';
    ctx.beginPath();
    ctx.roundRect(x - r * 1.6, top - r * 0.4, r * 3.2, r * 8.2, r * 0.9);
    ctx.fill();
    for (let k = 0; k < 3; k++) {
      ctx.fillStyle = LIGHTS[LIGHT_NAMES[k]];
      ctx.globalAlpha = opacity * (0.1 + 0.9 * light[k]);
      ctx.beginPath();
      ctx.arc(x, top + r * (1.1 + k * 2.6), r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = opacity;

    ctx.fillStyle = SCREEN.text;
    ctx.textAlign = 'right';
    ctx.font = `600 ${small ? 15 : 24}px system-ui, sans-serif`;
    // Когда ведёт не сеть, крупно показываем настоящую скорость, а желание сети подписью.
    this.shownSpeed = settled(this.shownSpeed, (this.netDrives ? targetSpeed : Math.abs(speed)) * 3.6);
    this.shownWish = settled(this.shownWish, targetSpeed * 3.6);
    ctx.fillText(`${this.shownSpeed} км/ч`, x + r * 1.6, top + r * 8.2 + (small ? 18 : 32));
    ctx.fillStyle = SCREEN.muted;
    ctx.font = `${small ? 11 : 13}px system-ui, sans-serif`;
    ctx.fillText(this.netDrives ? 'хочет ехать' : `сеть ехала бы ${this.shownWish}`, x + r * 1.6, top + r * 8.2 + (small ? 32 : 52));
    // На маленьком экране эту строку закрыла бы подпись.
    if (lane !== null && !small) {
      const wish = lane > 0.7 ? 'хочет влево' : lane < 0.3 && row > 0 ? 'хочет вправо' : row > 0 ? `${row + 1}-я полоса справа` : 'правая полоса';
      ctx.fillText(wish, x + r * 1.6, top + r * 8.2 + 72);
    }
    ctx.textAlign = 'left';
    ctx.globalAlpha = 1;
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

/** Округляет, но не даёт цифре мигать на границе двух значений. */
function settled(shown: number, value: number): number {
  return Math.abs(value - shown) > 0.8 ? Math.round(value) : shown;
}

function shade(hex: string, k: number): string {
  const n = parseInt(hex.slice(1), 16);
  return `rgb(${Math.round(((n >> 16) & 255) * k)} ${Math.round(((n >> 8) & 255) * k)} ${Math.round((n & 255) * k)})`;
}
