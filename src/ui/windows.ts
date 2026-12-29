import { readStorage, writeStorage } from '../app/storage.ts';
import { clamp } from '../core/math.ts';
import { byId, h } from './dom.ts';
import type { Hotkey } from './hotkeys.ts';
import { icon, type IconName } from './icons.ts';

/** Описание окна. Чтобы добавить своё, создай файл в src/ui/panels и допиши его в panels/index.ts. */
export interface PanelSpec {
  id: string;
  title: string;
  icon: IconName;
  content: (Node | null)[];
  width?: number;
  onOpen?(): void;
  /** Вызывается каждый кадр, пока окно открыто. */
  update?(): void;
}

interface Win {
  spec: PanelSpec;
  el: HTMLElement;
  tab: HTMLButtonElement;
  open: boolean;
  /** Куда окно перетащили; null, пока оно стоит там, где открылось. */
  place: { x: number; y: number } | null;
  /** Где окно само встало при открытии. */
  spot: { x: number; y: number } | null;
}

const STORAGE_KEY = 'neuroracing.windows';
const MARGIN = 8;

/** Окна с настройками: открываются кнопками сбоку, таскаются за шапку и помнят своё место. */
export class WindowManager {
  private readonly windows = new Map<string, Win>();
  private readonly dock = byId('dock');
  private readonly layer = byId('windows');

  constructor() {
    addEventListener('resize', () => this.windows.forEach((w) => w.open && this.arrange(w)));
  }

  add(spec: PanelSpec): void {
    const number = this.windows.size + 1;
    const tab = h('button', { type: 'button', title: `${spec.title}, клавиша ${number}`, onclick: () => this.toggle(spec.id) }, icon(spec.icon), h('span', {}, spec.title));
    const close = h('button', { type: 'button', className: 'icon-button', title: 'Закрыть', onclick: () => this.close(spec.id) }, icon('close'));
    const head = h('header', {}, h('h2', {}, spec.title), close);
    const el = h('section', { className: 'window', hidden: true }, head, h('div', { className: 'window-body' }, ...spec.content));
    el.setAttribute('aria-label', spec.title);
    el.style.width = `${spec.width ?? 320}px`;
    const win: Win = { spec, el, tab, open: false, place: null, spot: null };
    this.windows.set(spec.id, win);
    this.dock.append(tab);
    this.layer.append(el);
    this.mark(win);
    this.bindDrag(win, head);
    el.addEventListener('pointerdown', () => this.raise(win));
    // Содержимое само растёт и сжимается, а окно должно остаться на экране.
    new ResizeObserver(() => win.open && this.arrange(win)).observe(el);
  }

  /** Открывает то, что было открыто в прошлый раз. */
  restore(): void {
    const saved = readStorage<Record<string, { open: boolean; place: Win['place'] }>>(STORAGE_KEY, {});
    for (const [id, win] of this.windows) {
      const place = saved[id]?.place;
      if (Number.isFinite(place?.x) && Number.isFinite(place?.y)) win.place = place!;
      if (saved[id]?.open) this.open(id);
    }
  }

  isOpen(id: string): boolean {
    return this.windows.get(id)?.open ?? false;
  }

  open(id: string): void {
    const win = this.windows.get(id);
    if (!win) return;
    this.raise(win);
    if (win.open) return;
    // На узком экране два окна рядом не встанут: остаётся одно, если второе не отодвинули сами.
    if (this.narrow) for (const [other, w] of this.windows) if (!w.place) this.close(other);
    win.open = true;
    win.el.hidden = false;
    win.spec.onOpen?.();
    win.spec.update?.();
    this.arrange(win);
    this.mark(win);
    this.save();
  }

  close(id: string): void {
    const win = this.windows.get(id);
    if (!win?.open) return;
    win.open = false;
    win.spot = null;
    win.el.hidden = true;
    this.mark(win);
    this.save();
  }

  toggle(id: string): void {
    if (this.isOpen(id)) this.close(id);
    else this.open(id);
  }

  closeTop(): void {
    const top = [...this.windows.values()].filter((w) => w.open).sort((a, b) => Number(b.el.style.zIndex) - Number(a.el.style.zIndex))[0];
    if (top) this.close(top.spec.id);
  }

  update(): void {
    for (const { open, spec } of this.windows.values()) if (open) spec.update?.();
  }

  /** Цифры открывают окна по порядку. */
  hotkeys(): Hotkey[] {
    return [...this.windows.values()].slice(0, 9).map(({ spec }, i) => ({ code: `Digit${i + 1}`, label: String(i + 1), about: spec.title, run: () => this.toggle(spec.id) }));
  }

  private mark({ tab, open }: Win): void {
    tab.setAttribute('aria-pressed', String(open));
  }

  private raise(win: Win): void {
    const order = [...this.windows.values()].filter((w) => w !== win).sort((a, b) => Number(a.el.style.zIndex) - Number(b.el.style.zIndex));
    [...order, win].forEach((w, i) => (w.el.style.zIndex = String(i + 1)));
  }

  /** Кнопки окон внизу, а не сбоку. */
  private get narrow(): boolean {
    return this.dock.offsetWidth > this.dock.offsetHeight;
  }

  /** Ставит окно на место и не даёт уйти за край экрана или закрыть кнопки внизу. */
  private arrange(win: Win): void {
    const { el } = win;
    const floor = (this.narrow ? this.dock.getBoundingClientRect().top : innerHeight) - MARGIN;
    el.style.maxHeight = `${floor - MARGIN}px`;
    const { x, y } = win.place ?? this.firstPlace(win);
    el.style.left = `${clamp(x, MARGIN, Math.max(innerWidth - el.offsetWidth - MARGIN, MARGIN))}px`;
    el.style.top = `${clamp(y, MARGIN, Math.max(floor - el.offsetHeight, MARGIN))}px`;
  }

  /** На широком экране окно встаёт рядом с кнопками или с уже открытым окном, на узком под дорогой, чтобы её не закрывать. */
  private firstPlace(win: Win): { x: number; y: number } {
    const tab = win.tab.getBoundingClientRect();
    if (this.narrow) return { x: tab.left, y: byId('main-view').getBoundingClientRect().bottom + MARGIN };
    // Встало один раз и больше не прыгает, когда соседей закрывают.
    let x = this.dock.getBoundingClientRect().right + MARGIN;
    for (const w of [...this.windows.values()].filter((o) => o !== win && o.open).sort((a, b) => a.el.offsetLeft - b.el.offsetLeft)) {
      if (w.el.offsetLeft < x + win.el.offsetWidth && w.el.offsetLeft + w.el.offsetWidth > x) x = w.el.offsetLeft + w.el.offsetWidth + MARGIN;
    }
    win.spot ??= { x, y: tab.top };
    return win.spot;
  }

  private bindDrag(win: Win, head: HTMLElement): void {
    let grab: { x: number; y: number } | null = null;
    head.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || (e.target as Element).closest('button')) return;
      head.setPointerCapture(e.pointerId);
      grab = { x: e.clientX - win.el.offsetLeft, y: e.clientY - win.el.offsetTop };
    });
    head.addEventListener('pointermove', (e) => {
      if (!grab) return;
      win.place = { x: e.clientX - grab.x, y: e.clientY - grab.y };
      this.arrange(win);
    });
    const drop = () => {
      if (!grab) return;
      grab = null;
      this.save();
    };
    head.addEventListener('pointerup', drop);
    head.addEventListener('pointercancel', drop);
  }

  private save(): void {
    writeStorage(STORAGE_KEY, Object.fromEntries([...this.windows].map(([id, { open, place }]) => [id, { open, place }])));
  }
}
