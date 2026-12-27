import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import { sourceFrameCount } from "./plan.mjs";
import { displayDimensions } from "./probe.mjs";

export const FINAL_CUT_BUNDLE = "final-cut-pro/timeline.fcpxmld";

function gcd(left, right) {
  let a = Math.abs(left);
  let b = Math.abs(right);
  while (b) [a, b] = [b, a % b];
  return a || 1;
}

function parseRate(expression) {
  const [numerator, denominator] = String(expression).split("/").map(Number);
  if (!Number.isFinite(numerator) || numerator <= 0) throw new Error(`Invalid frame rate: ${expression}`);
  return { numerator, denominator: denominator > 0 ? denominator : 1 };
}

function timeFromFrames(frames, expression) {
  if (frames === 0) return "0s";
  const rate = parseRate(expression);
  const numerator = Math.round(frames * rate.denominator);
  const denominator = rate.numerator;
  const divisor = gcd(numerator, denominator);
  return `${numerator / divisor}/${denominator / divisor}s`;
}

function xmlEscape(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("\"", "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("'", "&apos;");
}

export function createFcpXml(editPlan, probe, options) {
  const rateExpression = editPlan.timeline_timebase;
  const frameDuration = timeFromFrames(1, rateExpression);
  const { width, height } = displayDimensions(probe.video);
  // Keep the original media's encoded format separate from the displayed sequence.
  const rotated = width !== probe.video.width;
  const originalFormat = rotated
    ? `\n    <format id="r3" frameDuration="${frameDuration}" width="${probe.video.width}" height="${probe.video.height}" />`
    : "";
  const sourceFrames = sourceFrameCount(probe);
  const timelineFrames = editPlan.segments.reduce(
    (total, segment) => total + segment.source_end_frame - segment.source_start_frame,
    0,
  );
  const sourceName = basename(options.hostSourcePath);
  const sourceUrl = pathToFileURL(options.hostSourcePath).href;
  const importOptions = options.libraryPath ? `  <import-options>
    <option key="library location" value="${xmlEscape(pathToFileURL(options.libraryPath).href)}" />
    <option key="copy assets" value="0" />
  </import-options>
` : "";
  const clips = editPlan.segments
    .map((segment, index) => {
      const duration = segment.source_end_frame - segment.source_start_frame;
      const attributes = `name="${xmlEscape(sourceName)}" ref="r2" offset="${timeFromFrames(segment.timeline_start_frame, rateExpression)}" start="${timeFromFrames(segment.source_start_frame, rateExpression)}" duration="${timeFromFrames(duration, rateExpression)}"`;
      const chapterMarkers = (editPlan.chapters || [])
        .filter((chapter) => chapter.segment_index === index)
        .map((chapter) => {
          const chapterTime = timeFromFrames(chapter.source_frame, rateExpression);
          return `        <chapter-marker start="${chapterTime}" duration="${frameDuration}" value="${xmlEscape(chapter.title)}" posterOffset="${chapterTime}" />`;
        });
      const scale = segment.framing.scale;
      const children = [
        scale !== 1 ? `        <adjust-transform scale="${scale} ${scale}" />` : null,
        ...chapterMarkers,
      ].filter(Boolean);
      if (!children.length) return `      <asset-clip ${attributes} />`;
      return `      <asset-clip ${attributes}>\n${children.join("\n")}\n      </asset-clip>`;
    })
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE fcpxml>
<fcpxml version="1.10">
${importOptions}  <resources>
    <format id="r1" frameDuration="${frameDuration}" width="${width}" height="${height}" />${originalFormat}
    <asset id="r2" name="${xmlEscape(sourceName)}" start="0s" duration="${timeFromFrames(sourceFrames, rateExpression)}" hasVideo="1" hasAudio="1" format="${rotated ? "r3" : "r1"}">
      <media-rep kind="original-media" src="${xmlEscape(sourceUrl)}" />
    </asset>
  </resources>
  <library>
    <event name="${xmlEscape(options.projectName)}">
      <project name="${xmlEscape(options.projectName)}">
        <sequence format="r1" duration="${timeFromFrames(timelineFrames, rateExpression)}" tcStart="0s" tcFormat="NDF">
          <spine>
${clips}
          </spine>
        </sequence>
      </project>
    </event>
  </library>
</fcpxml>
`;
}
