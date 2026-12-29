import * as THREE from 'three';

/** Через сколько метров пути пересчитывать, что рядом. */
const STEP = 12;

/**
 * Куски города, из которых на сцене стоят только ближние.
 * Остальные всё равно не видны, а перебирать их каждый кадр в большом городе дорого.
 */
export class Nearby {
  readonly root = new THREE.Group();
  private readonly pieces: { mesh: THREE.InstancedMesh; x: number; z: number; reach: number; shown: boolean }[] = [];
  private x = Infinity;
  private z = Infinity;

  /** range: с какого расстояния кусок уже не виден, м. */
  add(mesh: THREE.InstancedMesh, range: number): void {
    mesh.computeBoundingSphere();
    const { center, radius } = mesh.boundingSphere!;
    this.pieces.push({ mesh, x: center.x, z: center.z, reach: range + radius + STEP, shown: false });
  }

  update(x: number, z: number): void {
    if (Math.abs(x - this.x) + Math.abs(z - this.z) < STEP) return;
    this.x = x;
    this.z = z;
    for (const p of this.pieces) {
      const near = Math.hypot(p.x - x, p.z - z) < p.reach;
      if (near === p.shown) continue;
      p.shown = near;
      if (near) this.root.add(p.mesh);
      else this.root.remove(p.mesh);
    }
  }

  /** Освобождает память видеокарты при смене города. */
  dispose(): void {
    for (const { mesh } of this.pieces) {
      mesh.geometry.dispose();
      for (const m of [mesh.material].flat()) {
        if (m instanceof THREE.MeshLambertMaterial) m.map?.dispose();
        m.dispose();
      }
      mesh.dispose();
    }
  }
}
