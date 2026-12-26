// Both Electron's video frame and the Linux compositor supply native pixels.
// Keep the two edges inside the requested rectangle and return what we drew.
function detailRect(width, height, { x, y, w, h }) {
  const left = Math.ceil((width * x) / 1000);
  const top = Math.ceil((height * y) / 1000);
  const wide = Math.floor((width * (x + w)) / 1000) - left;
  const tall = Math.floor((height * (y + h)) / 1000) - top;
  if (!(
    wide > 0 &&
    tall > 0 &&
    left >= 0 &&
    top >= 0 &&
    left + wide <= width &&
    top + tall <= height
  ))
    throw Error("Invalid region");
  return {
    rect: { x: left, y: top, width: wide, height: tall },
    region: {
      x: (left * 1000) / width,
      y: (top * 1000) / height,
      w: (wide * 1000) / width,
      h: (tall * 1000) / height,
    },
  };
}

function drawScreen(canvas, source, rect, detail = false) {
  const { x, y, width, height } = rect;
  const scale = Math.min(1, 1440 / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  canvas.getContext("2d").drawImage(source, x, y, width, height, 0, 0, w, h);
  return canvas.toDataURL("image/jpeg", detail ? 0.92 : 0.78);
}

// Freeze just this frame while encoding both images. Only the close-up goes
// to the model. The overview stays local for focus and later click checks.
function detailSample(canvas, video, box) {
  const sample = new VideoFrame(video, { timestamp: 0 });
  try {
    const { displayWidth: width, displayHeight: height } = sample;
    const { rect, region } = detailRect(width, height, box);
    return {
      frame: drawScreen(canvas, sample, { x: 0, y: 0, width, height }),
      image: drawScreen(document.createElement("canvas"), sample, rect, true),
      region,
    };
  } finally {
    sample.close();
  }
}
// Only a timing hint. Reject isolated noise, thin lines and broad redraws.
// Bounding the changed pixels keeps a compact gray badge distinct from
// thin cursors and widely spaced clock digits. A compact change can
// yield once without displacing the normal screenshot.
function warningChange(before, after, width, deferIcon) {
  const row = 4 * width,
    height = after.length / row;
  const limit = after.length / 4 / 5;
  let count = 0,
    cluster = false,
    novel = false,
    gray = false,
    left = width,
    top = height,
    right = -1,
    bottom = -1;
  function newColor(i) {
    const r = after[i],
      g = after[i + 1],
      b = after[i + 2];
    const high = Math.max(r, g, b);
    const chroma = high - Math.min(r, g, b);
    const neutral =
      chroma <= 32 &&
      Math.abs(high - Math.max(before[i], before[i + 1], before[i + 2])) >= 128;
    if (!neutral && (high < 128 || chroma < 64)) return false;
    // Look along the same row, without wrapping at a screen edge.
    for (const offset of [-6, -3, 3, 6]) {
      const j = i + 4 * offset;
      if (Math.floor(i / row) !== Math.floor(j / row)) continue;
      if (
        Math.max(
          Math.abs(before[j] - r),
          Math.abs(before[j + 1] - g),
          Math.abs(before[j + 2] - b),
        ) < 48
      )
        return false;
      // At fractional scales the end of a progress bar is a blend of
      // its old background and the nearby fill. Ignore that blend only
      // when all three channels agree on the interpolation.
      const dr = before[j] - before[i],
        dg = before[j + 1] - before[i + 1],
        db = before[j + 2] - before[i + 2];
      const length = dr * dr + dg * dg + db * db;
      if (!length) continue;
      const x = r - before[i],
        y = g - before[i + 1],
        z = b - before[i + 2];
      const weight = (x * dr + y * dg + z * db) / length;
      if (
        weight > 0 &&
        weight < 1 &&
        Math.max(
          Math.abs(x - weight * dr),
          Math.abs(y - weight * dg),
          Math.abs(z - weight * db),
        ) < 16
      )
        return false;
    }
    if (neutral) gray = true;
    return !neutral;
  }
  function changed(i) {
    return (
      Math.max(
        Math.abs(before[i] - after[i]),
        Math.abs(before[i + 1] - after[i + 1]),
        Math.abs(before[i + 2] - after[i + 2]),
      ) >= 48
    );
  }
  // A single word comparison skips unchanged RGBA pixels. Still check
  // RGB separately on differences so alpha cannot wake the observer.
  const words = (data) =>
    data.BYTES_PER_ELEMENT === 1 && data.byteOffset % 4 === 0
      ? new Uint32Array(data.buffer, data.byteOffset, data.byteLength / 4)
      : null;
  const a = words(before),
    b = words(after);
  const panel = (0.001 * after.length) / 4;
  const size = after.length >>> 2;
  for (let p = 0; p < size; p++) {
    if (a && b) {
      while (p < size && a[p] === b[p]) p++;
      if (p === size) break;
    }
    const i = p * 4;
    if (!changed(i)) continue;
    if (++count > limit) return false;
    // Once a panel qualifies, only the broad-redraw veto still matters.
    if (cluster && count >= panel) continue;
    const x = p % width,
      y = Math.floor(i / row);
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = y;
    if (
      !novel &&
      i >= row &&
      i % row &&
      changed(i - 4) &&
      changed(i - row) &&
      changed(i - row - 4)
    ) {
      cluster = true;
      novel = newColor(i);
    }
  }
  if (!cluster) return false;
  if (count >= panel) return true;
  const w = right - left + 1,
    h = bottom - top + 1;
  const compact = Math.max(w, h) <= 2 * Math.min(w, h) && count >= 0.75 * w * h;
  if (!novel && !(gray && compact)) return false;
  if (deferIcon && compact && w >= 3 && h >= 3) {
    deferIcon();
    return false;
  }
  return true;
}

if (typeof module !== "undefined")
  module.exports = { detailRect, drawScreen, detailSample, warningChange };
