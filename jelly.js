/*
 * Žele floristika: jelly cake canvas engine.
 * Vanilla ES2020, no dependencies. Exposes window.JellyCake.
 *
 *   const cake = JellyCake.create(canvas, { reducedMotion, getSlot, onInject });
 *   cake.setFlower(type) | setBase(base) | injectRandom() | reset() | getCount() | relayout() | destroy()
 *
 * Coordinates: the jelly is drawn in a "local" frame centred on the cake (CSS px), deformed by a
 * global squash matrix plus modal outline springs. Flowers and leaves are "items" built from "units"
 * (petals, strand bundles, ...). Finished units are baked into a per-item offscreen sprite; only units
 * that are still growing are drawn live each frame.
 */
(function (root) {
  'use strict';

  const TAU = Math.PI * 2;

  const FLOWER_COLORS = Object.freeze({ peony: '#F5A12B', rose: '#EFE2B4', dandelion: '#F2C20A', daisy: '#FFFFFF' });
  const BASE_COLORS = Object.freeze({ amber: '#E9C23C', clear: '#E9EFE9', pink: '#EE97AE', dark: '#3A2216' });
  const FLOWER_TYPES = ['peony', 'rose', 'dandelion', 'daisy'];

  /* ------------------------------------------------------------------ utilities */

  function hex(h) {
    const n = parseInt(h.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
  }
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const lerp = (a, b, t) => a + (b - a) * t;
  const smooth = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));
  const easeOutCubic = (t) => (t >= 1 ? 1 : 1 - (1 - t) * (1 - t) * (1 - t));
  const easeInOut = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
  const easeOutBack = (t, s) => {
    if (t >= 1) return 1;
    const c = s == null ? 1.5 : s;
    const u = t - 1;
    return 1 + (c + 1) * u * u * u + c * u * u;
  };
  function mix(a, b, t) {
    return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t), lerp(a[3] == null ? 1 : a[3], b[3] == null ? 1 : b[3], t)];
  }
  function shade(c, k) { // k<0 darker, k>0 lighter
    return k < 0 ? mix(c, [0, 0, 0, c[3]], -k) : mix(c, [255, 255, 255, c[3]], k);
  }
  function css(c, a) {
    const al = a == null ? (c[3] == null ? 1 : c[3]) : a;
    return 'rgba(' + Math.round(c[0]) + ',' + Math.round(c[1]) + ',' + Math.round(c[2]) + ',' + clamp(al, 0, 1).toFixed(3) + ')';
  }
  function rng(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function mkCanvas(w, h) {
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.ceil(w));
    c.height = Math.max(1, Math.ceil(h));
    return c;
  }
  function tracePts(ctx, pts) {
    ctx.moveTo(pts[0], pts[1]);
    for (let i = 2; i < pts.length; i += 2) ctx.lineTo(pts[i], pts[i + 1]);
    ctx.closePath();
  }
  function tracePolyline(ctx, pts) {
    ctx.moveTo(pts[0], pts[1]);
    for (let i = 2; i < pts.length; i += 2) ctx.lineTo(pts[i], pts[i + 1]);
  }

  /* ------------------------------------------------------------------ palettes */

  const BASES = {
    amber: { body: [236, 196, 58, 0.55], rim: hex('#C79A18'), glow: hex('#FFE9A0') },
    clear: { body: [236, 242, 236, 0.40], rim: hex('#AEB8AC'), glow: hex('#FFFFFF') },
    pink: { body: [240, 150, 172, 0.50], rim: hex('#C9607E'), glow: hex('#FFD8E2') },
    dark: { body: [58, 34, 22, 0.88], rim: hex('#24140C'), glow: hex('#8A5A3A') },
  };

  const PAL = {
    peony: { ramp: ['#D55E04', '#E8730C', '#F59A22', '#FFC046', '#FFF0CC'].map(hex), shadow: [118, 42, 0] },
    peonyPale: { ramp: ['#E3A21E', '#F0BC3A', '#F8D05A', '#FDE38E', '#FFF6D8'].map(hex), shadow: [122, 84, 8] },
    rose: { ramp: ['#C9AA5C', '#E9D79C', '#F5EBC6', '#FFFBEA', '#FFFFFB'].map(hex), shadow: [104, 84, 34] },
    daisy: { ramp: ['#DADFCF', '#E6E9DE', '#F7F8F2', '#FFFFFF', '#FFFFFF'].map(hex), shadow: [56, 66, 36], str: hex('#D5DACB'),
      disc: ['#FCE79A', '#F2C14E', '#D9951A'].map(hex) },
    dandelion: { seg: ['#E3A000', '#F5C21C', '#FFE680'].map(hex), core: ['#D88A00', '#E9A600', '#F5C21A'].map(hex), shadow: [120, 78, 0] },
    leaf: { base: hex('#2C7A2E'), edge: hex('#93CF62'), dark: hex('#1E5E22'), vein: hex('#DDF3B8'), shadow: [12, 44, 12] },
    leafDark: { base: hex('#1F6B26'), edge: hex('#58A042'), dark: hex('#134A19'), vein: hex('#B9E296'), shadow: [8, 34, 8] },
  };
  const RAMP_POS = [0, 0.3, 0.62, 0.86, 1];
  function rampAt(ramp, s) {
    s = clamp(s, 0, 1);
    for (let i = 1; i < RAMP_POS.length; i++) {
      if (s <= RAMP_POS[i]) {
        const t = (s - RAMP_POS[i - 1]) / (RAMP_POS[i] - RAMP_POS[i - 1]);
        return mix(ramp[i - 1], ramp[i], t);
      }
    }
    return ramp[ramp.length - 1];
  }

  // Light for baked shading inside flowers: from the top-left, like the shop's photos.
  const BAKE_LIGHT = Math.atan2(-0.72, -0.7);

  /* ------------------------------------------------------------------ petal geometry */

  // Petal outline in its own frame: base at the origin, pointing along +x, length L, max width W.
  function petalShape(o, rnd) {
    const n = o.n || 20;
    const L = o.L;
    const w = o.W * 0.5;
    const ph = rnd() * TAU;
    const ph2 = rnd() * TAU;
    const rc = o.rc == null ? 0.6 : o.rc;
    const hw = (t, side) => {
      const s = Math.sin(Math.PI * Math.pow(t, o.a));
      return w * Math.pow(s > 0 ? s : 0, o.b) * (side < 0 ? 1 + (o.skew || 0) : 1 - (o.skew || 0));
    };
    const bendY = (t) => (o.bend || 0) * L * t * t;
    const pts = new Float32Array(4 * n);
    let k = 0;
    const cxx = L * rc;
    const cyy = bendY(rc);
    const push = (t, side) => {
      let x = L * t;
      let y = side * hw(t, side) + bendY(t);
      const wgt = smooth((t - 0.5) / 0.42);
      if (wgt > 0 && (o.ruffle || o.notch)) {
        const dx = x - cxx, dy = y - cyy;
        const ang = Math.atan2(dy, dx);
        let d = 0;
        if (o.ruffle) d += o.ruffle * w * wgt * (Math.abs(Math.sin(o.ruffleN * ang * 0.5 + ph)) - 0.55 + 0.3 * Math.sin(ang * 2.3 + ph2));
        if (o.notch) d -= o.notch * w * wgt * Math.exp(-(ang * ang) / 0.02);
        const dl = Math.hypot(dx, dy) || 1;
        x += (d * dx) / dl;
        y += (d * dy) / dl;
      }
      pts[k++] = x;
      pts[k++] = y;
    };
    for (let i = 0; i <= n; i++) push(Math.sin((Math.PI / 2) * (i / n)), -1);
    for (let i = n - 1; i >= 1; i--) push(Math.sin((Math.PI / 2) * (i / n)), 1);
    return { pts, hw, bendY, L, w };
  }

  // Fine needle-track lines that fan along the petal.
  function striations(shape, rnd, count, spread) {
    const out = [];
    for (let i = 0; i < count; i++) {
      let f = ((i + 0.5) / count) * 2 - 1;
      f += (rnd() - 0.5) * (1.3 / count);
      f = clamp(f * (spread || 0.9), -0.93, 0.93);
      const side = f < 0 ? -1 : 1;
      const t0 = 0.05 + rnd() * 0.16;
      const t1 = 0.82 + rnd() * 0.16 - Math.abs(f) * 0.14;
      const m = 7;
      const arr = new Float32Array(m * 2);
      for (let j = 0; j < m; j++) {
        const t = t0 + ((t1 - t0) * j) / (m - 1);
        arr[j * 2] = shape.L * t;
        arr[j * 2 + 1] = f * shape.hw(t, side) + shape.bendY(t);
      }
      out.push(arr);
    }
    return out;
  }

  // Build a teardrop petal unit.
  function mkPetal(rnd, o) {
    const shape = petalShape(o, rnd);
    const strs = striations(shape, rnd, o.nStr, o.spread);
    const strong = [], weak = [], dark = [];
    for (const s of strs) {
      const r = rnd();
      if (r < (o.darkFrac || 0.18)) dark.push(s);
      else if (r < 0.6) strong.push(s);
      else weak.push(s);
    }
    // which side of the petal faces the baked light?
    const worldAng = o.ang + (o.itemRot || 0);
    const sideDot = Math.cos(BAKE_LIGHT - (worldAng + Math.PI / 2));
    const lightUp = sideDot > 0; // +y side lit
    const hl = css([255, 255, 255], o.cupLight == null ? 0.2 : o.cupLight);
    const dk = css(o.shadowCol, o.cupDark == null ? 0.12 : o.cupDark);
    const stops = [];
    for (let j = 0; j <= 4; j++) {
      const t = j / 4;
      const c = o.colorAt(t);
      stops.push([t, css(c, lerp(o.alphaBase, o.alphaTip, t))]);
    }
    return {
      k: 'petal',
      ang: o.ang,
      bx: Math.cos(o.ang) * o.base,
      by: Math.sin(o.ang) * o.base,
      pts: shape.pts,
      L: o.L,
      W: o.W,
      stops,
      strong, weak, dark,
      strongCol: css([255, 255, 255], o.strA == null ? 0.36 : o.strA),
      weakCol: css([255, 255, 255], (o.strA == null ? 0.36 : o.strA) * 0.5),
      darkCol: o.darkStr || css(shade(o.colorAt(0.2), -0.25), 0.16),
      cup: lightUp ? [dk, hl] : [hl, dk],
      edge: css(o.edgeCol || [255, 255, 255], o.edgeA == null ? 0.4 : o.edgeA),
      shadow: css(o.shadowCol, o.shadowA == null ? 0.34 : o.shadowA),
      blur: o.blur == null ? 0.05 : o.blur,
      sox: 0.006, soy: 0.014,
      // needle anchor (in flower units)
      ax: Math.cos(o.ang) * (o.base + o.L * 0.4),
      ay: Math.sin(o.ang) * (o.base + o.L * 0.4),
      dirx: Math.cos(o.ang), diry: Math.sin(o.ang),
    };
  }

  /* ------------------------------------------------------------------ unit drawing */
  // All draw functions: ctx is positioned at the item origin, already rotated by item.rot.
  // S = context units per item unit, D = device px per context unit, g = growth 0..1.

  function drawPetal(ctx, u, S, g, D) {
    let sx = 1, sy = 1, alpha = 1;
    if (g < 1) {
      sx = 0.12 + 0.88 * easeOutBack(clamp(g, 0, 1), 1.3);
      sy = 0.3 + 0.7 * easeOutCubic(Math.min(1, g * 1.25));
      alpha = Math.min(1, g * 3);
      if (alpha <= 0) return;
    }
    const dev = S * D;
    ctx.save();
    ctx.translate(u.bx * S, u.by * S);
    ctx.rotate(u.ang);
    ctx.scale(S * sx, S * sy);
    ctx.globalAlpha *= alpha;
    ctx.beginPath();
    tracePts(ctx, u.pts);
    const gr = ctx.createLinearGradient(0, 0, u.L, 0);
    for (let i = 0; i < u.stops.length; i++) gr.addColorStop(u.stops[i][0], u.stops[i][1]);
    ctx.fillStyle = gr;
    ctx.shadowColor = u.shadow;
    ctx.shadowBlur = u.blur * dev;
    ctx.shadowOffsetX = u.sox * dev;
    ctx.shadowOffsetY = u.soy * dev;
    ctx.fill();
    ctx.shadowColor = 'rgba(0,0,0,0)';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = 0;
    const hw = u.W * 0.5;
    const cg = ctx.createLinearGradient(0, -hw, 0, hw);
    cg.addColorStop(0, u.cup[0]);
    cg.addColorStop(0.5, 'rgba(255,255,255,0)');
    cg.addColorStop(1, u.cup[1]);
    ctx.fillStyle = cg;
    ctx.fill();
    ctx.save();
    ctx.clip();
    const px = 1 / dev;
    const lw = clamp(dev * 0.0062, 0.45, 1.1) * px;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = lw;
    if (u.dark.length) {
      ctx.beginPath();
      for (const s of u.dark) tracePolyline(ctx, s);
      ctx.strokeStyle = u.darkCol;
      ctx.stroke();
    }
    if (u.weak.length) {
      ctx.beginPath();
      for (const s of u.weak) tracePolyline(ctx, s);
      ctx.strokeStyle = u.weakCol;
      ctx.stroke();
    }
    if (u.strong.length) {
      ctx.beginPath();
      for (const s of u.strong) tracePolyline(ctx, s);
      ctx.strokeStyle = u.strongCol;
      ctx.stroke();
    }
    ctx.restore();
    ctx.beginPath();
    tracePts(ctx, u.pts);
    ctx.lineWidth = lw * 1.15;
    ctx.strokeStyle = u.edge;
    ctx.stroke();
    ctx.restore();
  }

  function drawLeaf(ctx, u, S, g, D) {
    let sx = 1, sy = 1, alpha = 1;
    if (g < 1) {
      sx = 0.1 + 0.9 * easeOutBack(clamp(g, 0, 1), 1.1);
      sy = 0.35 + 0.65 * easeOutCubic(Math.min(1, g * 1.2));
      alpha = Math.min(1, g * 3);
      if (alpha <= 0) return;
    }
    const dev = S * D;
    const px = 1 / dev;
    ctx.save();
    ctx.scale(S * sx, S * sy);
    ctx.globalAlpha *= alpha;
    ctx.beginPath();
    tracePts(ctx, u.pts);
    const hw = u.W * 0.5;
    const gr = ctx.createLinearGradient(0, -hw + u.bend * 0.3, 0, hw + u.bend * 0.3);
    const s = u.lightUp ? u.colsB : u.colsA;
    gr.addColorStop(0, s[0]);
    gr.addColorStop(0.36, s[1]);
    gr.addColorStop(0.5, s[2]);
    gr.addColorStop(0.64, s[3]);
    gr.addColorStop(1, s[4]);
    ctx.fillStyle = gr;
    ctx.shadowColor = u.shadow;
    ctx.shadowBlur = 0.07 * dev;
    ctx.shadowOffsetX = 0.008 * dev;
    ctx.shadowOffsetY = 0.02 * dev;
    ctx.fill();
    ctx.shadowColor = 'rgba(0,0,0,0)';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = 0;
    const lg = ctx.createLinearGradient(0, 0, 1, 0);
    lg.addColorStop(0, 'rgba(10,46,14,0.32)');
    lg.addColorStop(0.35, 'rgba(10,46,14,0)');
    lg.addColorStop(0.75, 'rgba(200,240,150,0)');
    lg.addColorStop(1, 'rgba(210,245,160,0.28)');
    ctx.fillStyle = lg;
    ctx.fill();
    ctx.save();
    ctx.clip();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    const lw = clamp(dev * 0.006, 0.45, 1.1) * px;
    ctx.lineWidth = lw;
    ctx.beginPath();
    for (const v of u.str) tracePolyline(ctx, v);
    ctx.strokeStyle = 'rgba(214,244,170,0.16)';
    ctx.stroke();
    ctx.beginPath();
    for (const v of u.veins) tracePolyline(ctx, v);
    ctx.strokeStyle = 'rgba(214,244,170,0.34)';
    ctx.lineWidth = lw * 1.1;
    ctx.stroke();
    // midrib: two passes give a taper
    ctx.beginPath();
    tracePolyline(ctx, u.rib);
    ctx.strokeStyle = 'rgba(221,243,184,0.62)';
    ctx.lineWidth = lw * 1.3;
    ctx.stroke();
    ctx.beginPath();
    tracePolyline(ctx, u.ribHalf);
    ctx.strokeStyle = 'rgba(232,248,200,0.55)';
    ctx.lineWidth = lw * 2.2;
    ctx.stroke();
    ctx.restore();
    ctx.beginPath();
    tracePts(ctx, u.pts);
    ctx.strokeStyle = 'rgba(190,232,140,0.42)';
    ctx.lineWidth = lw * 1.1;
    ctx.stroke();
    ctx.restore();
  }

  function drawCres(ctx, u, S, g, D) {
    const sweep = u.sw * (g < 1 ? easeOutCubic(clamp(g, 0, 1)) : 1);
    if (sweep < 0.04) return;
    const dev = S * D;
    const px = 1 / dev;
    ctx.save();
    ctx.scale(S, S);
    if (g < 1) ctx.globalAlpha *= Math.min(1, g * 3);
    ctx.beginPath();
    const n = 22;
    for (let i = 0; i <= n; i++) {
      const a = u.a0 + (sweep * i) / n;
      const r = u.ro * (1 + u.wob * Math.sin(i * 0.9 + u.ph));
      if (i === 0) ctx.moveTo(Math.cos(a) * r, Math.sin(a) * r);
      else ctx.lineTo(Math.cos(a) * r, Math.sin(a) * r);
    }
    for (let i = n; i >= 0; i--) {
      const s = i / n;
      const a = u.a0 + sweep * s;
      const r = u.ro - u.th * Math.pow(Math.sin(Math.PI * s), 0.65);
      ctx.lineTo(Math.cos(a) * r, Math.sin(a) * r);
    }
    ctx.closePath();
    const gr = ctx.createRadialGradient(0, 0, Math.max(0, u.ro - u.th * 1.05), 0, 0, u.ro * 1.02);
    gr.addColorStop(0, u.cols[0]);
    gr.addColorStop(0.55, u.cols[1]);
    gr.addColorStop(1, u.cols[2]);
    ctx.fillStyle = gr;
    ctx.shadowColor = u.shadow;
    ctx.shadowBlur = 0.045 * dev;
    ctx.shadowOffsetX = 0.006 * dev;
    ctx.shadowOffsetY = 0.012 * dev;
    ctx.fill();
    ctx.shadowColor = 'rgba(0,0,0,0)';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = 0;
    // fine tracks along the curl
    ctx.save();
    ctx.clip();
    const lw = clamp(dev * 0.006, 0.45, 1.0) * px;
    ctx.lineWidth = lw;
    ctx.strokeStyle = 'rgba(255,255,255,0.3)';
    ctx.beginPath();
    for (let j = 1; j <= 3; j++) {
      const rr = u.ro - u.th * (j / 4.2);
      ctx.moveTo(Math.cos(u.a0) * rr, Math.sin(u.a0) * rr);
      ctx.arc(0, 0, rr, u.a0, u.a0 + sweep);
    }
    ctx.stroke();
    ctx.restore();
    // bright lip on the outer edge
    ctx.beginPath();
    ctx.arc(0, 0, u.ro, u.a0 + sweep * 0.08, u.a0 + sweep * 0.92);
    ctx.strokeStyle = 'rgba(255,255,250,0.62)';
    ctx.lineWidth = lw * 1.4;
    ctx.lineCap = 'round';
    ctx.stroke();
    ctx.restore();
  }

  function drawSwirl(ctx, u, S, g, D) {
    const dev = S * D;
    const px = 1 / dev;
    const n = u.pts.length / 2;
    const cnt = g < 1 ? Math.max(2, Math.floor(n * easeOutCubic(clamp(g, 0, 1)))) : n;
    ctx.save();
    ctx.scale(S, S);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    // bud
    ctx.beginPath();
    ctx.arc(0, 0, u.bud, 0, TAU);
    ctx.fillStyle = u.cols[0];
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(u.pts[0], u.pts[1]);
    for (let i = 1; i < cnt; i++) ctx.lineTo(u.pts[i * 2], u.pts[i * 2 + 1]);
    ctx.shadowColor = u.shadow;
    ctx.shadowBlur = 0.03 * dev;
    ctx.shadowOffsetY = 0.01 * dev;
    ctx.strokeStyle = u.cols[1];
    ctx.lineWidth = u.w;
    ctx.stroke();
    ctx.shadowColor = 'rgba(0,0,0,0)';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;
    ctx.strokeStyle = u.cols[2];
    ctx.lineWidth = Math.max(u.w * 0.32, 0.9 * px);
    ctx.translate(-0.006, -0.008);
    ctx.stroke();
    ctx.restore();
  }

  const SEG = [0, 0.4, 0.74, 1];
  function drawStrands(ctx, u, S, g, D) {
    const ge = g < 1 ? easeOutCubic(clamp(g, 0, 1)) : 1;
    if (ge <= 0.01) return;
    const dev = S * D;
    const px = 1 / dev;
    const s = u.s;
    const m = s.length / 6;
    ctx.save();
    ctx.scale(S, S);
    ctx.lineCap = 'round';
    for (let seg = 0; seg < 3; seg++) {
      const ta = SEG[seg] * ge, tb = SEG[seg + 1] * ge;
      ctx.beginPath();
      for (let i = 0; i < m; i++) {
        const o = i * 6;
        const x0 = s[o], y0 = s[o + 1], x1 = s[o + 2], y1 = s[o + 3], x2 = s[o + 4], y2 = s[o + 5];
        // sub-curve [ta, tb] of the quadratic (blossoming)
        const a0 = 1 - ta, b0 = 1 - tb;
        const qx0 = a0 * a0 * x0 + 2 * a0 * ta * x1 + ta * ta * x2;
        const qy0 = a0 * a0 * y0 + 2 * a0 * ta * y1 + ta * ta * y2;
        const qx2 = b0 * b0 * x0 + 2 * b0 * tb * x1 + tb * tb * x2;
        const qy2 = b0 * b0 * y0 + 2 * b0 * tb * y1 + tb * tb * y2;
        const qx1 = a0 * b0 * x0 + (ta * b0 + tb * a0) * x1 + ta * tb * x2;
        const qy1 = a0 * b0 * y0 + (ta * b0 + tb * a0) * y1 + ta * tb * y2;
        ctx.moveTo(qx0, qy0);
        ctx.quadraticCurveTo(qx1, qy1, qx2, qy2);
      }
      ctx.strokeStyle = u.cols[seg];
      ctx.lineWidth = u.w[seg] * px;
      ctx.stroke();
    }
    if (ge > 0.85 && u.dots) {
      ctx.beginPath();
      const r = u.dotR * px;
      for (let i = 0; i < m; i++) {
        if (!u.dots[i]) continue;
        const o = i * 6;
        ctx.moveTo(s[o + 4] + r, s[o + 5]);
        ctx.arc(s[o + 4], s[o + 5], r, 0, TAU);
      }
      ctx.fillStyle = u.dotCol;
      ctx.fill();
    }
    ctx.restore();
  }

  function drawGlow(ctx, u, S, g) {
    const r = u.r * (g < 1 ? easeOutCubic(clamp(g, 0, 1)) : 1);
    if (r <= 0.01) return;
    ctx.save();
    ctx.scale(S, S);
    const gr = ctx.createRadialGradient(0, 0, 0, 0, 0, r);
    for (let i = 0; i < u.stops.length; i++) gr.addColorStop(u.stops[i][0], u.stops[i][1]);
    ctx.fillStyle = gr;
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, TAU);
    ctx.fill();
    ctx.restore();
  }

  function drawDisc(ctx, u, S, g, D) {
    const sc = g < 1 ? easeOutBack(clamp(g, 0, 1), 1.6) : 1;
    if (sc <= 0.02) return;
    const dev = S * D;
    const px = 1 / dev;
    const r = u.r;
    ctx.save();
    ctx.scale(S * sc, S * sc);
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, TAU);
    const gr = ctx.createRadialGradient(-r * 0.35, -r * 0.4, r * 0.05, 0, 0, r);
    gr.addColorStop(0, u.cols[0]);
    gr.addColorStop(0.55, u.cols[1]);
    gr.addColorStop(1, u.cols[2]);
    ctx.fillStyle = gr;
    ctx.shadowColor = u.shadow;
    ctx.shadowBlur = 0.06 * dev;
    ctx.shadowOffsetX = 0.008 * dev;
    ctx.shadowOffsetY = 0.018 * dev;
    ctx.fill();
    ctx.shadowColor = 'rgba(0,0,0,0)';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = 0;
    // dotted florets
    const d = u.dots;
    ctx.beginPath();
    for (let i = 0; i < d.length; i += 4) if (d[i + 3] < 0.5) { ctx.moveTo(d[i] + d[i + 2], d[i + 1]); ctx.arc(d[i], d[i + 1], d[i + 2], 0, TAU); }
    ctx.fillStyle = u.dotDark;
    ctx.fill();
    ctx.beginPath();
    for (let i = 0; i < d.length; i += 4) if (d[i + 3] >= 0.5) { ctx.moveTo(d[i] + d[i + 2], d[i + 1]); ctx.arc(d[i], d[i + 1], d[i + 2], 0, TAU); }
    ctx.fillStyle = u.dotLight;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, TAU);
    ctx.strokeStyle = 'rgba(150,88,8,0.35)';
    ctx.lineWidth = 1.2 * px;
    ctx.stroke();
    ctx.restore();
  }

  function drawUnit(ctx, u, S, g, D) {
    switch (u.k) {
      case 'petal': drawPetal(ctx, u, S, g, D); break;
      case 'leaf': drawLeaf(ctx, u, S, g, D); break;
      case 'cres': drawCres(ctx, u, S, g, D); break;
      case 'swirl': drawSwirl(ctx, u, S, g, D); break;
      case 'strands': drawStrands(ctx, u, S, g, D); break;
      case 'glow': drawGlow(ctx, u, S, g, D); break;
      case 'disc': drawDisc(ctx, u, S, g, D); break;
    }
  }

  /* ------------------------------------------------------------------ flower generators */
  // Each returns an array of units in flower units (flower radius = 1).

  function genPeony(rnd, palKey, itemRot, visitor) {
    const pal = PAL[palKey];
    const layers = visitor
      ? [
        { n: 9, L: 1.0, Wr: 0.56, base: 0.1, ruffle: 0.2, rN: 5 },
        { n: 8, L: 0.82, Wr: 0.55, base: 0.08, ruffle: 0.18, rN: 5 },
        { n: 7, L: 0.63, Wr: 0.56, base: 0.05, ruffle: 0.16, rN: 4 },
        { n: 6, L: 0.45, Wr: 0.6, base: 0.03, ruffle: 0.12, rN: 4 },
        { n: 4, L: 0.27, Wr: 0.72, base: 0.02, ruffle: 0.08, rN: 3 },
      ]
      : [
        { n: 11, L: 1.0, Wr: 0.54, base: 0.1, ruffle: 0.2, rN: 5 },
        { n: 10, L: 0.84, Wr: 0.53, base: 0.08, ruffle: 0.18, rN: 5 },
        { n: 8, L: 0.66, Wr: 0.55, base: 0.06, ruffle: 0.16, rN: 4 },
        { n: 7, L: 0.48, Wr: 0.6, base: 0.04, ruffle: 0.13, rN: 4 },
        { n: 5, L: 0.3, Wr: 0.72, base: 0.02, ruffle: 0.08, rN: 3 },
      ];
    const units = [];
    const a0 = rnd() * TAU;
    layers.forEach((ly, li) => {
      const depth = li / (layers.length - 1);
      const off = a0 + li * 0.93 + rnd() * 0.4;
      for (let i = 0; i < ly.n; i++) {
        const ang = off + (i / ly.n) * TAU + (rnd() - 0.5) * (TAU / ly.n) * 0.4;
        const L = ly.L * (0.88 + rnd() * 0.2);
        const W = L * ly.Wr * (0.86 + rnd() * 0.28);
        const s1 = 1 - depth * 0.3 + (rnd() - 0.5) * 0.06;
        const dk = depth * 0.1 + rnd() * 0.04;
        const jit = (rnd() - 0.5) * 0.06;
        units.push(mkPetal(rnd, {
          ang, base: ly.base * (0.8 + rnd() * 0.4), L, W,
          a: 1.7, b: 0.6, rc: 0.64,
          ruffle: ly.ruffle * (0.7 + rnd() * 0.6), ruffleN: ly.rN + Math.floor(rnd() * 2),
          bend: (rnd() - 0.5) * 0.2, skew: (rnd() - 0.5) * 0.16,
          nStr: Math.round(10 + 5 * (1 - depth)), spread: 0.94,
          colorAt: (t) => shade(rampAt(pal.ramp, (0.24 + 0.76 * Math.pow(t, 1.3)) * s1), jit - dk * (1 - t * 0.6)),
          alphaBase: 0.97, alphaTip: 0.8,
          shadowCol: pal.shadow, shadowA: 0.32 + depth * 0.14, blur: 0.05,
          itemRot, cupLight: 0.08, cupDark: 0.14, strA: 0.28,
          edgeCol: pal.ramp[4], edgeA: 0.32,
        }));
      }
    });
    return units;
  }

  function genRose(rnd, itemRot, visitor) {
    const pal = PAL.rose;
    const units = [];
    const GA = 2.39996;
    let a = rnd() * TAU;
    const nOuter = visitor ? 6 : 7;
    for (let i = 0; i < nOuter; i++) {
      a += GA + (rnd() - 0.5) * 0.3;
      const L = 0.98 - (i / nOuter) * 0.16 + (rnd() - 0.5) * 0.05;
      const W = L * (0.98 + rnd() * 0.16);
      const jit = (rnd() - 0.5) * 0.05;
      units.push(mkPetal(rnd, {
        ang: a, base: 0.12, L, W, a: 1.45, b: 0.5, rc: 0.58,
        ruffle: 0.08, ruffleN: 3, bend: (rnd() - 0.5) * 0.12, skew: (rnd() - 0.5) * 0.14,
        nStr: 8, spread: 0.9,
        colorAt: (t) => shade(rampAt(pal.ramp, 0.06 + t * 0.9), jit),
        alphaBase: 0.96, alphaTip: 0.9,
        shadowCol: pal.shadow, shadowA: 0.32, blur: 0.05, itemRot,
        cupLight: 0.24, cupDark: 0.12, edgeA: 0.55,
      }));
    }
    const nCres = visitor ? 5 : 6;
    let ca = rnd() * TAU;
    for (let i = 0; i < nCres; i++) {
      const t = i / (nCres - 1);
      ca += 2.1 + rnd() * 0.5;
      const ro = lerp(0.6, 0.17, t);
      const th = lerp(0.2, 0.09, t);
      const sw = lerp(2.5, 3.6, t) + rnd() * 0.4;
      const c0 = rampAt(pal.ramp, 0.02 + t * 0.06);
      units.push({
        k: 'cres', a0: ca, sw, ro, th, wob: 0.025, ph: rnd() * TAU,
        cols: [css(shade(c0, -0.08), 0.96), css(rampAt(pal.ramp, 0.4), 0.95), css(rampAt(pal.ramp, 0.92), 0.95)],
        shadow: css(pal.shadow, 0.36),
        ax: Math.cos(ca + sw * 0.5) * (ro - th * 0.5), ay: Math.sin(ca + sw * 0.5) * (ro - th * 0.5),
        dirx: Math.cos(ca + sw * 0.5 + Math.PI / 2), diry: Math.sin(ca + sw * 0.5 + Math.PI / 2),
      });
    }
    const n = 46;
    const pts = new Float32Array(n * 2);
    const sa = rnd() * TAU;
    for (let i = 0; i < n; i++) {
      const s = i / (n - 1);
      const ang = sa + s * TAU * 1.7;
      const r = 0.025 + s * 0.13;
      pts[i * 2] = Math.cos(ang) * r;
      pts[i * 2 + 1] = Math.sin(ang) * r;
    }
    units.push({
      k: 'swirl', pts, w: 0.05, bud: 0.05,
      cols: [css(shade(pal.ramp[0], -0.05)), css(pal.ramp[1]), css(pal.ramp[3], 0.85)],
      shadow: css(pal.shadow, 0.4),
      ax: 0, ay: 0, dirx: 1, diry: 0,
    });
    return units;
  }

  function genDaisy(rnd, itemRot, visitor) {
    const pal = PAL.daisy;
    const units = [];
    const rings = visitor ? [{ n: 12, L: 1.0 }, { n: 10, L: 0.84 }] : [{ n: 13, L: 1.0 }, { n: 11, L: 0.86 }];
    const a0 = rnd() * TAU;
    rings.forEach((rg, ri) => {
      for (let i = 0; i < rg.n; i++) {
        const ang = a0 + ((i + ri * 0.5) / rg.n) * TAU + (rnd() - 0.5) * 0.12;
        const L = rg.L * (0.9 + rnd() * 0.14);
        const W = L * (0.2 + rnd() * 0.04);
        const jit = (rnd() - 0.5) * 0.03 - ri * 0.02;
        units.push(mkPetal(rnd, {
          ang, base: 0.14, L, W, a: 0.72, b: 0.36, rc: 0.86,
          notch: 0.55 + rnd() * 0.3, bend: (rnd() - 0.5) * 0.06, skew: (rnd() - 0.5) * 0.1,
          nStr: 4, spread: 0.7, darkFrac: 0.6,
          darkStr: css(pal.str, 0.75),
          colorAt: (t) => shade(rampAt(pal.ramp, 0.1 + t * 0.8), jit),
          alphaBase: 0.97, alphaTip: 0.93,
          shadowCol: pal.shadow, shadowA: 0.36, blur: 0.04, itemRot,
          cupLight: 0.0, cupDark: 0.07, strA: 0.5, edgeCol: [255, 255, 255], edgeA: 0.6,
          n: 14,
        }));
      }
    });
    // domed centre with dotted florets
    const r = 0.25;
    const N = visitor ? 70 : 96;
    const dots = new Float32Array(N * 4);
    for (let i = 0; i < N; i++) {
      const s = Math.sqrt((i + 0.5) / N);
      const ang = i * 2.39996;
      const rr = s * r * 0.9;
      dots[i * 4] = Math.cos(ang) * rr;
      dots[i * 4 + 1] = Math.sin(ang) * rr;
      dots[i * 4 + 2] = r * (0.035 + 0.035 * s);
      dots[i * 4 + 3] = rnd() < 0.55 ? 0 : 1;
    }
    units.push({
      k: 'disc', r, dots,
      cols: pal.disc.map((c) => css(c)),
      dotDark: 'rgba(196,124,10,0.55)', dotLight: 'rgba(255,240,170,0.75)',
      shadow: 'rgba(110,70,0,0.45)',
      ax: 0, ay: 0, dirx: 1, diry: 0,
    });
    return units;
  }

  function genDandelion(rnd, itemRot, visitor) {
    const pal = PAL.dandelion;
    const units = [];
    units.push({
      k: 'glow', r: 0.74,
      stops: [[0, 'rgba(236,160,0,0.95)'], [0.35, 'rgba(244,190,20,0.7)'], [0.7, 'rgba(250,210,60,0.25)'], [1, 'rgba(255,226,110,0)']],
      ax: 0, ay: 0, dirx: 1, diry: 0,
    });
    const nLong = visitor ? 150 : 210;
    const swirl = (rnd() < 0.5 ? -1 : 1) * 0.06;
    const strands = [];
    for (let i = 0; i < nLong; i++) {
      const ang = rnd() * TAU;
      const r0 = 0.03 + rnd() * 0.12;
      let r1 = 0.62 + 0.36 * Math.pow(rnd(), 0.55);
      if (rnd() < 0.07) r1 = 0.98 + rnd() * 0.08;
      const len = r1 - r0;
      const curl = (rnd() - 0.5) * 0.2 * len + swirl * len;
      const a1 = ang + (rnd() - 0.5) * 0.08;
      const mx = Math.cos((ang + a1) / 2) * (r0 + len * 0.5), my = Math.sin((ang + a1) / 2) * (r0 + len * 0.5);
      strands.push([ang, Math.cos(ang) * r0, Math.sin(ang) * r0, mx - Math.sin(ang) * curl, my + Math.cos(ang) * curl, Math.cos(a1) * r1, Math.sin(a1) * r1]);
    }
    strands.sort((p, q) => p[0] - q[0]);
    const mkGroup = (arr, cols, w, dots) => {
      const s = new Float32Array(arr.length * 6);
      const dd = new Uint8Array(arr.length);
      arr.forEach((p, i) => {
        for (let j = 0; j < 6; j++) s[i * 6 + j] = p[j + 1];
        dd[i] = dots && rnd() < 0.35 ? 1 : 0;
      });
      const mid = arr[arr.length >> 1];
      return {
        k: 'strands', s, cols, w, dots: dots ? dd : null, dotR: 0.9, dotCol: 'rgba(255,246,190,0.9)',
        ax: mid[3], ay: mid[4], dirx: Math.cos(mid[0]), diry: Math.sin(mid[0]),
      };
    };
    const longCols = pal.seg.map((c, i) => css(c, [0.95, 0.9, 0.88][i]));
    const per = visitor ? 8 : 9;
    for (let i = 0; i < strands.length; i += per) units.push(mkGroup(strands.slice(i, i + per), longCols, [1.5, 1.1, 0.75], true));
    // dense darker centre
    const nCore = visitor ? 46 : 64;
    const core = [];
    for (let i = 0; i < nCore; i++) {
      const ang = rnd() * TAU;
      const r0 = rnd() * 0.04;
      const r1 = 0.16 + rnd() * 0.26;
      const len = r1 - r0;
      const curl = (rnd() - 0.5) * 0.25 * len;
      const mx = Math.cos(ang) * (r0 + len * 0.5), my = Math.sin(ang) * (r0 + len * 0.5);
      core.push([ang, Math.cos(ang) * r0, Math.sin(ang) * r0, mx - Math.sin(ang) * curl, my + Math.cos(ang) * curl, Math.cos(ang) * r1, Math.sin(ang) * r1]);
    }
    core.sort((p, q) => p[0] - q[0]);
    const coreCols = pal.core.map((c) => css(c, 0.95));
    for (let i = 0; i < core.length; i += 16) units.push(mkGroup(core.slice(i, i + 16), coreCols, [1.7, 1.3, 1.0], false));
    return units;
  }

  function genLeaf(rnd, itemRot, tone) {
    const pal = tone === 'dark' ? PAL.leafDark : PAL.leaf;
    const W = 0.36 + rnd() * 0.08;
    const bend = (rnd() - 0.5) * 0.26;
    const shape = petalShape({ L: 1, W, a: 0.82, b: 0.95, skew: (rnd() - 0.5) * 0.14, bend, rc: 0.45, n: 18 }, rnd);
    const rib = new Float32Array(16), ribHalf = new Float32Array(10);
    for (let i = 0; i < 8; i++) { const t = 0.02 + (0.9 * i) / 7; rib[i * 2] = t; rib[i * 2 + 1] = shape.bendY(t); }
    for (let i = 0; i < 5; i++) { const t = 0.02 + (0.45 * i) / 4; ribHalf[i * 2] = t; ribHalf[i * 2 + 1] = shape.bendY(t); }
    const veins = [];
    const nv = 5;
    for (let side = -1; side <= 1; side += 2) {
      for (let i = 0; i < nv; i++) {
        const t = 0.16 + (i / nv) * 0.62 + (rnd() - 0.5) * 0.04;
        const t2 = Math.min(0.97, t + 0.15);
        const v = new Float32Array(6);
        v[0] = t; v[1] = shape.bendY(t);
        v[2] = (t + t2) / 2; v[3] = shape.bendY((t + t2) / 2) + side * shape.hw((t + t2) / 2, side) * 0.45;
        v[4] = t2; v[5] = shape.bendY(t2) + side * shape.hw(t2, side) * 0.86;
        veins.push(v);
      }
    }
    const str = striations(shape, rnd, 6, 0.8);
    const worldSide = Math.cos(BAKE_LIGHT - (itemRot + Math.PI / 2));
    const e = pal.edge, b = pal.base, d = pal.dark;
    const colsA = [css(e, 0.95), css(mix(b, e, 0.4), 0.96), css(b, 0.97), css(mix(d, b, 0.5), 0.97), css(mix(d, e, 0.45), 0.95)];
    const colsB = colsA.slice().reverse();
    return [{
      k: 'leaf', pts: shape.pts, W, bend, rib, ribHalf, veins, str,
      colsA, colsB, lightUp: worldSide > 0,
      shadow: css(pal.shadow, tone === 'dark' ? 0.3 : 0.38),
      ax: 0.38, ay: shape.bendY(0.38), dirx: 1, diry: 0,
    }];
  }

  /* ------------------------------------------------------------------ items */

  let SEED = 1;
  function mkFlower(variant, x, y, size, rot, visitor, seed) {
    const rnd = rng(seed || (SEED = (SEED * 16807) % 2147483647) + 911);
    let units;
    let type = variant;
    switch (variant) {
      case 'peony': units = genPeony(rnd, 'peony', rot, visitor); break;
      case 'peonyPale': units = genPeony(rnd, 'peonyPale', rot, visitor); type = 'peony'; break;
      case 'rose': units = genRose(rnd, rot, visitor); break;
      case 'daisy': units = genDaisy(rnd, rot, visitor); break;
      case 'dandelion': units = genDandelion(rnd, rot, visitor); break;
      default: units = genPeony(rnd, 'peony', rot, visitor);
    }
    const ext = 1.24;
    return baseItem({ kind: 'flower', type, variant, x, y, size, rot, units, bbox: [-ext, -ext, ext, ext], visitor, depth: 1 });
  }
  function mkLeaf(x, y, len, rot, seed, tone) {
    const rnd = rng(seed || (SEED = (SEED * 16807) % 2147483647) + 17);
    const units = genLeaf(rnd, rot, tone);
    // bbox of the rotated leaf (leaf extends along +x from its base)
    const c = Math.cos(rot), s = Math.sin(rot);
    const corners = [[-0.1, -0.36], [1.1, -0.36], [1.1, 0.36], [-0.1, 0.36]];
    let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
    for (const p of corners) {
      const X = p[0] * c - p[1] * s, Y = p[0] * s + p[1] * c;
      x0 = Math.min(x0, X); x1 = Math.max(x1, X); y0 = Math.min(y0, Y); y1 = Math.max(y1, Y);
    }
    return baseItem({ kind: 'leaf', type: 'leaf', variant: 'leaf', x, y, size: len, rot, units, bbox: [x0 - 0.06, y0 - 0.04, x1 + 0.08, y1 + 0.12], visitor: false, depth: tone === 'dark' ? 0.55 : 0.75 });
  }
  function baseItem(o) {
    o.start = null; // Float64Array of unit start times
    o.dur = null;
    o.committed = 0;
    o.kicked = 0;
    o.sprite = null;
    o.sctx = null;
    o.sR = 0;
    o.ox = 0; o.oy = 0;
    o.shadow = null;
    o.shadowDirty = false;
    o.shadowAt = -1e9;
    o.dissolveAt = -1;
    o.blurSprite = null;
    o.leaves = [];
    o.needle = false;
    o.kickStr = 0;
    o.done = false;
    return o;
  }

  /* ------------------------------------------------------------------ engine */

  // Showcase composition in "view units": nx/ny in [-1, 1] across the visible ellipse,
  // size in units of U (the ellipse's short half-axis).
  const COMP = [
    ['peony', -0.32, -0.15, 0.56, 1101],
    ['rose', 0.31, -0.53, 0.32, 2202],
    ['peonyPale', 0.58, 0.27, 0.4, 3303],
    ['rose', 0.02, 0.6, 0.33, 4404],
    ['dandelion', -0.74, 0.5, 0.33, 5505],
  ];
  // [dark leaves underneath, length in U, light leaves on top]
  const COMP_LEAVES = [[5, 0.6, 4], [3, 0.46, 2], [4, 0.5, 3], [3, 0.46, 2], [3, 0.44, 2]];
  const DOCK_BAND = 110;
  const RIM_X0 = 0.3;

  function create(canvas, options) {
    const opts = options || {};
    const reduced = !!opts.reducedMotion;
    const getSlot = typeof opts.getSlot === 'function' ? opts.getSlot : null;
    const onInject = typeof opts.onInject === 'function' ? opts.onInject : null;
    const mainCtx = canvas.getContext('2d');
    let ctx = mainCtx;

    // ---- layout (canvas CSS px)
    const Lay = { ok: false, cssW: 0, cssH: 0, dpr: 1, cx: 0, cy: 0, Rp: 0, R: 0, Rdev: 0 };
    // visible part of the jelly: disc ∩ canvas, minus the dock band
    const View = { left: 0, top: 0, right: 0, bottom: 0, lim: 0, ex: 0, ey: 0, hx: 1, hy: 1, U: 1, short: 1, comp: null };
    let canvasRect = null;

    // ---- colours
    let baseKey = 'amber';
    let colFrom = BASES.amber, colTo = BASES.amber, colT0 = -1;
    const cur = { body: BASES.amber.body.slice(), rim: BASES.amber.rim.slice(), glow: BASES.amber.glow.slice() };
    let gradsDirty = true;
    const G = {};

    // ---- physics (fractions of R)
    const MODE_W2 = [150, 185, 222, 258];
    const MODE_MAX = [0.07, 0.05, 0.038, 0.028];
    const ZETA = 0.12;
    const MC = new Float64Array(4), MS = new Float64Array(4), VC = new Float64Array(4), VS = new Float64Array(4);
    let BR = 0, VB = 0; // breathing (uniform radial)
    let SWx = 0, SWy = 0, VSx = 0, VSy = 0; // sway of the dome top
    let SP = 0, SQ = 0, VP = 0, VQ = 0; // squash matrix [[1+p, q], [q, 1-p]]
    let dropScale = 1, jellyAlpha = 1, plateAlpha = 1;
    let swayMax = 0.06, pokeGain = 1, settleE = 2e-8;

    // outline sampling
    const N = 120;
    const COS = [], SIN = [];
    for (let k = 1; k <= 5; k++) {
      const c = new Float32Array(N), s = new Float32Array(N);
      for (let i = 0; i < N; i++) { c[i] = Math.cos((k * i * TAU) / N); s[i] = Math.sin((k * i * TAU) / N); }
      COS.push(c); SIN.push(s);
    }
    const rad = new Float32Array(N);

    // ---- light, in units of View.U relative to the view centre
    const DEF_LIGHT = { x: -0.9, y: -1.1 };
    const light = { x: DEF_LIGHT.x, y: DEF_LIGHT.y, tx: DEF_LIGHT.x, ty: DEF_LIGHT.y };
    let lightMoved = true;

    // ---- items
    const showLeaves = [], showFlowers = [], visitors = [];
    const growing = new Set();
    const dissolving = [];
    const ripples = [];
    let count = 0;
    let flowerType = 'peony';

    // ---- needle
    const jobs = [];
    const needle = { ls: 1, lsT: 1, on: false, x: 0, y: 0, vx: 0, vy: 0, alpha: 0, hub: PAL.peony.ramp[1], hubT: PAL.peony.ramp[1], w: 34, exitAt: 0, ang: -1, angT: -1, ex: 0, ey: 0 };

    // ---- loop
    let raf = 0, lastT = 0, started = false, T0 = 0, impactDone = false;
    let onScreen = true, destroyed = false;
    let breathTimer = 0;
    const pointer = { id: -1, down: false, lx: 0, ly: 0, t: 0, sx: 0, sy: 0, inside: false, moved: 0 };
    let dirty = true;
    const stats = { frames: 0, renderMs: 0, maxMs: 0, cached: 0 };

    // current jelly affine (device px), refreshed every render
    let A00 = 1, A01 = 0, A10 = 0, A11 = 1, ATx = 0, ATy = 0;

    /* ---------------- layout */

    function readCanvasRect() {
      canvasRect = canvas.getBoundingClientRect();
      return canvasRect;
    }

    function relayout() {
      if (destroyed) return;
      const r = readCanvasRect();
      const cssW = Math.max(1, Math.round(r.width)), cssH = Math.max(1, Math.round(r.height));
      // Pixel budget: cap the backing store near 4.2M device pixels so big retina screens stay smooth.
      const budgetDpr = Math.sqrt(4.2e6 / (cssW * cssH));
      const dpr = Math.round(Math.max(1, Math.min(2, root.devicePixelRatio || 1, budgetDpr)) * 100) / 100;
      let sizeChanged = false;
      if (cssW !== Lay.cssW || cssH !== Lay.cssH || dpr !== Lay.dpr) {
        Lay.cssW = cssW; Lay.cssH = cssH; Lay.dpr = dpr;
        canvas.width = Math.round(cssW * dpr);
        canvas.height = Math.round(cssH * dpr);
        sizeChanged = true;
        mainIsScene = false;
      }
      let slot = null;
      try { slot = getSlot ? getSlot() : null; } catch (e) { slot = null; }
      if (!slot || !(slot.width > 4)) {
        const s = Math.min(cssW, cssH) * 0.7;
        slot = { left: r.left + (cssW - s) / 2, top: r.top + (cssH - s) / 2, width: s, height: s };
      }
      const cx = slot.left + slot.width / 2 - r.left;
      const cy = slot.top + (slot.height || slot.width) / 2 - r.top;
      const Rp = slot.width / 2;
      const R = Rp * 0.86;
      const rChanged = Math.abs(R - Lay.R) > 0.5 || dpr * R !== Lay.Rdev;
      const moved = Math.abs(cx - Lay.cx) > 0.5 || Math.abs(cy - Lay.cy) > 0.5;
      Lay.cx = cx; Lay.cy = cy; Lay.Rp = Rp; Lay.R = R; Lay.Rdev = R * dpr;
      Lay.ok = R > 8;
      if (!Lay.ok) return;
      computeView(r);
      computeComp();
      swayMax = 0.06 * Math.min(1, (1.5 * View.U) / R);
      settleE = Math.max(1e-9, Math.pow(0.12 / R, 2));
      pokeGain = clamp((1.4 * View.U) / R, 0.7, 1);
      if (rChanged || moved || sizeChanged) {
        buildStatic();
        gradsDirty = true;
      }
      // Recompose the showcase only when the cake itself or the canvas width changed (not for mobile
      // URL-bar height changes or a dock that grows a row), so flowers never jump around under the visitor.
      const C = View.comp;
      const recompose = !C || Math.abs(Lay.cssW - C.W) > 1 || Math.abs(Lay.R - C.R) / Lay.R > 0.03 || Math.abs(Comp.U - C.U) / Comp.U > 0.2;
      if (recompose) rebuildShowcase();
      else if (rChanged) rebuildSprites();
      invalidate();
      wake();
    }

    function dockBand(W) { return W >= 1200 ? DOCK_BAND : W >= 900 ? 152 : 168; }
    let dockEl = null;
    function findDock() {
      if (!dockEl || !dockEl.isConnected) {
        const scope = canvas.closest ? canvas.closest('section, header, main, body') : null;
        dockEl = (scope && scope.querySelector('[role="toolbar"]')) || document.querySelector('[role="toolbar"]');
      }
      return dockEl;
    }
    // The dock's real rect in canvas px, grown by what it may still grow (a tally row on narrow layouts,
    // a wider tally on wide ones) and extended down to the bottom edge. Falls back to a bottom band.
    function dockRect(r) {
      const W = Lay.cssW, H = Lay.cssH;
      const el = findDock();
      const d = el ? el.getBoundingClientRect() : null;
      if (d && d.width > 0 && d.height > 0) {
        const gx = W >= 1200 ? 120 : 18, gy = W < 900 ? 48 : 16;
        return [d.left - r.left - gx, d.top - r.top - gy, d.right - r.left + gx, Math.max(H, d.bottom - r.top) + 40];
      }
      return [-1e6, H - dockBand(W), 1e6, 1e6];
    }
    function computeView(r) {
      const W = Lay.cssW, H = Lay.cssH;
      const vh = root.innerHeight || H;
      const scrollY = root.scrollY || 0;
      const m = 10;
      View.left = m; View.top = m; View.right = W - m;
      // what the first screen shows: the canvas down to the fold, minus the dock
      View.bottom = Math.max(m + 40, Math.min(H, vh - (r.top + scrollY)) - 8);
      View.dock = dockRect(r);
      View.lim = Lay.R * 0.9;
      const cx = Lay.cx, cy = Lay.cy, lim = View.lim, dk = View.dock;
      const inside = (x, y) => x >= View.left && x <= View.right && y >= View.top && y <= View.bottom &&
        (x - cx) * (x - cx) + (y - cy) * (y - cy) <= lim * lim && !(x > dk[0] && x < dk[2] && y > dk[1] && y < dk[3]);
      // visible samples of the disc (centroid, bbox) and hidden ones (where a too-small layout may spill)
      let sx = 0, sy = 0, n = 0, hx = 0, hy = 0, hn = 0;
      let bx0 = 1e9, by0 = 1e9, bx1 = -1e9, by1 = -1e9;
      const G2 = 32;
      for (let i = 0; i < G2; i++) {
        for (let j = 0; j < G2; j++) {
          const x = cx - lim + ((i + 0.5) / G2) * 2 * lim, y = cy - lim + ((j + 0.5) / G2) * 2 * lim;
          if ((x - cx) * (x - cx) + (y - cy) * (y - cy) > lim * lim) continue;
          if (inside(x, y)) {
            sx += x; sy += y; n++;
            if (x < bx0) bx0 = x; if (x > bx1) bx1 = x; if (y < by0) by0 = y; if (y > by1) by1 = y;
          } else { hx += x; hy += y; hn++; }
        }
      }
      View.hidden = hn ? [hx / hn, hy / hn] : null;
      if (n < 4) {
        // (almost) nothing of the cake on the first screen: lay out over the disc and let it spill
        View.visC = [cx, cy - lim * 0.3];
        View.ex = cx; View.ey = cy - lim * 0.3; View.hx = lim * 0.15; View.hy = lim * 0.1;
        View.U = View.hy; View.short = 60;
        return;
      }
      const cell = (2 * lim) / G2;
      bx0 -= cell / 2; bx1 += cell / 2; by0 -= cell / 2; by1 += cell / 2;
      const mx = sx / n, my = sy / n;
      View.visC = [mx, my];
      const bw = Math.max(cell, bx1 - bx0), bh = Math.max(cell, by1 - by0);
      const a = clamp(bw / bh, 0.6, 2.8);
      const fits = (ex, ey, t) => {
        for (let k = 0; k < 28; k++) {
          const th = (k / 28) * TAU;
          if (!inside(ex + Math.cos(th) * a * t, ey + Math.sin(th) * t)) return false;
        }
        for (let k = 0; k < 10; k++) {
          const th = ((k + 0.5) / 10) * TAU;
          if (!inside(ex + Math.cos(th) * a * t * 0.6, ey + Math.sin(th) * t * 0.6)) return false;
        }
        return true;
      };
      let best = { ex: mx, ey: my, t: 0, i: 0, j: 0 };
      for (let i = -5; i <= 5; i++) {
        for (let j = -5; j <= 5; j++) {
          const ex = mx + i * 0.06 * bw, ey = my + j * 0.06 * bh;
          if (!inside(ex, ey)) continue;
          let lo = 0, hi = bh;
          for (let it = 0; it < 14; it++) { const mid = (lo + hi) / 2; if (fits(ex, ey, mid)) lo = mid; else hi = mid; }
          const score = lo * (1 - 0.015 * Math.hypot(i, j));
          if (score > best.t * (1 - 0.015 * Math.hypot(best.i, best.j))) best = { ex, ey, t: lo, i, j };
        }
      }
      View.ex = best.ex; View.ey = best.ey;
      View.hx = Math.max(6, a * best.t); View.hy = Math.max(6, best.t);
      // wide, short strips: let flowers use a bit more of the width than the short side alone allows
      const ar = View.hx / View.hy;
      View.U = Math.min(View.hx, View.hy) * (ar > 1.6 ? Math.min(1.2, Math.sqrt(ar / 1.6)) : 1);
      View.short = Math.max(60, Math.min(bw, bh));
    }

    // The frame the showcase is laid out in: the visible ellipse, but never so small that the peony
    // drops below a readable size. Too small a region spills toward the hidden side (dock, fold, edge).
    const Comp = { ex: 0, ey: 0, hx: 1, hy: 1, U: 1, spill: false };
    function computeComp() {
      const R = Lay.R;
      let ex = View.ex, ey = View.ey, hx = View.hx, hy = View.hy, U = View.U;
      const capU = 0.62 * R;
      if (U > capU) { const f = capU / U; U *= f; hx *= f; hy *= f; }
      const vmin = Math.min(root.innerWidth || Lay.cssW, root.innerHeight || Lay.cssH);
      const minP = Math.min(Math.max(46, 0.13 * vmin), 0.36 * R);
      const peony = COMP[0][3] * U;
      Comp.spill = false;
      if (peony < minP) {
        const k = minP / peony;
        let dx = 0, dy = 1;
        if (View.hidden && View.visC) {
          dx = View.hidden[0] - View.visC[0]; dy = View.hidden[1] - View.visC[1];
          const l = Math.hypot(dx, dy) || 1; dx /= l; dy /= l;
        }
        ex += dx * hx * (k - 1); ey += dy * hy * (k - 1);
        hx *= k; hy *= k; U *= k;
        Comp.spill = true;
      }
      const lim = View.lim;
      const dcx = ex - Lay.cx, dcy = ey - Lay.cy, dd = Math.hypot(dcx, dcy);
      const maxD = Math.max(0, lim - Math.min(hx, hy) * 0.9);
      if (dd > maxD && dd > 0) { ex = Lay.cx + (dcx * maxD) / dd; ey = Lay.cy + (dcy * maxD) / dd; }
      Comp.ex = ex; Comp.ey = ey; Comp.hx = hx; Comp.hy = hy; Comp.U = U;
    }

    // What is on screen right now (canvas px): the scrolled viewport minus the dock as it is now.
    const Live = { top: 0, bottom: 0, dock: null };
    function updateLive() {
      const r = readCanvasRect();
      const vh = root.innerHeight || Lay.cssH;
      Live.top = Math.max(View.top, -r.top + 10);
      Live.bottom = Math.max(Live.top + 40, Math.min(Lay.cssH - 8, vh - r.top - 8));
      Live.dock = dockRect(r);
      return Live;
    }
    // Is a jelly-local point (R units) inside a region, with a margin in px?
    //   'comp' (default): where the showcase may go (the visible region, or the whole jelly when it spills)
    //   'vis': the visible region of the first screen; 'live': what is on screen right now
    function inView(x, y, m, mode) {
      const px = Lay.cx + x * Lay.R, py = Lay.cy + y * Lay.R;
      if (Math.hypot(px - Lay.cx, py - Lay.cy) > View.lim - m) return false;
      if ((mode == null || mode === 'comp') && Comp.spill) return true;
      const B = mode === 'live' ? Live : View;
      if (px < View.left + m || px > View.right - m || py < B.top + m || py > B.bottom - m) return false;
      const d = B.dock;
      if (d && px > d[0] - m && px < d[2] + m && py > d[1] - m && py < d[3] + m) return false;
      return true;
    }
    // nearest point that is inside the region (grid search; the region need not be convex)
    function nearestIn(x, y, m, mode) {
      const R = Lay.R, lim = View.lim / R;
      let best = null, bd = 1e9;
      const G = 22;
      for (let i = 0; i < G; i++) {
        for (let j = 0; j < G; j++) {
          const qx = -lim + ((i + 0.5) / G) * 2 * lim, qy = -lim + ((j + 0.5) / G) * 2 * lim;
          if (!inView(qx, qy, m, mode)) continue;
          const d = (qx - x) * (qx - x) + (qy - y) * (qy - y);
          if (d < bd) { bd = d; best = [qx, qy]; }
        }
      }
      return best;
    }
    function clampToView(x, y, m, mode) {
      if (inView(x, y, m, mode)) return [x, y];
      let mm = m;
      for (let t = 0; t < 4; t++) {
        const c = nearestIn(x, y, mm, mode);
        if (c) {
          let lo = 0, hi = 1;
          for (let i = 0; i < 16; i++) {
            const mid = (lo + hi) / 2;
            if (inView(c[0] + (x - c[0]) * mid, c[1] + (y - c[1]) * mid, mm, mode)) lo = mid; else hi = mid;
          }
          return [c[0] + (x - c[0]) * lo, c[1] + (y - c[1]) * lo];
        }
        mm *= 0.4;
      }
      return [x, y];
    }
    // cheap per-frame clamp for the gloss: pull toward the visible ellipse's centre
    function clampSimple(x, y, m) {
      if (inView(x, y, m, 'vis')) return [x, y];
      const ex = (View.ex - Lay.cx) / Lay.R, ey = (View.ey - Lay.cy) / Lay.R;
      if (!inView(ex, ey, 0, 'vis')) return [ex, ey];
      let lo = 0, hi = 1;
      for (let i = 0; i < 14; i++) {
        const mid = (lo + hi) / 2;
        if (inView(ex + (x - ex) * mid, ey + (y - ey) * mid, m, 'vis')) lo = mid; else hi = mid;
      }
      return [ex + (x - ex) * lo, ey + (y - ey) * lo];
    }

    /* ---------------- cached static art */

    let plateSpr = null, plateX = 0, plateY = 0, rimSpr = null, specSpr = null, specOX = 0, specOY = 0, dimpleGrad = null;
    const needleGrad = {};
    let ND = null; // needle dimensions

    function buildStatic() {
      const dpr = Lay.dpr;
      // plate, cropped to the canvas
      const Rp = Lay.Rp * dpr;
      const pad = Rp * 0.22;
      const pcx = Lay.cx * dpr, pcy = Lay.cy * dpr;
      const x0 = Math.max(0, Math.floor(pcx - Rp - pad)), y0 = Math.max(0, Math.floor(pcy - Rp - pad));
      const x1 = Math.min(canvas.width, Math.ceil(pcx + Rp + pad)), y1 = Math.min(canvas.height, Math.ceil(pcy + Rp + pad));
      plateSpr = mkCanvas(Math.max(1, x1 - x0), Math.max(1, y1 - y0));
      plateX = x0; plateY = y0;
      const p = plateSpr.getContext('2d');
      p.translate(-x0, -y0);
      const c = { x: pcx, y: pcy };
      p.save();
      p.shadowColor = 'rgba(30,58,36,0.18)';
      p.shadowBlur = Math.min(Rp * 0.1, 90 * dpr);
      p.shadowOffsetX = 40000 + Math.min(Rp * 0.03, 22 * dpr);
      p.shadowOffsetY = Math.min(Rp * 0.05, 36 * dpr);
      p.beginPath(); p.arc(c.x - 40000, c.y, Rp * 0.985, 0, TAU); p.fill();
      p.shadowColor = 'rgba(30,58,36,0.12)';
      p.shadowBlur = Math.min(Rp * 0.025, 20 * dpr);
      p.shadowOffsetX = 40000 + 3 * dpr;
      p.shadowOffsetY = 6 * dpr;
      p.beginPath(); p.arc(c.x - 40000, c.y, Rp * 0.995, 0, TAU); p.fill();
      p.restore();
      let g = p.createRadialGradient(c.x - Rp * 0.18, c.y - Rp * 0.22, 0, c.x, c.y, Rp * 1.02);
      g.addColorStop(0, '#FFFFFF');
      g.addColorStop(0.7, '#FDFDFC');
      g.addColorStop(0.92, '#F5F6F3');
      g.addColorStop(1, '#EEF0EC');
      p.fillStyle = g;
      p.beginPath(); p.arc(c.x, c.y, Rp, 0, TAU); p.fill();
      // rim band: light top-left, shaded bottom-right
      const wr = 0.95;
      p.save();
      p.beginPath(); p.arc(c.x, c.y, Rp, 0, TAU); p.arc(c.x, c.y, Rp * wr, 0, TAU, true);
      g = p.createLinearGradient(c.x - Rp, c.y - Rp, c.x + Rp, c.y + Rp);
      g.addColorStop(0, 'rgba(255,255,255,0.9)');
      g.addColorStop(0.5, 'rgba(255,255,255,0)');
      g.addColorStop(1, 'rgba(30,58,36,0.07)');
      p.fillStyle = g;
      p.fill('evenodd');
      p.restore();
      g = p.createRadialGradient(c.x, c.y, Rp * 0.7, c.x, c.y, Rp * wr);
      g.addColorStop(0, 'rgba(30,58,36,0)');
      g.addColorStop(1, 'rgba(30,58,36,0.03)');
      p.fillStyle = g;
      p.beginPath(); p.arc(c.x, c.y, Rp * wr, 0, TAU); p.fill();
      p.lineWidth = Math.max(1, dpr * 0.8);
      p.strokeStyle = 'rgba(30,58,36,0.07)';
      p.beginPath(); p.arc(c.x, c.y, Rp * wr, 0, TAU); p.stroke();
      p.strokeStyle = 'rgba(255,255,255,0.95)';
      p.beginPath(); p.arc(c.x + dpr, c.y + dpr * 1.2, Rp * wr, 0, TAU); p.stroke();
      p.lineWidth = Math.max(1, dpr);
      p.strokeStyle = 'rgba(30,58,36,0.1)';
      p.beginPath(); p.arc(c.x, c.y, Rp - dpr * 0.5, 0, TAU); p.stroke();

      // Fresnel rim reflection, white, light toward +x; covers x in [-0.05R, 1.05R], y in [-1.05R, 1.05R]
      const R = Lay.R * dpr;
      rimSpr = mkCanvas(R * (1.05 - RIM_X0), R * 2.1);
      let x = rimSpr.getContext('2d');
      x.translate(-R * RIM_X0, R * 1.05);
      g = x.createRadialGradient(0, 0, R * 0.84, 0, 0, R * 0.99);
      g.addColorStop(0, 'rgba(255,255,255,0)');
      g.addColorStop(0.4, 'rgba(255,255,255,0.16)');
      g.addColorStop(0.66, 'rgba(255,255,255,0.62)');
      g.addColorStop(0.78, 'rgba(255,255,255,0.7)');
      g.addColorStop(0.9, 'rgba(255,255,255,0.22)');
      g.addColorStop(1, 'rgba(255,255,255,0)');
      x.fillStyle = g;
      x.beginPath(); x.arc(0, 0, R, 0, TAU); x.fill();
      g = x.createRadialGradient(0, 0, R * 0.55, 0, 0, R);
      g.addColorStop(0, 'rgba(255,255,255,0)');
      g.addColorStop(0.75, 'rgba(255,255,255,0.12)');
      g.addColorStop(1, 'rgba(255,255,255,0)');
      x.fillStyle = g;
      x.beginPath(); x.arc(0, 0, R, 0, TAU); x.fill();
      x.globalCompositeOperation = 'destination-in';
      g = x.createLinearGradient(0, 0, R, 0);
      g.addColorStop(0, 'rgba(0,0,0,0)');
      g.addColorStop(0.4, 'rgba(0,0,0,0.25)');
      g.addColorStop(0.78, 'rgba(0,0,0,1)');
      g.addColorStop(1, 'rgba(0,0,0,1)');
      x.fillStyle = g;
      x.fillRect(-R, -R * 1.1, R * 2.2, R * 2.2);

      // specular cluster centred on the highlight point, light toward +x, sized to the view
      const U = View.U * dpr;
      specSpr = mkCanvas(U * 1.05, U * 1.3);
      specOX = U * 0.62; specOY = U * 0.65;
      x = specSpr.getContext('2d');
      x.translate(specOX, specOY);
      x.save();
      x.translate(-U * 0.12, 0);
      x.scale(0.58, 1);
      g = x.createRadialGradient(0, 0, 0, 0, 0, U * 0.5);
      g.addColorStop(0, 'rgba(255,255,255,0.3)');
      g.addColorStop(0.45, 'rgba(255,255,255,0.12)');
      g.addColorStop(1, 'rgba(255,255,255,0)');
      x.fillStyle = g;
      x.beginPath(); x.arc(0, 0, U * 0.5, 0, TAU); x.fill();
      x.restore();
      // window band: a piece of a circle concentric with the dome, soft-edged
      const rb = U * 1.05;
      x.save();
      x.lineCap = 'round';
      x.shadowColor = 'rgba(255,255,255,0.95)';
      x.shadowBlur = U * 0.07;
      x.shadowOffsetX = 40000;
      x.lineWidth = U * 0.15;
      x.strokeStyle = 'rgba(255,255,255,0.75)';
      x.beginPath(); x.arc(-rb - 40000, 0, rb, -0.38, 0.38); x.stroke();
      x.restore();
      x.save();
      x.globalCompositeOperation = 'destination-out';
      g = x.createLinearGradient(0, -U * 0.55, 0, U * 0.55);
      g.addColorStop(0, 'rgba(0,0,0,1)');
      g.addColorStop(0.2, 'rgba(0,0,0,0.75)');
      g.addColorStop(0.46, 'rgba(0,0,0,0.05)');
      g.addColorStop(0.8, 'rgba(0,0,0,0.8)');
      g.addColorStop(1, 'rgba(0,0,0,1)');
      x.fillStyle = g;
      x.fillRect(-U * 0.3, -U * 0.65, U * 0.75, U * 1.3);
      x.restore();
      x.save();
      x.lineCap = 'round';
      x.shadowColor = 'rgba(255,255,255,0.8)';
      x.shadowBlur = U * 0.012;
      x.shadowOffsetX = 40000;
      x.lineWidth = U * 0.05;
      x.strokeStyle = 'rgba(255,255,255,0.4)';
      x.beginPath(); x.arc(-rb - 40000 + U * 0.012, 0, rb, -0.22, 0.12); x.stroke();
      x.restore();
      // sharp glints
      x.save();
      x.translate(U * 0.13, -U * 0.27);
      x.rotate(0.55);
      x.scale(1, 0.5);
      g = x.createRadialGradient(0, 0, 0, 0, 0, U * 0.05);
      g.addColorStop(0, 'rgba(255,255,255,1)');
      g.addColorStop(0.4, 'rgba(255,255,255,0.85)');
      g.addColorStop(1, 'rgba(255,255,255,0)');
      x.fillStyle = g;
      x.beginPath(); x.arc(0, 0, U * 0.05, 0, TAU); x.fill();
      x.restore();
      x.save();
      x.translate(-U * 0.16, U * 0.3);
      g = x.createRadialGradient(0, 0, 0, 0, 0, U * 0.028);
      g.addColorStop(0, 'rgba(255,255,255,0.95)');
      g.addColorStop(1, 'rgba(255,255,255,0)');
      x.fillStyle = g;
      x.beginPath(); x.arc(0, 0, U * 0.028, 0, TAU); x.fill();
      x.restore();

      // needle (sized to the visible region so it reads the same on a phone and a desktop)
      const n = View.short;
      const Ltot = clamp(n * 0.62, 120, 340);
      ND = {
        Ltot,
        Ls: Ltot * 0.66, tipW: Math.max(0.7, n * 0.003), bw: Math.max(2, n * 0.0095),
        fL: Ltot * 0.06, fw: Math.max(4, n * 0.026),
        hL: Ltot * 0.24, hw0: Math.max(6, n * 0.034), hw1: Math.max(9, n * 0.054),
        flL: Ltot * 0.04, flW: Math.max(13, n * 0.08),
      };
      let ng = ctx.createLinearGradient(0, -ND.bw / 2, 0, ND.bw / 2);
      ng.addColorStop(0, '#59626A');
      ng.addColorStop(0.3, '#F4F7F9');
      ng.addColorStop(0.55, '#AEB6BC');
      ng.addColorStop(1, '#4C545B');
      needleGrad.shaft = ng;
      ng = ctx.createLinearGradient(0, -ND.fw / 2, 0, ND.fw / 2);
      ng.addColorStop(0, '#6A737A');
      ng.addColorStop(0.3, '#F7F9FA');
      ng.addColorStop(0.6, '#B7BFC4');
      ng.addColorStop(1, '#575F66');
      needleGrad.ferrule = ng;
      ng = ctx.createLinearGradient(0, -ND.hw1 / 2, 0, ND.hw1 / 2);
      ng.addColorStop(0, 'rgba(255,255,255,0.12)');
      ng.addColorStop(0.26, 'rgba(255,255,255,0.7)');
      ng.addColorStop(0.5, 'rgba(255,255,255,0.08)');
      ng.addColorStop(1, 'rgba(0,0,0,0.2)');
      needleGrad.hubShine = ng;

      const Uc = View.U;
      dimpleGrad = ctx.createRadialGradient(0, 0, 0, 0, 0, Uc * 0.22);
      dimpleGrad.addColorStop(0, 'rgba(0,0,0,0.09)');
      dimpleGrad.addColorStop(0.6, 'rgba(0,0,0,0.035)');
      dimpleGrad.addColorStop(1, 'rgba(0,0,0,0)');
    }

    function buildGradients() {
      const R = Lay.R;
      const body = cur.body, rim = cur.rim, glow = cur.glow;
      const ba = body[3];
      const cA = ba * (0.5 + 0.5 * ba);
      const kx = KEY.cp * R * 0.22, ky = KEY.sp * R * 0.22;
      let g = ctx.createRadialGradient(kx, ky, 0, 0, 0, R);
      g.addColorStop(0, css(mix(body, glow, 0.32), cA));
      g.addColorStop(0.4, css(mix(body, glow, 0.12), lerp(cA, ba, 0.5)));
      g.addColorStop(0.7, css(body, Math.min(1, ba * 1.1)));
      g.addColorStop(0.88, css(mix(body, rim, 0.4), Math.min(1, ba * 1.18 + 0.06)));
      g.addColorStop(1, css(rim, Math.min(1, ba * 1.3 + 0.2)));
      G.body = g;
      // gelatin over the contents: a light tint everywhere, deepening toward the rim
      const tA = 0.06 + 0.12 * ba;
      g = ctx.createRadialGradient(0, 0, 0, 0, 0, R * 1.01);
      g.addColorStop(0, css(body, tA));
      g.addColorStop(0.55, css(body, tA * 1.1));
      g.addColorStop(0.74, css(mix(body, rim, 0.5), 0.14 + 0.06 * ba));
      g.addColorStop(0.88, css(rim, 0.3 + 0.12 * ba));
      g.addColorStop(0.96, css(rim, 0.55 + 0.1 * ba));
      g.addColorStop(1, css(rim, 0.8));
      G.over = g;
      g = ctx.createRadialGradient(0, 0, R * 0.8, 0, 0, R * 1.14);
      const castC = mix(rim, body, 0.35);
      g.addColorStop(0, css(castC, 0.34));
      g.addColorStop(0.5, css(castC, 0.22));
      g.addColorStop(0.75, css(castC, 0.08));
      g.addColorStop(1, css(castC, 0));
      G.cast = g;
      g = ctx.createRadialGradient(-R * 0.6, 0, 0, -R * 0.6, 0, R * 0.36);
      g.addColorStop(0, css(glow, 0.45));
      g.addColorStop(0.6, css(glow, 0.15));
      g.addColorStop(1, css(glow, 0));
      G.caustic = g;
      g = ctx.createLinearGradient(R, 0, -R, 0);
      g.addColorStop(0, css(glow, 0));
      g.addColorStop(0.45, css(glow, 0.12));
      g.addColorStop(1, css(mix(glow, [255, 255, 255, 1], 0.3), 0.75));
      G.refr = g;
      g = ctx.createLinearGradient(R, 0, -R, 0);
      g.addColorStop(0, css(glow, 0.04));
      g.addColorStop(1, css(glow, 0.34));
      G.refrSoft = g;
      G.edge = css(shade(rim, -0.35), 0.38);
      G.edgeIn = css(rim, 0.22);
      G.ripA = css(mix(glow, [255, 255, 255, 1], 0.55), 1);
      G.ripB = css(rim, 1);
      gradsDirty = false;
    }

    /* ---------------- sprites */

    function ensureSprite(it) {
      const Rd = Lay.Rdev;
      if (it.sprite && it.sR === Rd) return;
      const S = it.size * Rd;
      const bb = it.bbox;
      const w = (bb[2] - bb[0]) * S, h = (bb[3] - bb[1]) * S;
      if (!it.sprite) it.sprite = mkCanvas(w, h);
      else { it.sprite.width = Math.max(1, Math.ceil(w)); it.sprite.height = Math.max(1, Math.ceil(h)); }
      it.sctx = it.sprite.getContext('2d');
      it.ox = -bb[0] * S;
      it.oy = -bb[1] * S;
      it.sR = Rd;
      for (let i = 0; i < it.committed; i++) bakeUnit(it, i);
      it.shadowDirty = true;
    }
    function bakeUnit(it, i) {
      const c = it.sctx;
      const S = it.size * it.sR;
      c.setTransform(1, 0, 0, 1, it.ox, it.oy);
      c.rotate(it.rot);
      c.globalAlpha = 1;
      drawUnit(c, it.units[i], S, 1, 1);
    }
    function buildShadow(it) {
      if (!it.sprite) return;
      const w = Math.ceil(it.sprite.width / 2), h = Math.ceil(it.sprite.height / 2);
      if (!it.shadow) it.shadow = mkCanvas(w, h);
      else if (it.shadow.width !== w || it.shadow.height !== h) { it.shadow.width = w; it.shadow.height = h; }
      const x = it.shadow.getContext('2d');
      x.setTransform(1, 0, 0, 1, 0, 0);
      x.clearRect(0, 0, w, h);
      x.shadowColor = '#000';
      x.shadowBlur = Math.max(2, it.size * it.sR * 0.055);
      x.shadowOffsetX = 30000;
      x.drawImage(it.sprite, -30000, 0, w, h);
      it.shadowDirty = false;
    }
    function rebuildSprites() {
      for (const it of allItems()) {
        if (it.committed > 0 || growing.has(it)) {
          ensureSprite(it);
          if (it.committed > 0) buildShadow(it);
        }
      }
    }
    function allItems() {
      const a = showLeaves.concat(showFlowers);
      for (const v of visitors) { for (const l of v.leaves) a.push(l); a.push(v); }
      return a;
    }

    /* ---------------- composition */

    function placeLeaves(f, nWant, len, others, rnd, out, tone, sep, avoid, mode) {
      const chosen = avoid ? avoid.slice() : [];
      const minSep = sep || 0.8;
      const marginPx = 4;
      for (let n = 0; n < nWant; n++) {
        let best = null, bestScore = -1e9;
        for (let j = 0; j < 40; j++) {
          const phi = (j / 40) * TAU + rnd() * 0.08;
          let ok = true;
          for (const c of chosen) {
            const d = Math.abs((((phi - c + Math.PI) % TAU) + TAU) % TAU - Math.PI);
            if (d < minSep) { ok = false; break; }
          }
          if (!ok) continue;
          const dx = Math.cos(phi), dy = Math.sin(phi);
          const bd = f.size * (tone ? 0.34 : 0.45);
          let L = len;
          const bx = f.x + dx * bd, by = f.y + dy * bd;
          let tx = bx + dx * L, ty = by + dy * L;
          if (!inView(tx, ty, marginPx, mode)) {
            // shorten if it would poke out of the jelly or out of sight
            let lo = 0, hi = L;
            for (let i = 0; i < 12; i++) { const mid = (lo + hi) / 2; if (inView(bx + dx * mid, by + dy * mid, marginPx, mode)) lo = mid; else hi = mid; }
            L = lo;
            if (L < len * 0.66) continue;
            tx = bx + dx * L; ty = by + dy * L;
          }
          const mx = bx + dx * L * 0.6, my = by + dy * L * 0.6;
          let minClear = 1;
          for (const o of others) {
            if (o === f) continue;
            const dm = Math.hypot(mx - o.x, my - o.y) - o.size * 0.95;
            const dt = Math.hypot(tx - o.x, ty - o.y) - o.size * 0.95;
            minClear = Math.min(minClear, dm, dt * 0.8);
          }
          for (const l of out) {
            const lx = l.x + Math.cos(l.rot) * l.size * 0.6, ly = l.y + Math.sin(l.rot) * l.size * 0.6;
            const d = Math.hypot(mx - lx, my - ly);
            const lim = (l.size + L) * (tone === 'light' ? 0.2 : 0.35);
            if (d < lim) minClear -= (lim - d) * 2;
          }
          const score = minClear / Math.max(0.05, f.size) + (L / len) * 0.2 + rnd() * 0.05;
          if (score > bestScore) { bestScore = score; best = { phi, bx, by, L }; }
        }
        if (!best) break;
        chosen.push(best.phi);
        const rot = best.phi + (rnd() - 0.5) * 0.32;
        out.push(mkLeaf(best.bx, best.by, best.L, rot, 0, tone));
      }
      return chosen;
    }

    // a small fan of leaves in the biggest gaps between flowers
    function fillerClusters(nClusters, len, rnd, flowers, out) {
      const clusters = [];
      for (let c = 0; c < nClusters; c++) {
        let best = null, bestS = -1e9;
        for (let i = 0; i < 140; i++) {
          const a = rnd() * TAU, r = Math.sqrt(rnd());
          const x = (Comp.ex - Lay.cx + Math.cos(a) * r * Comp.hx) / Lay.R, y = (Comp.ey - Lay.cy + Math.sin(a) * r * Comp.hy) / Lay.R;
          if (!inView(x, y, len * Lay.R * 0.5)) continue;
          let sc = 1;
          for (const f of flowers) sc = Math.min(sc, Math.hypot(x - f.x, y - f.y) - f.size * 0.9);
          for (const l of out) sc = Math.min(sc, (Math.hypot(x - (l.x + Math.cos(l.rot) * l.size * 0.5), y - (l.y + Math.sin(l.rot) * l.size * 0.5)) - l.size * 0.3) * 1.4);
          for (const l of (View.allLeaves || [])) sc = Math.min(sc, (Math.hypot(x - (l.x + Math.cos(l.rot) * l.size * 0.55), y - (l.y + Math.sin(l.rot) * l.size * 0.55)) - l.size * 0.2) * 1.6);
          for (const q of clusters) sc = Math.min(sc, Math.hypot(x - q[0], y - q[1]) - len * 1.2);
          if (sc > bestS) { bestS = sc; best = [x, y]; }
        }
        if (!best || bestS < -len * 0.3) break;
        clusters.push(best);
        // fan pointing away from the nearest flower
        let nf = flowers[0], nd = 1e9;
        for (const f of flowers) { const d = Math.hypot(best[0] - f.x, best[1] - f.y) - f.size; if (d < nd) { nd = d; nf = f; } }
        const away = Math.atan2(best[1] - nf.y, best[0] - nf.x);
        const n = 2 + (rnd() < 0.6 ? 1 : 0);
        for (let k = 0; k < n; k++) {
          const a = away + (k - (n - 1) / 2) * 0.62 + (rnd() - 0.5) * 0.2;
          const L = len * (0.85 + rnd() * 0.25);
          const bx = best[0] - Math.cos(a) * L * 0.3, by = best[1] - Math.sin(a) * L * 0.3;
          let tx = bx + Math.cos(a) * L, ty = by + Math.sin(a) * L;
          let LL = L;
          if (!inView(tx, ty, 4)) {
            let lo = 0, hi = L;
            for (let i = 0; i < 12; i++) { const mid = (lo + hi) / 2; if (inView(bx + Math.cos(a) * mid, by + Math.sin(a) * mid, 4)) lo = mid; else hi = mid; }
            LL = lo;
          }
          if (LL < L * 0.55) continue;
          out.push(mkLeaf(bx, by, LL, a, 0, k === (n >> 1) ? 'light' : 'dark'));
        }
      }
    }

    function buildShowcase() {
      const R = Lay.R, U = Comp.U;
      const rnd = rng(20261204);
      const portrait = Comp.hy > Comp.hx * 1.05;
      const cap = 1;
      showFlowers.length = 0;
      showLeaves.length = 0;
      for (const s of COMP) {
        const nx = portrait ? s[2] : s[1], ny = portrait ? s[1] : s[2];
        let px = Comp.ex - Lay.cx + nx * Comp.hx, py = Comp.ey - Lay.cy + ny * Comp.hy;
        const size = s[3] * U * cap;
        // never poke out of the jelly
        const d = Math.hypot(px, py), maxD = Math.max(0, View.lim - size * 0.95);
        if (d > maxD && d > 0) { px *= maxD / d; py *= maxD / d; }
        showFlowers.push(mkFlower(s[0], px / R, py / R, size / R, rnd() * TAU, false, s[4]));
      }
      const dark = [], light = [];
      showFlowers.forEach((f, i) => {
        const len = (COMP_LEAVES[i][1] * U * cap) / R;
        const nd = COMP_LEAVES[i][0], nl = COMP_LEAVES[i][2];
        const b0 = dark.length;
        const angs = placeLeaves(f, nd, len * 1.05, showFlowers, rnd, dark, 'dark', 0.62);
        const b1 = light.length;
        placeLeaves(f, nl, len * 0.88, showFlowers, rnd, light, 'light', 0.3, angs);
        f.darkLeaves = dark.slice(b0);
        f.lightLeaves = light.slice(b1);
        f.leaves = f.darkLeaves.concat(f.lightLeaves);
      });
      const fill = [];
      View.allLeaves = dark.concat(light);
      fillerClusters(6, (0.46 * U * cap) / R, rnd, showFlowers, fill);
      for (const l of fill) dark.push(l);
      View.fill = fill;
      for (const l of dark) showLeaves.push(l);
      for (const l of light) showLeaves.push(l);
      // draw order: dark leaves underneath, light ones on top
      View.comp = { W: Lay.cssW, R: Lay.R, U: Comp.U };
    }

    // Visitor flowers keep their place relative to the composition frame; after a layout change they are
    // re-mapped into the new frame (and onto the screen), keeping their size proportionate.
    function remapVisitors() {
      if (!visitors.length) return;
      updateLive();
      const R = Lay.R;
      for (const v of visitors) {
        if (!v.rel) continue;
        const size = Math.max(v.rel.ns * Comp.U, minVisitorPx()) / R;
        const px = Comp.ex + v.rel.nx * Comp.U - Lay.cx, py = Comp.ey + v.rel.ny * Comp.U - Lay.cy;
        const p = clampToView(px / R, py / R, size * R * 0.9, 'live');
        v.x = p[0]; v.y = p[1]; v.size = size; v.sR = -1;
        for (const l of v.leaves) {
          if (!l.lrel) continue;
          l.x = v.x + l.lrel.dx * v.size; l.y = v.y + l.lrel.dy * v.size; l.size = l.lrel.ls * v.size; l.sR = -1;
        }
      }
    }
    function rebuildShowcase() {
      for (const it of showLeaves) growing.delete(it);
      for (const it of showFlowers) growing.delete(it);
      View.fill = null;
      for (let i = jobs.length - 1; i >= 0; i--) if (!jobs[i].it.visitor) jobs.splice(i, 1);
      buildShowcase();
      remapVisitors();
      if (started) {
        const now = performance.now();
        if (reduced || now - T0 > 3600) {
          for (const it of showLeaves) completeNow(it);
          for (const it of showFlowers) completeNow(it);
        } else scheduleIntro(T0);
      }
      rebuildSprites();
    }

    /* ---------------- scheduling */

    function schedule(it, t0, per, dur) {
      const n = it.units.length;
      it.start = new Float64Array(n);
      it.dur = new Float32Array(n);
      for (let i = 0; i < n; i++) { it.start[i] = t0 + i * per; it.dur[i] = dur; }
      it.committed = 0;
      it.kicked = 0;
      it.done = false;
      if (it.sctx) it.sctx.clearRect(0, 0, it.sprite.width, it.sprite.height);
      growing.add(it);
    }
    function scheduleSpan(it, t0, span, dur) {
      const n = it.units.length;
      schedule(it, t0, n > 1 ? span / (n - 1) : 0, dur);
    }
    function completeNow(it) {
      const n = it.units.length;
      it.start = new Float64Array(n).fill(-1e9);
      it.dur = new Float32Array(n).fill(1);
      ensureSprite(it);
      for (let i = it.committed; i < n; i++) bakeUnit(it, i);
      it.committed = n;
      it.kicked = n;
      it.done = true;
      growing.delete(it);
      buildShadow(it);
      invalidate();
    }

    function startIntro(now) {
      started = true;
      T0 = now;
      if (reduced) {
        for (const it of showLeaves) completeNow(it);
        for (const it of showFlowers) completeNow(it);
        impactDone = true;
        plateAlpha = 1; jellyAlpha = 1; dropScale = 1;
        return;
      }
      plateAlpha = 0; jellyAlpha = 0; dropScale = 1.12;
      scheduleIntro(now);
    }

    function scheduleIntro(t0) {
      const big = showFlowers[0];
      // needle job: the big peony petal by petal (outer layer inward), then its leaves
      const n = big.units.length;
      const tIn = t0 + 500, tUnits = t0 + 720, per = 38, dur = 80;
      schedule(big, tUnits, per, dur);
      big.needle = true;
      big.kickStr = 0.025;
      const tLeaves = tUnits + (n - 1) * per + dur * 0.6;
      const leafPer = 80;
      // leaves underneath grow in while the petals go in; the needle adds the top leaves at the end
      big.darkLeaves.forEach((l, j) => schedule(l, t0 + 1250 + j * 110, 0, 260));
      big.lightLeaves.forEach((l, j) => { schedule(l, tLeaves + j * leafPer, 0, 140); l.kickStr = 0.03; l.needle = true; });
      const tOut = tLeaves + big.lightLeaves.length * leafPer + 60;
      const nf = needleFor(big);
      jobs.unshift({ it: big, leaves: big.lightLeaves, tIn, tUnits, per, dur, tLeaves, leafPer, tOut, begun: true, w: 30, ang: nf.ang, ls: nf.ls });
      (View.fill || []).forEach((l, j) => schedule(l, t0 + 2350 + j * 85, 0, 260));
      // the other flowers bloom without a needle, staggered
      const starts = [1600, 1830, 2060, 2300];
      for (let i = 1; i < showFlowers.length; i++) {
        const f = showFlowers[i];
        const t = t0 + starts[i - 1];
        f.leaves.forEach((l, j) => schedule(l, t + j * 70, 0, 250));
        const span = f.variant === 'dandelion' ? 760 : 700;
        scheduleSpan(f, t + 80, span, f.variant === 'dandelion' ? 240 : 190);
      }
    }

    /* ---------------- physics */

    function stepPhysics(dt) {
      const h = 1 / 240;
      let steps = Math.ceil(dt / h);
      if (steps > 14) steps = 14;
      const hh = dt / steps;
      for (let s = 0; s < steps; s++) {
        for (let i = 0; i < 4; i++) {
          const w2 = MODE_W2[i], c = 2 * ZETA * Math.sqrt(w2);
          VC[i] += (-w2 * MC[i] - c * VC[i]) * hh; MC[i] += VC[i] * hh;
          VS[i] += (-w2 * MS[i] - c * VS[i]) * hh; MS[i] += VS[i] * hh;
        }
        VB += (-210 * BR - 2 * 0.16 * 14.5 * VB) * hh; BR += VB * hh;
        VSx += (-140 * SWx - 2 * 0.13 * 11.8 * VSx) * hh; SWx += VSx * hh;
        VSy += (-140 * SWy - 2 * 0.13 * 11.8 * VSy) * hh; SWy += VSy * hh;
        VP += (-480 * SP - 2 * 0.26 * 21.9 * VP) * hh; SP += VP * hh;
        VQ += (-480 * SQ - 2 * 0.26 * 21.9 * VQ) * hh; SQ += VQ * hh;
      }
      // soft limits: bouncy, never broken
      for (let i = 0; i < 4; i++) {
        const a = Math.hypot(MC[i], MS[i]);
        if (a > MODE_MAX[i]) { const f = MODE_MAX[i] / a; MC[i] *= f; MS[i] *= f; VC[i] *= 0.6; VS[i] *= 0.6; }
      }
      if (Math.abs(BR) > 0.045) { BR = clamp(BR, -0.045, 0.045); VB *= 0.6; }
      const sw = Math.hypot(SWx, SWy);
      if (sw > swayMax) { const f = swayMax / sw; SWx *= f; SWy *= f; VSx *= 0.6; VSy *= 0.6; }
      const sq = Math.hypot(SP, SQ);
      if (sq > 0.2) { const f = 0.2 / sq; SP *= f; SQ *= f; VP *= 0.6; VQ *= 0.6; }
    }
    function energy() {
      let e = BR * BR + VB * VB * 0.005 + SWx * SWx + SWy * SWy + (VSx * VSx + VSy * VSy) * 0.007 + SP * SP + SQ * SQ + (VP * VP + VQ * VQ) * 0.002;
      for (let i = 0; i < 4; i++) e += MC[i] * MC[i] + MS[i] * MS[i] + (VC[i] * VC[i] + VS[i] * VS[i]) / MODE_W2[i];
      return e;
    }
    function zeroPhysics() {
      MC.fill(0); MS.fill(0); VC.fill(0); VS.fill(0);
      BR = VB = SWx = SWy = VSx = VSy = SP = SQ = VP = VQ = 0;
    }

    // impulse at a point (jelly-local R units)
    function poke(x, y, str, squash) {
      if (reduced) return;
      str *= pokeGain;
      const rho = Math.hypot(x, y);
      const u = Math.min(1, rho);
      const th = Math.atan2(y, x);
      for (let i = 0; i < 4; i++) {
        const k = i + 2;
        const amp = ((str * 0.55) / (k - 0.6)) * (0.35 + 0.65 * Math.pow(u, k - 1));
        VC[i] -= amp * Math.cos(k * th);
        VS[i] -= amp * Math.sin(k * th);
      }
      VB += str * 0.3 * (1 - 0.7 * u);
      VSx -= str * 0.45 * u * Math.cos(th);
      VSy -= str * 0.45 * u * Math.sin(th);
      const q = (squash == null ? 1 : squash) * str * 0.5 * u;
      VP -= q * Math.cos(2 * th);
      VQ -= q * Math.sin(2 * th);
      wake();
    }

    /* ---------------- deformation helpers */

    function radiusAt(th) {
      const c1 = Math.cos(th), s1 = Math.sin(th);
      let ck = c1, sk = s1, r = 1 + BR + 0.35 * (SWx * c1 + SWy * s1);
      for (let i = 0; i < 4; i++) {
        const cn = ck * c1 - sk * s1, sn = sk * c1 + ck * s1;
        ck = cn; sk = sn;
        r += MC[i] * ck + MS[i] * sk;
      }
      return r * Lay.R;
    }
    function computeRadii() {
      const R = Lay.R;
      const c1 = COS[0], s1 = SIN[0];
      for (let i = 0; i < N; i++) {
        let r = 1 + BR + 0.35 * (SWx * c1[i] + SWy * s1[i]);
        for (let m = 0; m < 4; m++) r += MC[m] * COS[m + 1][i] + MS[m] * SIN[m + 1][i];
        rad[i] = r * R;
      }
    }
    function tracePath(c, off) {
      const c1 = COS[0], s1 = SIN[0];
      c.moveTo((rad[0] + off) * c1[0], (rad[0] + off) * s1[0]);
      for (let i = 1; i < N; i++) c.lineTo((rad[i] + off) * c1[i], (rad[i] + off) * s1[i]);
      c.closePath();
    }
    // same outline expressed in a frame rotated by phi, so light-aligned cached gradients line up
    function tracePathRot(c, off, cp, sp) {
      const c1 = COS[0], s1 = SIN[0];
      for (let i = 0; i < N; i++) {
        const r = rad[i] + off;
        const x = r * (c1[i] * cp + s1[i] * sp), y = r * (s1[i] * cp - c1[i] * sp);
        if (i === 0) c.moveTo(x, y); else c.lineTo(x, y);
      }
      c.closePath();
    }

    // displacement of a content point (local CSS px) -> scratch D
    const D = { x: 0, y: 0, rot: 0, sc: 1 };
    function displace(x, y) {
      const R = Lay.R;
      const rho = Math.hypot(x, y);
      const u = Math.min(1, rho / R);
      let dr = 0, dt = 0;
      let c1 = 1, s1 = 0;
      if (rho > 1e-4) {
        c1 = x / rho; s1 = y / rho;
        let ck = c1, sk = s1, pw = 1;
        for (let i = 0; i < 4; i++) {
          const cn = ck * c1 - sk * s1, sn = sk * c1 + ck * s1;
          ck = cn; sk = sn;
          dr += (MC[i] * ck + MS[i] * sk) * pw;
          dt += (-MC[i] * sk + MS[i] * ck) * pw;
          pw *= u;
        }
      }
      const radial = rho * (BR + dr);
      const tang = -rho * dt * 0.5;
      const swf = (1 - 0.6 * u * u) * R;
      D.x = x + radial * c1 - tang * s1 + SWx * swf;
      D.y = y + radial * s1 + tang * c1 + SWy * swf;
      D.rot = clamp(-dt * 0.7 * u, -0.12, 0.12);
      D.sc = 1 + 0.45 * (BR + dr * u);
    }

    /* ---------------- injection */

    function aliveCount() {
      let n = 0;
      for (const v of visitors) if (v.dissolveAt < 0) n++;
      return n;
    }
    function minVisitorPx() {
      return Math.max(22, 0.065 * Math.min(root.innerWidth || Lay.cssW, root.innerHeight || Lay.cssH));
    }
    function visitorSize() {
      return Math.min(0.2 * Lay.R, Math.max(minVisitorPx(), (0.11 + Math.random() * 0.03) * View.short)) / Lay.R;
    }
    // never stack two visitor flowers on the same spot: jitter, allowing a partial overlap
    function destack(x, y, size) {
      const nearest = (qx, qy) => {
        let m = 1e9;
        for (const v of visitors) if (v.dissolveAt < 0) m = Math.min(m, Math.hypot(qx - v.x, qy - v.y));
        return m;
      };
      let bd = nearest(x, y);
      if (bd > size * 0.5) return [x, y];
      let best = [x, y];
      for (let i = 0; i < 24; i++) {
        const a = Math.random() * TAU, r = size * (0.55 + Math.random() * 0.7);
        const qx = x + Math.cos(a) * r, qy = y + Math.sin(a) * r;
        if (!inView(qx, qy, size * Lay.R * 0.6, 'live')) continue;
        const d = nearest(qx, qy);
        if (d > bd) { bd = d; best = [qx, qy]; }
      }
      if (bd < size * 0.3) {
        const a = Math.random() * TAU;
        best = [x + Math.cos(a) * size * 0.45, y + Math.sin(a) * size * 0.45];
      }
      return best;
    }

    // strict: a point within margin m of the on-screen region, nearest to (x, y), or null
    function strictClamp(x, y, m) {
      if (inView(x, y, m, 'live')) return [x, y];
      const c = nearestIn(x, y, m, 'live');
      if (!c) return null;
      let lo = 0, hi = 1;
      for (let i = 0; i < 16; i++) {
        const mid = (lo + hi) / 2;
        if (inView(c[0] + (x - c[0]) * mid, c[1] + (y - c[1]) * mid, m, 'live')) lo = mid; else hi = mid;
      }
      return [c[0] + (x - c[0]) * lo, c[1] + (y - c[1]) * lo];
    }
    function freeSpot(size, strictM) {
      const rnd = Math.random;
      updateLive();
      const m = strictM != null ? strictM : size * Lay.R * 1.04 + 2;
      let best = null, bestS = -1e9;
      const R = Lay.R, lim = View.lim;
      const x0 = Math.max(View.left, Lay.cx - lim), x1 = Math.min(View.right, Lay.cx + lim);
      const y0 = Math.max(Live.top, Lay.cy - lim), y1 = Math.min(Live.bottom, Lay.cy + lim);
      for (const mm of (strictM != null ? [m] : [m, m * 0.6, m * 0.3, 0])) {
        for (let i = 0; i < 180; i++) {
          const x = (x0 + rnd() * (x1 - x0) - Lay.cx) / R, y = (y0 + rnd() * (y1 - y0) - Lay.cy) / R;
          if (!inView(x, y, mm, 'live')) continue;
          let s = 1;
          for (const v of visitors) if (v.dissolveAt < 0) s = Math.min(s, Math.hypot(x - v.x, y - v.y) - v.size - size);
          for (const f of showFlowers) s = Math.min(s, (Math.hypot(x - f.x, y - f.y) - f.size * 0.75 - size) * 1.2 + 0.05);
          s += rnd() * 0.015;
          if (s > bestS) { bestS = s; best = [x, y]; }
        }
        if (best) return best;
      }
      if (strictM != null) return null;
      // nothing of the cake on screen: somewhere in the composition
      return [(Comp.ex - Lay.cx) / R + (rnd() - 0.5) * (Comp.hx / R), (Comp.ey - Lay.cy) / R + (rnd() - 0.5) * (Comp.hy / R)];
    }

    function inject(x, y, type, random) {
      const now = performance.now();
      const rnd = Math.random;
      let size = visitorSize();
      updateLive();
      // fully on screen at the readable size if possible; else a little smaller (never below 22px);
      // only then allow a partial overlap with the edge or the dock
      const floor = 22 / Lay.R;
      let p = null;
      for (let k = 0; k < 8 && !p; k++) {
        const m = size * Lay.R * 1.02 + 2;
        p = random ? freeSpot(size, m) : strictClamp(x, y, m);
        if (!p) {
          const s2 = Math.max(floor, size * 0.85);
          if (s2 >= size) break;
          size = s2;
        }
      }
      if (!p) p = random ? freeSpot(size) : clampToView(x, y, size * Lay.R * 1.04 + 2, 'live');
      p = destack(p[0], p[1], size);
      x = p[0]; y = p[1];
      const f = mkFlower(type, x, y, size, rnd() * TAU, true, 0);
      f.kickStr = 0.02;
      const R = Lay.R;
      f.rel = { nx: (Lay.cx + x * R - Comp.ex) / Comp.U, ny: (Lay.cy + y * R - Comp.ey) / Comp.U, ns: (size * R) / Comp.U };
      const leaves = [];
      placeLeaves(f, 2 + (rnd() < 0.55 ? 1 : 0), size * (0.95 + rnd() * 0.2), [f], rng((rnd() * 1e9) | 0), leaves, undefined, undefined, undefined, 'live');
      for (const l of leaves) { l.kickStr = 0.03; l.lrel = { dx: (l.x - f.x) / size, dy: (l.y - f.y) / size, ls: l.size / size }; }
      f.leaves = leaves;
      visitors.push(f);
      // overflow: the oldest dissolves
      let alive = visitors.filter((v) => v.dissolveAt < 0);
      while (alive.length > 14) { dissolve(alive[0], now); alive = alive.slice(1); }
      count++;
      if (reduced) {
        for (const l of leaves) completeNow(l);
        completeNow(f);
      } else {
        const busy = jobs.length > 0 && (jobs[0].it.visitor === false || jobs.length >= 3);
        if (busy) {
          // needle busy with the showcase or a long queue: bloom in place
          leaves.forEach((l, j) => schedule(l, now + j * 70, 0, 220));
          scheduleSpan(f, now + 90, 620, 150);
        } else {
          jobs.push({ it: f, leaves, begun: false, w: 44 });
        }
      }
      wake();
      if (onInject) {
        try { onInject({ type, color: FLOWER_COLORS[type] }); } catch (e) { /* shell errors are not ours */ }
      }
    }

    // room (px) along direction a from a tip, keeping the syringe on the canvas and below the slot's top edge
    function needleRoom(tx, ty, a) {
      const topLim = Math.max(8, Lay.cy - Lay.Rp + 6);
      const ca = Math.cos(a), sa = Math.sin(a);
      let room = 1e9;
      if (sa < -1e-3) room = Math.min(room, (ty - topLim) / -sa);
      if (ca > 1e-3) room = Math.min(room, (Lay.cssW - 8 - tx) / ca);
      else if (ca < -1e-3) room = Math.min(room, (tx - 8) / -ca);
      return Math.max(0, room);
    }
    // direction and length for a job: lean up-right when there is room, else steeper and/or shorter
    function needleFor(it) {
      const R = Lay.R;
      const fx = Lay.cx + it.x * R, fy = Lay.cy + it.y * R;
      const sz = it.size * R;
      const L = ND ? ND.Ltot : 200;
      let best = { ang: -1.2, ls: 1 }, bestS = -1e9;
      for (let a = -2.5; a <= -0.62; a += 0.04) {
        let room = 1e9;
        for (const o of [[0, 0], [sz * 0.8, 0], [-sz * 0.8, 0], [0, -sz * 0.8]]) room = Math.min(room, needleRoom(fx + o[0], fy + o[1], a));
        const fit = Math.min(1, room / L);
        const s = fit * 4 - Math.abs(a + 1.0) * 0.8;
        if (s > bestS) { bestS = s; best = { ang: a, ls: clamp(room / L, 0.42, 1) }; }
      }
      return best;
    }

    function beginJob(job, now) {
      const it = job.it;
      const n = it.units.length;
      const nf = needleFor(it);
      job.ang = nf.ang; job.ls = nf.ls;
      const approach = needle.on ? 160 : 240;
      if (!needle.on) spawnNeedle(it, job.ang, job.ls);
      job.tIn = now;
      job.tUnits = now + approach;
      job.per = clamp(560 / n, 16, 48);
      job.dur = 110;
      schedule(it, job.tUnits, job.per, job.dur);
      it.needle = true;
      job.tLeaves = job.tUnits + (n - 1) * job.per + job.dur * 0.5;
      job.leafPer = 75;
      job.leaves.forEach((l, j) => { schedule(l, job.tLeaves + j * job.leafPer, 0, 120); l.needle = true; });
      job.tOut = job.tLeaves + job.leaves.length * job.leafPer + 40;
      job.begun = true;
    }

    function dissolve(it, now) {
      if (it.dissolveAt >= 0) return;
      it.dissolveAt = now;
      if (reduced) { removeVisitor(it); return; }
      const soften = (o) => {
        if (!o.sprite) return;
        const b = mkCanvas(o.sprite.width / 6, o.sprite.height / 6);
        b.getContext('2d').drawImage(o.sprite, 0, 0, b.width, b.height);
        o.blurSprite = b;
      };
      soften(it);
      for (const l of it.leaves) { l.dissolveAt = now; soften(l); }
      growing.delete(it);
      for (const l of it.leaves) growing.delete(l);
      for (let i = jobs.length - 1; i >= 0; i--) {
        if (jobs[i].it === it) {
          if (i === 0 && jobs[0].begun) jobs[0].aborted = true;
          else jobs.splice(i, 1);
        }
      }
      dissolving.push(it);
      shadowLayerValid = false;
    }
    function removeVisitor(it) {
      const i = visitors.indexOf(it);
      if (i >= 0) visitors.splice(i, 1);
      const j = dissolving.indexOf(it);
      if (j >= 0) dissolving.splice(j, 1);
      growing.delete(it);
      for (const l of it.leaves) growing.delete(l);
      it.sprite = it.shadow = it.blurSprite = null;
      for (const l of it.leaves) l.sprite = l.shadow = l.blurSprite = null;
      invalidate();
    }

    function spawnNeedle(it, ang, ls) {
      needle.on = true;
      const R = Lay.R;
      const L = (ND ? ND.Ltot : 200) * (ls || 1);
      // slide in along its own axis, only as far back as the room above allows (fading in)
      const tx = Lay.cx + it.x * R, ty = Lay.cy + it.y * R;
      const back = Math.max(0, Math.min(L * 0.35 + 24, needleRoom(tx, ty, ang) - L));
      needle.x = tx + Math.cos(ang) * back;
      needle.y = ty + Math.sin(ang) * back;
      needle.vx = needle.vy = 0;
      needle.alpha = 0;
      needle.ang = needle.angT = ang;
      needle.ls = needle.lsT = ls || 1;
    }

    // jelly-local (CSS px, undeformed) -> canvas CSS px, with the current deformation
    function toScreen(x, y, out) {
      displace(x, y);
      const a = dropScale * (1 + SP), b = dropScale * SQ, d = dropScale * (1 - SP);
      out.x = Lay.cx + a * D.x + b * D.y;
      out.y = Lay.cy + b * D.x + d * D.y;
      return out;
    }
    const tmpP = { x: 0, y: 0 };
    function unitAnchor(it, u, dip, out) {
      const R = Lay.R;
      const c = Math.cos(it.rot), s = Math.sin(it.rot);
      let ax = u.ax, ay = u.ay;
      if (dip) { ax -= u.dirx * dip; ay -= u.diry * dip; }
      const lx = (it.x + (ax * c - ay * s) * it.size) * R;
      const ly = (it.y + (ax * s + ay * c) * it.size) * R;
      return toScreen(lx, ly, out);
    }

    function updateNeedle(now, dt) {
      let job = jobs[0];
      while (job && (job.aborted || (job.begun && now >= job.tOut))) {
        jobs.shift();
        job = jobs[0];
      }
      if (job && !job.begun) beginJob(job, now);
      let tx = 0, ty = 0, have = false;
      if (job && now >= job.tIn) {
        if (!needle.on) spawnNeedle(job.it, job.ang, job.ls);
        have = true;
        const it = job.it;
        let hub = it.variant === 'peonyPale' ? PAL.peonyPale.ramp[1] : hex(FLOWER_COLORS[it.type] || '#F5A12B');
        if (it.type === 'daisy') hub = [236, 240, 230, 1];
        if (now < job.tUnits) {
          unitAnchor(it, it.units[0], 0, tmpP);
        } else if (now < job.tLeaves) {
          const f = (now - job.tUnits) / job.per;
          const i = Math.min(it.units.length - 1, Math.floor(f));
          const ph = f - Math.floor(f);
          unitAnchor(it, it.units[i], 0.12 * Math.sin(Math.PI * ph), tmpP);
        } else {
          const ls = job.leaves;
          if (ls.length) {
            const f = (now - job.tLeaves) / job.leafPer;
            const j = Math.min(ls.length - 1, Math.floor(f));
            const ph = f - Math.floor(f);
            unitAnchor(ls[j], ls[j].units[0], 0.18 * Math.sin(Math.PI * ph), tmpP);
            hub = PAL.leaf.base;
          } else unitAnchor(it, it.units[it.units.length - 1], 0, tmpP);
        }
        tx = tmpP.x; ty = tmpP.y;
        needle.hubT = hub;
        needle.w = job.w;
        needle.angT = job.ang;
        needle.lsT = job.ls || 1;
        needle.exitAt = 0;
      }
      if (!needle.on) return;
      if (!have) {
        if (!needle.exitAt) {
          needle.exitAt = now;
          const L = (ND ? ND.Ltot : 200) * needle.ls;
          const back = Math.max(0, Math.min(L * 0.4, needleRoom(needle.x, needle.y, needle.ang) - L));
          needle.ex = needle.x + Math.cos(needle.ang) * back;
          needle.ey = needle.y + Math.sin(needle.ang) * back;
        }
        tx = needle.ex; ty = needle.ey;
      }
      const w = needle.w;
      const steps = Math.max(1, Math.ceil(dt * 240));
      const h = dt / steps;
      for (let s = 0; s < steps; s++) {
        needle.vx += (w * w * (tx - needle.x) - 2 * w * needle.vx) * h;
        needle.vy += (w * w * (ty - needle.y) - 2 * w * needle.vy) * h;
        needle.x += needle.vx * h;
        needle.y += needle.vy * h;
      }
      needle.ang += (needle.angT - needle.ang) * (1 - Math.exp(-dt * 9));
      needle.ls += (needle.lsT - needle.ls) * (1 - Math.exp(-dt * 9));
      needle.hub = mix(needle.hub, needle.hubT, 1 - Math.exp(-dt * 14));
      if (have) needle.alpha = Math.min(1, needle.alpha + dt / 0.15);
      else {
        const t = now - needle.exitAt;
        if (t > 90) needle.alpha = Math.max(0, needle.alpha - dt / 0.2);
        if (needle.alpha <= 0) needle.on = false;
      }
    }

    /* ---------------- update */

    function update(now, dt) {
      if (!started) startIntro(now);
      let busy = false;
      if (!reduced) {
        const t = now - T0;
        if (plateAlpha < 1) { plateAlpha = smooth(t / 380); busy = true; }
        if (!impactDone) {
          const tp = clamp(t / 200, 0, 1);
          dropScale = 1.12 - 0.12 * tp * tp;
          jellyAlpha = smooth(t / 150);
          busy = true;
          if (tp >= 1) {
            impactDone = true;
            dropScale = 1;
            jellyAlpha = 1;
            SP = 0.18; VP = 0; SQ = 0; VQ = 0;
            MC[0] = 0.016; MS[0] = -0.011; MC[1] = -0.011; MS[1] = 0.009; MC[2] = 0.005;
            VB = 0.35;
          }
        }
      }
      if (colT0 >= 0) {
        const p = reduced ? 1 : clamp((now - colT0) / 600, 0, 1);
        const e = easeInOut(p);
        cur.body = mix(colFrom.body, colTo.body, e);
        cur.rim = mix(colFrom.rim, colTo.rim, e);
        cur.glow = mix(colFrom.glow, colTo.glow, e);
        gradsDirty = true;
        if (p >= 1) colT0 = -1;
        busy = true;
      }
      const ex = light.tx - light.x, ey = light.ty - light.y;
      if (reduced) { light.x = light.tx; light.y = light.ty; }
      else if (Math.abs(ex) + Math.abs(ey) > 0.002) {
        const k = 1 - Math.exp(-dt * 7);
        light.x += ex * k; light.y += ey * k;
        busy = true;
      } else { light.x = light.tx; light.y = light.ty; }
      if (lightMoved) { busy = true; lightMoved = false; }
      if (!reduced) {
        stepPhysics(dt);
        if (energy() > settleE) busy = true; else zeroPhysics();
        updateNeedle(now, dt);
        if (needle.on || jobs.length) busy = true;
      }
      if (growing.size) {
        busy = true;
        for (const it of Array.from(growing)) {
          if (!it.start) continue;
          const n = it.units.length;
          if (it.kickStr && !reduced) {
            while (it.kicked < n && it.start[it.kicked] <= now) {
              const u = it.units[it.kicked];
              const c = Math.cos(it.rot), s = Math.sin(it.rot);
              poke(it.x + (u.ax * c - u.ay * s) * it.size, it.y + (u.ax * s + u.ay * c) * it.size, it.kickStr, 0.3);
              it.kicked++;
            }
          }
          if (it.start[0] <= now) ensureSprite(it);
          let baked = false;
          while (it.committed < n && now >= it.start[it.committed] + it.dur[it.committed]) {
            bakeUnit(it, it.committed);
            it.committed++;
            baked = true;
          }
          if (baked) it.shadowDirty = true;
          if (it.committed >= n) {
            it.done = true;
            growing.delete(it);
            buildShadow(it);
            shadowLayerValid = false;
          } else if (it.shadowDirty && now - it.shadowAt > 160) {
            buildShadow(it);
            it.shadowAt = now;
          }
        }
      }
      for (let i = dissolving.length - 1; i >= 0; i--) {
        if (now - dissolving[i].dissolveAt >= 520) removeVisitor(dissolving[i]);
        busy = true;
      }
      for (let i = ripples.length - 1; i >= 0; i--) if (now - ripples[i].t0 > 560) ripples.splice(i, 1);
      if (ripples.length) busy = true;
      if (pointer.down && pointer.inside) busy = true;
      return busy;
    }

    /* ---------------- render */

    function drawItem(it, now, shx, shy) {
      if (!it.start || it.start[0] > now) return;
      if (!it.sprite) ensureSprite(it);
      const R = Lay.R, dpr = Lay.dpr;
      let alpha = jellyAlpha;
      let xs = 1;
      let blurA = 0;
      let p = 0;
      if (it.dissolveAt >= 0) {
        p = clamp((now - it.dissolveAt) / 520, 0, 1);
        alpha *= Math.pow(1 - p, 1.6);
        xs = 1 + 0.12 * p;
        blurA = jellyAlpha * 0.85 * Math.sin(Math.PI * Math.min(1, p * 1.2)) * (1 - p * 0.6);
      }
      displace(it.x * R, it.y * R);
      const s = D.sc * xs;
      const cr = Math.cos(D.rot) * s, sr = Math.sin(D.rot) * s;
      const m00 = A00 * cr + A01 * sr, m01 = -A00 * sr + A01 * cr;
      const m10 = A10 * cr + A11 * sr, m11 = -A10 * sr + A11 * cr;
      const tx = A00 * D.x + A01 * D.y + ATx, ty = A10 * D.x + A11 * D.y + ATy;
      const f = Lay.Rdev / it.sR / dpr;
      if (it.shadow && alpha > 0.01 && !useShadowLayer) {
        const ox = shx * it.depth, oy = shy * it.depth;
        ctx.globalAlpha = alpha * (it.kind === 'leaf' ? 0.2 : 0.22);
        const f2 = f * 2 * (1 + 0.04 * it.depth);
        ctx.setTransform(m00 * f2, m10 * f2, m01 * f2, m11 * f2, tx + A00 * ox + A01 * oy, ty + A10 * ox + A11 * oy);
        ctx.drawImage(it.shadow, -it.ox / 2, -it.oy / 2);
      }
      if (alpha > 0.005) {
        ctx.globalAlpha = alpha;
        ctx.setTransform(m00 * f, m10 * f, m01 * f, m11 * f, tx, ty);
        ctx.drawImage(it.sprite, -it.ox, -it.oy);
      }
      if (blurA > 0.01 && it.blurSprite) {
        const bs = it.blurSprite;
        const kx = it.sprite.width / bs.width;
        const k = kx * f * (1 + 0.25 * p);
        ctx.globalAlpha = blurA;
        ctx.setTransform(m00 * k, m10 * k, m01 * k, m11 * k, tx, ty);
        ctx.drawImage(bs, -it.ox / kx, -it.oy / kx);
      }
      if (it.dissolveAt < 0 && it.committed < it.units.length) {
        ctx.globalAlpha = alpha;
        ctx.setTransform(m00, m10, m01, m11, tx, ty);
        ctx.rotate(it.rot);
        const S = it.size * R;
        const Dd = dpr * dropScale;
        for (let j = it.committed; j < it.units.length; j++) {
          const st = it.start[j];
          if (st > now) break;
          const g = (now - st) / it.dur[j];
          if (g >= 1) continue;
          drawUnit(ctx, it.units[j], S, g, Dd);
        }
      }
    }

    const hlP = { x: 0, y: 0 };
    let useShadowLayer = false;
    // Baked (cached) lighting uses a fixed key light from the top-left; only the gloss follows the pointer.
    const KEY = (() => { const x = DEF_LIGHT.x * 1.3, y = DEF_LIGHT.y * 1.3, m = Math.hypot(x, y); return { cp: x / m, sp: y / m, phi: Math.atan2(y, x), reach: Math.tanh(m / 1.8) }; })();
    let sceneCanvas = null, sceneCtx = null, sceneValid = false, mainIsScene = false, lastNeedleBox = null;
    function invalidate() { sceneValid = false; mainIsScene = false; outsideOK = false; shadowLayerValid = false; dirty = true; }
    let outsideOK = false; // main canvas outside the jelly's box holds exactly plate + background
    function jellyBox(extra) {
      const dpr = Lay.dpr, RR = Lay.R * 1.24 * dropScale * (1 + Math.abs(SP) + Math.abs(SQ)) * dpr;
      let x0 = Lay.cx * dpr - RR, y0 = Lay.cy * dpr - RR, x1 = Lay.cx * dpr + RR, y1 = Lay.cy * dpr + RR;
      for (const b of extra) {
        if (!b) continue;
        x0 = Math.min(x0, b[0]); y0 = Math.min(y0, b[1]); x1 = Math.max(x1, b[2]); y1 = Math.max(y1, b[3]);
      }
      x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0));
      x1 = Math.min(canvas.width, Math.ceil(x1)); y1 = Math.min(canvas.height, Math.ceil(y1));
      return [x0, y0, x1, y1];
    }
    // All content shadows composited once (half resolution) while nothing grows or dissolves.
    let shadowLayer = null, shadowLayerValid = false;
    const SL = { x0: 0, y0: 0, k: 1 };
    function contentsSettled() { return growing.size === 0 && dissolving.length === 0; }
    function buildShadowLayer(shx, shy) {
      const R = Lay.R, dpr = Lay.dpr;
      const x0 = Math.max(-R * 1.05, -Lay.cx - 40), y0 = Math.max(-R * 1.05, -Lay.cy - 40);
      const x1 = Math.min(R * 1.05, Lay.cssW - Lay.cx + 40), y1 = Math.min(R * 1.05, Lay.cssH - Lay.cy + 40);
      if (x1 <= x0 || y1 <= y0) return;
      const k = dpr * 0.5;
      const w = Math.ceil((x1 - x0) * k), h = Math.ceil((y1 - y0) * k);
      if (!shadowLayer) shadowLayer = mkCanvas(w, h);
      if (shadowLayer.width !== w || shadowLayer.height !== h) { shadowLayer.width = w; shadowLayer.height = h; }
      const c = shadowLayer.getContext('2d');
      c.setTransform(1, 0, 0, 1, 0, 0);
      c.clearRect(0, 0, w, h);
      const each = (it) => {
        if (!it.shadow || !it.start || it.dissolveAt >= 0) return;
        const f2 = (Lay.Rdev / it.sR / dpr) * 2 * (1 + 0.04 * it.depth) * k;
        c.globalAlpha = it.kind === 'leaf' ? 0.2 : 0.22;
        c.setTransform(f2, 0, 0, f2, (it.x * R + shx * it.depth - x0) * k, (it.y * R + shy * it.depth - y0) * k);
        c.drawImage(it.shadow, -it.ox / 2, -it.oy / 2);
      };
      for (const it of showLeaves) each(it);
      for (const it of showFlowers) each(it);
      for (const v of visitors) { for (const l of v.leaves) each(l); each(v); }
      SL.x0 = x0; SL.y0 = y0; SL.k = k;
      shadowLayerValid = true;
    }
    function needleBox() {
      if (!needle.on || !ND) return null;
      const d = Lay.dpr;
      const total = (ND.Ls + ND.fL + ND.hL + ND.flL) * needle.ls;
      const ex = needle.x + Math.cos(needle.ang) * total, ey = needle.y + Math.sin(needle.ang) * total;
      const pad = ND.flW + total * 0.25 + 6;
      return [(Math.min(needle.x, ex) - pad) * d, (Math.min(needle.y, ey) - pad) * d, (Math.max(needle.x, ex) + pad) * d, (Math.max(needle.y, ey) + pad) * d];
    }

    function atRest() {
      return impactDone && plateAlpha >= 1 && jellyAlpha >= 1 && dropScale === 1 && colT0 < 0 && growing.size === 0 &&
        dissolving.length === 0 && ripples.length === 0 && !(pointer.down && pointer.inside) && energy() === 0;
    }

    function render(now) {
      if (!Lay.ok) {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        return;
      }
      if (gradsDirty) { buildGradients(); sceneValid = false; }
      const dpr = Lay.dpr;
      A00 = dpr * dropScale * (1 + SP); A01 = dpr * dropScale * SQ;
      A10 = dpr * dropScale * SQ; A11 = dpr * dropScale * (1 - SP);
      ATx = Lay.cx * dpr; ATy = Lay.cy * dpr;
      computeRadii();
      const rest = atRest();
      stats.cached += rest ? 1 : 0;
      if (rest) {
        if (!sceneCanvas || sceneCanvas.width !== canvas.width || sceneCanvas.height !== canvas.height) {
          sceneCanvas = sceneCanvas || document.createElement('canvas');
          sceneCanvas.width = canvas.width;
          sceneCanvas.height = canvas.height;
          sceneCtx = sceneCanvas.getContext('2d');
          sceneValid = false;
        }
        if (!sceneValid) {
          const prev = ctx;
          ctx = sceneCtx;
          try { drawScene(now); } finally { ctx = prev; }
          sceneValid = true;
          mainIsScene = false;
        }
        // restore only what the gloss and the needle can touch: the jelly's box and the needle's boxes
        let x0 = 0, y0 = 0, x1 = canvas.width, y1 = canvas.height;
        if (mainIsScene) {
          const RR = Lay.R * 1.06 * dpr;
          x0 = Lay.cx * dpr - RR; y0 = Lay.cy * dpr - RR; x1 = Lay.cx * dpr + RR; y1 = Lay.cy * dpr + RR;
          for (const b of [lastNeedleBox, needleBox()]) {
            if (!b) continue;
            x0 = Math.min(x0, b[0]); y0 = Math.min(y0, b[1]); x1 = Math.max(x1, b[2]); y1 = Math.max(y1, b[3]);
          }
          x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0));
          x1 = Math.min(canvas.width, Math.ceil(x1)); y1 = Math.min(canvas.height, Math.ceil(y1));
        }
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalAlpha = 1;
        if (x1 > x0 && y1 > y0) {
          ctx.clearRect(x0, y0, x1 - x0, y1 - y0);
          ctx.drawImage(sceneCanvas, x0, y0, x1 - x0, y1 - y0, x0, y0, x1 - x0, y1 - y0);
        }
        mainIsScene = true;
        outsideOK = true;
      } else {
        sceneValid = false;
        mainIsScene = false;
        // only the jelly (and the needle) change: redraw inside their box, keep the plate around it
        const partial = outsideOK && plateAlpha >= 1;
        drawScene(now, partial ? jellyBox([lastNeedleBox, needleBox()]) : null);
        outsideOK = plateAlpha >= 1;
      }
      if (jellyAlpha > 0.001) drawGloss();
      ctx.globalAlpha = 1;
      drawNeedle();
    }

    function drawScene(now, box) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = 1;
      if (box) {
        if (box[2] <= box[0] || box[3] <= box[1]) return;
        ctx.save();
        ctx.beginPath();
        ctx.rect(box[0], box[1], box[2] - box[0], box[3] - box[1]);
        ctx.clip();
        ctx.clearRect(box[0], box[1], box[2] - box[0], box[3] - box[1]);
        try { drawSceneInner(now); } finally { ctx.restore(); }
        return;
      }
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      drawSceneInner(now);
    }
    function drawSceneInner(now) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = 1;
      const R = Lay.R, cx = Lay.cx, cy = Lay.cy, U = View.U;
      if (plateAlpha > 0.001) {
        ctx.globalAlpha = plateAlpha;
        ctx.drawImage(plateSpr, plateX, plateY);
      }
      if (jellyAlpha <= 0.001) return;
      const { cp, sp, phi, reach } = KEY;
      const shLen = U * (0.035 + 0.05 * reach);
      const shx = -cp * shLen, shy = -sp * shLen;

      ctx.setTransform(A00, A10, A01, A11, ATx, ATy);
      // coloured translucent cast shadow, drawn as a ring (the body covers the middle)
      const castOff = R * (0.03 + 0.025 * reach) * (dropScale > 1 ? 1 + (dropScale - 1) * 8 : 1);
      ctx.save();
      ctx.translate(-cp * castOff, -sp * castOff);
      ctx.globalAlpha = jellyAlpha * (dropScale > 1 ? 0.5 : 1);
      ctx.fillStyle = G.cast;
      ctx.beginPath();
      ctx.arc(0, 0, R * 1.15, 0, TAU);
      ctx.arc(0, 0, R * 0.86, 0, TAU, true);
      ctx.fill();
      ctx.restore();
      ctx.globalAlpha = jellyAlpha;
      ctx.beginPath();
      tracePath(ctx, 0.5);
      ctx.lineWidth = clamp(R * 0.01, 1.5, 4);
      ctx.strokeStyle = 'rgba(30,58,36,0.14)';
      ctx.stroke();

      // body (its gradient is offset toward the key light: brighter on the lit side, deeper opposite)
      ctx.beginPath();
      tracePath(ctx, 0);
      ctx.fillStyle = G.body;
      ctx.fill();

      // contents live inside 0.9R and the outline never compresses that far, so no clip is needed here
      useShadowLayer = false;
      if (contentsSettled()) {
        if (!shadowLayerValid) buildShadowLayer(shx, shy);
        if (shadowLayerValid) {
          useShadowLayer = true;
          // shadows ride with the jelly's squash and the average sway of the contents
          const sw = 0.85 * R;
          ctx.globalAlpha = jellyAlpha;
          ctx.drawImage(shadowLayer, SL.x0 + SWx * sw, SL.y0 + SWy * sw, shadowLayer.width / SL.k, shadowLayer.height / SL.k);
        }
      }
      for (const it of showLeaves) drawItem(it, now, shx, shy);
      for (const it of showFlowers) drawItem(it, now, shx, shy);
      for (const v of visitors) {
        for (const l of v.leaves) drawItem(l, now, shx, shy);
        drawItem(v, now, shx, shy);
      }
      for (const v of dissolving) {
        if (visitors.indexOf(v) >= 0) continue;
        for (const l of v.leaves) drawItem(l, now, shx, shy);
        drawItem(v, now, shx, shy);
      }
      ctx.setTransform(A00, A10, A01, A11, ATx, ATy);
      ctx.globalAlpha = jellyAlpha;

      // gelatin over the contents: light tint, deepening toward the rim, plus a band that follows the wobbling edge
      ctx.beginPath();
      tracePath(ctx, 0);
      ctx.fillStyle = G.over;
      ctx.fill();
      ctx.strokeStyle = G.edgeIn;
      for (const w of [0.045, 0.0225, 0.009]) {
        ctx.beginPath();
        tracePath(ctx, -R * w);
        ctx.lineWidth = R * w * 2;
        ctx.stroke();
      }
      // transmitted-light glow on the far side
      ctx.save();
      ctx.rotate(phi);
      ctx.fillStyle = G.caustic;
      ctx.beginPath();
      ctx.arc(-R * 0.6, 0, R * 0.36, 0, TAU);
      ctx.fill();
      ctx.restore();

      const needClip = ripples.length > 0 || (pointer.down && pointer.inside && !reduced);
      if (needClip) {
        ctx.save();
        ctx.beginPath();
        tracePath(ctx, 0);
        ctx.clip();
      }
      if (ripples.length) {
        for (const rp of ripples) {
          const p = clamp((now - rp.t0) / 560, 0, 1);
          const e = easeOutCubic(p);
          const rr = U * (0.06 + 0.5 * e);
          const a = 0.55 * (1 - p) * (1 - p);
          ctx.beginPath();
          ctx.arc(rp.x * R, rp.y * R, rr, 0, TAU);
          ctx.globalAlpha = jellyAlpha * a;
          ctx.strokeStyle = G.ripA;
          ctx.lineWidth = U * 0.035 * (1 - 0.5 * p);
          ctx.stroke();
          ctx.beginPath();
          ctx.arc(rp.x * R, rp.y * R, rr * 0.86, 0, TAU);
          ctx.globalAlpha = jellyAlpha * a * 0.35;
          ctx.strokeStyle = G.ripB;
          ctx.lineWidth = U * 0.014;
          ctx.stroke();
        }
        ctx.globalAlpha = jellyAlpha;
      }
      if (pointer.down && pointer.inside && !reduced) {
        ctx.save();
        ctx.translate(pointer.lx * R, pointer.ly * R);
        ctx.fillStyle = dimpleGrad;
        ctx.fillRect(-U * 0.25, -U * 0.25, U * 0.5, U * 0.5);
        ctx.restore();
      }
      if (needClip) ctx.restore();

      // refraction band (brighter on the far side) and a faint dark edge
      ctx.save();
      ctx.rotate(phi);
      ctx.beginPath();
      tracePathRot(ctx, -R * 0.04, cp, sp);
      ctx.strokeStyle = G.refrSoft;
      ctx.lineWidth = clamp(R * 0.035, 5, 16);
      ctx.stroke();
      ctx.beginPath();
      tracePathRot(ctx, -R * 0.03, cp, sp);
      ctx.strokeStyle = G.refr;
      ctx.lineWidth = clamp(R * 0.004, 1, 2);
      ctx.stroke();
      ctx.restore();
      ctx.beginPath();
      tracePath(ctx, 0);
      ctx.strokeStyle = G.edge;
      ctx.lineWidth = clamp(R * 0.003, 1, 1.6);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    // Gloss: the Fresnel rim follows the pointer light around the real rim; the specular cluster travels
    // toward the light but stays inside the visible region; both slide with the sway of the dome top.
    function drawGloss() {
      const R = Lay.R, U = View.U, dpr = Lay.dpr, cx = Lay.cx, cy = Lay.cy;
      const lx = light.x + DEF_LIGHT.x * 0.3, ly = light.y + DEF_LIGHT.y * 0.3;
      const lm = Math.hypot(lx, ly) || 1;
      const cp = lx / lm, sp = ly / lm;
      const phi = Math.atan2(sp, cp);
      const reach = Math.tanh(lm / 1.8);
      ctx.setTransform(A00, A10, A01, A11, ATx, ATy);
      ctx.save();
      const gsx = clamp((SWx * 1.5 + MC[0] * 0.5) * R, -U * 0.2, U * 0.2);
      const gsy = clamp((SWy * 1.5 + MS[0] * 0.5) * R, -U * 0.2, U * 0.2);
      const k = 1 / dpr;
      ctx.save();
      const rs = radiusAt(phi) / R;
      ctx.rotate(phi);
      ctx.scale(rs, rs);
      ctx.globalAlpha = jellyAlpha * (0.75 + 0.25 * reach);
      ctx.drawImage(rimSpr, RIM_X0 * R, -1.05 * R, rimSpr.width * k, rimSpr.height * k);
      ctx.restore();
      const travel = U * (0.15 + 0.55 * reach);
      let hx = (View.ex - cx) + cp * travel, hy = (View.ey - cy) + sp * travel;
      const hc = clampSimple(hx / R, hy / R, U * 0.3);
      hx = hc[0] * R + gsx; hy = hc[1] * R + gsy;
      ctx.translate(hx, hy);
      ctx.rotate(phi);
      ctx.globalAlpha = jellyAlpha * (0.8 + 0.2 * reach);
      ctx.drawImage(specSpr, -specOX * k, -specOY * k, specSpr.width * k, specSpr.height * k);
      ctx.restore();
      hlP.x = hx; hlP.y = hy;
      ctx.globalAlpha = 1;
    }

    function drawNeedle() {
      lastNeedleBox = null;
      if (!needle.on || needle.alpha <= 0.01 || !ND) return;
      lastNeedleBox = needleBox();
      const dpr = Lay.dpr;
      const x = needle.x, y = needle.y;
      const ang = needle.ang + clamp(needle.vx * 0.00003, -0.04, 0.04);
      const c = Math.cos(ang), s = Math.sin(ang);
      const k = needle.ls, kw = 0.55 + 0.45 * needle.ls;
      const Ls = ND.Ls * k, fL = ND.fL * k, hL = ND.hL * k, flL = ND.flL * k;
      const tipW = ND.tipW, bw = ND.bw * kw, fw = ND.fw * kw, hw0 = ND.hw0 * kw, hw1 = ND.hw1 * kw, flW = ND.flW * kw;
      const total = Ls + fL + hL + flL;
      ctx.globalAlpha = needle.alpha;
      // shadow on the jelly: falls further away the higher the needle rises above it
      const sx = total * 0.16, sy = total * 0.22;
      const isx = sx * c + sy * s, isy = -sx * s + sy * c;
      ctx.setTransform(dpr * c, dpr * s, -dpr * s, dpr * c, dpr * x, dpr * y);
      const kk = Ls / total;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(Ls + isx * kk, isy * kk);
      ctx.strokeStyle = 'rgba(24,40,26,0.07)';
      ctx.lineWidth = bw * 3;
      ctx.stroke();
      ctx.strokeStyle = 'rgba(24,40,26,0.12)';
      ctx.lineWidth = bw * 1.2;
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(Ls + fL + isx * ((Ls + fL) / total), isy * ((Ls + fL) / total));
      ctx.lineTo(total + isx, isy);
      ctx.strokeStyle = 'rgba(24,40,26,0.06)';
      ctx.lineWidth = hw1 * 1.3;
      ctx.stroke();
      ctx.strokeStyle = 'rgba(24,40,26,0.07)';
      ctx.lineWidth = hw1 * 0.8;
      ctx.stroke();
      // steel shaft
      ctx.beginPath();
      ctx.moveTo(0, -tipW / 2);
      ctx.lineTo(Ls, -bw / 2);
      ctx.lineTo(Ls, bw / 2);
      ctx.lineTo(0, tipW / 2);
      ctx.closePath();
      ctx.fillStyle = needleGrad.shaft;
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(Ls * 0.06, -bw * 0.16);
      ctx.lineTo(Ls, -bw * 0.2);
      ctx.strokeStyle = 'rgba(255,255,255,0.85)';
      ctx.lineWidth = Math.max(0.5, bw * 0.16);
      ctx.stroke();
      // the tip is under the surface: tinted by the gelatin
      ctx.beginPath();
      ctx.moveTo(0, -tipW / 2 - 0.3);
      ctx.lineTo(Ls * 0.14, -bw * 0.42);
      ctx.lineTo(Ls * 0.14, bw * 0.42);
      ctx.lineTo(0, tipW / 2 + 0.3);
      ctx.closePath();
      ctx.fillStyle = css(cur.body, 0.55);
      ctx.fill();
      ctx.fillStyle = needleGrad.ferrule;
      ctx.fillRect(Ls, -fw / 2, fL, fw);
      // translucent hub filled with the gelatin colour being injected
      const hx = Ls + fL;
      ctx.beginPath();
      ctx.moveTo(hx, -hw0 / 2);
      ctx.lineTo(hx + hL, -hw1 / 2);
      ctx.lineTo(hx + hL, hw1 / 2);
      ctx.lineTo(hx, hw0 / 2);
      ctx.closePath();
      ctx.fillStyle = css(needle.hub, 0.85);
      ctx.fill();
      ctx.fillStyle = needleGrad.hubShine;
      ctx.fill();
      ctx.strokeStyle = css(shade(needle.hub, -0.4), 0.5);
      ctx.lineWidth = 0.8;
      ctx.stroke();
      ctx.beginPath();
      for (let i = 1; i <= 3; i++) {
        const t = hx + (hL * i) / 4;
        const w = lerp(hw0, hw1, i / 4) / 2;
        ctx.moveTo(t, -w);
        ctx.lineTo(t, w);
      }
      ctx.strokeStyle = css(shade(needle.hub, -0.3), 0.3);
      ctx.stroke();
      const fx = hx + hL;
      ctx.beginPath();
      ctx.moveTo(fx, -flW / 2);
      ctx.lineTo(fx + flL, -flW / 2);
      ctx.lineTo(fx + flL, flW / 2);
      ctx.lineTo(fx, flW / 2);
      ctx.closePath();
      ctx.fillStyle = css(shade(needle.hub, -0.1), 0.94);
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.5)';
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    /* ---------------- loop */

    function canRun() { return !destroyed && onScreen && !document.hidden; }
    let inFrame = false;
    function wake() {
      dirty = true;
      if (raf || inFrame || !canRun()) return;
      lastT = performance.now();
      raf = requestAnimationFrame(frame);
    }
    function frame(now) {
      raf = 0;
      if (!canRun()) return;
      inFrame = true;
      try { tick(now); } finally { inFrame = false; }
    }
    function tick(now) {
      if (!Lay.ok) relayout();
      const dt = clamp((now - lastT) / 1000, 0, 1 / 20);
      lastT = now;
      const busy = update(now, dt);
      let rendered = false;
      if (busy || dirty) {
        rendered = true;
        const t0 = performance.now();
        render(now);
        const ms = performance.now() - t0;
        stats.frames++;
        stats.renderMs += ms;
        if (ms > stats.maxMs) stats.maxMs = ms;
      }
      const again = busy || (dirty && rendered === false);
      dirty = false;
      if (again) raf = requestAnimationFrame(frame);
      else scheduleBreath();
    }
    function scheduleBreath() {
      if (reduced || breathTimer || destroyed) return;
      breathTimer = setTimeout(() => {
        breathTimer = 0;
        if (destroyed) return;
        if (!raf && canRun() && !pointer.down) {
          VB += 0.04;
          VSx += (Math.random() - 0.5) * 0.016;
          VSy += (Math.random() - 0.5) * 0.016;
          wake();
        } else scheduleBreath();
      }, 5600 + Math.random() * 1200);
    }

    /* ---------------- pointer */

    function toLocal(clientX, clientY) {
      const r = canvasRect || readCanvasRect();
      const px = clientX - r.left - Lay.cx, py = clientY - r.top - Lay.cy;
      const a = dropScale * (1 + SP), b = dropScale * SQ, d = dropScale * (1 - SP);
      const det = a * d - b * b || 1;
      const x = (d * px - b * py) / det, y = (-b * px + a * py) / det;
      return { x: x / Lay.R, y: y / Lay.R };
    }
    function insideJelly(l) {
      const th = Math.atan2(l.y, l.x);
      return Math.hypot(l.x, l.y) * Lay.R <= radiusAt(th) * 1.01;
    }
    function setLightFromClient(x, y) {
      const r = canvasRect || readCanvasRect();
      if (!Lay.ok) return;
      light.tx = (x - r.left - View.ex) / View.U;
      light.ty = (y - r.top - View.ey) / View.U;
      lightMoved = true;
      wake();
    }
    function onWinMove(e) {
      setLightFromClient(e.clientX, e.clientY);
      if (pointer.down && e.pointerId === pointer.id) {
        const l = toLocal(e.clientX, e.clientY);
        const dx = l.x - pointer.lx, dy = l.y - pointer.ly;
        pointer.moved = Math.max(pointer.moved, Math.hypot(e.clientX - pointer.sx, e.clientY - pointer.sy));
        if (pointer.inside && !reduced) {
          const d = Math.hypot(dx, dy);
          if (d > 1e-4) {
            const g = Math.min(d, 0.12) * pokeGain;
            const ux = dx / d, uy = dy / d;
            VSx += ux * g * 6; VSy += uy * g * 6;
            const rho = Math.min(1, Math.hypot(l.x, l.y));
            const th = Math.atan2(l.y, l.x);
            const radial = ux * Math.cos(th) + uy * Math.sin(th);
            for (let i = 0; i < 4; i++) {
              const k = i + 2;
              const amp = g * (3 / k) * (0.4 + 0.6 * Math.pow(rho, k - 1)) * (0.5 + 0.5 * Math.abs(radial));
              VC[i] += amp * Math.cos(k * th);
              VS[i] += amp * Math.sin(k * th);
            }
            const al = Math.atan2(uy, ux);
            VP += g * 1.8 * Math.cos(2 * al);
            VQ += g * 1.8 * Math.sin(2 * al);
            wake();
          }
          pointer.inside = insideJelly(l) || Math.hypot(l.x, l.y) < 1.05;
        }
        pointer.lx = l.x; pointer.ly = l.y;
      }
    }
    function onDown(e) {
      if (!Lay.ok || (e.pointerType === 'mouse' && e.button !== 0)) return;
      const l = toLocal(e.clientX, e.clientY);
      const rho = Math.hypot(l.x, l.y);
      setLightFromClient(e.clientX, e.clientY);
      if (rho > (Lay.Rp / Lay.R) * 1.06) return; // far from the cake: not ours
      pointer.down = true;
      pointer.id = e.pointerId;
      pointer.sx = e.clientX; pointer.sy = e.clientY;
      pointer.lx = l.x; pointer.ly = l.y;
      pointer.t = performance.now();
      pointer.moved = 0;
      pointer.inside = insideJelly(l);
      try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      if (pointer.inside) {
        poke(l.x, l.y, 0.85, 1);
        if (!reduced) {
          ripples.push({ x: l.x, y: l.y, t0: performance.now() });
          if (ripples.length > 6) ripples.shift();
        }
      } else {
        const th = Math.atan2(l.y, l.x);
        poke(Math.cos(th) * 0.98, Math.sin(th) * 0.98, 0.5, 0.8);
      }
      wake();
    }
    function onUp(e) {
      if (!pointer.down || e.pointerId !== pointer.id) return;
      pointer.down = false;
      try { canvas.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      if (e.type === 'pointercancel') { wake(); return; }
      const dt = performance.now() - pointer.t;
      if (pointer.moved <= 10 && dt <= 450) {
        const l = toLocal(e.clientX, e.clientY);
        if (insideJelly(l)) inject(l.x, l.y, flowerType);
      }
      wake();
    }

    function onVis() { if (!document.hidden) wake(); }
    function onScroll() { canvasRect = null; }

    /* ---------------- setup */

    relayout();
    let ro = null, io = null;
    if (root.ResizeObserver) {
      ro = new ResizeObserver(() => relayout());
      ro.observe(canvas);
    }
    if (root.IntersectionObserver) {
      io = new IntersectionObserver((entries) => {
        for (const en of entries) onScreen = en.isIntersecting;
        if (onScreen) wake();
      });
      io.observe(canvas);
    }
    root.addEventListener('pointermove', onWinMove, { passive: true });
    root.addEventListener('pointerup', onUp, { passive: true });
    root.addEventListener('pointercancel', onUp, { passive: true });
    root.addEventListener('scroll', onScroll, { passive: true });
    root.addEventListener('resize', relayout);
    canvas.addEventListener('pointerdown', onDown);
    document.addEventListener('visibilitychange', onVis);
    wake();

    /* ---------------- API */

    return {
      setFlower(type) {
        if (FLOWER_TYPES.indexOf(type) >= 0) flowerType = type;
      },
      setBase(base) {
        if (!BASES[base] || base === baseKey) return;
        colFrom = { body: cur.body.slice(), rim: cur.rim.slice(), glow: cur.glow.slice() };
        colTo = BASES[base];
        baseKey = base;
        colT0 = performance.now();
        if (!reduced) {
          VB += 0.14 * pokeGain;
          VC[0] += 0.1 * pokeGain;
        }
        wake();
      },
      injectRandom() {
        if (!Lay.ok) return;
        inject(0, 0, flowerType, true);
      },
      reset() {
        const now = performance.now();
        for (const v of visitors.slice()) dissolve(v, now);
        count = 0;
        wake();
      },
      getCount() { return aliveCount(); },
      relayout() { relayout(); },
      destroy() {
        destroyed = true;
        if (raf) cancelAnimationFrame(raf);
        raf = 0;
        if (breathTimer) clearTimeout(breathTimer);
        if (ro) ro.disconnect();
        if (io) io.disconnect();
        root.removeEventListener('pointermove', onWinMove);
        root.removeEventListener('pointerup', onUp);
        root.removeEventListener('pointercancel', onUp);
        root.removeEventListener('scroll', onScroll);
        root.removeEventListener('resize', relayout);
        canvas.removeEventListener('pointerdown', onDown);
        document.removeEventListener('visibilitychange', onVis);
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      },
      // test hooks (not part of the contract)
      _poke(x, y, s) { poke(x, y, s == null ? 0.5 : s, 1); },
      _debug() {
        let modes = 0;
        for (let i = 0; i < 4; i++) modes = Math.max(modes, Math.hypot(MC[i], MS[i]));
        return { rest: { growing: growing.size, dissolving: dissolving.length, ripples: ripples.length, energy: energy(), colT0, impactDone, plateAlpha, jellyAlpha, dropScale }, phys: { modes, sway: Math.hypot(SWx, SWy), squash: Math.hypot(SP, SQ), breath: BR, R: Lay.R }, stats: Object.assign({}, stats), view: Object.assign({}, View), lay: Object.assign({}, Lay), needle: { on: needle.on, x: needle.x, y: needle.y, ang: needle.ang }, visitors: visitors.filter((v) => v.dissolveAt < 0).map((v) => ({ x: Lay.cx + v.x * Lay.R, y: Lay.cy + v.y * Lay.R, r: v.size * Lay.R })),
          show: showFlowers.map((f) => ({ x: Lay.cx + f.x * Lay.R, y: Lay.cy + f.y * Lay.R, r: f.size * Lay.R })),
          comp: Object.assign({}, Comp), slotTop: Lay.cy - Lay.Rp,
          needleEnd: needle.on && ND ? { x: needle.x + Math.cos(needle.ang) * (ND.Ls + ND.fL + ND.hL + ND.flL) * needle.ls, y: needle.y + Math.sin(needle.ang) * (ND.Ls + ND.fL + ND.hL + ND.flL) * needle.ls, alpha: needle.alpha } : null, highlight: { x: Lay.cx + hlP.x, y: Lay.cy + hlP.y } };
      },
    };
  }

  root.JellyCake = { create, FLOWER_COLORS, BASE_COLORS };
})(typeof window !== 'undefined' ? window : this);
