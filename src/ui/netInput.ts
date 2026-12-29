import type { Thought } from '../neural/neuralDriver.ts';
import { readInputs, type Reading } from '../neural/inputReadings.ts';
import { byId, h, setText } from './dom.ts';

/** Картинки, которые получает сеть: имя входа, подпись и место на экране (см. #net-input в style.css). */
const FRAMES = [
  { input: 'front', label: 'Перед' },
  { input: 'far', label: 'Перед, даль крупно' },
  { input: 'front_before', label: 'Перед 0,3 с назад' },
  { input: 'left', label: 'Слева' },
  { input: 'rear', label: 'Зад' },
  { input: 'right', label: 'Справа' },
] as const;

/** Экран «Что она видит»: байты кадров и числа ровно такие, какие ушли в сеть, без сглаживания и улучшений. */
export class NetInput {
  private readonly frames = FRAMES.map(({ input, label }) => {
    const canvas = h('canvas');
    canvas.setAttribute('aria-label', label);
    const caption = h('figcaption', {}, label);
    const el = h('figure', { className: `frame ${input}` }, canvas, caption);
    return { input, label, canvas, caption, el, ctx: canvas.getContext('2d')! };
  });
  private readonly numbers = h('dl');
  private rows: { text: HTMLElement; raw: HTMLElement }[] = [];
  private readonly missing = h('p', { className: 'missing' });
  private shown: Thought | null = null;

  constructor() {
    byId('net-frames').append(...this.frames.map((f) => f.el));
    byId('net-numbers').append(h('p', {}, 'Карту сеть не получает, только эти числа:'), this.numbers);
    byId('net-input').append(this.missing);
  }

  /** missing: что написать, пока сеть ничего не получила. */
  draw(thought: Thought | null, missing: string): void {
    this.missing.hidden = thought !== null;
    byId('net-frames').hidden = byId('net-side').hidden = thought === null;
    setText(this.missing, missing);
    if (!thought || thought === this.shown) return; // новые кадры приходят 10 раз в секунду
    this.shown = thought;
    for (const { input, label, canvas, caption, el, ctx } of this.frames) {
      const { data, dims } = thought.inputs[input];
      const [, height, width] = dims;
      if (canvas.width !== width || canvas.height !== height) {
        Object.assign(canvas, { width, height });
        el.style.aspectRatio = `${width} / ${height}`;
        setText(caption, `${label}, ${width}×${height}`);
      }
      const image = ctx.createImageData(width, height);
      for (let from = 0, to = 0; from < data.length; from += 3, to += 4) {
        image.data[to] = data[from];
        image.data[to + 1] = data[from + 1];
        image.data[to + 2] = data[from + 2];
        image.data[to + 3] = 255;
      }
      ctx.putImageData(image, 0, 0);
    }
    this.write(readInputs(thought.inputs));
  }

  private write(readings: Reading[]): void {
    if (!this.rows.length) {
      this.rows = readings.map(({ label }) => {
        const row = { text: h('dd'), raw: h('dd', { className: 'raw' }) };
        this.numbers.append(h('dt', {}, label), row.text, row.raw);
        return row;
      });
    }
    readings.forEach(({ text, raw }, i) => {
      setText(this.rows[i].text, text);
      setText(this.rows[i].raw, raw);
    });
  }
}
