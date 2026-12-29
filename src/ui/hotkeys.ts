export interface Hotkey {
  /** Код клавиши: он не зависит от раскладки. */
  code: string;
  label: string;
  about: string;
  run: () => void;
}

/** blocked: пока идёт сбор данных или экзамен, клавиши молчат. */
export function bindHotkeys(hotkeys: readonly Hotkey[], blocked: () => boolean): void {
  const byCode = new Map(hotkeys.map((k) => [k.code, k]));
  addEventListener('keydown', (e) => {
    if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
    const key = byCode.get(e.code);
    // Окна открывать можно всегда: в них видно, как идёт обучение.
    if (key && (!blocked() || e.code.startsWith('Digit') || e.code === 'Escape')) key.run();
  });
}
