/** Сетка вида сверху вокруг машины, м. Те же числа в training/model.py. Строка 0 дальше всех впереди. */
export const VIEW = { rows: 104, cols: 64, cell: 0.5, ahead: 40, side: 16 } as const;

/** Биты клетки в датасете; порядок слоёв в ответе сети такой же. */
export const LAYER = { road: 1, marking: 2, car: 4, person: 8, slot: 16, red: 32, yellow: 64, green: 128 } as const;
