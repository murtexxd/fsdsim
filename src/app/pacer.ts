/** Меньше этого между кадрами не бывает, мс. Экран 120 Гц выходит на 60 кадров, 144 Гц на 72, 165 Гц на 82, а 60 Гц рисуется целиком. */
const MIN_GAP = 9;

/**
 * Решает, какие обновления экрана рисовать. Физика считается 60 раз в секунду, поэтому чаще рисовать почти незачем,
 * а без передышки между кадрами готовый ответ нейросети подолгу ждёт очереди, и машина под её управлением замедляется.
 */
export class FramePacer {
  private drawn = -Infinity;

  /** time: время из requestAnimationFrame, мс. */
  shouldDraw(time: number): boolean {
    if (time - this.drawn < MIN_GAP) return false;
    this.drawn = time;
    return true;
  }
}
