/** Сетка вида сверху вокруг машины, м. Те же числа в training/model.py. Строка 0 дальше всех впереди. */
export const VIEW = { rows: 136, cols: 64, cell: 0.5, ahead: 56, side: 16 } as const;

/** Дальняя сетка: крупнее, зато видно машины и изгиб дороги далеко впереди и тех, кто догоняет. Устроена так же. Те же числа в training/model.py. */
export const FAR = { rows: 170, cols: 64, cell: 1, ahead: 120, side: 32 } as const;

/** Биты клетки в датасете; порядок слоёв в ответе сети такой же. */
export const LAYER = { road: 1, marking: 2, car: 4, person: 8, slot: 16, red: 32, yellow: 64, green: 128 } as const;
