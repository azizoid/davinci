import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, link, stat, readFile, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { verifyCaptions, verifyRender } from "./delivery-checks.mjs";
import { buildSrt } from "./plan.mjs";
import { reviewRender } from "./render-review.mjs";
import { previewCards, renderFinalMedia } from "./render.mjs";
import { fileExists, sha256, writeJson, writeText } from "./runtime.mjs";

const MAX_PASSES = 3;
const RESTORE = "restore_captions";
const TRIM = "trim_chapter_cards";
const readJson = async path => JSON.parse(await readFile(path, "utf8"));

function digest(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

async function captionFingerprint(path) {
  try {
    if (!(await stat(path)).isFile()) return "unavailable";
    return await sha256(path);
  } catch (error) {
    // Optional sidecars can be missing or unreadable. Only absence permits creation.
    return error.code === "ENOENT" ? "missing" : "unavailable";
  }
}

// Pin the generated preview before the render_verified checkpoint. A legacy,
// externally changed or bridge render never qualifies for replacement.
export async function previewIdentity(workspace, plan) {
  return { media: await sha256(join(workspace.outputPath, "final.mp4")), plan: digest(plan) };
}

async function loadHistory(validation, job, plan, transcript) {
  const path = join(validation, "repair-history.json");
  const identity = { job_id: job.job_id, plan_sha256: digest(plan), transcript_sha256: digest(transcript.words) };
  const history = await fileExists(path) ? await readJson(path) : { schema_version: "1.0", ...identity, passes: [] };
  // Never reuse a pass number when an older journal is restored or lost.
  const archived = (await readdir(validation)).flatMap(name => {
    const match = /^render-review-(\d+)\.json$/u.exec(name);
    return match ? [Number(match[1])] : [];
  });
  if (history?.schema_version !== "1.0" || Object.keys(identity).some(k => history[k] !== identity[k])
    || !Array.isArray(history.passes) || history.passes.length > MAX_PASSES
    || archived.some(number => number > history.passes.length)
    || history.passes.some((pass, i) => pass?.number !== i + 1 || !pass.inputs
      || !["reviewing", "failed", "reviewed"].includes(pass.status)
      || pass.report !== `render-review-${i + 1}.json`
      || (pass.status === "reviewed" && (!Array.isArray(pass.findings) || !pass.report_sha256 || !archived.includes(pass.number)))
      || (pass.repair && (i + 1 >= MAX_PASSES || ![TRIM, RESTORE].includes(pass.repair.type))))) {
    throw new Error("Repair history does not match the saved job. Use replan for a new revision.");
  }
  return history;
}

function correction(context, report, history, inputs) {
  const { job, plan, skippedChapters } = context;
  const attempted = type => history.passes.some(p => p.repair?.type === type);
  const flagged = kind => report.findings.some(f => f.kind === kind && f.check_type === "deterministic");
  if (flagged("caption_error") && job.settings.captions !== false && inputs.captions === "missing" && !attempted(RESTORE)) {
    return RESTORE;
  }
  if (flagged("overlay_overlap") && !attempted(TRIM) && job.settings.resolve_mode !== "bridge"
    && Array.isArray(skippedChapters) && !job.settings.music_path && job.preview_identity?.media === inputs.media
    && job.preview_identity.plan === history.plan_sha256) {
    const cards = previewCards(plan, true, skippedChapters);
    if (cards.every((card, i) => !i || cards[i - 1].last < card.first)) return TRIM;
  }
  return null;
}

async function stageCorrection(context, pass, directory) {
  const { job, workspace, plan, analysis, timing } = context;
  const { transcript, probe, alignment } = analysis;
  if (pass.repair.type === RESTORE) {
    const path = join(directory, "candidate.srt");
    await writeText(path, buildSrt(transcript, plan, probe));
    await verifyCaptions(path, transcript, plan, probe);
    return path;
  }
  const path = join(directory, "candidate.mp4");
  const render = await renderFinalMedia({
    sourcePath: join(workspace.projectPath, job.edit_media.path), outputPath: path,
    projectAssetsPath: join(directory, "assets"), plan, probe, alignment, trimOverlaps: true,
  });
  if (!isDeepStrictEqual(render.treatments.skipped_chapter_indices, context.skippedChapters)) {
    throw new Error("Title correction would change which chapter cards are visible.");
  }
  pass.repair.verification = await verifyRender(path, timing);
  const backup = join(directory, "original.mp4");
  await copyFile(join(workspace.outputPath, "final.mp4"), backup, constants.COPYFILE_EXCL);
  if (await sha256(backup) !== pass.inputs.media) throw new Error("Preview changed during repair.");
  pass.repair.backup = join("repairs", String(pass.number), "original.mp4");
  return path;
}

// Record intent before invoking a renderer. If interrupted before installation,
// leave the original in place and surface the finding instead of retrying blindly.
async function applyCorrection(context, pass, type, save) {
  const { validation, mediaPath, captionPath } = context;
  pass.repair = { type, status: "staging" };
  await save();
  const directory = join(validation, "repairs", String(pass.number));
  let candidate;
  try {
    candidate = await stageCorrection(context, pass, directory);
    pass.repair.after_sha256 = await sha256(candidate);
    if (type === TRIM && pass.repair.after_sha256 === pass.inputs.media) {
      throw new Error("Title correction produced no change.");
    }
  } catch (error) {
    pass.repair.status = "declined";
    pass.repair.reason = error.message.slice(0, 500);
    await save();
    return false;
  }
  pass.repair.status = "prepared";
  await save();
  if (type === RESTORE) {
    // Exclusive creation protects a sidecar added while the review was running.
    try {
      await link(candidate, captionPath);
    } catch (error) {
      // An unavailable optional sidecar must not block an otherwise valid delivery.
      if (error.code === "EEXIST") throw new Error("Captions appeared during repair. Resume to verify them.");
      pass.repair.status = "declined";
      pass.repair.reason = error.message.slice(0, 500);
      await save();
      return false;
    }
    await rm(candidate);
  } else {
    if (await sha256(mediaPath) !== pass.inputs.media) throw new Error("Preview changed before repair. Resume to review it.");
    await rename(candidate, mediaPath);
  }
  pass.repair.status = "applied";
  await save();
  return true;
}

async function recover(history, inputs, save) {
  const last = history.passes.at(-1);
  if (!last) return;
  if (last.status === "reviewing") {
    last.status = "failed";
    last.reason = "Interrupted evidence collection";
    await save();
  }
  const repair = last.repair;
  if (repair && ["staging", "prepared"].includes(repair.status)) {
    const current = repair.type === TRIM ? inputs.media : inputs.captions;
    repair.status = repair.status === "prepared" && current === repair.after_sha256 ? "applied" : "interrupted";
    await save();
  }
}

async function inspect(context, history, inputs, save) {
  const { workspace, plan, analysis, validation, captions, job } = context;
  const number = history.passes.length + 1;
  const pass = { number, inputs, status: "reviewing", report: `render-review-${number}.json` };
  const prior = new Set(history.passes.flatMap(p => p.findings || []));
  const trimOverlaps = history.passes.some(p => p.repair?.type === TRIM
    && p.repair.status === "applied" && p.repair.after_sha256 === inputs.media);
  history.passes.push(pass);
  delete history.stop_reason;
  await save();
  const current = join(validation, "render-review.json");
  try {
    const report = await reviewRender(workspace, plan, analysis.transcript, {
      ...captions, probe: analysis.probe, pass: number, preview: job.settings.resolve_mode !== "bridge",
      trimOverlaps, skippedChapters: context.skippedChapters,
    });
    if (await sha256(context.mediaPath) !== inputs.media
      || (captions && await captionFingerprint(context.captionPath) !== inputs.captions)) {
      throw new Error("Render or captions changed during review. Resume with stable outputs.");
    }
    pass.findings = report.findings.map(f => f.id);
    pass.repeated = pass.findings.filter(id => prior.has(id));
    pass.trimmed_titles = trimOverlaps;
    pass.report_sha256 = digest(report);
    await writeJson(join(validation, pass.report), report);
    pass.status = "reviewed";
    history.unresolved = pass.findings;
    await save();
    return report;
  } catch (error) {
    pass.status = "failed";
    pass.reason = error.message.slice(0, 500);
    const failure = { job_id: job.job_id, pass: number, status: "failed", anchor: error.reviewAnchor, message: pass.reason };
    await writeJson(current, failure);
    await writeJson(join(validation, pass.report), failure);
    await save();
    throw error;
  }
}

async function restoreReport(validation, pass) {
  const report = await readJson(join(validation, `render-review-${pass.number}.json`));
  if (digest(report) !== pass.report_sha256) throw new Error("Saved review evidence changed. Use replan for a new revision.");
  for (const window of report.windows) {
    for (const frame of window.frames) {
      if (!(await fileExists(join(validation, frame.path)))) throw new Error("Missing review evidence. Use replan for a new revision.");
    }
  }
  return report;
}

export async function reviewAndRepair({ workspace, job, plan, analysis, timing, captions, refreshCaptions }) {
  const validation = join(workspace.jobPath, "validation");
  const historyPath = join(validation, "repair-history.json");
  const mediaPath = join(workspace.outputPath, "final.mp4");
  const captionPath = join(workspace.outputPath, "captions.srt");
  // A legacy preview predates safe placement. Review its original schedule but
  // never regenerate it with a different layout as part of a timing correction.
  const skippedChapters = job.delivery.treatments?.preview?.skipped_chapter_indices;
  const context = { workspace, job, plan, analysis, timing, captions, validation, mediaPath, captionPath, skippedChapters };
  const history = await loadHistory(validation, job, plan, analysis.transcript);
  const save = () => writeJson(historyPath, history);
  const inputs = {
    media: await sha256(mediaPath),
    captions: captions ? await captionFingerprint(captionPath) : "disabled",
  };
  // The sidecar may have changed while Resolve or the preview renderer ran.
  // Never associate a cached report with cues validated from different bytes.
  if (captions && captions.fingerprint !== inputs.captions) context.captions = await refreshCaptions();
  await recover(history, inputs, save);
  // One verification slot is always reserved after a correction. The persisted
  // count applies across process restarts as well as within this invocation.
  for (let step = 0; step < MAX_PASSES; step++) {
    if (context.captions && context.captions.fingerprint !== inputs.captions) {
      throw new Error("Captions changed during validation. Resume with stable outputs.");
    }
    let pass = history.passes.at(-1);
    let report;
    if (pass?.status === "reviewed" && isDeepStrictEqual(pass.inputs, inputs)) {
      report = await restoreReport(validation, pass);
      if (captions && await captionFingerprint(captionPath) !== inputs.captions) {
        throw new Error("Captions changed during review. Resume with stable outputs.");
      }
    } else {
      if (history.passes.length >= MAX_PASSES) {
        throw new Error("Three review passes exhausted. Inspect validation/repair-history.json and use replan for a new revision.");
      }
      report = await inspect(context, history, { ...inputs }, save);
      pass = history.passes.at(-1);
    }
    const limit = pass.number >= MAX_PASSES;
    const type = !limit && !pass.repair && correction(context, report, history, inputs);
    if (type && await applyCorrection(context, pass, type, save)) {
      if (type === RESTORE) {
        context.captions = await refreshCaptions();
        inputs.captions = pass.repair.after_sha256;
      } else {
        inputs.media = pass.repair.after_sha256;
      }
      continue;
    }
    history.stop_reason = limit ? "pass_limit" : report.findings.length ? "needs_review" : "clear";
    await save();
    const repairs = history.passes.filter(p => p.repair?.status === "applied").map(p => p.repair.type);
    const summary = {
      report: "render-review.json", history: "repair-history.json", windows: report.windows.length,
      findings: report.findings.length, review_status: report.status, passes: pass.number, repairs,
      stop_reason: history.stop_reason,
    };
    await writeJson(join(validation, summary.report), { ...report, history: summary.history,
      repeated: pass.repeated, stop_reason: summary.stop_reason, repairs });
    return { summary, captions: context.captions };
  }
  throw new Error("Review pass limit reached. Use replan for a new revision.");
}
