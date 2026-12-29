import { wrapAngle } from '../core/math.ts';

/** Кусок пути: длина (минус значит задний ход) и кривизна -1, 0 или 1 в единицах 1 / радиус. */
export interface Piece {
  length: number;
  turn: -1 | 0 | 1;
}

type Word = [Piece, Piece, Piece];

/**
 * Кратчайшие пути машины с задним ходом между двумя положениями (Reeds и Shepp, 1990):
 * слова вида «дуга, прямая, дуга» и «дуга, дуга, дуга». Длины в метрах.
 */
export function reedsShepp(x: number, y: number, angle: number, radius: number): Piece[][] {
  const out: Piece[][] = [];
  const nx = x / radius;
  const ny = y / radius;
  const flips = [
    [1, 1],
    [-1, 1],
    [1, -1],
    [-1, -1],
  ];
  const back = { x: nx * Math.cos(angle) + ny * Math.sin(angle), y: nx * Math.sin(angle) - ny * Math.cos(angle) };
  for (const [time, mirror] of flips) {
    const add = (word: Word | null) => {
      if (word) out.push(word.map((p) => ({ length: p.length * time * radius, turn: (p.turn * mirror) as Piece['turn'] })));
    };
    const a = angle * time * mirror;
    add(leftStraightLeft(nx * time, ny * mirror, a));
    add(leftStraightRight(nx * time, ny * mirror, a));
    add(leftRightLeft(nx * time, ny * mirror, a));
    add(leftRightLeft(back.x * time, back.y * mirror, a)?.reverse() as Word | null);
  }
  return out;
}

function leftStraightLeft(x: number, y: number, a: number): Word | null {
  const dx = x - Math.sin(a);
  const dy = y - 1 + Math.cos(a);
  const t = Math.atan2(dy, dx);
  const v = wrapAngle(a - t);
  return t < 0 || v < 0 ? null : word(t, 1, Math.hypot(dx, dy), 0, v, 1);
}

function leftStraightRight(x: number, y: number, a: number): Word | null {
  const dx = x + Math.sin(a);
  const dy = y - 1 - Math.cos(a);
  const d2 = dx * dx + dy * dy;
  if (d2 < 4) return null;
  const u = Math.sqrt(d2 - 4);
  const t = wrapAngle(Math.atan2(dy, dx) + Math.atan2(2, u));
  const v = wrapAngle(t - a);
  return t < 0 || v < 0 ? null : word(t, 1, u, 0, v, -1);
}

function leftRightLeft(x: number, y: number, a: number): Word | null {
  const dx = x - Math.sin(a);
  const dy = y - 1 + Math.cos(a);
  const d = Math.hypot(dx, dy);
  if (d > 4) return null;
  const u = -2 * Math.asin(d / 4);
  const t = wrapAngle(Math.atan2(dy, dx) + u / 2 + Math.PI);
  const v = wrapAngle(a - t + u);
  return t < 0 ? null : word(t, 1, u, -1, v, 1);
}

function word(a: number, ta: Piece['turn'], b: number, tb: Piece['turn'], c: number, tc: Piece['turn']): Word {
  return [
    { length: a, turn: ta },
    { length: b, turn: tb },
    { length: c, turn: tc },
  ];
}
