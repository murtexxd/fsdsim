import * as THREE from 'three';

/** Слой с украшениями города. Датчики машины его не видят: сеть училась на простом мире и новых деталей испугалась бы. */
export const DETAIL_LAYER = 3;
/** Простые машины, люди и деревья, на которых училась сеть. Их видят только камеры машины, человеку вместо них показаны подробные. */
export const SENSOR_LAYER = 4;
/** 1, пока рисуется картинка для человека, и 0 для камер машины: тогда поверхности остаются одноцветными, как при обучении. */
export const detail = { value: 0 };

export type Surface = 'asphalt' | 'grass' | 'pavement' | 'marking' | 'facade';

const NOISE = `
uniform float uDetail;
varying vec3 vSpot;
float hash21(vec2 p) {
  p = fract(p * vec2(0.1231, 0.4562));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y * 7.31);
}
float noise21(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), f.x), mix(hash21(i + vec2(0.0, 1.0)), hash21(i + 1.0), f.x), f.y);
}`;

/** Мелкий рисунок плавно исчезает там, где он меньше пикселя, поэтому вдали ничего не рябит. */
const PAINT: Record<Exclude<Surface, 'facade'>, string> = {
  asphalt: `
    vec2 p = vSpot.xz;
    float px = max(fwidth(p.x), fwidth(p.y));
    float detail = 1.0 + (noise21(p * 0.22) - 0.5) * 0.16 + (noise21(p * 1.3) - 0.5) * 0.09 * (1.0 - smoothstep(0.2, 0.8, px));
    // Камешки в битуме: светлые и тёмные зёрна двух размеров.
    float grain = noise21(p * 38.0) * 0.6 + noise21(p * 83.0 + 7.0) * 0.4;
    detail += (smoothstep(0.56, 0.82, grain) * 0.34 - smoothstep(0.44, 0.2, grain) * 0.22) * (1.0 - smoothstep(0.006, 0.03, px));
    detail += (noise21(p * 11.0) - 0.5) * 0.1 * (1.0 - smoothstep(0.03, 0.12, px));
    // Под острым углом асфальт светлеет: в нём отражается небо.
    vec3 toEye = normalize(cameraPosition - vSpot);
    detail *= 1.0 + 0.38 * pow(1.0 - clamp(toEye.y, 0.0, 1.0), 6.0);
    // Заплатки и трещины.
    vec2 patchCell = floor(p / vec2(7.0, 5.0));
    vec2 inPatch = abs(fract(p / vec2(7.0, 5.0)) - 0.5);
    float patched = step(0.9, hash21(patchCell + 3.7)) * step(inPatch.x, 0.3) * step(inPatch.y, 0.24);
    detail *= 1.0 - 0.13 * patched;
    float vein = abs(noise21(p * 0.55 + noise21(p * 2.3) * 0.35) - 0.5);
    float cracked = smoothstep(0.68, 0.8, noise21(p * 0.09 + 11.0));
    detail *= 1.0 - 0.26 * cracked * (1.0 - smoothstep(0.006, 0.012 + px * 0.6, vein)) * (1.0 - smoothstep(0.08, 0.3, px));`,
  marking: `
    vec2 p = vSpot.xz;
    float px = max(fwidth(p.x), fwidth(p.y));
    float worn = smoothstep(0.45, 0.85, noise21(p * 1.7) * 0.55 + noise21(p * 9.0) * 0.45);
    float detail = 1.0 - 0.28 * worn * (1.0 - smoothstep(0.05, 0.3, px)) - 0.05 * noise21(p * 0.4);`,
  grass: `
    vec2 p = vSpot.xz;
    float px = max(fwidth(p.x), fwidth(p.y));
    float detail = 1.0 + (noise21(p * 0.12) - 0.5) * 0.24 + (noise21(p * 0.9) - 0.5) * 0.16 * (1.0 - smoothstep(0.3, 1.0, px));
    detail += (noise21(p * vec2(9.0, 7.0)) - 0.5) * 0.3 * (1.0 - smoothstep(0.03, 0.12, px));`,
  pavement: `
    vec2 p = vSpot.xz / 0.9;
    float px = max(fwidth(p.x), fwidth(p.y));
    vec2 edge = 0.5 - abs(fract(p) - 0.5);
    float seam = 1.0 - smoothstep(0.02, 0.02 + px * 1.5, min(edge.x, edge.y));
    float close = 1.0 - smoothstep(0.08, 0.35, px);
    float detail = 1.0 + (hash21(floor(p)) - 0.5) * 0.12 * close - seam * 0.24 * close + (noise21(p * 0.25) - 0.5) * 0.1;`,
};

const WINDOWS = `
  if (abs(vFacadeNormal.y) < 0.5) {
    float along = abs(vFacadeNormal.x) > 0.5 ? vSpot.z : vSpot.x;
    vec2 uvw = vec2(along / 2.6, (vSpot.y - 0.6) / 3.2);
    vec2 aa = fwidth(uvw) + 0.001;
    vec2 d = abs(fract(uvw) - 0.5);
    vec2 inside = 1.0 - smoothstep(vec2(0.27) - aa, vec2(0.27) + aa, d);
    float fade = 1.0 - smoothstep(0.3, 0.9, max(aa.x, aa.y));
    float mask = mix(0.29, inside.x * inside.y, fade);
    if (uDetail > 0.5) {
      // Рама светлее стены, в стекле небо, за некоторыми окнами шторы или свет.
      vec2 rim = 1.0 - smoothstep(vec2(0.31) - aa, vec2(0.31) + aa, d);
      float r = hash21(floor(uvw) + floor(vSpot.xz / 40.0));
      float up = fract(uvw.y);
      vec3 glass = mix(vec3(0.10, 0.15, 0.20), vec3(0.34, 0.46, 0.56), smoothstep(0.2, 0.8, up) * (0.35 + 0.65 * r));
      if (r > 0.8) glass = mix(glass, vec3(0.62, 0.58, 0.5), 0.7);
      else if (r < 0.07) glass = vec3(0.85, 0.64, 0.33);
      float bar = (1.0 - smoothstep(0.012, 0.012 + aa.x, d.x)) * fade;
      // В стекле отражается небо, сильнее под острым углом.
      vec3 ray = normalize(vSpot - cameraPosition);
      vec3 bounce = reflect(ray, normalize(vFacadeNormal));
      float grazing = pow(1.0 - abs(dot(ray, normalize(vFacadeNormal))), 3.0);
      vec3 mirrored = mix(vec3(0.62, 0.70, 0.75), vec3(0.42, 0.62, 0.80), clamp(bounce.y * 1.6, 0.0, 1.0));
      if (bounce.y < 0.0) mirrored = vec3(0.30, 0.33, 0.34);
      glass = mix(glass, mirrored, 0.16 + 0.5 * grazing);
      // Тень от верхнего и бокового откоса: окно утоплено в стену.
      float recess = max(smoothstep(0.66, 0.77, up), smoothstep(0.7, 0.77, fract(uvw.x)));
      glass *= 1.0 - 0.45 * recess * fade;
      vec3 wall = diffuseColor.rgb * (0.94 + 0.12 * noise21(vec2(along, vSpot.y) * 0.35));
      // Красноватые дома кирпичные, остальные оштукатурены и расшиты по этажам.
      vec2 brick = vec2(along / 0.5, vSpot.y / 0.17);
      brick.x += 0.5 * mod(floor(brick.y), 2.0);
      vec2 seam = 0.5 - abs(fract(brick) - 0.5);
      vec2 bpx = fwidth(vec2(along / 0.5, vSpot.y / 0.17)) + 0.001;
      float near = 1.0 - smoothstep(0.25, 0.7, max(bpx.x, bpx.y));
      if (diffuseColor.r > diffuseColor.b * 1.45) {
        float mortar = 1.0 - smoothstep(0.05, 0.05 + bpx.y, seam.y) * smoothstep(0.02, 0.02 + bpx.x, seam.x);
        wall *= 1.0 + ((hash21(floor(brick)) - 0.5) * 0.22 - 0.02) * near;
        wall = mix(wall, wall * 1.22 + 0.03, mortar * near * 0.8);
      } else {
        wall *= 1.0 + (noise21(vec2(along, vSpot.y) * 7.0) - 0.5) * 0.08 * near;
      }
      // Потёки под окнами и грязь у земли.
      wall *= 1.0 - 0.10 * smoothstep(0.5, 0.0, fract(uvw.y)) * noise21(vec2(along * 5.0, floor(uvw.y))) * fade;
      wall *= 0.86 + 0.14 * smoothstep(0.0, 2.5, vSpot.y);
      // Подоконник.
      wall = mix(wall, vec3(0.80, 0.79, 0.76), (1.0 - smoothstep(0.33, 0.33 + aa.x, d.x)) * (1.0 - smoothstep(0.018, 0.018 + aa.y, abs(up - 0.195))) * fade * 0.85);
      wall *= 1.0 - 0.16 * (1.0 - smoothstep(0.02, 0.02 + aa.y, 0.5 - d.y)) * fade;
      wall = mix(wall, min(wall * 1.25 + 0.05, vec3(1.0)), rim.x * rim.y * fade);
      diffuseColor.rgb = mix(wall, mix(glass, vec3(0.75), bar * 0.7), mask * 0.92);
    } else {
      diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.13, 0.19, 0.24), mask * 0.75);
    }
  }`;

/** Накладки на дорогу: колеи со следами шин и гравий на обочине. aBand: метры вбок, метры вдоль и видимость. */
const BANDS = {
  track: {
    color: '#0d0f11',
    alpha: `
    float side = abs(vBand.x);
    float rut = exp(-pow((side - 0.78) / 0.25, 2.0));
    float oil = exp(-pow(vBand.x / 0.3, 2.0));
    float rough = 0.55 + 0.6 * noise21(vec2(vBand.y * 0.07, vSpot.x * 0.05)) + 0.35 * (noise21(vec2(vBand.y * 0.9, vBand.x * 7.0)) - 0.5);
    // Изредка кто-то тормозил до следов: две тонкие тёмные полосы.
    float where = floor(vBand.y / 34.0) + floor(vSpot.x / 90.0) * 17.0;
    float inside = fract(vBand.y / 34.0);
    float skid = step(0.88, hash21(vec2(where, 4.1))) * smoothstep(0.1, 0.3, inside) * (1.0 - smoothstep(0.6, 0.66, inside)) * (1.0 - smoothstep(0.07, 0.12, abs(side - 0.76)));
    float alpha = (rut * 0.2 + oil * 0.1) * rough * vBand.z + skid * 0.3 * min(vBand.z, 1.0);`,
  },
  gravel: {
    color: '#9b917c',
    alpha: `
    float ragged = noise21(vSpot.xz * 1.6) * 0.5 + noise21(vSpot.xz * 6.0) * 0.3;
    float alpha = smoothstep(-0.25, 0.05, vBand.x - ragged * 0.22) * (1.0 - smoothstep(0.35, 1.0, vBand.x * 0.75 + ragged * 0.55)) * min(vBand.z, 1.0) * 0.92;
    float px = max(fwidth(vSpot.x), fwidth(vSpot.z));
    float stones = noise21(vSpot.xz * 24.0) * 0.6 + noise21(vSpot.xz * 55.0) * 0.4;
    diffuseColor.rgb *= 0.92 + (stones - 0.5) * 0.9 * (1.0 - smoothstep(0.015, 0.06, px)) + (noise21(vSpot.xz * 0.5) - 0.5) * 0.25;`,
  },
} as const;

/** Прозрачная накладка на дорогу. Рисуется только для человека. */
export function band(kind: keyof typeof BANDS): THREE.MeshLambertMaterial {
  const { color, alpha } = BANDS[kind];
  const material = new THREE.MeshLambertMaterial({ color, transparent: true, depthWrite: false, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2 });
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uDetail = detail;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec3 aBand;\nvarying vec3 vBand;\nvarying vec3 vSpot;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvBand = aBand;\nvSpot = (modelMatrix * vec4(position, 1.0)).xyz;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${NOISE}\nvarying vec3 vBand;`)
      .replace('#include <color_fragment>', `#include <color_fragment>\n${alpha}\n  diffuseColor.a *= clamp(alpha, 0.0, 1.0);`);
  };
  material.customProgramCacheKey = () => `band-${kind}`;
  return material;
}

/** Обычный материал, у которого для человека появляется рисунок. Считает его видеокарта, лишних вызовов отрисовки нет. */
export function surface(color: string, kind: Surface): THREE.MeshLambertMaterial {
  const material = new THREE.MeshLambertMaterial({ color });
  const paint = kind === 'facade' ? WINDOWS : `if (uDetail > 0.5) {${PAINT[kind]}\n  diffuseColor.rgb *= detail;\n}`;
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uDetail = detail;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vSpot;\nvarying vec3 vFacadeNormal;')
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vec4 spot = vec4(position, 1.0);
        #ifdef USE_INSTANCING
          spot = instanceMatrix * spot;
        #endif
        vSpot = (modelMatrix * spot).xyz;
        vFacadeNormal = normal;`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${NOISE}\nvarying vec3 vFacadeNormal;`)
      .replace('#include <color_fragment>', `#include <color_fragment>\n${paint}`);
  };
  // Код патча у всех одинаковый, поэтому three.js без ключа спутал бы шейдеры разных поверхностей.
  material.customProgramCacheKey = () => `surface-${kind}`;
  return material;
}
