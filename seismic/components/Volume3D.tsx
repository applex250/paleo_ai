// 三维体视图（docs/seismic-facies-plan.md §11，移植自 PaleolithoSystem Volume3D.tsx）：
// 三张正交可拖动切片（主测线/联络测线/时间切片）+ 测网线框 + 任意折线「帷幕剖面」。
// ① 切片纹理为单通道 R8 归一索引 + 片元着色器查 256×1 LUT——换色标只重烘 LUT 纹理
//   （零网络请求、零切片数据重传），拖动切片才取数；
// ② 帷幕剖面：沿折线逐段立 PlaneGeometry 条带贴 path_section 纹理对应列区间。
// three.js 为本功能显式引入的第三方依赖（manualChunks 独立 chunk）。
import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { bakeLut, CMAP_LABELS, CMAP_SIGNED, toIndexR8 } from '../colormaps';
import type { SeismicInfo, SeismicPanelData } from '../types';
import { fetchSeismicBin } from '../../services/seismic';

const TY_SCALE = 0.45; // 纵向像素缩放（901 样点 → ~405 单位，观感接近主流软件）

interface Dims {
  nx: number;
  nz: number;
  ns: number;
  il0: number;
  il1: number;
  xl0: number;
  xl1: number;
  t0: number;
  t1: number;
  dt: number;
}

interface SliceRefs {
  scene: THREE.Scene;
  renderer: THREE.WebGLRenderer;
  camera: THREE.PerspectiveCamera;
  controls: OrbitControls;
  planes: { il: THREE.Mesh; xl: THREE.Mesh; t: THREE.Mesh };
  lutTex: THREE.DataTexture; // 共享 256×1 LUT（三切片 + 帷幕同用）
  curtain: THREE.Group | null; // 折线帷幕（段平面 + 顶部指引线）
  raf: number;
}

/* ---- ① R8 索引纹理 + LUT 着色 ---- */

const SLICE_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

/** 片元：索引纹理取 0..1 归一值 → 查 256×1 LUT。uFlipU 复刻 repeat.x=-1 的 U 翻转（联络测线）；uReady=0 时输出占位底色。 */
const SLICE_FRAG = /* glsl */ `
uniform sampler2D uIndex;
uniform sampler2D uLut;
uniform float uFlipU;
uniform float uReady;
varying vec2 vUv;
void main() {
  if (uReady < 0.5) { gl_FragColor = vec4(0.133, 0.173, 0.220, 1.0); return; }
  float u = uFlipU > 0.5 ? 1.0 - vUv.x : vUv.x;
  float idx = texture2D(uIndex, vec2(u, vUv.y)).r;
  gl_FragColor = texture2D(uLut, vec2(idx, 0.5));
}`;

function makeLutTexture(signed: boolean, cmap: string): THREE.DataTexture {
  const tex = new THREE.DataTexture(bakeLut(signed, cmap), 256, 1, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

/** 换色标唯一动作：重烘 LUT 字节并标脏——不触碰索引纹理，更无任何网络请求。 */
function updateLutTexture(tex: THREE.DataTexture, signed: boolean, cmap: string): void {
  (tex.image.data as Uint8Array).set(bakeLut(signed, cmap));
  tex.needsUpdate = true;
}

function makeIndexTexture(p: SeismicPanelData): THREE.DataTexture {
  const { data, width, height } = toIndexR8(p);
  const tex = new THREE.DataTexture(data, width, height, THREE.RedFormat, THREE.UnsignedByteType);
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.unpackAlignment = 1; // R8 行宽非 4 倍数时必须按字节对齐
  tex.needsUpdate = true;
  return tex;
}

function makeSliceMaterial(lut: THREE.DataTexture, flipU = false): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uIndex: { value: null },
      uLut: { value: lut },
      uFlipU: { value: flipU ? 1 : 0 },
      uReady: { value: 0 },
    },
    vertexShader: SLICE_VERT,
    fragmentShader: SLICE_FRAG,
    side: THREE.DoubleSide,
  });
}

/** 新面板数据到达：替换索引纹理（共享 LUT 不动）。 */
function applyPanel(plane: THREE.Mesh, p: SeismicPanelData): void {
  const m = plane.material as THREE.ShaderMaterial;
  (m.uniforms.uIndex.value as THREE.Texture | null)?.dispose();
  m.uniforms.uIndex.value = makeIndexTexture(p);
  m.uniforms.uReady.value = 1;
}

function disposeSliceMaterial(m: THREE.ShaderMaterial): void {
  (m.uniforms.uIndex.value as THREE.Texture | null)?.dispose();
  m.dispose(); // 共享 LUT 纹理由持有方统一释放
}

/* ---- ② 折线帷幕 ---- */

/** 沿折线各段立 PlaneGeometry 条带：段起止按路径点 il/xl 摆放，UV 取 path_section 纹理对应列区间。 */
function buildCurtain(
  dims: Dims,
  pts: Array<[number, number]>,
  p: SeismicPanelData,
  lut: THREE.DataTexture,
): THREE.Group {
  const TY = dims.ns * TY_SCALE;
  const group = new THREE.Group();
  const mat = makeSliceMaterial(lut, false);
  mat.uniforms.uIndex.value = makeIndexTexture(p);
  mat.uniforms.uReady.value = 1;

  const colIl = (p.headers.get('X-Cols-Il') ?? '').split(',').map(Number);
  const colXl = (p.headers.get('X-Cols-Xl') ?? '').split(',').map(Number);
  const n = Math.min(colIl.length, colXl.length, p.cols);
  // 每个路径点最近的纹理列（单调向前搜索，与后端逐段采样的列序一致）
  let from = 0;
  const wpCol = pts.map(([il, xl]) => {
    let best = from;
    let bd = Infinity;
    for (let j = from; j < n; j++) {
      const d = (colIl[j] - il) ** 2 + (colXl[j] - xl) ** 2;
      if (d < bd) {
        bd = d;
        best = j;
      }
    }
    from = best;
    return best;
  });

  for (let k = 0; k + 1 < pts.length; k++) {
    const [ilA, xlA] = pts[k];
    const [ilB, xlB] = pts[k + 1];
    const x0 = xlA - dims.xl0;
    const z0 = ilA - dims.il0;
    const x1 = xlB - dims.xl0;
    const z1 = ilB - dims.il0;
    const len = Math.hypot(x1 - x0, z1 - z0);
    const c0 = wpCol[k];
    const c1 = wpCol[k + 1];
    if (len < 1e-3 || c1 <= c0) continue;
    const geo = new THREE.PlaneGeometry(len, TY);
    // U 重映射到该段列区间（半像素居中，列心对齐）
    const u0 = (c0 + 0.5) / p.cols;
    const u1 = (c1 + 0.5) / p.cols;
    const uv = geo.attributes.uv as THREE.BufferAttribute;
    for (let i = 0; i < uv.count; i++) uv.setX(i, u0 + uv.getX(i) * (u1 - u0));
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set((x0 + x1) / 2, -TY / 2, (z0 + z1) / 2);
    // 平面局部 +X 旋至段方向：Ry(θ) 把 +X 映到 (cosθ, 0, -sinθ)
    mesh.rotation.y = Math.atan2(-(z1 - z0), x1 - x0);
    group.add(mesh);
  }
  // 顶部洋红指引线：标示帷幕在测网面上的走向
  const lineGeo = new THREE.BufferGeometry().setFromPoints(
    pts.map(([il, xl]) => new THREE.Vector3(xl - dims.xl0, 4, il - dims.il0)),
  );
  group.add(new THREE.Line(lineGeo, new THREE.LineBasicMaterial({ color: '#d24bd2' })));
  return group;
}

function disposeCurtain(r: SliceRefs | null): void {
  if (!r?.curtain) return;
  r.scene.remove(r.curtain);
  const mats = new Set<THREE.Material>();
  r.curtain.traverse((obj) => {
    const o = obj as THREE.Mesh;
    if (o.geometry) o.geometry.dispose();
    if (o.material) mats.add(o.material as THREE.Material);
  });
  mats.forEach((m) => {
    const sm = m as THREE.ShaderMaterial;
    if (sm.uniforms?.uIndex) disposeSliceMaterial(sm);
    else m.dispose();
  });
  r.curtain = null;
}

function makeTextSprite(text: string, color = '#dfe7ee', px = 26): THREE.Sprite {
  const cv = document.createElement('canvas');
  cv.width = 256;
  cv.height = 48;
  const ctx = cv.getContext('2d')!;
  ctx.font = `${px}px -apple-system, sans-serif`;
  ctx.fillStyle = color;
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 6, 24);
  const tex = new THREE.CanvasTexture(cv);
  const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false }));
  sp.scale.set(64, 12, 1);
  return sp;
}

interface Volume3DProps {
  /** SEG-Y 数据集文件名（file_dataset dizhen）。 */
  name: string;
  info: SeismicInfo;
  /** 从二维剖面带入的初始切片位置。 */
  initial?: { il?: number; xl?: number };
  /** 任意折线（帷幕剖面数据源；null = 不显示帷幕）。 */
  pathPts?: Array<[number, number]> | null;
}

export default function Volume3D({ name, info, initial, pathPts = null }: Volume3DProps) {
  const mountRef = useRef<HTMLDivElement>(null);
  const refs = useRef<SliceRefs | null>(null);
  const [dims, setDims] = useState<Dims | null>(null);
  const [ilPos, setIlPos] = useState(0);
  const [xlPos, setXlPos] = useState(0);
  const [tPos, setTPos] = useState(0);
  const [show, setShow] = useState({ il: true, xl: true, t: true });
  const [cmap, setCmap] = useState<string>('grayS');
  const cmapRef = useRef(cmap);
  cmapRef.current = cmap;
  const [busy, setBusy] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const debounce = useRef<Record<string, number>>({});
  const [showCurtain, setShowCurtain] = useState(true);
  const showCurtainRef = useRef(showCurtain);
  showCurtainRef.current = showCurtain;

  // 测网维度（由 /info 初始化）
  useEffect(() => {
    const d: Dims = {
      il0: info.ilines[0],
      il1: info.ilines[1],
      xl0: info.xlines[0],
      xl1: info.xlines[1],
      t0: info.t_range_ms[0],
      t1: info.t_range_ms[1],
      dt: info.dt_ms,
      nx: info.xlines[1] - info.xlines[0] + 1,
      nz: info.ilines[1] - info.ilines[0] + 1,
      ns: info.n_samples,
    };
    setDims(d);
    const clamp = (v: number, lo: number, hi: number): number => Math.min(Math.max(v, lo), hi);
    setIlPos(
      initial?.il !== undefined
        ? clamp(Math.round(initial.il), d.il0, d.il1)
        : Math.round((d.il0 + d.il1) / 2),
    );
    setXlPos(
      initial?.xl !== undefined
        ? clamp(Math.round(initial.xl), d.xl0, d.xl1)
        : Math.round((d.xl0 + d.xl1) / 2),
    );
    setTPos(Math.round((d.t0 + d.t1) / 2));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [info]);

  // 场景初始化
  useEffect(() => {
    const el = mountRef.current;
    if (!el || !dims || refs.current) return;
    const { nx, nz, ns } = dims;
    const TY = ns * TY_SCALE;
    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#10151c');
    const camera = new THREE.PerspectiveCamera(45, el.clientWidth / el.clientHeight, 1, 20000);
    camera.position.set(nx * 1.15, TY * 0.55, nz * 1.9);
    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(window.devicePixelRatio);
    renderer.setSize(el.clientWidth, el.clientHeight);
    el.appendChild(renderer.domElement);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.target.set(nx / 2, -TY / 2, nz / 2);
    controls.update();

    // 测网线框 + 轴标注
    const box = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(nx, TY, nz)),
      new THREE.LineBasicMaterial({ color: '#4b647d' }),
    );
    box.position.set(nx / 2, -TY / 2, nz / 2);
    scene.add(box);
    const lb1 = makeTextSprite(`XL ${dims.xl0}→${dims.xl1}`);
    lb1.position.set(nx / 2, 14, -8);
    scene.add(lb1);
    const lb2 = makeTextSprite(`IL ${dims.il0}→${dims.il1}`);
    lb2.position.set(-10, 14, nz / 2);
    scene.add(lb2);
    const lb3 = makeTextSprite(`TWT ${dims.t0}–${dims.t1} ms`);
    lb3.position.set(-10, -TY / 2, -8);
    scene.add(lb3);

    // 三张切片（R8 索引纹理待数据到达，uReady=0 前显占位底色）
    const lutTex = makeLutTexture(true, cmapRef.current);
    const ilPlane = new THREE.Mesh(new THREE.PlaneGeometry(nx, TY), makeSliceMaterial(lutTex));
    ilPlane.position.set(nx / 2, -TY / 2, nz / 2);
    // 局部 +X 经 rotation.y=-90° 指向世界 -Z：U 翻转使 il 递增沿 +Z（uFlipU）
    const xlPlane = new THREE.Mesh(new THREE.PlaneGeometry(nz, TY), makeSliceMaterial(lutTex, true));
    xlPlane.rotation.y = -Math.PI / 2;
    xlPlane.position.set(nx / 2, -TY / 2, nz / 2);
    const tPlane = new THREE.Mesh(new THREE.PlaneGeometry(nx, nz), makeSliceMaterial(lutTex));
    tPlane.rotation.x = -Math.PI / 2;
    tPlane.position.set(nx / 2, -TY / 2, nz / 2);
    scene.add(ilPlane, xlPlane, tPlane);

    const r: SliceRefs = {
      scene,
      renderer,
      camera,
      controls,
      planes: { il: ilPlane, xl: xlPlane, t: tPlane },
      lutTex,
      curtain: null,
      raf: 0,
    };
    refs.current = r;
    const loop = (): void => {
      r.raf = requestAnimationFrame(loop);
      controls.update();
      renderer.render(scene, camera);
    };
    loop();

    // 按住切片面直接拖动（沿其法向轴）；松手恢复轨道旋转
    const ray = new THREE.Raycaster();
    const ndc = new THREE.Vector2();
    const dragPlane = new THREE.Plane();
    const hit = new THREE.Vector3();
    let dragging: 'il' | 'xl' | 't' | null = null;
    const toNdc = (ev: PointerEvent): void => {
      const rect = renderer.domElement.getBoundingClientRect();
      ndc.set(
        ((ev.clientX - rect.left) / rect.width) * 2 - 1,
        -((ev.clientY - rect.top) / rect.height) * 2 + 1,
      );
    };
    const onDown = (ev: PointerEvent): void => {
      toNdc(ev);
      ray.setFromCamera(ndc, camera);
      const targets = [ilPlane, xlPlane, tPlane].filter((p) => p.visible);
      const hits = ray.intersectObjects(targets, false);
      if (!hits.length) return;
      const obj = hits[0].object;
      dragging = obj === ilPlane ? 'il' : obj === xlPlane ? 'xl' : 't';
      controls.enabled = false;
      // 拖动参考面：过命中点、面向相机（保证任意视角可解）
      const nrm = new THREE.Vector3();
      camera.getWorldDirection(nrm);
      dragPlane.setFromNormalAndCoplanarPoint(nrm, hits[0].point);
      renderer.domElement.setPointerCapture(ev.pointerId);
    };
    const onMove = (ev: PointerEvent): void => {
      if (!dragging) return;
      toNdc(ev);
      ray.setFromCamera(ndc, camera);
      if (!ray.ray.intersectPlane(dragPlane, hit)) return;
      if (dragging === 'il') {
        const v = Math.min(Math.max(Math.round(hit.z + dims.il0), dims.il0), dims.il1);
        ilPlane.position.z = v - dims.il0;
        setIlPos(v);
      } else if (dragging === 'xl') {
        const v = Math.min(Math.max(Math.round(hit.x + dims.xl0), dims.xl0), dims.xl1);
        xlPlane.position.x = v - dims.xl0;
        setXlPos(v);
      } else {
        const frac = Math.min(Math.max(-hit.y / TY, 0), 1);
        const step = Math.max(dims.dt, 1);
        const v = Math.round((dims.t0 + frac * (dims.t1 - dims.t0)) / step) * step;
        tPlane.position.y = -frac * TY;
        setTPos(v);
      }
    };
    const onUp = (): void => {
      dragging = null;
      controls.enabled = true;
    };
    renderer.domElement.addEventListener('pointerdown', onDown);
    renderer.domElement.addEventListener('pointermove', onMove);
    renderer.domElement.addEventListener('pointerup', onUp);

    const ro = new ResizeObserver(() => {
      camera.aspect = el.clientWidth / el.clientHeight;
      camera.updateProjectionMatrix();
      renderer.setSize(el.clientWidth, el.clientHeight);
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      renderer.domElement.removeEventListener('pointerdown', onDown);
      renderer.domElement.removeEventListener('pointermove', onMove);
      renderer.domElement.removeEventListener('pointerup', onUp);
      cancelAnimationFrame(r.raf);
      disposeCurtain(r);
      for (const p of [ilPlane, xlPlane, tPlane]) {
        disposeSliceMaterial(p.material as THREE.ShaderMaterial);
        p.geometry.dispose();
      }
      lutTex.dispose();
      controls.dispose();
      renderer.dispose();
      el.removeChild(renderer.domElement);
      refs.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dims]);

  // 切片数据加载（250ms 去抖）。仅位置变化取数；色标不参与——换色标只重烘 LUT。
  const loadSlice = (kind: 'il' | 'xl' | 't', pos: number): void => {
    if (!dims || !refs.current) return;
    window.clearTimeout(debounce.current[kind]);
    debounce.current[kind] = window.setTimeout(async () => {
      const r = refs.current;
      if (!r) return;
      setBusy((b) => b + 1);
      try {
        const q = `name=${encodeURIComponent(name)}`;
        if (kind === 'il') {
          const p = await fetchSeismicBin(`/api/seismic/section.bin?${q}&il=${pos}`);
          applyPanel(r.planes.il, p);
          r.planes.il.position.z = pos - dims.il0;
        } else if (kind === 'xl') {
          const p = await fetchSeismicBin(`/api/seismic/section.bin?${q}&xl=${pos}`);
          applyPanel(r.planes.xl, p); // U 翻转在材质 uFlipU，数据原样上传
          r.planes.xl.position.x = pos - dims.xl0;
        } else {
          const p = await fetchSeismicBin(`/api/seismic/timeslice.bin?${q}&tMs=${pos}`);
          // rows=il；rotation.x=-90° 后局部 +V 指向世界 +Z，恰与 il 递增一致
          applyPanel(r.planes.t, p);
          r.planes.t.position.y = -((pos - dims.t0) / (dims.t1 - dims.t0)) * dims.ns * TY_SCALE;
        }
        setError(null);
      } catch (e) {
        setError(String(e));
      } finally {
        setBusy((b) => b - 1);
      }
    }, 250);
  };

  /* eslint-disable react-hooks/exhaustive-deps */
  useEffect(() => {
    loadSlice('il', ilPos);
  }, [ilPos, dims, name]);
  useEffect(() => {
    loadSlice('xl', xlPos);
  }, [xlPos, dims, name]);
  useEffect(() => {
    loadSlice('t', tPos);
  }, [tPos, dims, name]);
  /* eslint-enable react-hooks/exhaustive-deps */

  // 换色标零卡顿：只重烘共享 256×1 LUT 纹理（零网络零重传）
  useEffect(() => {
    const r = refs.current;
    if (r) updateLutTexture(r.lutTex, true, cmap);
  }, [cmap, dims]);

  useEffect(() => {
    const r = refs.current;
    if (!r) return;
    r.planes.il.visible = show.il;
    r.planes.xl.visible = show.xl;
    r.planes.t.visible = show.t;
  }, [show]);

  // 帷幕构建：路径或场景变化才取数并重建；开关只切 visible（不重建不取数）
  useEffect(() => {
    if (!dims || !pathPts || pathPts.length < 2 || !refs.current) return;
    let alive = true;
    setBusy((b) => b + 1);
    fetchSeismicBin(
      `/api/seismic/path_section.bin?name=${encodeURIComponent(name)}&points=${pathPts
        .map((p) => p.join(','))
        .join(';')}`,
    )
      .then((p) => {
        const r = refs.current;
        if (!alive || !r) return;
        disposeCurtain(r);
        r.curtain = buildCurtain(dims, pathPts, p, r.lutTex);
        r.curtain.visible = showCurtainRef.current;
        r.scene.add(r.curtain);
        setError(null);
      })
      .catch((e) => {
        if (alive) setError(String(e));
      })
      .finally(() => {
        if (alive) setBusy((b) => b - 1);
      });
    return () => {
      alive = false;
      disposeCurtain(refs.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dims, pathPts, name]);

  useEffect(() => {
    const r = refs.current;
    if (r?.curtain) r.curtain.visible = showCurtain;
  }, [showCurtain]);

  const resetCamera = (): void => {
    const r = refs.current;
    if (!r || !dims) return;
    const TY = dims.ns * TY_SCALE;
    r.camera.position.set(dims.nx * 1.15, TY * 0.55, dims.nz * 1.9);
    r.controls.target.set(dims.nx / 2, -TY / 2, dims.nz / 2);
    r.controls.update();
  };

  const labelCls = 'flex items-center gap-1.5 text-xs text-stone-300 whitespace-nowrap';
  const checkCls = 'accent-oil-gold';

  return (
    <div className="flex flex-col h-full min-h-0">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2 bg-slate-900/60 border-b border-stone-700 text-xs">
        <label className={labelCls}>
          <input type="checkbox" className={checkCls} checked={show.il}
            onChange={(e) => setShow((s) => ({ ...s, il: e.target.checked }))} />
          主测线 {ilPos}
          {dims && (
            <input type="range" className="w-28" min={dims.il0} max={dims.il1} value={ilPos}
              onChange={(e) => setIlPos(Number(e.target.value))} />
          )}
        </label>
        <label className={labelCls}>
          <input type="checkbox" className={checkCls} checked={show.xl}
            onChange={(e) => setShow((s) => ({ ...s, xl: e.target.checked }))} />
          联络测线 {xlPos}
          {dims && (
            <input type="range" className="w-28" min={dims.xl0} max={dims.xl1} value={xlPos}
              onChange={(e) => setXlPos(Number(e.target.value))} />
          )}
        </label>
        <label className={labelCls}>
          <input type="checkbox" className={checkCls} checked={show.t}
            onChange={(e) => setShow((s) => ({ ...s, t: e.target.checked }))} />
          时间切片 {tPos} ms
          {dims && (
            <input type="range" className="w-28" min={dims.t0} max={dims.t1}
              step={Math.max(dims.dt, 1)} value={tPos}
              onChange={(e) => setTPos(Number(e.target.value))} />
          )}
        </label>
        {pathPts && pathPts.length >= 2 && (
          <label className={labelCls}>
            <input type="checkbox" className={checkCls} checked={showCurtain}
              onChange={(e) => setShowCurtain(e.target.checked)} />
            任意测线帷幕 · {pathPts.length} 路径点
          </label>
        )}
        <select className="rounded bg-slate-800 border border-stone-600 px-1.5 py-1 text-stone-200" value={cmap}
          onChange={(e) => setCmap(e.target.value)} title="配色">
          {CMAP_SIGNED.map((c) => (
            <option key={c} value={c}>{CMAP_LABELS[c]}</option>
          ))}
        </select>
        <button type="button" className="rounded border border-stone-600 px-2 py-1 hover:bg-slate-700 text-stone-200"
          onClick={resetCamera}>复位视角</button>
        {busy > 0 && <span className="text-oil-gold">切片加载中…</span>}
        {error && <span className="text-red-400">{error}</span>}
        <span className="text-stone-500 ml-auto hidden lg:inline">
          按住切片面可直接拖动；空白处拖动旋转 · 滚轮缩放 · 右键平移；滑杆可精确定位
        </span>
      </div>
      <div className="flex-1 min-h-0 relative" ref={mountRef} />
    </div>
  );
}
