import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { VehicleId } from '@zoomers/shared';

export interface Vehicle {
  group: THREE.Group;
  glow: THREE.MeshStandardMaterial;
  flameMesh: THREE.Object3D;
  color: THREE.Color;
  setThrusters(boosting: boolean, dt: number): void;
  dispose(): void;
}

function classic(hexColor: string) {
  const group = new THREE.Group();
  const color = new THREE.Color(hexColor);

  // Main aerodynamic dark chassis (nose points along +X)
  const hullMat = new THREE.MeshStandardMaterial({
    color: 0x101828,
    emissive: color,
    emissiveIntensity: 0.22,
    roughness: 0.3,
    metalness: 0.7,
  });

  const hull = new THREE.Mesh(new THREE.BoxGeometry(0.86, 0.24, 0.42), hullMat);
  group.add(hull);

  // Tapered glowing nose cone (+X)
  const glowMat = new THREE.MeshStandardMaterial({
    color,
    emissive: color,
    emissiveIntensity: 1.15,
    roughness: 0.2,
    metalness: 0.1,
  });

  const noseGeo = new THREE.ConeGeometry(0.22, 0.42, 4);
  noseGeo.rotateZ(-Math.PI / 2);
  noseGeo.rotateX(Math.PI / 4);
  const nose = new THREE.Mesh(noseGeo, glowMat);
  nose.position.set(0.56, 0, 0);
  group.add(nose);

  // Neon side wing blades
  const wingGeo = new THREE.BoxGeometry(0.66, 0.08, 0.62);
  const wings = new THREE.Mesh(wingGeo, glowMat);
  wings.position.set(-0.06, -0.02, 0);
  group.add(wings);

  // Canopy ridge
  const canopy = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.16, 0.22), glowMat);
  canopy.position.set(0.08, 0.14, 0);
  group.add(canopy);

  // Rear thruster flame (-X)
  const flameGeo = new THREE.ConeGeometry(0.14, 0.55, 6);
  flameGeo.rotateZ(Math.PI / 2);
  const flameMat = new THREE.MeshBasicMaterial({
    color: 0x70f4ff,
    transparent: true,
    opacity: 0.85,
  });
  const flameMesh = new THREE.Mesh(flameGeo, flameMat);
  flameMesh.position.set(-0.62, 0, 0);
  group.add(flameMesh);

  return { group, glow: glowMat, flameMesh, color };
}

// Cross sections along the nose axis: x, height, half-width, half-height, lateral offset.
type Section = [number, number, number, number, number?];

function shell(sections: Section[], side = 1, facets = 10) {
  const points: number[] = [];
  const indices: number[] = [];
  for (const [ring, [x, y, width, height, offset = 0]] of sections.entries()) {
    for (let i = 0; i < facets; i++) {
      const angle = i * 2 * Math.PI / facets;
      points.push(x, y + height * Math.cos(angle), side * offset + width * Math.sin(angle));
      const a = ring * facets + i;
      const b = ring * facets + (i + 1) % facets;
      if (ring > 0) indices.push(a - facets, b - facets, a, a, b - facets, b);
    }
  }
  const last = (sections.length - 1) * facets;
  for (let i = 1; i < facets - 1; i++) {
    indices.push(0, i + 1, i, last, last + i, last + i + 1);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(points, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

function viper(hexColor: string) {
  const group = new THREE.Group();
  const color = new THREE.Color(hexColor);
  const glow = new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 1.15 });
  const carbon = [shell([
    [-0.53, 0, 0.12, 0.08], [-0.29, 0, 0.21, 0.13],
    [0.13, 0, 0.17, 0.12], [0.54, -0.03, 0.09, 0.07], [0.77, -0.04, 0.012, 0.012],
  ])];
  const armor = [shell([
    [-0.43, 0.09, 0.135, 0.035], [-0.2, 0.1, 0.17, 0.075],
    [0.18, 0.085, 0.15, 0.064], [0.57, 0.01, 0.078, 0.04], [0.76, -0.03, 0.012, 0.012],
  ])];
  const strips = [shell([[-0.54, 0.03, 0.11, 0.018], [-0.50, 0.03, 0.11, 0.018]])];
  const jets: THREE.BufferGeometry[] = [];
  for (const side of [-1, 1]) {
    // Swept outriggers, raised tail fins and exposed engine collars.
    carbon.push(shell([
      [-0.56, 0, 0.09, 0.09, 0.235], [-0.31, 0, 0.115, 0.115, 0.23],
      [0.12, 0, 0.065, 0.066, 0.17], [0.34, -0.02, 0.014, 0.019, 0.11],
    ], side, 12));
    armor.push(shell([
      [-0.45, 0, 0.094, 0.094, 0.235], [-0.27, 0.018, 0.12, 0.11, 0.23],
      [0.02, 0.018, 0.095, 0.073, 0.18], [0.42, -0.035, 0.01, 0.012, 0.123],
    ], side));
    armor.push(shell([
      [-0.59, 0.21, 0.013, 0.014, 0.31], [-0.42, 0.13, 0.032, 0.088, 0.274],
      [-0.09, 0.065, 0.022, 0.035, 0.235],
    ], side, 6));
    strips.push(shell([
      [-0.48, 0.04, 0.012, 0.017, 0.323], [-0.27, 0.052, 0.016, 0.019, 0.344],
      [0.05, 0.035, 0.013, 0.012, 0.26], [0.4, -0.025, 0.006, 0.007, 0.135],
    ], side, 6));
    strips.push(shell([
      [-0.25, 0.115, 0.018, 0.014, 0.156], [0.14, 0.1, 0.018, 0.016, 0.14],
      [0.5, 0.032, 0.011, 0.012, 0.084], [0.77, -0.022, 0.008, 0.009, 0.008],
    ], side, 6));
    for (const x of [-0.558, -0.49]) {
      strips.push(shell([[x, 0, 0.096, 0.096, 0.235], [x + 0.022, 0, 0.096, 0.096, 0.235]], side, 12));
    }
    jets.push(shell([[-0.25, 0, 0.003, 0.003, 0.235], [0.065, 0, 0.072, 0.072, 0.235]], side));
  }
  group.add(new THREE.Mesh(mergeGeometries(carbon), new THREE.MeshStandardMaterial({
    color: 0x16243b, metalness: 0.52, roughness: 0.38, flatShading: true,
  })));
  const paint = bodyPaint(true);
  group.add(new THREE.Mesh(mergeGeometries(armor), paint));
  const canopy = shell([
    [-0.29, 0.14, 0.049, 0.031], [-0.13, 0.154, 0.107, 0.088],
    [0.045, 0.155, 0.112, 0.079], [0.25, 0.11, 0.08, 0.04], [0.35, 0.087, 0.032, 0.01],
  ], 1, 16);
  group.add(new THREE.Mesh(canopy, new THREE.MeshStandardMaterial({
    color: 0x0b2440, metalness: 0.65, roughness: 0.16, emissive: 0x061329,
  })));
  group.add(new THREE.Mesh(mergeGeometries(strips), glow));
  const flameMesh = new THREE.Mesh(mergeGeometries(jets), new THREE.MeshBasicMaterial({
    color: 0x91faff, transparent: true, opacity: 0.86,
  }));
  flameMesh.position.x = -0.62;
  group.add(flameMesh);
  return { group, glow, flameMesh, color, paint };
}

// A small emissive component keeps the rider's hue visible on shaded panels.
function bodyPaint(flatShading = false) {
  return new THREE.MeshStandardMaterial({
    metalness: 0.22, roughness: 0.38, emissiveIntensity: 0.32, flatShading,
  });
}

// Batch each finish once. All parts are indexed and use position and normal attributes.
function buildRacer(
  hex: string, body: THREE.BufferGeometry[], plating: THREE.BufferGeometry[],
  lights: THREE.BufferGeometry[], glass: THREE.BufferGeometry, exhaust: THREE.BufferGeometry,
  exhaustX: number,
) {
  const color = new THREE.Color(hex);
  const group = new THREE.Group();
  const glow = new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 1.15 });
  const flameMesh = new THREE.Mesh(exhaust, new THREE.MeshBasicMaterial({
    color: 0x9cfaff, transparent: true, opacity: 0.82,
  }));
  flameMesh.position.x = exhaustX;
  const paint = bodyPaint();
  group.add(
    new THREE.Mesh(mergeGeometries(body), new THREE.MeshStandardMaterial({
      color: 0x182237, roughness: 0.42, metalness: 0.42, flatShading: true,
    })),
    new THREE.Mesh(mergeGeometries(plating), paint),
    new THREE.Mesh(glass, new THREE.MeshStandardMaterial({
      color: 0x19284d, emissive: 0x080e28, metalness: 0.6, roughness: 0.13,
    })),
    new THREE.Mesh(mergeGeometries(lights), glow),
    flameMesh,
  );
  return { group, glow, flameMesh, color, paint };
}

function manta(hex: string) {
  const body = [shell([
    [-0.42, 0, 0.22, 0.06], [-0.18, 0, 0.29, 0.105], [0.29, 0, 0.2, 0.08],
    [0.62, -0.02, 0.12, 0.046], [0.73, -0.025, 0.018, 0.015],
  ], 1, 16)];
  const plating = [shell([
    [-0.38, 0.052, 0.18, 0.025], [-0.05, 0.07, 0.25, 0.061],
    [0.36, 0.045, 0.165, 0.05], [0.65, 0, 0.095, 0.034], [0.735, -0.02, 0.018, 0.012],
  ], 1, 16)];
  const lights = [shell([[-0.435, 0, 0.226, 0.036], [-0.41, 0, 0.23, 0.038]], 1, 16)];
  // Loft each wing from root to tip, bending back and up at the outer edge.
  for (const side of [-1, 1]) {
    const wing = (sections: Section[]) => shell(sections, -side, 12).rotateY(-side * Math.PI / 2);
    plating.push(wing([
      [0.09, 0.03, 0.43, 0.079, 0.12], [0.22, 0.016, 0.357, 0.067, 0.034],
      [0.34, 0.001, 0.265, 0.052, -0.092], [0.44, 0.014, 0.201, 0.04, -0.244],
      [0.51, 0.058, 0.132, 0.03, -0.407], [0.56, 0.135, 0.012, 0.009, -0.613],
    ]));
    lights.push(wing([
      [0.105, 0.043, 0.024, 0.016, 0.548], [0.22, 0.027, 0.023, 0.015, 0.39],
      [0.34, 0.01, 0.023, 0.014, 0.172], [0.44, 0.021, 0.02, 0.013, -0.043],
      [0.51, 0.064, 0.017, 0.012, -0.275], [0.56, 0.135, 0.009, 0.008, -0.613],
    ]));
    body.push(wing([
      [0.18, -0.03, 0.16, 0.05, -0.19], [0.36, -0.023, 0.12, 0.043, -0.268],
      [0.48, 0.025, 0.065, 0.025, -0.435], [0.56, 0.131, 0.01, 0.005, -0.613],
    ]));
    lights.push(wing([
      [0.22, 0, 0.014, 0.022, -0.422], [0.34, 0, 0.016, 0.019, -0.363],
      [0.44, 0.015, 0.015, 0.016, -0.448], [0.51, 0.059, 0.013, 0.012, -0.54],
      [0.56, 0.135, 0.007, 0.006, -0.612],
    ]));
  }
  const glass = shell([
    [-0.31, 0.088, 0.032, 0.014], [-0.14, 0.11, 0.113, 0.058],
    [0.07, 0.119, 0.135, 0.076], [0.25, 0.09, 0.103, 0.059], [0.49, 0.061, 0.023, 0.012],
  ], 1, 20);
  const ribbon = shell([[-0.29, 0, 0.177, 0.003], [0, 0, 0.22, 0.03]], 1, 16);
  return buildRacer(hex, body, plating, lights, glass, ribbon, -0.43);
}

function hammerhead(hex: string) {
  const box = (x: number, y: number, z: number, length: number, height: number, width: number) =>
    new THREE.BoxGeometry(length, height, width).deleteAttribute('uv').translate(x, y, z);
  const body: THREE.BufferGeometry[] = [box(0, -0.02, 0, 0.94, 0.18, 0.34)];
  const plating = [shell([
    [0.22, 0, 0.16, 0.1], [0.36, 0.012, 0.35, 0.135],
    [0.56, 0.012, 0.36, 0.13], [0.65, 0, 0.306, 0.087],
  ], 1, 8)];
  const lights: THREE.BufferGeometry[] = [box(0.65, 0.018, 0, 0.018, 0.035, 0.54)];
  const jets: THREE.BufferGeometry[] = [];
  for (const side of [-1, 1]) {
    const z = side * 0.226;
    const ring = (x: number, radius: number, tube: number) =>
      new THREE.TorusGeometry(radius, tube, 5, 16).deleteAttribute('uv')
        .rotateY(Math.PI / 2).translate(x, 0, z);
    plating.push(shell([
      [-0.545, 0, 0.148, 0.148, z], [-0.35, 0, 0.164, 0.164, z],
      [-0.08, 0, 0.15, 0.15, z], [0.14, 0, 0.074, 0.074, z],
    ], 1, 16));
    body.push(ring(-0.53, 0.146, 0.019), ring(-0.205, 0.153, 0.019));
    lights.push(ring(-0.562, 0.113, 0.016));
    for (let i = 0; i < 8; i++) {
      body.push(box(-0.551, 0.061, 0, 0.014, 0.07, 0.016)
        .rotateX(i * Math.PI / 4).translate(0, 0, z));
    }
    plating.push(box(0.075, 0.064, z, 0.46, 0.11, 0.126));
    lights.push(box(0.083, 0.124, z, 0.395, 0.014, 0.037));
    for (let i = 0; i < 3; i++) {
      body.push(box(0.4 + i * 0.056, 0.132, side * 0.136, 0.025, 0.022, 0.127));
    }
    jets.push(shell([[-0.236, 0, 0.018, 0.018, z], [0, 0, 0.071, 0.071, z]], 1, 12));
  }
  const glass = shell([
    [-0.31, 0.077, 0.09, 0.043], [-0.19, 0.135, 0.135, 0.109],
    [0.094, 0.135, 0.135, 0.11], [0.305, 0.091, 0.115, 0.037],
  ], 1, 8);
  return buildRacer(hex, body, plating, lights, glass, mergeGeometries(jets), -0.56);
}

const IGNITION_SECONDS = 0.12;
const WHITE = new THREE.Color(0xffffff);

type Template = Pick<Vehicle, 'group' | 'glow'> & {
  paint?: THREE.MeshStandardMaterial;
  flameMesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
};
const builders = { classic, viper, manta, hammerhead } satisfies Record<VehicleId, (hex: string) => Template>;
const templates = new Map<VehicleId, Template>();

// Share geometry across players and rounds. Boost and paint are per rider.
export function createVehicle(id: VehicleId, hex: string): Vehicle {
  let template = templates.get(id);
  if (!template) {
    template = builders[id]('#ffffff');
    templates.set(id, template);
  }
  const group = new THREE.Group();
  const color = new THREE.Color(hex);
  const glow = template.glow.clone();
  glow.color.copy(color);
  glow.emissive.copy(color);
  const materials = new Set<THREE.Material>([glow]);
  const flameMesh = template.flameMesh.clone();
  const baseFlame = template.flameMesh.material;
  const exhaustX = flameMesh.position.x;
  if (id !== 'classic') {
    flameMesh.material = baseFlame.clone();
    materials.add(flameMesh.material);
  }
  for (const part of template.group.children) {
    if (!(part instanceof THREE.Mesh)) continue;
    const mesh = part === template.flameMesh ? flameMesh : part.clone();
    if (part.material === template.glow) mesh.material = glow;
    else if (part.material === template.paint || (id === 'classic' && part !== template.flameMesh)) {
      mesh.material = part.material.clone();
      if (part.material === template.paint) mesh.material.color.copy(color);
      mesh.material.emissive.copy(color);
      materials.add(mesh.material);
    }
    group.add(mesh);
  }
  let wasBoosting = false;
  let ignitionLeft = 0;
  function setThrusters(boosting: boolean, dt: number) {
    if (id === 'classic') {
      if (boosting) flameMesh.scale.set(1.5, 2.2, 1.5);
      else flameMesh.scale.setScalar(1);
      flameMesh.position.x = boosting ? -0.82 : -0.62;
      return;
    }
    const flame = flameMesh.material;
    if (boosting && !wasBoosting) ignitionLeft = IGNITION_SECONDS;
    wasBoosting = boosting;
    const flash = ignitionLeft / IGNITION_SECONDS;
    ignitionLeft = Math.max(0, ignitionLeft - dt);
    flame.color.copy(baseFlame.color).lerp(WHITE, flash);
    flame.opacity = THREE.MathUtils.lerp(baseFlame.opacity, 1, flash);

    // Stretch along the exhaust axis while keeping both jet roots on the engine collars.
    flameMesh.scale.x = (boosting ? 2 : 1) + flash;
    flameMesh.scale.y = 1 + flash;
    const root = id === 'viper' ? 0.065 : 0;
    flameMesh.position.x = exhaustX - root * (flameMesh.scale.x - 1);
  }
  return { group, glow, flameMesh, color, setThrusters, dispose: () => materials.forEach((m) => m.dispose()) };
}
