import type { Simulation } from '../core/simulation.ts';
import { TURN } from '../world/route.ts';

const COLORS = { back: '#101316', road: '#3f474e', route: '#4c9aff', me: '#ffffff', error: 'rgb(76 154 255 / 0.18)', text: '#e9ebec' };
const SCALE = 1.1;
const ARROWS: Record<number, string> = { [TURN.straight]: '↑', [TURN.right]: '↱', [TURN.left]: '↰' };

/**
 * Экран навигатора: ровно то, что знает о местности нейросеть. Только сетка дорог, маршрут
 * и неточная точка GPS. Ни зданий, ни полос, ни машин, ни светофоров.
 */
export class GpsView {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private width = 0;
  private height = 0;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d')!;
  }

  resize(): void {
    const { width, height } = this.canvas.getBoundingClientRect();
    const ratio = Math.min(devicePixelRatio, 2);
    this.width = width;
    this.height = height;
    this.canvas.width = Math.round(width * ratio);
    this.canvas.height = Math.round(height * ratio);
  }

  draw(sim: Simulation): void {
    const { city, gps, navigator: nav, route } = sim;
    const left = sim.destinationLeft;
    const { ctx, width, height } = this;
    if (width < 1) return;
    const ratio = this.canvas.width / width;
    const { roads } = city;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.fillStyle = COLORS.back;
    ctx.fillRect(0, 0, width, height);

    ctx.save();
    ctx.translate(width / 2, height / 2);
    ctx.scale(SCALE, SCALE);
    ctx.translate(-gps.x, -gps.y);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = COLORS.road;
    ctx.lineWidth = 5;
    ctx.beginPath();
    const { pitch, cols, rows } = roads;
    const near = (v: number, half: number, max: number) =>
      [Math.max(Math.floor((v - half) / pitch), 0), Math.min(Math.ceil((v + half) / pitch), max - 1)] as const;
    const [c0, c1] = near(gps.x, width / 2 / SCALE, cols);
    const [r0, r1] = near(gps.y, height / 2 / SCALE, rows);
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        const n = roads.node(c, r);
        for (const line of roads.axisLines(n)) line.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
      }
    }
    if (roads.country) for (const line of [roads.country.autobahn, ...roads.country.land, ...roads.country.strands.filter((s) => s.kind === 'ramp').map((s) => s.line)]) line.points.forEach((p, i) => i % 4 === 0 && (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
    ctx.stroke();

    // Та же линия, что на большой карте: от машины и до цели, без хвоста за ней.
    ctx.strokeStyle = COLORS.route;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(gps.x, gps.y);
    const end = { x: gps.x, y: gps.y };
    route.forEachAhead(left + 1, (x, y) => {
      ctx.lineTo(x, y);
      end.x = x;
      end.y = y;
    });
    ctx.stroke();
    if (left < Infinity) {
      ctx.fillStyle = COLORS.route;
      ctx.beginPath();
      ctx.arc(end.x, end.y, 6, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = COLORS.me;
      ctx.beginPath();
      ctx.arc(end.x, end.y, 2.5, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.fillStyle = COLORS.error;
    ctx.beginPath();
    ctx.arc(gps.x, gps.y, gps.accuracy, 0, Math.PI * 2);
    ctx.fill();
    ctx.translate(gps.x, gps.y);
    ctx.rotate(gps.course);
    ctx.fillStyle = gps.hasFix ? COLORS.me : '#8a9299';
    ctx.beginPath();
    ctx.moveTo(8, 0);
    ctx.lineTo(-5, 5);
    ctx.lineTo(-2, 0);
    ctx.lineTo(-5, -5);
    ctx.fill();
    ctx.restore();

    ctx.fillStyle = COLORS.text;
    ctx.font = '600 22px system-ui, sans-serif';
    // Цель ближе следующего поворота: показывает её.
    const arriving = left < nav.distance;
    ctx.fillText(arriving ? '◉' : ARROWS[nav.turn], 8, 26);
    ctx.font = '500 13px system-ui, sans-serif';
    ctx.fillText(`${Math.max(Math.round((arriving ? left : nav.distance) / 5) * 5, 0)} м`, 34, 24);
    ctx.textAlign = 'right';
    ctx.fillText(gps.hasFix ? `±${gps.accuracy} м` : 'нет сигнала', width - 8, 24);
    ctx.textAlign = 'left';
  }
}
