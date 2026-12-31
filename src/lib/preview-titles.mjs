import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { run } from "./runtime.mjs";

const FONT_PATH = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf";

function titleFilter(path, size, height, boxColor) {
  const file = path.replaceAll("\\", "/").replaceAll(":", "\\:").replaceAll("'", "\\'");
  const padding = Math.ceil(size / 3);
  const bottom = Math.ceil(height * 0.06) + padding;
  return `drawtext=fontfile=${FONT_PATH}:textfile='${file}':expansion=none:fontcolor=white:fontsize=${size}` +
    `:line_spacing=${Math.ceil(size / 6)}:box=1:boxborderw=${padding}:boxcolor=${boxColor}` +
    `:x='max(0,(w-text_w)/2)':y=h-text_h-${bottom}`;
}

async function fittingSize(path, width, height) {
  // Measure each candidate on a separate synthetic frame. A white box on black
  // lets bbox measure the same font, shaping, line spacing and padding as the render.
  const short = Math.min(width, height);
  const sizes = [...new Set([24, 30, 40].map(divisor => Math.max(12, Math.round(short / divisor))))];
  const graph = [
    `color=black:size=${width}x${height}:rate=1:duration=${sizes.length}`,
    ...sizes.map((size, i) => `${titleFilter(path, size, height, "white")}:enable='eq(n,${i})'`),
    "bbox=min_val=32",
  ];
  const { stdout } = await run("ffprobe", [
    "-v", "error", "-f", "lavfi", "-i", graph.join(","), "-show_entries", "frame_tags", "-of", "json",
  ]);
  const { frames } = JSON.parse(stdout);
  const margin = Math.ceil(width * 0.05);
  return sizes.find((_, i) => {
    const bounds = frames[i].tags;
    return bounds?.["lavfi.bbox.x1"] >= margin && bounds["lavfi.bbox.x2"] < width - margin
      && bounds["lavfi.bbox.y1"] >= height * 0.65 && bounds["lavfi.bbox.y2"] < height - Math.ceil(height * 0.05);
  });
}

// Five breaks cover every word boundary in the planner's two-to-six-word titles.
const MAX_WORD_BREAKS = 5;

function* titleLines(title) {
  const text = title.replaceAll(/\s+/gu, " ").trim();
  yield text;

  // The midpoint only orders the attempts. FFprobe decides which layout fits.
  const middle = text.length / 2;
  let left = text.lastIndexOf(" ", Math.floor(middle));
  let right = text.indexOf(" ", Math.floor(middle) + 1);
  for (let i = 0; i < MAX_WORD_BREAKS && (left >= 0 || right >= 0); i++) {
    const useLeft = right < 0 || (left >= 0 && middle - left <= right - middle);
    const split = useLeft ? left : right;
    yield `${text.slice(0, split)}\n${text.slice(split + 1)}`;
    if (useLeft) left = text.lastIndexOf(" ", left - 1);
    else right = text.indexOf(" ", right + 1);
  }
}

export async function layoutPreviewTitles(cards, directory, width, height) {
  const filters = new Map();
  const skipped = [];
  for (const card of cards) {
    const path = join(directory, `chapter-${String(card.chapter_index + 1).padStart(2, "0")}.txt`);
    for (const lines of titleLines(card.title)) {
      await writeFile(path, lines, "utf8");
      const size = await fittingSize(path, width, height);
      if (size) {
        filters.set(card.chapter_index, titleFilter(path, size, height, "black@0.58"));
        break;
      }
    }
    if (!filters.has(card.chapter_index)) {
      skipped.push(card.chapter_index);
      await rm(path);
    }
  }
  return { filters, skipped };
}
