import type { Level } from "@/lib/auto-report/stitch";

export type AtlasPose = { x: number; y: number; focus: number };
type Vertex = { u: number; v: number; height: number };
const heightByRisk: Record<Level, number> = { low: .19, uncertain: .35, medium: .58, high: .96 };

// Give each paragraph an equal strip. Sentence risk sets its elevation;
// smoothing across neighbouring strips keeps the outlines legible at phone size.
export function createAtlasMesh(paragraphs: Level[][]) {
  const rows: Vertex[][] = [];
  for (let row = 0; row <= 32; row++) {
    const v = row / 32;
    const line: Vertex[] = [];
    for (let col = 0; col <= 80; col++) {
      const u = col / 80;
      let height = 0, weights = 0;
      paragraphs.forEach((sentences, p) => {
        const distance = (u * paragraphs.length - (p + .5)) / .53;
        const weight = Math.exp(-distance * distance * 1.1);
        sentences.forEach((level, i) => {
          const across = (v - (i + .5) / sentences.length) * sentences.length;
          const mix = weight * Math.exp(-across * across * 1.6);
          height += mix * heightByRisk[level]; weights += mix;
        });
      });
      const envelope = Math.pow(Math.max(0, Math.sin(Math.PI * u)), .52) *
        Math.pow(Math.max(0, Math.sin(Math.PI * v)), .62);
      line.push({ u, v, height: height / Math.max(.0001, weights) * envelope });
    }
    rows.push(line);
  }
  return { rows, count: paragraphs.length };
}

export function drawParagraphAtlas(ctx: CanvasRenderingContext2D, width: number, height: number,
  mesh: ReturnType<typeof createAtlasMesh>, pose: AtlasPose) {
  ctx.clearRect(0, 0, width, height);
  const center = (pose.focus + .5) / mesh.count;
  const lift = (u: number) => Math.exp(-Math.pow((u - center) * mesh.count * 2.2, 2));
  const project = (u: number, v: number, z = 0) => ({
    x: width * (.096 + .817 * u + (.13 + .032 * pose.x) * (v - .5)) + z * width * pose.x * .018,
    y: height * (.64 + (.44 - .035 * pose.y) * (v - .5) - .21 * (u - .5) - z * .91),
  });
  const drawLine = (a: ReturnType<typeof project>, b: ReturnType<typeof project>) => {
    ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
  };

  // A fine floor grid and the foot of the relief provide fixed depth cues.
  ctx.lineWidth = .75;
  ctx.strokeStyle = "rgba(133,169,215,.14)";
  for (let t = 0; t <= 20; t++) drawLine(project(t / 20, -.06), project(t / 20, 1.065));
  for (let t = 0; t <= 9; t++) drawLine(project(-.025, t / 9), project(1.025, t / 9));
  const near = project(center, .9);
  const glow = ctx.createRadialGradient(near.x, near.y, 0, near.x, near.y, width * .34);
  glow.addColorStop(0, "rgba(118,147,255,.18)"); glow.addColorStop(1, "rgba(90,129,233,0)");
  ctx.fillStyle = glow; ctx.fillRect(0, 0, width, height);
  const highlight = ctx.createLinearGradient(0, 0, width, height * .18);
  highlight.addColorStop(0, "#8aaee9"); highlight.addColorStop(.39, "#c5daff");
  highlight.addColorStop(.67, "#b2baf1"); highlight.addColorStop(1, "#758cba");

  const points = mesh.rows.map(row => row.map(({ u, v, height: z }) =>
    project(u, v, z + lift(u) * Math.sin(v * Math.PI) * .073)));
  for (let row = 1; row < points.length; row++) {
    const back = points[row - 1], front = points[row];
    ctx.beginPath(); ctx.moveTo(back[0].x, back[0].y);
    for (const p of back) ctx.lineTo(p.x, p.y);
    for (let j = front.length - 1; j >= 0; j--) ctx.lineTo(front[j].x, front[j].y);
    ctx.closePath();
    const shade = Math.round(18 + 16 * Math.sin(row / points.length * Math.PI));
    ctx.fillStyle = `rgb(${shade - 4},${shade + 8},${shade + 35})`; ctx.fill();
    ctx.beginPath(); ctx.moveTo(front[0].x, front[0].y);
    for (const p of front) ctx.lineTo(p.x, p.y);
    ctx.strokeStyle = highlight; ctx.globalAlpha = .36 + .48 * Math.sin(row / points.length * Math.PI);
    ctx.lineWidth = row % 4 === 0 ? 1.18 : .74; ctx.stroke(); ctx.globalAlpha = 1;
  }
  // Draw cross-sections over the longitudinal lines to make the topology readable.
  for (let col = 0; col <= 80; col += 4) {
    ctx.beginPath(); ctx.moveTo(points[0][col].x, points[0][col].y);
    for (const row of points) ctx.lineTo(row[col].x, row[col].y);
    ctx.strokeStyle = "rgba(154,191,255,.22)"; ctx.lineWidth = .7; ctx.stroke();
  }
  const section = center * 80, col = Math.floor(section), fraction = section - col;
  ctx.beginPath();
  let marker = { x: 0, y: height };
  points.forEach((row, i) => {
    const a = row[col], b = row[Math.min(col + 1, 80)];
    const p = { x: a.x + (b.x - a.x) * fraction, y: a.y + (b.y - a.y) * fraction };
    if (i === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y);
    if (p.y < marker.y) marker = p;
  });
  ctx.strokeStyle = "#d9edff"; ctx.shadowColor = "#70a6ff"; ctx.shadowBlur = 7;
  ctx.lineWidth = 1.6; ctx.stroke(); ctx.shadowBlur = 0;
  ctx.beginPath(); ctx.arc(marker.x, marker.y, 3.8, 0, Math.PI * 2);
  ctx.fillStyle = "#ebf4ff"; ctx.fill(); ctx.lineWidth = 1; ctx.strokeStyle = "#8da9e3"; ctx.stroke();
}
