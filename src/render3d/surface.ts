import * as THREE from 'three';

/** Слой с украшениями города. Датчики машины его не видят: сеть училась на простом мире и новых деталей испугалась бы. */
export const DETAIL_LAYER = 3;
/** 1, пока рисуется картинка для человека, и 0 для камер машины: тогда поверхности остаются одноцветными, как при обучении. */
export const detail = { value: 0 };

export type Surface = 'asphalt' | 'grass' | 'pavement' | 'facade';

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
    detail += (hash21(floor(p * 16.0)) - 0.5) * 0.16 * (1.0 - smoothstep(0.02, 0.07, px));`,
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
      vec3 wall = diffuseColor.rgb * (0.94 + 0.12 * noise21(vec2(along, vSpot.y) * 0.35));
      wall *= 1.0 - 0.16 * (1.0 - smoothstep(0.02, 0.02 + aa.y, 0.5 - d.y)) * fade;
      wall = mix(wall, min(wall * 1.25 + 0.05, vec3(1.0)), rim.x * rim.y * fade);
      diffuseColor.rgb = mix(wall, mix(glass, vec3(0.75), bar * 0.7), mask * 0.92);
    } else {
      diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.13, 0.19, 0.24), mask * 0.75);
    }
  }`;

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
