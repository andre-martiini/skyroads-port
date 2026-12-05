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

// sr3d_poll() field order (main_sdl.c)
const F = { active: 0, cells: 1, rows: 2, pal: 3, road: 4, tick: 5, x: 6, y: 7,
  z: 8, expl: 9, end: 10, fade: 11, pristine: 12, gpal: 13, tunnel: 14,
  speed: 15, xvel: 16, yvel: 17, paused: 18 };

// World units: one road column = 1. Heights use the original's screen
// scale (a column is ~30 px wide at the ship row), so a half block is
// 20 px = 0.67 high. ROW is the length of one grid row.
const VY = 1 / 30, ROW = 1.7, HALF = 20 * VY, FULL = 40 * VY, SLAB = 7 * VY;
// Tunnel bore. Collision (sr_tun_inner in play.c) lets the ship's base rise
// only to y=0x2a00 (0.13) at the centre, so the arch is kept low enough that
// the ship (0.12 tall) touching it looks like hitting the ceiling.
const ARCH_W = 0.33, ARCH_H = 0.3;
const TICK_MS = 1000 * 6628 * 5 / 1193182;   // 36.0036 Hz game tick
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
  return new THREE.Color().setHSL(hsl.h, Math.min(1, hsl.s * 1.3 + 0.2),
    Math.min(0.8, hsl.l * 0.6 + 0.45));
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
      // colour > 1 so the bloom pass picks out the edges (HDR target)
      new THREE.LineBasicMaterial({ vertexColors: true, color: new THREE.Color(2.2, 2.2, 2.2) })));
  }
  solids.forEach(g => g.dispose()); lines.forEach(g => g.dispose());
  return group;
}

// is there a tunnel roof over column x of the row at z?
function roofed(cells, rows, wx, wz) {
  const r = Math.floor(-wz / ROW), c = Math.floor(wx + 3.5);
  if (r < 0 || r >= rows || c < 0 || c > 6) return false;
  const shape = (cells[r * 7 + c] >> 8) & 0xf;
  return shape === 1 || shape === 3 || shape === 5;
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
function buildShip() {
  const ship = new THREE.Group();
  const hull = new THREE.Shape();   // top view, nose towards -z
  hull.moveTo(0, -0.5); hull.lineTo(0.16, -0.18); hull.lineTo(0.3, 0.2);
  hull.lineTo(0.3, 0.36); hull.lineTo(-0.3, 0.36); hull.lineTo(-0.3, 0.2);
  hull.lineTo(-0.16, -0.18); hull.closePath();
  const hg = new THREE.ExtrudeGeometry(hull, { depth: 0.1, bevelEnabled: true,
    bevelThickness: 0.03, bevelSize: 0.03, bevelSegments: 2 });
  hg.rotateX(Math.PI / 2); hg.translate(0, 0.14, 0);
  const metal = new THREE.MeshStandardMaterial({ color: 0xb8c4d6, metalness: 0.6, roughness: 0.3 });
  ship.add(new THREE.Mesh(hg, metal));
  const cockpit = new THREE.Mesh(new THREE.SphereGeometry(0.11, 16, 10),
    new THREE.MeshStandardMaterial({ color: 0x1a4cff, emissive: 0x0a2a90, metalness: 0.2, roughness: 0.1 }));
  cockpit.scale.set(1, 0.6, 1.9); cockpit.position.set(0, 0.16, -0.05);
  ship.add(cockpit);
  const stripe = new THREE.MeshBasicMaterial({ color: 0x40f0ff });
  for (const sx of [-1, 1]) {
    const s = new THREE.Mesh(new THREE.BoxGeometry(0.02, 0.02, 0.42), stripe);
    s.position.set(sx * 0.2, 0.15, 0.1); s.rotation.y = sx * 0.33;
    ship.add(s);
  }
  const flameMat = new THREE.MeshBasicMaterial({ color: 0xff8a2a, transparent: true,
    opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false });
  const flames = [];
  for (const sx of [-0.17, 0.17]) {
    const nozzle = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.07, 0.08, 12),
      new THREE.MeshStandardMaterial({ color: 0x333a44, emissive: 0x552200 }));
    nozzle.rotation.x = Math.PI / 2; nozzle.position.set(sx, 0.09, 0.4);
    ship.add(nozzle);
    const f = new THREE.Mesh(new THREE.ConeGeometry(0.05, 1, 10), flameMat);
    f.geometry.translate(0, -0.5, 0); f.rotation.x = -Math.PI / 2;
    f.position.set(sx, 0.09, 0.44);
    ship.add(f); flames.push(f);
  }
  ship.userData.flames = flames;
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

// ---- runtime -------------------------------------------------------------
export function start(glCanvas) {
  const renderer = new THREE.WebGLRenderer({ canvas: glCanvas, antialias: true,
    powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 1.5));
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(55, 1, 0.05, 120);
  scene.fog = new THREE.Fog(0x000000, 30, 70);
  scene.add(new THREE.AmbientLight(0xffffff, 0.8));
  const sun = new THREE.DirectionalLight(0xffffff, 2.2);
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
      opacity: 0.5, blending: THREE.AdditiveBlending, depthWrite: false }));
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
  const bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.9, 0.4, 0.9);
  composer.addPass(bloom);
  composer.addPass(new OutputPass());
  let useBloom = !/[?&]nobloom/.test(location.search);

  let road = null, roadKey = '', cells = null, rows = 0;
  let bgKey = '';
  const st = { prev: null, cur: null, tick: -1 };
  const cam = { x: 0, y: 1, fov: 55, init: false };
  const stats = { frames: 0, ema: 16, slow: 0, bloom: useBloom, active: false };
  window.__sr3d = stats;

  function resize() {
    const w = innerWidth, h = innerHeight;
    renderer.setSize(w, h, false);
    composer.setSize(w, h);
    // frame the view on the screen area above the dashboard: the game
    // picture is 4:3 letterboxed (SDL logical size 1920x1440) and the
    // dashboard starts at picture row 129 of 200. V = virtual image height
    // the field of view spans, c = where its centre sits on the canvas.
    const sc = Math.min(w / 1920, h / 1440);
    const dashTop = (h - 1440 * sc) / 2 + 1440 * sc * 129 / 200;
    const V = Math.min(h, dashTop * 1.55), c = dashTop * 0.38;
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
    const p = Module._sr3d_poll() >> 2, s = heap32().subarray(p, p + 20);
    const active = !!Module.r3d && s[F.active] === 1;
    if (active !== stats.active) {
      glCanvas.style.display = active ? 'block' : 'none';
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
      st.tick = -1; cam.init = false;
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
    for (const f of ship.userData.flames) f.scale.set(1, 0.15 + speed * 0.9 * flick, 1);

    const gy = groundAt(cells, rows, px, pz, py);
    shadow.visible = under.visible = ship.visible && gy != null && !s[F.tunnel];
    if (gy != null) {
      const h = Math.max(0, py - gy);
      shadow.position.set(px, gy + 0.005, pz);
      shadow.material.opacity = 0.55 / (1 + h * 2);
      under.position.set(px, gy + 0.01, pz);
      under.material.opacity = 0.5 / (1 + h * 3);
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

    // chase camera: eases sideways, widens with speed
    // dips into the bore when a tunnel is around the ship
    // (only at bore height: riding on top of a bored block keeps it high)
    const low = s[F.tunnel] || (py < ARCH_H &&
      [-ROW, 0, ROW, 2 * ROW].some(o => roofed(cells, rows, px, pz + o)));
    const tx = low ? px : px * 0.7, ty = low ? 0.2 : Math.max(0, py) * 0.6 + 1.25;
    if (!cam.init) { cam.x = tx; cam.y = ty; cam.init = true; }
    cam.x += (tx - cam.x) * (low ? 0.3 : 0.12); cam.y += (ty - cam.y) * (low ? 0.25 : 0.08);
    camera.position.set(cam.x, cam.y, pz + 3.6);
    camera.lookAt(px * 0.85 + (cam.x - tx) * 0.3, Math.max(0, py) * 0.5 + (low ? 0.15 : 0.45), pz - 6);
    const fov = 55 + speed * 12;
    if (Math.abs(fov - camera.fov) > 0.05) { camera.fov += (fov - camera.fov) * 0.1; camera.updateProjectionMatrix(); }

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
