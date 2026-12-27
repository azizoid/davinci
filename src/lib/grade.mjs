import { run } from "./runtime.mjs";

const clamp = (x, min, max) => Math.min(max, Math.max(min, x));
const round = (n) => Number(n.toFixed(5));

export function gradeSamples(pixels) {
  // Estimate contrast and cast from the whole retained performance. Using one
  // grade per recording avoids color shifts at every dialogue splice.
  const luma = [];
  const gray = [0, 0, 0];
  let neutrals = 0;
  for (let i = 0; i + 2 < pixels.length; i += 3) {
    const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    if (y < 6 || y > 249) continue;
    luma.push(y / 255);
    if (y > 80 && y < 230 && Math.max(r, g, b) - Math.min(r, g, b) < 22) {
      gray[0] += r;
      gray[1] += g;
      gray[2] += b;
      neutrals++;
    }
  }
  luma.sort((a, b) => a - b);
  const at = (fraction) => luma[Math.floor((luma.length - 1) * fraction)];
  const flat = !luma.length || at(0.98) - at(0.02) < 0.08;
  const strength = 0.65;
  const gain = flat ? 1 : 1 + strength * clamp(0.92 / at(0.98) - 1, -0.035, 0.10);
  const lift = flat ? 0 : strength * clamp(0.035 - at(0.02) * gain, -0.018, 0.012);
  const gamma = flat ? 1 : 1 + strength * clamp((at(0.5) - 0.43) * 0.32, -0.09, 0.08);
  const mean = (gray[0] + gray[1] + gray[2]) / 3;
  const slope = gray.map((value) => round(gain * (1 + (neutrals >= 100 && !flat
    ? strength * clamp(mean / value - 1, -0.045, 0.045) : 0))));
  return { slope, offset: Array(3).fill(round(lift)), power: Array(3).fill(round(gamma)), saturation: flat ? 1 : 1.025 };
}

export async function analyzeGrade(source, plan, probe) {
  if (["smpte2084", "arib-std-b67"].includes(probe.video.color_transfer)) {
    throw new Error("Automatic Resolve grading requires SDR footage. Use --resolve-mode fcpxml for HDR grading.");
  }
  const last = plan.segments.at(-1);
  const total = last.timeline_start_frame + last.source_end_frame - last.source_start_frame;
  const samples = [];
  const frames = new Set();
  for (const fraction of [0.1, 0.3, 0.5, 0.7, 0.9]) {
    const offset = Math.floor(total * fraction);
    const segment = plan.segments.findLast((s) => s.timeline_start_frame <= offset);
    const frame = segment.source_start_frame + offset - segment.timeline_start_frame;
    if (frames.has(frame)) continue;
    frames.add(frame);
    const { stdout } = await run("ffmpeg", [
      "-v", "error", "-ss", (frame / probe.video.fps).toFixed(6), "-i", source, "-map", `0:${probe.video.stream_index}`,
      "-frames:v", "1", "-vf", "scale=160:90", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1",
    ], { encoding: "buffer" });
    if (stdout.length === 160 * 90 * 3) samples.push(stdout);
  }
  if (!samples.length) throw new Error("Could not decode any retained frames for automatic color correction.");
  return { cdl: gradeSamples(Buffer.concat(samples)), samples: samples.length };
}
