import type { Source } from './sample.ts';

/** rules ездит по правилам и учится у автопилота; mine копирует человека вместе с нарушениями. */
export type Profile = 'rules' | 'mine';

export interface TrainingStatus {
  /** Сколько записано, по источникам. */
  megabytes: Record<Source, number>;
  job: { state: 'idle' | 'running' | 'done' | 'failed'; message: string; progress: number; /** Итог каждой эпохи последнего обучения. */ log?: string[] };
}

async function call(path: string, init?: RequestInit): Promise<TrainingStatus> {
  const response = await fetch(`/api/${path}`, init);
  if (!response.ok) throw new Error((await response.text()) || `Ошибка ${response.status}`);
  return response.json();
}

export const api = {
  status: () => call('status'),
  train: (profile: Profile) => call(`train?profile=${profile}`, { method: 'POST' }),
  stop: () => call('stop', { method: 'POST' }),
  async save(parts: Uint8Array[], source: string): Promise<TrainingStatus> {
    // Не Blob: их хранилище в браузере переполняется после десятка файлов по 140 МБ.
    const body = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
    let offset = 0;
    for (const p of parts) {
      body.set(p, offset);
      offset += p.byteLength;
    }
    for (let attempt = 1; ; attempt++) {
      try {
        return await call(`recordings?source=${source}`, { method: 'POST', body });
      } catch (e) {
        if (attempt === 3) throw e; // запись езды жалко терять из-за случайного сбоя
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
  },
};
