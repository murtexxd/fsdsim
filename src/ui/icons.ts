/** Свои значки в одном стиле: сетка 20×20, линия 1,5. */
const PATHS = {
  drive: '<circle cx="10" cy="10" r="7.2"/><circle cx="10" cy="10" r="1.8"/><path d="M3.2 8.6c4-1.6 9.6-1.6 13.6 0M9 11.6 7.4 16.6M11 11.6l1.6 5"/>',
  traffic: '<path d="M2.8 12.8v-2.6l2-.7 1.7-3.2h6l2.2 3.2 2.5.9v2.4z"/><circle cx="6.2" cy="13.4" r="1.6"/><circle cx="13.6" cy="13.4" r="1.6"/><path d="M6 9.5h8"/>',
  city: '<path d="M3 17V8.5h5V17M8 17V3h5.5v14M13.5 17v-7H17v7M2 17h16M10 6h1.5M10 9h1.5M10 12h1.5"/>',
  training: '<path d="M3 3v14h14"/><path d="m5.5 13.5 3.2-4 2.6 2L16 5.5"/><path d="M12.8 5.3H16v3.2"/>',
  vision: '<path d="M2 10c2-3.6 4.700-5.400 8-5.400s6 1.800 8 5.400c-2 3.600-4.700 5.400-8 5.400S4 13.600 2 10z"/><circle cx="10" cy="10" r="2.500"/>',
  screens: '<path d="M3 4h8.500v12H3zM14 4h3v5h-3zM14 11.500h3V16h-3z"/>',
  keys: '<path d="M2.500 5.500h15v9h-15zM5.500 8.500h.01M8.500 8.500h.01M11.500 8.500h.01M14.500 8.500h.01M6.500 11.700h7"/>',
  pause: '<path d="M7 4.500v11M13 4.500v11"/>',
  play: '<path d="M6 4.200 15.500 10 6 15.800z"/>',
  restart: '<path d="M4.200 8A6.300 6.300 0 1 1 3.700 11M4 4v4h4"/>',
  close: '<path d="m5.500 5.500 9 9M14.500 5.500l-9 9"/>',
  expand: '<path d="M11.500 4H16v4.500M8.500 16H4v-4.500M16 4l-5 5M4 16l5-5"/>',
  plus: '<path d="M10 4.500v11M4.500 10h11"/>',
  minus: '<path d="M4.500 10h11"/>',
  locate: '<circle cx="10" cy="10" r="4.500"/><path d="M10 2.500v3M10 14.500v3M2.500 10h3M14.500 10h3"/>',
} as const;

export type IconName = keyof typeof PATHS;

export function icon(name: IconName): SVGSVGElement {
  const box = document.createElement('div');
  box.innerHTML = `<svg viewBox="0 0 20 20" class="icon" aria-hidden="true">${PATHS[name]}</svg>`;
  return box.firstElementChild as SVGSVGElement;
}
