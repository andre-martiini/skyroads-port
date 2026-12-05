// SkyRoads 3D remaster (prototype). Draws the road and the ship in WebGL
// behind the game canvas; the C engine keeps running physics, menus,
// dashboard and touch controls, and leaves the road viewport transparent
// while Module.r3d is set (see main_sdl.c, sr3d_poll()).
// Fan project, non-commercial: the levels and the backdrops come from
// Bluemoon's freeware data files at runtime.
import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

// sr3d_poll() field order (main_sdl.c)
const F = { active: 0, cells: 1, rows: 2, pal: 3, road: 4, tick: 5, x: 6, y: 7,
  z: 8, expl: 9, end: 10, fade: 11, pristine: 12, gpal: 13, tunnel: 14,
  speed: 15, xvel: 16, yvel: 17, paused: 18,
  // dashboard readings (sr_hud_read in hud.c), in this order
  hud: 20 };

// World units: one road column = 1. Heights use the original's screen
// scale (a column is ~30 px wide at the ship row), so a half block is
// 20 px = 0.67 high. ROW is the length of one grid row.
const VY = 1 / 30, ROW = 1.7, HALF = 20 * VY, FULL = 40 * VY, SLAB = 7 * VY;
// Tunnel bore. Collision (sr_tun_inner in play.c) lets the ship's base rise
// only to y=0x2a00 (0.13) at the centre, so the arch is kept low enough that
// the ship (0.12 tall) touching it looks like hitting the ceiling.
const ARCH_W = 0.33, ARCH_H = 0.3;
const TICK_MS = 1000 * 6628 * 5 / 1193182;   // 36.0036 Hz game tick
// The original's fixed view, fitted to its baked span tables (row tops in
// re/notes/renderer.md section 4.4, rms 0.2 px): no pitch, horizon at row
// 9.66 of 200, focal length 177.7 px of 320 (VGA rows are 1.2 px tall),
// eye 2.7 above the floor and 2.544 rows behind the ship, always over the
// centre of the road.
const CAM_H = 2.7, CAM_BACK = 2.544 * ROW, HORIZON = 9.66 / 200, FOCAL = 177.7 / 320;
const TUN_OUTER = [0x20,0x20,0x20,0x20,0x20,0x20,0x20,0x20,0x20,0x20,0x20,0x20,
  0x20,0x20,0x20,0x20,0x20,0x1f,0x1f,0x1f,0x1f,0x1f,0x1e,0x1e];

export const xw = x => (x / 128 - 95) / 46 - 3.5;
export const yw = y => (y - 0x2800) / 128 * VY;
export const zw = z => -(z / 65536) * ROW;

const heap8 = () => Module.HEAPU8 || globalThis.HEAPU8;
const heap32 = () => Module.HEAP32 || globalThis.HEAP32;

function vga(pal, i) {               // 6-bit VGA DAC entry -> THREE.Color
  const c = new THREE.Color();
  return c.setRGB(pal[i * 3] / 63, pal[i * 3 + 1] / 63, pal[i * 3 + 2] / 63,
    THREE.SRGBColorSpace);
}
function neon(c) {                   // bright, saturated edge colour
  const hsl = {}; c.getHSL(hsl);
  return new THREE.Color().setHSL(hsl.h, Math.min(1, hsl.s * 1.2 + 0.15),
    Math.min(0.7, hsl.l * 0.55 + 0.4));
}

// ---- tile templates (one column wide, one row long, near edge at z=0) ----
function extrude(shape) {
  const g = new THREE.ExtrudeGeometry(shape, { depth: ROW, bevelEnabled: false });
  g.translate(0, 0, -ROW);
  return g;
}
function archShape(top) {           // outline with the tunnel bore cut out
  const s = new THREE.Shape();
  s.moveTo(-0.5, 0);
  top(s);
  s.lineTo(0.5, 0);
  s.lineTo(ARCH_W, 0);
  const n = 12;
  for (let i = 0; i <= n; i++) {
    const a = Math.PI * i / n;
    s.lineTo(ARCH_W * Math.cos(a), ARCH_H * 0.4 + ARCH_H * 0.6 * Math.sin(a));
  }
  s.lineTo(-ARCH_W, 0);
  s.lineTo(-0.5, 0);
  return s;
}
function box(h0, h1) {
  const g = new THREE.BoxGeometry(1, h1 - h0, ROW);
  g.translate(0, (h0 + h1) / 2, -ROW / 2);
  return g.toNonIndexed();
}
const T = {
  slab: box(-SLAB, 0),
  half: box(0, HALF),
  full: box(0, FULL),
  tunnel: extrude(archShape(s => {   // rounded roof from the collision table
    for (let t = 23; t >= 1; t--) s.lineTo(-t / 46, (TUN_OUTER[t] - 12) * VY);
    for (let t = 1; t <= 23; t++) s.lineTo(t / 46, (TUN_OUTER[t] - 12) * VY);
  })),
  halfBore: extrude(archShape(s => { s.lineTo(-0.5, HALF); s.lineTo(0.5, HALF); })),
  fullBore: extrude(archShape(s => { s.lineTo(-0.5, FULL); s.lineTo(0.5, FULL); })),
};
for (const g of Object.values(T)) { g.deleteAttribute('uv'); }
const E = {};
for (const k of Object.keys(T)) E[k] = new THREE.EdgesGeometry(T[k], 25);

// colour every vertex of a cloned template by which way its face points
function painted(tpl, x, z, colorOf) {
  const g = tpl.clone();
  const n = g.attributes.normal, p = g.attributes.position;
  const col = new Float32Array(p.count * 3);
  const v = new THREE.Vector3(), q = new THREE.Vector3();
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(n, i); q.fromBufferAttribute(p, i);
    colorOf(v, q).toArray(col, i * 3);
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.translate(x, 0, z);
  return g;
}
function edges(tpl, x, z, color) {
  const g = tpl.clone();
  const col = new Float32Array(g.attributes.position.count * 3);
  for (let i = 0; i < col.length; i += 3) color.toArray(col, i);
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.translate(x, 0, z);
  return g;
}

function buildRoad(cells, rows, pal) {
  const P = i => vga(pal, i);
  const dark = new THREE.Color(0x05060a);
  const solids = [], lines = [];
  const inBore = (q) => Math.abs(q.x) < ARCH_W + 1e-3 && q.y < ARCH_H + 1e-3;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < 7; c++) {
      const t = cells[r * 7 + c];
      if (!t) continue;
      const floor = t & 0xf, bc = (t >> 4) & 0xf, shape = (t >> 8) & 0xf;
      const x = c - 3, z = -r * ROW;
      if (floor) {
        const top = P(floor), front = P(floor + 15), side = P(floor + 30), side2 = P(floor + 45);
        solids.push(painted(T.slab, x, z, n =>
          n.y > 0.5 ? top : n.y < -0.5 ? dark : n.z > 0.5 ? front :
          n.x < -0.5 ? side : n.x > 0.5 ? side2 : front));
        lines.push(edges(E.slab, x, z, neon(top)));
      }
      if (shape < 1 || shape > 5) continue;
      const bfront = P(bc || 61), btop = P(62), bl = P(63), br = P(64);
      const arch = (q) => P(68 + Math.min(3, Math.floor(Math.abs(q.x) / ARCH_W * 4)));
      let tpl, e, colorOf, glow;
      if (shape === 1) {
        tpl = T.tunnel; e = E.tunnel; glow = neon(P(68));
        const wall = P(67), roof = P(65), rim = P(66);
        colorOf = (n, q) => Math.abs(n.z) > 0.5 ? wall : inBore(q) && n.y <= 0.01 ? arch(q) :
          inBore(q) ? rim : roof;
      } else {
        const full = shape >= 4, bore = shape === 3 || shape === 5;
        tpl = bore ? (full ? T.fullBore : T.halfBore) : (full ? T.full : T.half);
        e = bore ? (full ? E.fullBore : E.halfBore) : (full ? E.full : E.half);
        glow = neon(bfront);
        colorOf = (n, q) => Math.abs(n.z) > 0.5 ? bfront : bore && inBore(q) ? arch(q) :
          n.y > 0.5 ? btop : n.x < -0.5 ? bl : n.x > 0.5 ? br : bfront;
      }
      solids.push(painted(tpl, x, z, colorOf));
      lines.push(edges(e, x, z, glow));
    }
  }
  const group = new THREE.Group();
  if (solids.length) {
    group.add(new THREE.Mesh(mergeGeometries(solids),
      new THREE.MeshBasicMaterial({ vertexColors: true })));
    group.add(new THREE.LineSegments(mergeGeometries(lines),
      // colour a bit over 1 so the bloom pass picks out the edges, softly
      new THREE.LineBasicMaterial({ vertexColors: true, color: new THREE.Color(1.25, 1.25, 1.25) })));
  }
  solids.forEach(g => g.dispose()); lines.forEach(g => g.dispose());
  return group;
}

// ground height under (x, z) for the ship's shadow; null over a hole
function groundAt(cells, rows, wx, wz, shipY) {
  const r = Math.floor(-wz / ROW), c = Math.floor(wx + 3.5);
  if (r < 0 || r >= rows || c < 0 || c > 6) return null;
  const t = cells[r * 7 + c], shape = (t >> 8) & 0xf;
  const top = shape === 2 || shape === 3 ? HALF : shape === 4 || shape === 5 ? FULL : -1;
  if (top >= 0 && shipY >= top - 0.02) return top;
  return (t & 0xf) ? 0 : null;
}

// ---- the ship ----------------------------------------------------------
// Top-view outline (x right, y towards the tail; the nose is at -y) laid
// flat and extruded upwards from height y0, with a soft bevel.
function slab(shape, y0, depth, bevel) {
  const g = new THREE.ExtrudeGeometry(shape, { depth, bevelEnabled: true,
    bevelThickness: bevel, bevelSize: bevel, bevelSegments: 3, curveSegments: 16 });
  g.rotateX(Math.PI / 2);               // shape y -> z, extrusion -> -y
  g.translate(0, y0 + depth, 0);
  return g;
}
// Sleek fighter in the original's colours (silver hull, blue wings and
// canopy, red trim, twin engines). Fits the tunnel bore after scaling.
function buildShip() {
  const ship = new THREE.Group();
  const hullMat = new THREE.MeshPhysicalMaterial({ color: 0xd9e0ea, metalness: 0.6,
    roughness: 0.3, clearcoat: 1, clearcoatRoughness: 0.12 });
  const wingMat = new THREE.MeshPhysicalMaterial({ color: 0x2456d6, metalness: 0.45,
    roughness: 0.32, clearcoat: 1, clearcoatRoughness: 0.2 });
  const darkMat = new THREE.MeshStandardMaterial({ color: 0x232a36, metalness: 0.8, roughness: 0.4 });
  const trimMat = new THREE.MeshStandardMaterial({ color: 0xe8332a, metalness: 0.3,
    roughness: 0.35, emissive: 0x5a0a06 });
  const glassMat = new THREE.MeshPhysicalMaterial({ color: 0x0a1a3a, metalness: 0.2,
    roughness: 0.04, clearcoat: 1, emissive: 0x0b2d6b, emissiveIntensity: 0.5 });
  const add = (geo, mat, f) => { const m = new THREE.Mesh(geo, mat); if (f) f(m); ship.add(m); return m; };

  // fuselage: long pointed body
  const body = new THREE.Shape();
  body.moveTo(0, -0.56);
  body.bezierCurveTo(0.045, -0.48, 0.09, -0.26, 0.1, -0.02);
  body.lineTo(0.09, 0.34);
  body.lineTo(-0.09, 0.34);
  body.lineTo(-0.1, -0.02);
  body.bezierCurveTo(-0.09, -0.26, -0.045, -0.48, 0, -0.56);
  add(slab(body, 0.045, 0.05, 0.03), hullMat);

  // swept wings, one piece under the body
  const wing = new THREE.Shape();
  wing.moveTo(0.05, -0.3);
  wing.lineTo(0.32, 0.08); wing.lineTo(0.34, 0.3); wing.lineTo(0.28, 0.34);
  wing.lineTo(-0.28, 0.34); wing.lineTo(-0.34, 0.3); wing.lineTo(-0.32, 0.08);
  wing.lineTo(-0.05, -0.3);
  wing.closePath();
  add(slab(wing, 0.04, 0.014, 0.01), wingMat);

  // red leading-edge strakes and wingtip pods
  for (const sx of [-1, 1]) {
    const strake = new THREE.Shape();
    strake.moveTo(0.06 * sx, -0.31); strake.lineTo(0.33 * sx, 0.07);
    strake.lineTo(0.31 * sx, 0.1); strake.lineTo(0.05 * sx, -0.24);
    strake.closePath();
    add(slab(strake, 0.056, 0.004, 0.004), trimMat);
    add(new THREE.CapsuleGeometry(0.022, 0.2, 4, 12), darkMat, m => {
      m.rotation.x = Math.PI / 2; m.position.set(0.335 * sx, 0.06, 0.2);
    });
    add(new THREE.SphereGeometry(0.014, 10, 8),
      new THREE.MeshBasicMaterial({ color: sx < 0 ? 0xff5040 : 0x50ff80 }),
      m => m.position.set(0.335 * sx, 0.06, 0.08));
  }

  // canopy
  add(new THREE.SphereGeometry(0.07, 28, 16), glassMat, m => {
    m.scale.set(1, 0.6, 2.6); m.position.set(0, 0.125, -0.12);
  });

  // twin tail fins, canted outwards
  const fin = new THREE.Shape();
  fin.moveTo(0, 0); fin.lineTo(0.15, 0); fin.lineTo(0.14, 0.085); fin.lineTo(0.09, 0.085);
  fin.closePath();
  for (const sx of [-1, 1]) {
    const g = new THREE.ExtrudeGeometry(fin, { depth: 0.012, bevelEnabled: false });
    g.translate(0, 0, -0.006);
    g.rotateY(-Math.PI / 2);          // length along +z (towards the tail)
    g.rotateZ(-0.3 * sx);             // cant outwards from the root
    add(g, wingMat, m => m.position.set(0.075 * sx, 0.11, 0.18));
  }

  // twin engines with glowing rings and flames
  const ringMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(0.55, 0.9, 1.15) });
  const flameMat = new THREE.MeshBasicMaterial({ color: 0x5ab8ff, transparent: true,
    opacity: 0.55, blending: THREE.AdditiveBlending, depthWrite: false });
  const flames = [];
  for (const sx of [-0.125, 0.125]) {
    add(new THREE.CylinderGeometry(0.05, 0.058, 0.3, 24), darkMat, m => {
      m.rotation.x = Math.PI / 2; m.position.set(sx, 0.085, 0.22);
    });
    add(new THREE.TorusGeometry(0.046, 0.01, 8, 24), trimMat, m => {
      m.position.set(sx, 0.085, 0.1);
    });
    add(new THREE.CircleGeometry(0.042, 24), ringMat, m => m.position.set(sx, 0.085, 0.372));
    const f = add(new THREE.ConeGeometry(0.036, 1, 16), flameMat, m => {
      m.geometry.translate(0, -0.5, 0); m.rotation.x = -Math.PI / 2;
      m.position.set(sx, 0.085, 0.38);
    });
    flames.push(f);
  }
  ship.userData.flames = flames;
  // Under a tunnel roof the fixed camera can't see the ship (the original
  // drew it through the roof): a faint outline shows it where the road
  // hides it. Drawn after the road and before the ship (render order), it
  // only passes where the road is nearer (GreaterDepth).
  const ghost = new THREE.MeshBasicMaterial({ color: new THREE.Color(0.1, 0.3, 0.42),
    blending: THREE.AdditiveBlending, depthWrite: false, depthFunc: THREE.GreaterDepth });
  for (const m of [...ship.children]) {
    m.renderOrder = 2;
    if (m.material === flameMat) continue;
    const g = new THREE.Mesh(m.geometry, ghost);
    g.position.copy(m.position); g.quaternion.copy(m.quaternion); g.scale.copy(m.scale);
    g.renderOrder = 1;
    ship.add(g);
  }
  ship.scale.setScalar(0.8);          // clears the tunnel bore
  return ship;
}

function glowTexture() {
  const c = document.createElement('canvas'); c.width = c.height = 64;
  const g = c.getContext('2d');
  const grd = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  grd.addColorStop(0, 'rgba(255,255,255,1)'); grd.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grd; g.fillRect(0, 0, 64, 64);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

// ---- dashboard -------------------------------------------------------------
// Replaces the original dashboard art in 3D mode, with exactly its
// readings (sr_hud_read): speed 34 segments, oxygen and fuel 10 each, road
// progress 30 steps, JUMP-O-MASTER (IDLE / IN USE) and GRAV-O-METER. Drawn
// on a 2D canvas between the scene and the game canvas, so the touch
// controls stay on top; repainted only when a reading or the size changes.
const UI_FONT = "'Segoe UI', Roboto, system-ui, sans-serif";
const NUM_FONT = "ui-monospace, 'Cascadia Mono', Consolas, 'Roboto Mono', monospace";

function speedColor(t) {              // 0..1 -> cyan, green, amber, red
  const stops = [[0, [60, 220, 255]], [0.45, [90, 255, 150]], [0.75, [255, 200, 60]], [1, [255, 70, 60]]];
  let i = 1;
  while (i < stops.length - 1 && t > stops[i][0]) i++;
  const [t0, a] = stops[i - 1], [t1, b] = stops[i], k = (t - t0) / (t1 - t0);
  return `rgb(${a.map((v, j) => Math.round(v + (b[j] - v) * k)).join(',')})`;
}

function roundRect(g, x, y, w, h, r) {
  g.beginPath();
  g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
}

// segmented arc: n cells from angle a0 to a1, the first `lit` coloured
function arcGauge(g, cx, cy, r, width, a0, a1, n, lit, color) {
  const step = (a1 - a0) / n, gap = Math.min(0.025, Math.abs(step) * 0.22) * Math.sign(step);
  g.lineWidth = width; g.lineCap = 'butt';
  for (let i = 0; i < n; i++) {
    const s = a0 + i * step + gap / 2, e = a0 + (i + 1) * step - gap / 2;
    g.beginPath();
    g.arc(cx, cy, r, Math.min(s, e), Math.max(s, e));
    if (i < lit) {
      g.strokeStyle = color(i); g.shadowColor = g.strokeStyle; g.shadowBlur = width * 0.6;
    } else {
      g.strokeStyle = 'rgba(160,190,230,0.13)'; g.shadowBlur = 0;
    }
    g.stroke();
  }
  g.shadowBlur = 0;
}

function label(g, text, x, y, size, color, align = 'center') {
  g.font = `600 ${size}px ${UI_FONT}`; g.fillStyle = color;
  g.textAlign = align; g.textBaseline = 'middle';
  if ('letterSpacing' in g) g.letterSpacing = `${(size * 0.12).toFixed(1)}px`;
  g.fillText(text, x, y);
  if ('letterSpacing' in g) g.letterSpacing = '0px';
}

function makePanel(after) {
  const cv = document.createElement('canvas');
  cv.id = 'hud3d';
  Object.assign(cv.style, { position: 'fixed', zIndex: 0, pointerEvents: 'none', display: 'none' });
  after.after(cv);
  const g = cv.getContext('2d');
  let box = null, key = '';

  function place() {                  // over the dashboard area of the 4:3 picture
    const w = innerWidth, h = innerHeight, sc = Math.min(w / 1920, h / 1440);
    const pw = 1920 * sc, ph = 1440 * sc;
    const bw = pw * 0.84, bh = ph * 0.27;
    box = { x: (w - bw) / 2, y: (h + ph) / 2 - bh - ph * 0.02, w: bw, h: bh };
    const top = ph * 0.06;             // room for the speed dial above the panel
    const dpr = Math.min(devicePixelRatio || 1, 2);
    cv.style.left = box.x + 'px'; cv.style.top = box.y - top + 'px';
    cv.style.width = bw + 'px'; cv.style.height = bh + top + 'px';
    cv.width = Math.round(bw * dpr); cv.height = Math.round((bh + top) * dpr);
    box.top = top; box.dpr = dpr;
    key = '';
  }
  addEventListener('resize', place);
  place();

  function draw(v) {
    const k = v.join(',');
    if (k === key) return;
    key = k;
    const [speed, oxy, fuel, prog, jump, grav] = v;
    const { w, h, top, dpr } = box;
    g.setTransform(dpr, 0, 0, dpr, 0, top * dpr);
    g.clearRect(0, -top, w, h + top);
    const u = h / 100;                // layout unit

    // glass body with a raised centre and a cyan rim
    const R = Math.min(h * 0.46, w * 0.17), cx = w / 2, cy = h * 0.5;
    const sh = w * 0.5 - R * 1.35;    // width of each side wing
    g.beginPath();
    g.moveTo(0, h * 0.3);
    g.quadraticCurveTo(0, h * 0.12, u * 10, h * 0.12);
    g.lineTo(sh, h * 0.12);
    g.bezierCurveTo(sh + R * 0.3, h * 0.12, cx - R * 1.1, cy - R * 1.18, cx, cy - R * 1.18);
    g.bezierCurveTo(cx + R * 1.1, cy - R * 1.18, w - sh - R * 0.3, h * 0.12, w - sh, h * 0.12);
    g.lineTo(w - u * 10, h * 0.12);
    g.quadraticCurveTo(w, h * 0.12, w, h * 0.3);
    g.lineTo(w, h - u * 8); g.quadraticCurveTo(w, h, w - u * 8, h);
    g.lineTo(u * 8, h); g.quadraticCurveTo(0, h, 0, h - u * 8);
    g.closePath();
    const bg = g.createLinearGradient(0, -top, 0, h);
    bg.addColorStop(0, 'rgba(22,34,58,0.86)'); bg.addColorStop(1, 'rgba(6,10,20,0.92)');
    g.fillStyle = bg; g.fill();
    g.lineWidth = Math.max(1, u * 0.9); g.strokeStyle = 'rgba(90,200,255,0.55)'; g.stroke();

    const dim = 'rgba(170,200,235,0.72)';
    // road progress: 30 cells along the top of the left wing
    const px0 = u * 9, pw = sh - u * 12, py = h * 0.27, phh = u * 6;
    label(g, 'ROAD', px0, py - u * 8, u * 7, dim, 'left');
    const cw = pw / 30;
    for (let i = 0; i < 30; i++) {
      g.fillStyle = i < prog ? 'rgb(120,170,255)' : 'rgba(160,190,230,0.13)';
      g.fillRect(px0 + i * cw + cw * 0.12, py, cw * 0.76, phh);
    }

    // GRAV-O-METER: digital readout, left wing
    const lx = sh * 0.5 + u * 2;
    label(g, 'GRAV-O-METER', lx, h * 0.5, u * 7.5, dim);
    roundRect(g, lx - sh * 0.36, h * 0.6, sh * 0.72, h * 0.3, u * 5);
    g.fillStyle = 'rgba(0,0,0,0.45)'; g.fill();
    g.strokeStyle = 'rgba(90,200,255,0.3)'; g.lineWidth = Math.max(1, u * 0.6); g.stroke();
    g.font = `700 ${u * 20}px ${NUM_FONT}`; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillStyle = 'rgb(120,235,255)'; g.shadowColor = 'rgba(80,220,255,0.8)'; g.shadowBlur = u * 4;
    g.fillText(String(grav), lx, h * 0.755);
    g.shadowBlur = 0;

    // JUMP-O-MASTER: status lamp, right wing
    const rx = w - sh * 0.5 - u * 2;
    label(g, 'JUMP-O-MASTER', rx, h * 0.5, u * 7.5, dim);
    roundRect(g, rx - sh * 0.36, h * 0.6, sh * 0.72, h * 0.3, u * 5);
    if (jump) {
      g.fillStyle = 'rgba(255,170,40,0.22)'; g.fill();
      g.strokeStyle = 'rgba(255,190,80,0.9)';
    } else {
      g.fillStyle = 'rgba(0,0,0,0.45)'; g.fill();
      g.strokeStyle = 'rgba(90,200,255,0.3)';
    }
    g.lineWidth = Math.max(1, u * 0.6); g.stroke();
    g.font = `700 ${u * 13}px ${UI_FONT}`;
    g.fillStyle = jump ? 'rgb(255,205,110)' : 'rgba(170,200,235,0.55)';
    if (jump) { g.shadowColor = 'rgba(255,170,40,0.9)'; g.shadowBlur = u * 4; }
    g.fillText(jump ? 'IN USE' : 'IDLE', rx, h * 0.755);
    g.shadowBlur = 0;

    // centre dial: speed ring, oxygen (left) and fuel (right) inside
    const dial = g.createRadialGradient(cx, cy, R * 0.2, cx, cy, R * 1.1);
    dial.addColorStop(0, 'rgba(10,18,34,0.95)'); dial.addColorStop(1, 'rgba(18,30,52,0.95)');
    g.beginPath(); g.arc(cx, cy, R * 1.08, 0, Math.PI * 2);
    g.fillStyle = dial; g.fill();
    g.strokeStyle = 'rgba(90,200,255,0.45)'; g.lineWidth = Math.max(1, u * 0.7); g.stroke();
    const A0 = Math.PI * 0.75, A1 = Math.PI * 2.25;          // 270 degrees, gap at the bottom
    arcGauge(g, cx, cy, R * 0.9, R * 0.17, A0, A1, 34, speed, i => speedColor(i / 33));
    const low = (n) => n <= 2;
    arcGauge(g, cx, cy, R * 0.6, R * 0.12, Math.PI * 0.62, Math.PI * 1.38, 10, oxy,
      () => low(oxy) ? 'rgb(255,80,70)' : 'rgb(80,190,255)');
    arcGauge(g, cx, cy, R * 0.6, R * 0.12, Math.PI * 0.38, -Math.PI * 0.38, 10, fuel,
      () => low(fuel) ? 'rgb(255,80,70)' : 'rgb(255,190,70)');
    label(g, 'O₂', cx - R * 0.24, cy - R * 0.05, R * 0.17, 'rgb(120,200,255)');
    label(g, 'FUEL', cx + R * 0.24, cy - R * 0.05, R * 0.13, 'rgb(255,200,100)');
    label(g, 'SPEED', cx, cy + R * 0.78, R * 0.15, dim);
    g.setTransform(1, 0, 0, 1, 0, 0);
  }

  return {
    show(on) { cv.style.display = on ? 'block' : 'none'; if (on) key = ''; },
    fade(o) { cv.style.opacity = o; },
    draw,
  };
}

// ---- runtime -------------------------------------------------------------
export function start(glCanvas) {
  const renderer = new THREE.WebGLRenderer({ canvas: glCanvas, antialias: true,
    powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 1.5));
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(55, 1, 0.05, 120);
  scene.fog = new THREE.Fog(0x000000, 30, 70);
  // studio reflections for the ship's paint (the road is unlit)
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  pmrem.dispose();
  scene.add(new THREE.AmbientLight(0xffffff, 0.3));
  const sun = new THREE.DirectionalLight(0xffffff, 1.8);
  sun.position.set(-2, 6, 4);
  scene.add(sun);

  const ship = buildShip();
  scene.add(ship);
  const glowTex = glowTexture();
  const shadow = new THREE.Mesh(new THREE.PlaneGeometry(0.9, 1.1),
    new THREE.MeshBasicMaterial({ map: glowTex, color: 0x000000, transparent: true,
      opacity: 0.55, depthWrite: false }));
  shadow.rotation.x = -Math.PI / 2;
  scene.add(shadow);
  const under = new THREE.Mesh(new THREE.PlaneGeometry(1.2, 1.6),
    new THREE.MeshBasicMaterial({ map: glowTex, color: 0x30e0ff, transparent: true,
      opacity: 0.25, blending: THREE.AdditiveBlending, depthWrite: false }));
  under.rotation.x = -Math.PI / 2;
  scene.add(under);

  // explosion: a burst of additive sparks
  const NSP = 160, spDir = new Float32Array(NSP * 3);
  for (let i = 0; i < NSP; i++) {
    const v = new THREE.Vector3().randomDirection().multiplyScalar(0.4 + Math.random());
    v.y = Math.abs(v.y); v.toArray(spDir, i * 3);
  }
  const spGeo = new THREE.BufferGeometry();
  spGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(NSP * 3), 3));
  const sparks = new THREE.Points(spGeo, new THREE.PointsMaterial({ color: 0xffa040,
    size: 0.12, map: glowTex, transparent: true, blending: THREE.AdditiveBlending,
    depthWrite: false }));
  sparks.frustumCulled = false;
  scene.add(sparks);

  // bloom; dropped automatically if the device can't keep up
  const target = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4 });
  const composer = new EffectComposer(renderer, target);
  composer.addPass(new RenderPass(scene, camera));
  const bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.4, 0.3, 0.95);
  composer.addPass(bloom);
  composer.addPass(new OutputPass());
  let useBloom = !/[?&]nobloom/.test(location.search);

  let road = null, roadKey = '', cells = null, rows = 0;
  let bgKey = '';
  const st = { prev: null, cur: null, tick: -1 };
  const panel = makePanel(glCanvas);
  const stats = { frames: 0, ema: 16, slow: 0, bloom: useBloom, active: false };
  window.__sr3d = stats;

  function resize() {
    const w = innerWidth, h = innerHeight;
    renderer.setSize(w, h, false);
    composer.setSize(w, h);
    // the original's lens on the 4:3 game picture (SDL logical size
    // 1920x1440, letterboxed): f = focal length in canvas pixels, c = the
    // horizon row. V = virtual image height centred on the horizon, of
    // which the canvas is a window.
    const sc = Math.min(w / 1920, h / 1440), pw = 1920 * sc, ph = 1440 * sc;
    const f = FOCAL * pw, c = (h - ph) / 2 + HORIZON * ph;
    const V = 2 * Math.max(c, h - c);
    camera.fov = THREE.MathUtils.radToDeg(2 * Math.atan(V / 2 / f));
    camera.aspect = w / V;
    camera.setViewOffset(w, V, 0, V / 2 - c, w, h);
    camera.updateProjectionMatrix();
    fitBackground();
  }
  function fitBackground() {
    const tex = scene.background;
    if (!tex || !tex.isTexture) return;
    const A = innerWidth / innerHeight, TA = 320 / (129 * 1.2);  // VGA pixels are 1.2 tall
    tex.repeat.set(1, 1); tex.offset.set(0, 0);
    if (A > TA) { tex.repeat.y = TA / A; tex.offset.y = (1 - tex.repeat.y) * 0.75; }
    else { tex.repeat.x = A / TA; tex.offset.x = (1 - tex.repeat.x) / 2; }
  }
  addEventListener('resize', resize);
  resize();

  function setBackground(s) {         // the original world backdrop
    const H = heap8(), px = s[F.pristine], gp = s[F.gpal];
    const c = document.createElement('canvas'); c.width = 320; c.height = 129;
    const g = c.getContext('2d'), img = g.createImageData(320, 129);
    let fr = 0, fg = 0, fb = 0;
    for (let i = 0; i < 320 * 129; i++) {
      const k = H[px + i] * 3;
      const r = H[gp + k] * 255 / 63, gg = H[gp + k + 1] * 255 / 63, b = H[gp + k + 2] * 255 / 63;
      img.data.set([r, gg, b, 255], i * 4);
      if (i >= 320 * 30 && i < 320 * 40) { fr += r; fg += gg; fb += b; }
    }
    g.putImageData(img, 0, 0);
    // HD background (web/shell.html) when loaded: its top 129 of 138 rows
    const hd = Module.hdbg && Module.hdimg;
    if (hd) {
      c.width = 1920; c.height = Math.round(1920 * 129 * 1.2 / 320);
      c.getContext('2d').drawImage(hd, 0, 0, hd.naturalWidth,
        hd.naturalHeight * 129 / 138, 0, 0, c.width, c.height);
    }
    if (scene.background && scene.background.dispose) scene.background.dispose();
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    scene.background = tex;
    scene.fog.color.setRGB(fr / 3200 / 255, fg / 3200 / 255, fb / 3200 / 255, THREE.SRGBColorSpace);
    fitBackground();
  }

  function frame(now) {
    requestAnimationFrame(frame);
    if (!Module._sr3d_poll) return;
    const p = Module._sr3d_poll() >> 2, s = heap32().subarray(p, p + 26);
    const active = !!Module.r3d && s[F.active] === 1;
    if (active !== stats.active) {
      glCanvas.style.display = active ? 'block' : 'none';
      panel.show(active);
      stats.active = active;
    }
    if (!active) return;

    // (re)build the level when the road changes
    const key = s[F.cells] + ':' + s[F.road];
    if (key !== roadKey) {
      roadKey = key; rows = s[F.rows];
      cells = new Uint16Array(heap8().buffer, s[F.cells], 500 * 7).slice();
      const pal = heap8().slice(s[F.pal], s[F.pal] + 72 * 3);
      if (road) { scene.remove(road); road.traverse(o => o.geometry && o.geometry.dispose()); }
      road = buildRoad(cells, rows, pal);
      scene.add(road);
      st.tick = -1;
    }
    const bkey = roadKey + (Module.hdbg && Module.hdimg ? Module.hdimg.src : '');
    if (bkey !== bgKey) { bgKey = bkey; setBackground(s); }

    // interpolate between the last two 36 Hz ticks for smooth 60+ fps
    const sample = { x: xw(s[F.x]), y: yw(s[F.y]), z: zw(s[F.z]), t: now };
    if (s[F.tick] !== st.tick) {
      const jump = st.cur == null || s[F.tick] < st.tick || s[F.tick] - st.tick > 3;
      st.prev = jump ? sample : st.cur;
      st.cur = sample; st.tick = s[F.tick];
    }
    const a = s[F.paused] ? 1 : Math.min(1, (now - st.cur.t) / TICK_MS);
    const L = (k) => st.prev[k] + (st.cur[k] - st.prev[k]) * a;
    const px = L('x'), py = L('y'), pz = L('z');

    const expl = s[F.expl];
    ship.visible = expl === 0;
    ship.position.set(px, py, pz);
    ship.rotation.z = THREE.MathUtils.clamp(-s[F.xvel] / 900, -0.45, 0.45);
    ship.rotation.x = s[F.tunnel] ? 0 : THREE.MathUtils.clamp(s[F.yvel] / 2500, -0.35, 0.35);
    const speed = s[F.speed] / 0x2aaa;
    const flick = 0.75 + 0.25 * Math.sin(now * 0.05);
    for (const f of ship.userData.flames) f.scale.set(1, 0.12 + speed * 0.6 * flick, 1);

    const gy = groundAt(cells, rows, px, pz, py);
    shadow.visible = under.visible = ship.visible && gy != null && !s[F.tunnel];
    if (gy != null) {
      const h = Math.max(0, py - gy);
      shadow.position.set(px, gy + 0.005, pz);
      shadow.material.opacity = 0.55 / (1 + h * 2);
      under.position.set(px, gy + 0.01, pz);
      under.material.opacity = 0.25 / (1 + h * 3);
    }

    sparks.visible = expl > 0;
    if (expl > 0) {
      const k = expl / 6, pos = spGeo.attributes.position;
      for (let i = 0; i < NSP; i++)
        pos.setXYZ(i, px + spDir[i * 3] * k, py + spDir[i * 3 + 1] * k - 0.04 * k * k,
          pz + spDir[i * 3 + 2] * k);
      pos.needsUpdate = true;
      sparks.material.opacity = Math.max(0, 1 - expl / 45);
    }

    // fixed camera, as in the original: follows the ship along the road
    // only, never turns, rises or swings sideways
    camera.position.set(0, CAM_H, pz + CAM_BACK);
    camera.lookAt(0, CAM_H, pz - 10);

    panel.draw(Array.from(s.subarray(F.hud, F.hud + 6)));
    panel.fade(s[F.fade] / 100);
    glCanvas.style.opacity = s[F.fade] / 100;
    if (useBloom) composer.render(); else renderer.render(scene, camera);

    // drop bloom if frames run long (>30 ms average over ~2 s)
    const dt = stats.last ? now - stats.last : 16;
    stats.last = now; stats.frames++;
    stats.ema += (Math.min(dt, 100) - stats.ema) * 0.05;
    if (useBloom && stats.frames > 120 && stats.ema > 30 && !/[?&]keepbloom/.test(location.search)) {
      useBloom = false; stats.bloom = false;
      console.warn('sr3d: bloom off (slow frames)');
    }
  }
  requestAnimationFrame(frame);
  Module.r3d = true;
}
