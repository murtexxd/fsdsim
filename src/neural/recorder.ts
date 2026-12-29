import { DECISION_STEPS, type Simulation } from '../core/simulation.ts';
import type { Action } from '../core/vehicle.ts';
import type { DatasetWriter } from '../env/dataset.ts';
import { api } from './api.ts';
import { addSample, createWriter } from './sample.ts';

/** Раз в 100 секунд запись уходит на диск, чтобы не копиться в памяти. */
const ROWS_PER_FILE = 1000;

/** Пишет езду человека: кадры камер, показания навигатора и действия. */
export class Recorder {
  private writer: DatasetWriter | null = null;
  private saved = 0;
  /** Куски, которые ещё пишутся на диск. */
  private pending: Promise<void>[] = [];
  private episode = 0;
  private readonly onError: (message: string) => void;

  constructor(onError: (message: string) => void) {
    this.onError = onError;
  }

  get active(): boolean {
    return this.writer !== null;
  }

  get seconds(): number {
    return Math.floor(((this.saved + (this.writer?.rows ?? 0)) * DECISION_STEPS) / 60);
  }

  start(): void {
    this.saved = 0;
    this.writer = createWriter('human');
  }

  /** Сброс машины начинает новый эпизод, чтобы при обучении не склеить разные поездки. */
  nextEpisode(): void {
    this.episode++;
  }

  /** Вызывается перед шагом физики: кадры и действие относятся к одному моменту. */
  sample(sim: Simulation, action: Action, capture: () => Uint8Array): void {
    if (!this.writer || sim.steps % DECISION_STEPS !== 0) return;
    addSample(this.writer, sim, capture(), action, null, this.episode);
    if (this.writer.rows < ROWS_PER_FILE) return;
    this.saved += this.writer.rows;
    this.pending.push(this.save(this.writer));
    this.writer = createWriter('human');
  }

  async stop(): Promise<void> {
    const { writer } = this;
    this.writer = null;
    if (writer && writer.rows > 0) this.pending.push(this.save(writer));
    // Ждём все куски: сразу после остановки по ним начнётся обучение.
    const saving = this.pending;
    this.pending = [];
    await Promise.all(saving);
  }

  private async save(writer: DatasetWriter): Promise<void> {
    try {
      await api.save(writer.encode(), 'human');
    } catch (e) {
      this.onError(`Запись не сохранилась: ${(e as Error).message}`);
    }
  }
}
