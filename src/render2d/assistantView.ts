import { clamp, lerp } from '../core/math.ts';
import { DEFAULT_VEHICLE } from '../core/vehicle.ts';
import type { Alert, Assistants, Danger } from '../neural/assistants.ts';
import { lineAt } from '../neural/laneLines.ts';
import { around, SECTORS, SONAR_REACH, SPLIT } from '../neural/sonar.ts';
import type { Track } from '../neural/steadyScene.ts';

type Point = [number, number];
type Color = readonly [number, number, number];

/** Чем и куда рисовать: холст экрана и его камера. */
export interface Pen {
  ctx: CanvasRenderingContext2D;
  width: number;
  height: number;
  /** Точка в метрах от машины -> пиксели. */
  project(forward: number, right: number, up?: number): Point;
  /** Пикселей на метр в этой точке; 0, если она за камерой. */
  scale(forward: number, right: number): number;
}

const RED: Color = [255, 59, 48];
const AMBER: Color = [255, 184, 56];
const GREEN: Color = [72, 214, 130];
const NOSE = DEFAULT_VEHICLE.length / 2;
const HALF = DEFAULT_VEHICLE.width / 2;
/** Полоски парктроника: на каком расстоянии от кузова начинаются, м, и толщина. */
const BANDS = { first: 0.18, step: 0.38, thick: 0.25, count: 4 };
/** Ближе этого датчик красный и жёлтый, м. Сбоку машины всегда стоят теснее. */
const CLOSE = { red: 0.45, amber: 1, side: 0.75 };

const rgb = ([r, g, b]: Color, alpha = 1) => `rgb(${Math.round(r)} ${Math.round(g)} ${Math.round(b)} / ${clamp(alpha, 0, 1).toFixed(3)})`;
const mix = (a: Color, b: Color, k: number): Color => [lerp(a[0], b[0], k), lerp(a[1], b[1], k), lerp(a[2], b[2], k)];
/** От жёлтого к красному по срочности. */
const heat = ({ urgent }: Alert): Color => mix(AMBER, RED, clamp(urgent * 2 - 0.2, 0, 1));
const word = (side: number, left: string, right: string) => (side < 0 ? left : right);
const metres = (v: number) => (v < 10 ? Math.max(v, 0).toFixed(1).replace('.', ',') : String(Math.round(v)));

const TEXT: Record<Danger, (a: Alert) => string> = {
  person: () => 'Пешеход',
  crash: () => 'Тормози',
  cross: ({ side }) => `Машина ${word(side, 'слева', 'справа')}`,
  red: ({ value }) => `Красный через ${Math.max(Math.round(value), 0)} м`,
  cut: ({ side }) => `Подрезает ${word(side, 'слева', 'справа')}`,
  side: ({ side }) => `${word(side, 'Слева', 'Справа')} занято`,
  lane: ({ side }) => `Уходишь ${word(side, 'влево', 'вправо')}`,
  behind: ({ side }) => (side === 0 ? 'Догоняют сзади' : `Догоняют ${word(side, 'слева', 'справа')}`),
  gap: ({ value }) => `Дистанция ${metres(value)} с`,
  haste: ({ value }) => (value < 2 ? 'Пора тормозить' : `Сбавь до ${Math.round((value * 3.6) / 5) * 5}`),
};

/** То, что лежит на дороге: рисуется под машинами и людьми. */
export function drawUnder(pen: Pen, a: Assistants): void {
  const { alerts } = a;
  drawLane(pen, a);
  drawStop(pen, alerts.red, a);
  drawGap(pen, alerts.crash.level > alerts.gap.level ? alerts.crash : alerts.gap, a);
  drawSide(pen, alerts.side, a);
  drawBehind(pen, alerts.behind, a);
  for (const alert of [alerts.cut, alerts.cross]) drawCourse(pen, alert, a);
  for (const alert of [alerts.person, alerts.cross, alerts.crash]) drawRings(pen, alert, a);
  drawSonar(pen, a);
}

/** Каким цветом рисовать предмет: тот, о ком предупреждаем, мигает. */
export function tint(a: Assistants, track: Track, normal: string): string {
  let color = [1, 3, 5].map((i) => parseInt(normal.slice(i, i + 2), 16)) as unknown as Color;
  for (const alert of Object.values(a.alerts)) {
    if (alert.track !== track || alert.kind === 'red') continue;
    const strength = alert.level * lerp(0.6, 0.35 + 0.65 * a.blink, clamp(alert.urgent * 1.6, 0, 1));
    color = mix(color, heat(alert), strength);
  }
  return `#${color.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
}

/** Надпись сверху и красный отсвет по краям экрана: поверх всего. */
export function drawOver(pen: Pen, a: Assistants): void {
  const { ctx, width, height } = pen;
  drawSonarText(pen, a);
  const { main } = a;
  if (!main) return;
  const alarm = main.level * clamp((main.urgent - 0.5) * 2, 0, 1);
  if (alarm > 0.02) {
    const glow = ctx.createRadialGradient(width / 2, height / 2, Math.min(width, height) * 0.45, width / 2, height / 2, Math.hypot(width, height) / 2);
    glow.addColorStop(0, rgb(RED, 0));
    glow.addColorStop(1, rgb(RED, alarm * (0.16 + 0.24 * a.blink)));
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, width, height);
  }
  const small = width < 560;
  const size = small ? 12 : 19;
  const text = TEXT[main.kind](main);
  ctx.font = `600 ${size}px system-ui, sans-serif`;
  const color = heat(main);
  const wide = ctx.measureText(text).width + size * 3.1;
  const high = size * 2;
  // Табличка выезжает сверху. На большом экране слева кнопки, справа светофор, поэтому она посередине.
  const x = width / 2 - wide / 2;
  const y = lerp(-high, small ? 8 : 20, main.level);
  ctx.globalAlpha = main.level;
  ctx.fillStyle = 'rgb(24 28 32 / 0.88)';
  ctx.beginPath();
  ctx.roundRect(x, y, wide, high, high / 2);
  ctx.fill();
  ctx.strokeStyle = rgb(color, 0.45 + 0.55 * a.blink);
  ctx.lineWidth = small ? 1.5 : 2;
  ctx.stroke();
  // Знак: треугольник с восклицательным знаком.
  const [cx, cy, r] = [x + size * 1.35, y + high / 2, size * 0.62];
  ctx.fillStyle = rgb(color);
  ctx.beginPath();
  ctx.moveTo(cx, cy - r);
  ctx.lineTo(cx + r * 1.08, cy + r * 0.82);
  ctx.lineTo(cx - r * 1.08, cy + r * 0.82);
  ctx.closePath();
  ctx.lineJoin = 'round';
  ctx.fill();
  ctx.fillStyle = '#181c20';
  ctx.fillRect(cx - r * 0.1, cy - r * 0.42, r * 0.2, r * 0.66);
  ctx.fillRect(cx - r * 0.1, cy + r * 0.38, r * 0.2, r * 0.2);
  ctx.fillStyle = '#f3f5f6';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, x + size * 2.3, cy + size * 0.05);
  ctx.textBaseline = 'alphabetic';
  ctx.globalAlpha = 1;
}

/** Линия, на которую наезжаем, мягко мигает красным, и от неё к машине идёт отсвет. */
function drawLane(pen: Pen, { alerts: { lane }, line, blink }: Assistants): void {
  if (lane.level < 0.01 || !line) return;
  const { ctx } = pen;
  const power = lane.level * (0.35 + 0.65 * blink);
  const [from, to] = [-6, 30];
  const strip = (left: number, right: number) => {
    const [a, b]: [Point[], Point[]] = [[], []];
    for (let f = from; f <= to; f += 1.5) {
      if (pen.scale(f, 0) === 0) continue;
      const middle = lineAt(line, f);
      a.push(pen.project(f, middle + left));
      b.push(pen.project(f, middle + right));
    }
    return [...a, ...b.reverse()];
  };
  const fade = (color: Color, alpha: number) => {
    const g = ctx.createLinearGradient(...pen.project(from, lineAt(line, from)), ...pen.project(to, lineAt(line, to)));
    g.addColorStop(0, rgb(color, 0));
    g.addColorStop(0.25, rgb(color, alpha));
    g.addColorStop(0.65, rgb(color, alpha * 0.8));
    g.addColorStop(1, rgb(color, 0));
    return g;
  };
  const inward = -lane.side;
  for (const w of [1.1, 0.7, 0.35]) fill(ctx, strip(Math.min(inward * w, 0), Math.max(inward * w, 0)), fade(RED, power * 0.16));
  // Сама краска: белое становится красным, асфальт почти не меняется.
  ctx.globalCompositeOperation = 'multiply';
  fill(ctx, strip(-0.32, 0.32), fade(RED, power));
  ctx.globalCompositeOperation = 'lighter';
  fill(ctx, strip(-0.1, 0.1), fade(RED, power * 0.75));
  ctx.globalCompositeOperation = 'source-over';
}

/** Стоп-черта перед светофором и бегущие к ней полосы. */
function drawStop(pen: Pen, alert: Alert, { blink, clock }: Assistants): void {
  if (alert.level < 0.01 || !alert.track) return;
  const { ctx } = pen;
  const at = alert.track.forward;
  const power = alert.level * (0.55 + 0.45 * blink);
  const bar = (f: number, alpha: number, half = 1.75, thick = 0.3) => {
    if (f < NOSE + 0.3 || pen.scale(f, 0) === 0) return;
    fill(ctx, [pen.project(f, -half), pen.project(f, half), pen.project(f + thick, half), pen.project(f + thick, -half)], rgb(mix(RED, heat(alert), 0.3), alpha));
  };
  bar(at - 0.6, power * 0.25, 2, 1.4);
  bar(at, power, 1.85, 0.45);
  const step = 3;
  const run = (clock * 5) % step;
  for (let k = 0; k < 4; k++) {
    const back = k * step + step - run;
    bar(at - back, alert.level * 0.4 * (1 - back / (4 * step)), 1.4);
  }
}

/** Просвет до машины впереди: полоски, которых тем меньше, чем она ближе. */
function drawGap(pen: Pen, alert: Alert, { blink }: Assistants): void {
  if (alert.level < 0.01 || !alert.track) return;
  const { ctx } = pen;
  const { track } = alert;
  const end = track.forward - track.length / 2 - 0.4;
  const start = NOSE + 0.8;
  if (end < start) return;
  const color = heat(alert);
  const count = clamp(Math.round((end - start) / 2.2), 1, 9);
  for (let k = 0; k < count; k++) {
    const f = lerp(start, end, (k + 0.5) / count);
    const middle = track.right * clamp(f / track.forward, 0, 1) ** 1.6;
    const half = lerp(0.95, 0.8, k / count);
    const thick = 0.42;
    if (pen.scale(f, middle) === 0) continue;
    // Волна бежит от нас к чужой машине.
    const wave = 0.5 + 0.5 * Math.cos((blink + k / count) * Math.PI * 2);
    fill(ctx, [pen.project(f, middle - half), pen.project(f + thick, middle - half * 0.96), pen.project(f + thick, middle + half * 0.96), pen.project(f, middle + half)], rgb(color, alert.level * (0.35 + 0.5 * wave)));
  }
}

/** Сосед сбоку: дуги расходятся от нашего борта в его сторону. */
function drawSide(pen: Pen, alert: Alert, { clock }: Assistants): void {
  if (alert.level < 0.01) return;
  const { ctx } = pen;
  const color = heat(alert);
  for (let k = 0; k < 3; k++) {
    const t = (k / 3 + clock * (0.5 + alert.urgent * 0.5)) % 1;
    const out = HALF + 0.15 + t * 1.5;
    const alpha = alert.level * Math.sin(t * Math.PI) * 0.9;
    const points: Point[] = [];
    for (let i = -8; i <= 8; i++) points.push(pen.project(-0.4 + (i / 8) * (1.6 + t * 0.7), alert.side * (out - (i / 8) ** 2 * 0.35)));
    stroke(ctx, points, rgb(color, alpha), Math.max(pen.scale(0, 0) * 0.13, 1.5));
  }
}

/** Догоняют: стрелки бегут по его полосе в нашу сторону. */
function drawBehind(pen: Pen, alert: Alert, { clock }: Assistants): void {
  if (alert.level < 0.01 || !alert.track) return;
  const { ctx } = pen;
  const { track } = alert;
  const color = heat(alert);
  const from = Math.max(track.forward + track.length / 2, -30);
  const step = 2.4;
  const run = (clock * 9) % step;
  for (let f = from + run; f < 3; f += step) {
    const scale = pen.scale(f, track.right);
    if (scale === 0) continue;
    const alpha = alert.level * 0.85 * clamp((f - from) / 3, 0, 1) * clamp((3 - f) / 5, 0, 1);
    stroke(ctx, [pen.project(f - 0.7, track.right - 0.7), pen.project(f, track.right), pen.project(f - 0.7, track.right + 0.7)], rgb(color, alpha), Math.max(scale * 0.2, 1.5));
  }
}

/** Куда едет тот, кто нам мешает: стрелка от его носа. */
function drawCourse(pen: Pen, alert: Alert, { clock }: Assistants): void {
  if (alert.level < 0.01 || !alert.track) return;
  const { ctx } = pen;
  const { track, kind } = alert;
  const color = heat(alert);
  // Подрезающий едет почти прямо, поэтому показываем, как он сдвигается в нашу полосу.
  const cut = kind === 'cut';
  const [c, s] = [Math.cos(track.angle), Math.sin(track.angle)];
  const long = cut ? 9 : 7;
  const spot = (t: number): [number, number, number] => {
    const along = track.length / 2 + 0.3 + t * long;
    const shift = cut ? -alert.side * Math.min(Math.abs(track.right), 3.4) * t * t * (3 - 2 * t) : 0;
    const slope = cut ? (-alert.side * Math.min(Math.abs(track.right), 3.4) * 6 * t * (1 - t)) / long : 0;
    return [track.forward + along * c - shift * s, track.right + along * s + shift * c, track.angle + Math.atan(slope)];
  };
  for (let k = 0; k < 4; k++) {
    const t = (k / 4 + clock * 0.9) % 1;
    const [f, r, angle] = spot(t);
    const scale = pen.scale(f, r);
    if (scale === 0) continue;
    const wing = (a: number, b: number) => pen.project(f + a * Math.cos(angle) - b * Math.sin(angle), r + a * Math.sin(angle) + b * Math.cos(angle));
    stroke(ctx, [wing(-0.7, -0.75), wing(0, 0), wing(-0.7, 0.75)], rgb(color, alert.level * Math.sin(t * Math.PI)), Math.max(scale * 0.2, 1.5));
  }
}

/** Круги по земле вокруг того, с кем можем столкнуться. */
function drawRings(pen: Pen, alert: Alert, { clock }: Assistants): void {
  if (alert.level < 0.01 || !alert.track || alert.urgent < 0.4) return;
  const { track, kind } = alert;
  const person = kind === 'person';
  const scale = pen.scale(track.forward, track.right);
  if (scale === 0) return;
  for (let k = 0; k < 2; k++) {
    const t = (k / 2 + clock * 0.9) % 1;
    const radius = person ? 0.5 + t * 1.5 : 1.6 + t * 1.8;
    const points: Point[] = [];
    for (let i = 0; i <= 28; i++) {
      const a = (i / 28) * Math.PI * 2;
      points.push(pen.project(track.forward + Math.cos(a) * radius * (person ? 1 : 1.3), track.right + Math.sin(a) * radius));
    }
    if (person && k === 0) fill(pen.ctx, points, rgb(RED, alert.level * 0.22 * (1 - t)));
    stroke(pen.ctx, points, rgb(heat(alert), alert.level * (1 - t) * 0.9), Math.max(scale * 0.09, 1.2));
  }
}

/** Парктроник: полоски вокруг кузова. Горят от машины до препятствия, цвет по расстоянию. */
function drawSonar(pen: Pen, { sonar, sonarLevel, clock }: Assistants): void {
  if (sonarLevel < 0.01) return;
  const { ctx } = pen;
  for (let i = 0; i < SECTORS; i++) {
    const distance = sonar[i];
    const color = paint(distance / scaleOf(i));
    const close = distance / scaleOf(i) < CLOSE.red;
    for (let k = 0; k < BANDS.count; k++) {
      const inner = BANDS.first + k * BANDS.step;
      const lit = clamp((distance - inner) / BANDS.step + 0.5, 0, 1) * clamp((SONAR_REACH - distance) / 0.25, 0, 1);
      // Последняя горящая полоска самая яркая: она у самого препятствия.
      const edge = 1 - clamp(Math.abs(distance - inner - BANDS.thick / 2) / (BANDS.step * 1.6), 0, 1);
      const beat = close ? 0.55 + 0.45 * Math.sin(clock * 15) : 1;
      const alpha = sonarLevel * (0.12 + (k === 0 && distance < SONAR_REACH - 0.02 ? 1 : lit) * (0.45 + 0.5 * edge) * beat);
      const [low, high]: [Point[], Point[]] = [[], []];
      for (let j = 0.6; j <= SPLIT - 0.6 + 1e-6; j += (SPLIT - 1.2) / 6) {
        const [a, b] = [spot(i, j, inner), spot(i, j, inner + BANDS.thick)];
        low.push(pen.project(a.forward, a.right));
        high.push(pen.project(b.forward, b.right));
      }
      fill(ctx, [...low, ...high.reverse()], rgb(lit > 0.02 || k === 0 ? color : [150, 165, 178], alpha));
    }
  }
}

/** Сколько метров до самого близкого препятствия. */
function drawSonarText(pen: Pen, { sonar, sonarLevel }: Assistants): void {
  if (sonarLevel < 0.01) return;
  const { ctx } = pen;
  let nearest = 0;
  for (let i = 1; i < SECTORS; i++) if (sonar[i] / scaleOf(i) < sonar[nearest] / scaleOf(nearest)) nearest = i;
  if (sonar[nearest] / scaleOf(nearest) > CLOSE.amber) return;
  const label = spot(nearest, SPLIT / 2, BANDS.first + BANDS.count * BANDS.step + 0.35);
  const [x, y] = pen.project(label.forward, label.right);
  const size = clamp(pen.scale(label.forward, label.right) * 0.5, 11, 22);
  ctx.font = `700 ${size}px system-ui, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const text = `${metres(sonar[nearest])} м`;
  const wide = ctx.measureText(text).width + size * 0.9;
  ctx.fillStyle = `rgb(24 28 32 / ${(0.85 * sonarLevel).toFixed(2)})`;
  ctx.beginPath();
  ctx.roundRect(x - wide / 2, y - size * 0.8, wide, size * 1.6, size * 0.8);
  ctx.fill();
  ctx.fillStyle = rgb(paint(sonar[nearest] / scaleOf(nearest)), sonarLevel);
  ctx.fillText(text, x, y + size * 0.05);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
}

/** Точка датчика: j от 0 до SPLIT вдоль него, между точками обхода по прямой. */
function spot(sector: number, j: number, distance: number): { forward: number; right: number } {
  const k = sector * SPLIT + Math.floor(j);
  const [a, b] = [around(k, distance), around(k + 1, distance)];
  const t = j % 1;
  return { forward: lerp(a.forward, b.forward, t), right: lerp(a.right, b.right, t) };
}

/** Боковые датчики строгие меньше: в карманах соседи всегда близко. */
function scaleOf(sector: number): number {
  const { forward } = around(sector * SPLIT + SPLIT / 2, 0);
  return Math.abs(forward) < NOSE * 0.75 ? CLOSE.side : 1;
}

function paint(distance: number): Color {
  return distance < CLOSE.amber ? mix(RED, AMBER, clamp((distance - CLOSE.red) / 0.3, 0, 1)) : mix(AMBER, GREEN, clamp((distance - CLOSE.amber) / 0.3, 0, 1));
}

function fill(ctx: CanvasRenderingContext2D, points: readonly Point[], style: string | CanvasGradient): void {
  if (points.length < 3) return;
  ctx.fillStyle = style;
  ctx.beginPath();
  points.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
  ctx.closePath();
  ctx.fill();
}

function stroke(ctx: CanvasRenderingContext2D, points: readonly Point[], color: string, width: number): void {
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.lineCap = ctx.lineJoin = 'round';
  ctx.beginPath();
  points.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
  ctx.stroke();
  ctx.lineCap = 'butt';
}
