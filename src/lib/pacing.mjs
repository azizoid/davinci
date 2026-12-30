// Search on the picture clock. Each measured window covers all source channels.
// Keep a little room for speech tails and reject cuts through a transient.
function quietCut(gap, text, head, tail, fps) {
  const { start_ms: start, end_ms: end, pause_evidence: pcm } = gap;
  const stop = /[.!?…。！？]["'»”)]*$/u.test(text);
  if (end - start < (stop ? 560 : 480)) return;
  const goal = stop ? 380 : /[,;:，]["'»”)]*$/u.test(text) ? 300 : 245;
  const ms = (frame) => frame * 1000 / fps;
  const ceil = (time) => Math.ceil(time * fps / 1000 - 1e-7);
  const floor = (time) => Math.floor(time * fps / 1000 + 1e-7);
  // Measure sustained energy and brief transients separately. The legacy
  // detector also flags low room tone, so check the levels inside each cut.
  const activity = pcm.activity_windows;
  let best;
  for (let x = Math.max(ceil(start + 85), head + ceil(430)); x <= floor(start + goal * 0.78 + 40); x++) {
    for (let y = Math.min(floor(end - 100), tail - ceil(400)); y >= ceil(end - goal * 0.78 - 45); y--) {
      const remaining = end - start - ms(y - x);
      if (ms(y - x) < 150 || remaining < goal - 50 || remaining > goal + 105) continue;
      let edge = -60;
      for (const [index, window] of activity.entries()) {
        if (window.end_ms <= ms(x) - 12 || window.start_ms >= ms(y) + 12) continue;
        const levels = pcm.activity_levels?.[index];
        if (!Number.isFinite(levels?.peak_dbfs) || !Number.isFinite(levels.rms_dbfs)
          || levels.peak_dbfs > -37 || levels.rms_dbfs > -47) {
          edge = Infinity;
          break;
        }
        if (window.start_ms < ms(x) + 12 || window.end_ms > ms(y) - 12) edge = Math.max(edge, levels.rms_dbfs);
      }
      if (edge > -50) continue;
      const score = Math.abs(goal - remaining) + Math.abs(ms(x) - start - goal * 0.45) / 3 + (edge + 60) * 7;
      if (!best || score < best.score) best = { start_frame: x, end_frame: y, score };
    }
  }
  return best;
}

export function tightenPauses(ranges, observations, reviews, transcript, fps) {
  const words = new Map(transcript.words.map((word) => [word.id, word]));
  const gaps = observations.observations.filter((gap) => gap.types.includes("pause_candidate")
    && gap.pause_evidence?.clock_verified && !gap.protection_reasons.includes("audio_event")
    && !gap.protection_reasons.includes("speaker_handoff")
    && !reviews.some((review) => review.start_frame < gap.end_frame && review.end_frame > gap.start_frame));
  const parts = [];
  const cuts = [];
  let index = 0;
  for (const range of ranges) {
    let head = range.start_frame;
    while (index < gaps.length && gaps[index].start_frame < range.end_frame) {
      const gap = gaps[index++];
      const before = words.get(gap.evidence[0]);
      const after = words.get(gap.evidence[1]);
      if (!before || !after || before.start_s * fps < head - 1e-7 || after.end_s * fps > range.end_frame + 1e-7) continue;
      const cut = quietCut(gap, before.text, head, range.end_frame, fps);
      if (!cut) continue;
      const { start_frame, end_frame } = cut;
      cuts.push({ start_frame, end_frame, gap_id: gap.id });
      parts.push({ start_frame: head, end_frame: start_frame });
      head = end_frame;
    }
    parts.push({ start_frame: head, end_frame: range.end_frame });
  }
  return { parts, cuts };
}
