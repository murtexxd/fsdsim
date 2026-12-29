/** Общие цвета 3D-сцены и карты. */
export const COLORS = {
  sky: '#c9dbe6',
  grass: '#8fae7c',
  asphalt: '#4d5359',
  sidewalk: '#b9bab5',
  yard: '#a3b594',
  marking: '#eceae0',
  wall: '#9a9c9b',
  barrier: '#b9bec2',
  pole: '#2b2f33',
  trunk: '#6d5442',
  car: '#e4512b',
  carDark: '#23272b',
  route: '#1f7aff',
  parking: '#7db4ff',
  lidar: '#ffb000',
};

export const CARS = ['#f2f2ef', '#2f4a6b', '#3b3f44', '#8d979e', '#7a2f2a', '#c9a13b', '#3f6b57'];
export const PEDESTRIANS = ['#3e6fb0', '#c4574b', '#4c9a6a', '#d2a13f', '#7d5fa8', '#e07b39'];
export const LIGHTS = { red: '#ff2a1a', yellow: '#ffc21a', green: '#1fe06a' } as const;

export const BUILDINGS = ['#d9cbb4', '#c7a58b', '#b9c0c4', '#e2dccf', '#a9806b', '#93a3ad', '#cdb88f'];
export const TREES = ['#5b8a4b', '#6c9a55', '#4c7a48'];

export function pick(colors: readonly string[], tint: number): string {
  return colors[Math.floor(tint * colors.length)];
}
