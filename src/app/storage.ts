/** Хранилище браузера может быть закрыто или испорчено: тогда просто живём со значениями по умолчанию. */
export function readStorage<T>(key: string, fallback: T): T {
  try {
    return (JSON.parse(localStorage.getItem(key) ?? 'null') as T | null) ?? fallback;
  } catch {
    return fallback;
  }
}

export function writeStorage(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Не сохранилось: на работу это не влияет.
  }
}
