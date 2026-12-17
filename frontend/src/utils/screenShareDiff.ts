/**
 * Pure normalized pixel-change ratio helper (0.0 .. 1.0) over tiny sampled RGBA buffers.
 * Used by useLiveScreenShare to detect window/tab/error changes in real time with <1ms CPU.
 */
export function computeFrameDiffRatio(
  prevRgba: Uint8ClampedArray,
  nextRgba: Uint8ClampedArray,
  pixelDeltaThreshold: number = 22
): number {
  const len = Math.min(prevRgba.length, nextRgba.length);
  if (len < 4) return 0;

  let totalPixels = 0;
  let changedPixels = 0;

  for (let i = 0; i + 3 < len; i += 4) {
    const dr = Math.abs(prevRgba[i] - nextRgba[i]);
    const dg = Math.abs(prevRgba[i + 1] - nextRgba[i + 1]);
    const db = Math.abs(prevRgba[i + 2] - nextRgba[i + 2]);
    const lumDelta = (dr + dg + db) / 3;
    totalPixels += 1;
    if (lumDelta >= pixelDeltaThreshold) {
      changedPixels += 1;
    }
  }

  return totalPixels > 0 ? Number((changedPixels / totalPixels).toFixed(4)) : 0;
}
