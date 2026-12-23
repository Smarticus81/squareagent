import { createPresenceMeter, type PresenceMeter } from "./presence-meter";

export type PresenceState = "dormant" | "ready" | "listening" | "thinking" | "speaking" | "connecting" | "error";
type Pen = CanvasRenderingContext2D;
const TAU = Math.PI * 2;
const { sin, cos, PI } = Math;

/** One clock per visible canvas. In reduced motion only resize and state changes repaint. */
function observe(canvas: HTMLCanvasElement, paint: (ctx: Pen, time: number, dt: number, still: boolean) => void) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return () => {};
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  let frame = 0, last = 0, time = 0, visible = true;
  function tick(now: number) {
    frame = 0;
    if (!visible || document.hidden) return;
    const dt = Math.min(.05, Math.max(0, now - last) / 1000);
    last = now;
    if (!motion.matches) time += dt;
    paint(ctx!, time, dt, motion.matches);
    if (!motion.matches) frame = requestAnimationFrame(tick);
  }
  function refresh() {
    cancelAnimationFrame(frame);
    last = performance.now();
    frame = requestAnimationFrame(tick);
  }
  const resize = new ResizeObserver(() => {
    const scale = Math.min(devicePixelRatio, 2, 1800 / Math.max(1, canvas.clientWidth));
    canvas.width = Math.max(1, Math.round(canvas.clientWidth * scale));
    canvas.height = Math.max(1, Math.round(canvas.clientHeight * scale));
    refresh();
  });
  const intersection = new IntersectionObserver(([e]) => { visible = e.isIntersecting; refresh(); });
  const mutation = new MutationObserver(refresh);
  mutation.observe(canvas, { attributes: true, attributeFilter: ["data-state"] });
  intersection.observe(canvas);
  resize.observe(canvas);
  document.addEventListener("visibilitychange", refresh);
  motion.addEventListener("change", refresh);
  refresh();
  return () => {
    resize.disconnect();
    intersection.disconnect();
    mutation.disconnect();
    document.removeEventListener("visibilitychange", refresh);
    motion.removeEventListener("change", refresh);
    cancelAnimationFrame(frame);
  };
}

function gradient(g: CanvasGradient, colors: string[]) {
  colors.forEach((color, i) => g.addColorStop(i / (colors.length - 1), color));
  return g;
}

function glow(ctx: Pen, x: number, y: number, r: number, color: string, aspect = 1, rotation = 0) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(rotation);
  ctx.scale(1, aspect);
  ctx.fillStyle = gradient(ctx.createRadialGradient(0, 0, 0, 0, 0, r), [color, color.slice(0, 7) + "00"]);
  ctx.fillRect(-r, -r, r * 2, r * 2);
  ctx.restore();
}

// Coordinates are in radii. A family of cubic curves forms a folded silk sheet.
// Longitudes outside the lens meet the refracted wave at the glass boundary.
function silk(ctx: Pen, t: number, energy: number, spread: number, outer: boolean, compact: boolean, bands: Float32Array) {
  const lines = outer ? 14 : compact ? 26 : 50;
  const color = gradient(ctx.createLinearGradient(outer ? -1.72 : -1, 0, outer ? 1.72 : 1, 0),
    outer ? ["#588BFF00", "#6485EC", "#84C9FF", "#FC9CA8", "#FFFFFF", "#7B81E6", "#9381F400"]
      : ["#3AA9FF", "#4156F6", "#7770FF", "#FFA1DD", "#FF7F77", "#FFCB87", "#815FF3"]);
  const reverse = gradient(ctx.createLinearGradient(-1, 0, 1, 0),
    ["#95FFFF", "#FFFFFF", "#79F6FF", "#4E8DFF", "#5741F5", "#C789FF", "#FFF2FF"]);
  const dim = outer ? .24 + .32 * energy + .08 * spread : 1;
  const v = sin(t * .8), w = cos(t * .63);
  const amp = dim * (1 + energy * .54);
  for (let layer = 0; layer < 2; layer++) {
    // Batch the filaments by material. Hundreds of separate gradient
    // strokes are expensive on integrated GPUs and software renderers.
    const sheet = new Path2D(), shine = new Path2D();
    const flip = layer ? -1 : 1;
    for (let i = 0; i <= lines; i++) {
      const u = i / lines;
      const phase = PI * u;
      const h = (u - .5) * .72;
      const a = amp * flip * (.64 + .35 * v + h + bands[0] * .25);
      const b = amp * flip * (.46 + .22 * w - h * 1.25 + bands[2] * .35);
      const mid = (.11 + bands[1] * .18) * sin(phase * 2 + t) * amp;
      const edge = (h * .55 + .045 * v) * flip;
      const path = !outer && i % 11 === 0 ? shine : sheet;
      if (outer) {
        path.moveTo(-1.8, .01);
        path.bezierCurveTo(-1.36, -.02, -1.38, -a, -.92, edge);
        path.moveTo(.92, -edge);
        path.bezierCurveTo(1.28, b, 1.32, -.04, 1.80, -.015);
      } else {
        path.moveTo(-1.08, edge);
        path.bezierCurveTo(-.73, edge - a * 1.45, -.33 + .16 * v, b, .04, mid);
        path.bezierCurveTo(.38 + .18 * w, mid - b, .71, a * 1.15, 1.08, -edge);
      }
    }
    ctx.lineWidth = outer ? .004 : (compact ? .012 : .006);
    ctx.strokeStyle = layer ? reverse : color;
    ctx.globalAlpha = outer ? .37 : .76;
    ctx.stroke(sheet);
    if (!outer) {
      ctx.strokeStyle = "#FFFFFF";
      ctx.globalAlpha = .83;
      ctx.stroke(shine);
    }
  }
  ctx.globalAlpha = 1;
}

// Cache both optical surfaces at the canvas resolution. Only the sound field
// between them needs to be rasterized on each animation frame.
function glass(radius: number, paint: (ctx: Pen) => void) {
  const texture = document.createElement("canvas");
  texture.width = texture.height = Math.ceil(2 * radius);
  const ctx = texture.getContext("2d")!;
  ctx.scale(texture.width / 2, texture.height / 2);
  ctx.translate(1, 1);
  ctx.beginPath();
  ctx.arc(0, 0, 1, 0, TAU);
  ctx.clip();
  paint(ctx);
  return texture;
}

function tint(ctx: Pen) {
  ctx.fillStyle = gradient(ctx.createLinearGradient(-.5, -.9, .34, 1),
    ["#A3CDFF", "#E5F7FF", "#BAEBFF", "#C1B6FF", "#F7B4ED", "#FFDAA5", "#FFE4FA"]);
  ctx.fillRect(-1,-1,2,2);
  glow(ctx, -.43, -.54, .89, "#FFFFFF");
  glow(ctx, .47, -.6, .77, "#9F88FF");
  glow(ctx, -.64, .18, .87, "#0AC3FF");
  glow(ctx, .29, .21, .95, "#FF718A", .64, -.45);
  glow(ctx, .5, .51, .68, "#FFAB63");
  glow(ctx, .06, .56, 1.08, "#503FFF", .52, -.45);
  glow(ctx, .19, .35, .74, "#FFFEF4", .42, -.57);
}

function rimLight(ctx: Pen) {
  // Radial Fresnel bands and the two reflected windows at the rim.
  const rim = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
  for (const [offset, color] of [
    [0,"#fff0"], [.59,"#fff0"], [.76,"#FFFFFF50"], [.82,"#D3DBFF35"],
    [.907,"#7666DD40"], [.95,"#FFFFFF92"], [.968,"#C3F1FF70"],
    [.986,"#6563C943"], [.996,"#FFFFFFEF"], [1,"#FFFFFFFB"],
  ] as const) rim.addColorStop(offset, color);
  ctx.fillStyle = rim;
  ctx.fillRect(-1, -1, 2, 2);
  glow(ctx, -.53, -.69, .6, "#FFFFFFEB", .16, -.67);
  glow(ctx, -.56, -.73, .27, "#FFFFFF", .042, -.67);
  glow(ctx, .48, .78, .45, "#FFFDED", .13, -.54);
  glow(ctx, .88, -.29, .35, "#FFF5FA", .16, 1.28);
  glow(ctx, -.81, .47, .35, "#92FCFF", .15, 1.02);
  const edge = gradient(ctx.createLinearGradient(-.7,-.55,.65,.9), ["#fff0","#FFFFFFEE","#fff0","#FFFFFF88","#FFF"]);
  ctx.strokeStyle = edge;
  for (const [r, from, to, width] of [[.983, 2.55, 5.6, .009],[.937, 3.3, 4.86, .014],[.89, .52, 2.71, .008],[.96, -.95, 1.42, .007]]) {
    ctx.lineWidth = width;
    ctx.beginPath();
    ctx.arc(0,0,r,from,to);
    ctx.stroke();
  }
}

export function mountOrb(canvas: HTMLCanvasElement) {
  let meter: PresenceMeter | null = null;
  const bands = new Float32Array(3);
  let front: HTMLCanvasElement, back: HTMLCanvasElement;
  const parent = canvas.parentElement!;
  let px = 0, py = 0, x = 0, y = 0, hover = 0, focus = 0, energy = 0, speed = 0, angle = 0;
  function point(e: PointerEvent) {
    const rect = parent.getBoundingClientRect();
    px = ((e.clientX - rect.left) / rect.width - .5) * .26;
    py = ((e.clientY - rect.top) / rect.height - .5) * .26;
    hover = 1;
  }
  function leave() { px = py = hover = 0; }
  parent.addEventListener("pointermove", point);
  parent.addEventListener("pointerleave", leave);
  const stop = observe(canvas, (ctx, time, dt, still) => {
    const { width, height } = canvas;
    const state = canvas.dataset.state;
    const working = state === "connecting" || state === "thinking";
    const ease = still ? 1 : 1 - Math.exp(-dt * 6);
    const volume = still ? 0 : meter?.level(bands) ?? 0;
    energy += (volume - energy) * (volume > energy ? .52 : .13);
    speed += ((working ? 2.1 : state === "listening" ? 1 : .54) - speed) * ease;
    angle += still ? 0 : dt * (speed + energy * 1.2);
    focus += (hover - focus) * ease;
    x += (px - x) * ease;
    y += (py - y) * ease;
    const radius = width / 3.6;
    const compact = canvas.clientWidth < 650;
    if (!back || back.width !== Math.ceil(2 * radius)) {
      back = glass(radius, tint);
      front = glass(radius, rimLight);
    }
    ctx.clearRect(0, 0, width, height);
    ctx.save();
    ctx.translate(width / 2, height / 2 - radius * .024 * sin(time * 1.15));
    ctx.scale(radius, radius);
    if (parent.hasAttribute("data-waves")) silk(ctx, angle, energy, focus, true, compact, bands);
    if (!compact) {
      for (let i = 1; i < 60; i++) {
        const orbit = 1.04 + .37 * sin(i * 12.1) ** 2;
        const phase = i * 5.83 + time * .047;
        ctx.fillStyle = i % 3 === 0 ? "#6869D580" : "#FFFFFFEE";
        ctx.beginPath();
        ctx.arc(orbit * cos(phase), orbit * sin(phase), .003 + .004 * sin(i * 42 + time) ** 2, 0, TAU);
        ctx.fill();
      }
    }
    const scale = .97 + focus * .024 + .014 * sin(time * 1.28) + energy * .085;
    ctx.scale(scale, scale);
    ctx.drawImage(back, -1, -1, 2, 2);
    ctx.save();
    ctx.beginPath();
    ctx.arc(0,0,.99,0,TAU);
    ctx.clip();
    ctx.translate(x * .65, y * .65);
    ctx.rotate(-.15 + .16 * sin(angle * .56) + x * .9);
    silk(ctx, angle, energy, focus, false, compact, bands);
    ctx.restore();
    ctx.rotate(x - y + .034 * sin(angle));
    ctx.drawImage(front, -1, -1, 2, 2);
    ctx.restore();
  });
  return {
    listen(stream: MediaStream | null) {
      meter?.dispose();
      bands.fill(0);
      meter = stream ? createPresenceMeter(stream) : null;
    },
    dispose() {
      stop();
      meter?.dispose();
      parent.removeEventListener("pointermove", point);
      parent.removeEventListener("pointerleave", leave);
    },
  };
}

// Deterministic value noise. We build the perspective texture only on resize,
// then displace thin strips of it instead of shading the whole sea every frame.
function hash(x: number, y: number) {
  let n = Math.imul(1597334677, x) ^ Math.imul(3812015801, y);
  n = Math.imul(n ^ (n >>> 16), 2246822519);
  return (n ^ (n >>> 13)) / 2147483648;
}
const smooth = (u: number) => u * u * (3 - 2 * u);
const mix = (a: number,b: number,u: number) => a + (b - a) * u;
function noise(x: number, y: number) {
  const i = Math.floor(x), j = Math.floor(y);
  const a = smooth(x - i), b = smooth(y - j);
  return mix(mix(hash(i,j),hash(i+1,j),a),mix(hash(i,j+1),hash(i+1,j+1),a),b);
}

function lake(width: number, height: number) {
  const tile = document.createElement("canvas");
  tile.width = width + 60;
  tile.height = height;
  const pen = tile.getContext("2d")!;
  const img = pen.createImageData(tile.width, height);
  for (let y = 0; y < height; y++) {
    const depth = y / height;
    const z = 1 / (.32 + depth);
    for (let x = 0; x < tile.width; x++) {
      const u = x / height * z * 4.2;
      const v = z * 21;
      const h = noise(u,v) + .56 * noise(u * 2.6, v * 3.1) + .37 * noise(u * 6, v * 6);
      const k = (y * tile.width + x) * 4;
      const specular = Math.max(0, h - .55) * .83;
      img.data[k] = h > 0 ? 255 : 55;
      img.data[k + 1] = h > 0 ? 255 : 87;
      img.data[k + 2] = h > 0 ? 255 : 161;
      img.data[k + 3] = (30 * Math.abs(h) + 185 * specular) * (.42 + .56 * depth);
    }
  }
  pen.putImageData(img,0,0);
  return tile;
}

export function mountWater(canvas: HTMLCanvasElement) {
  let tile: HTMLCanvasElement | undefined;
  let previous = -1;
  const container = canvas.parentElement!.parentElement!;
  const ripples: {x:number; y:number; start:number}[] = [];
  function touch(e: PointerEvent) {
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const rect = canvas.getBoundingClientRect();
    const y = (e.clientY - rect.top) / rect.height;
    if (y < .31 || y > 1) return;
    ripples.push({x:(e.clientX - rect.left) / rect.width, y, start:previous});
    if (ripples.length > 5) ripples.shift();
  }
  container.addEventListener("pointerdown", touch);
  const stop = observe(canvas, (ctx, time, _, still) => {
    const { width, height } = canvas;
    const horizon = Math.round(height * .31);
    const depth = height - horizon;
    if (!tile || tile.width !== width + 60 || tile.height !== depth) {
      tile = lake(width, depth);
    } else if (!still && time - previous < 1 / 30) return;
    previous = time;
    ctx.clearRect(0,0,width,height);
    // Distant ridgelines dissolve into the reflected sky at the horizon.
    for (let i = 1; i <= 3; i++) {
      ctx.beginPath();
      ctx.moveTo(0,horizon);
      for (let x = 0; x <= width; x += 2) {
        const u = x / width;
        const taper = Math.pow(Math.abs(2*u-1), 3);
        const ridge = .57 + .21 * noise(u*13, i) + .14 * noise(u*44, i) + .04 * noise(u*163,i);
        ctx.lineTo(x, horizon - horizon * taper * ridge * (1.4 - .34 * i));
      }
      ctx.lineTo(width,horizon);
      ctx.fillStyle = gradient(ctx.createLinearGradient(0,0,0,horizon),["#787CC781","#A39DCDA0","#DDBEDA22"]);
      ctx.fill();
    }
    ctx.translate(0,horizon);
    const center = parseFloat(getComputedStyle(canvas).getPropertyValue("--reflection")) * width;
    glow(ctx, center, 0, depth * 1.55, "#FFFFF6", .18);
    glow(ctx, center, depth * .56, depth * .77, "#8584FF80", .8);
    glow(ctx, center - depth * .26, depth * .44, depth * .55, "#93DBFF85");
    glow(ctx, center + depth * .27, depth * .57, depth * .37, "#FFA8A9AA", 1.24);
    for (let i = 0; i < 8; i++) {
      const a = (i + time * .61) % 8 / 8;
      ctx.strokeStyle = `rgba(255,255,255,${.7 * (1 - a)})`;
      ctx.lineWidth = 1 + a;
      ctx.beginPath();
      ctx.ellipse(center, depth * .47, depth * (a * 1.6 + .2), depth * (.03 + a * .3), 0, 0, TAU);
      ctx.stroke();
    }
    for (let y = 0; y < depth; y += 2) {
      const shift = sin(y * .12 + time) * 11 + sin(y * .045 + time * .52) * 14;
      ctx.drawImage(tile,30 + shift,y,width,2,0,y,width,2);
    }
    ctx.resetTransform();
    while (ripples.length && time - ripples[0].start >= 2) ripples.shift();
    for (const drop of ripples) {
      const progress = (time - drop.start) / 2;
      const r = depth * Math.sqrt(progress);
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = `rgba(255,255,255,${(1 - progress) ** 2})`;
      for (const ratio of [.72, .88, 1]) {
        ctx.beginPath();
        ctx.ellipse(drop.x * width, drop.y * height, r * ratio, .23 * r * ratio, 0, 0, TAU);
        ctx.stroke();
      }
    }
  });
  return () => {
    stop();
    container.removeEventListener("pointerdown", touch);
  };
}
