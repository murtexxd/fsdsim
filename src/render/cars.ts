import { COLORS } from './palette.ts';

/** Машины, на которых можно ехать. Меняется только вид и салон: размеры для столкновений, физика и камеры сети у всех одни. */
export const CARS = {
  classic: { label: 'Обычная', about: 'Та, на которой училась сеть', color: COLORS.car },
  tesla: { label: 'Tesla Model 3 Performance', about: 'Стеклянная крыша, скорость на большом экране', color: '#980c16' },
  bmw: { label: 'BMW M4 Competition', about: 'Карбоновая крыша, четыре трубы, приборы M', color: '#d3c81f' },
} as const satisfies Record<string, { label: string; about: string; color: string }>;

export type CarId = keyof typeof CARS;
export const CAR_IDS = Object.keys(CARS) as CarId[];
