import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

type Turn = [number, number, number];

/** Собирает много простых цветных форм в одну: рисуется она одним вызовом. */
export class Model {
  private readonly parts: THREE.BufferGeometry[] = [];

  add(geometry: THREE.BufferGeometry, color: string, x = 0, y = 0, z = 0, turn: Turn = [0, 0, 0]): this {
    const g = geometry.index ? geometry.toNonIndexed() : geometry;
    g.deleteAttribute('uv');
    g.applyMatrix4(new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(...turn)).setPosition(x, y, z));
    const { r, g: green, b } = new THREE.Color(color);
    const count = g.getAttribute('position').count;
    const colors = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) colors.set([r, green, b], i * 3);
    g.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    this.parts.push(g);
    return this;
  }

  box(color: string, w: number, h: number, d: number, x: number, y: number, z: number, turn?: Turn): this {
    return this.add(new THREE.BoxGeometry(w, h, d), color, x, y, z, turn);
  }

  build(): THREE.BufferGeometry {
    return mergeGeometries(this.parts);
  }
}
