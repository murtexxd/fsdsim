/**
 * Формат .nrec: uint32 длина заголовка, JSON-заголовок, строки float32, кадры uint8 RGB.
 * Всё little-endian. Читается в Python одной функцией: training/nrec.py.
 */
export interface Column {
  name: string;
  size: number;
}

/** Кадры строки идут подряд в порядке списка. */
export interface FrameSpec {
  name: string;
  width: number;
  height: number;
  /** По умолчанию 3 (RGB). */
  channels?: number;
}

export class DatasetWriter {
  readonly columns: Column[];
  readonly frameSpecs: FrameSpec[];
  readonly meta: Record<string, unknown>;
  private readonly rowSize: number;
  private readonly frameBytes: number;
  private data: Float32Array;
  private readonly frames: Uint8Array[] = [];
  rows = 0;

  constructor(columns: Column[], meta: Record<string, unknown> = {}, frames: FrameSpec[] = []) {
    this.columns = columns;
    this.meta = meta;
    this.frameSpecs = frames;
    this.frameBytes = frames.reduce((n, f) => n + f.width * f.height * (f.channels ?? 3), 0);
    this.rowSize = columns.reduce((n, c) => n + c.size, 0);
    this.data = new Float32Array(this.rowSize * 1024);
  }

  /** Значения идут в порядке columns. */
  add(values: ArrayLike<number>[], frame?: Uint8Array): void {
    if ((frame?.length ?? 0) !== this.frameBytes) {
      throw new Error('Кадры не совпадают с размером из заголовка');
    }
    const offset = this.rows * this.rowSize;
    if (offset + this.rowSize > this.data.length) {
      const grown = new Float32Array(this.data.length * 2);
      grown.set(this.data);
      this.data = grown;
    }
    let k = offset;
    for (const v of values) {
      this.data.set(v, k);
      k += v.length;
    }
    if (k - offset !== this.rowSize) throw new Error(`Строка из ${k - offset} чисел, ожидалось ${this.rowSize}`);
    if (frame) this.frames.push(frame);
    this.rows++;
  }

  /** Куски файла по порядку: для Blob в браузере и для записи на диск в Node. */
  encode(): Uint8Array<ArrayBuffer>[] {
    const header = { version: 2, rows: this.rows, columns: this.columns, frames: this.frameSpecs, meta: this.meta };
    let json = JSON.stringify(header);
    const raw = new TextEncoder().encode(json).length;
    json += ' '.repeat((4 - (raw % 4)) % 4); // выравнивание float32
    const text = new TextEncoder().encode(json);
    const head = new Uint8Array(4 + text.length);
    new DataView(head.buffer).setUint32(0, text.length, true);
    head.set(text, 4);
    const rows = new Uint8Array(this.data.slice(0, this.rows * this.rowSize).buffer);
    return [head, rows, ...(this.frames as Uint8Array<ArrayBuffer>[])];
  }
}
