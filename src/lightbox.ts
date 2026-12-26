/** The photo the lightbox shows after the list changed: the current one while it
 * is still listed, else the next one that was after it, else the nearest before
 * it. Null when none is left. A photo leaves the list when a mark takes it out
 * of the filter being shown. */
export function photoToShow(before: readonly number[], current: number, now: readonly number[]): number | null {
  const listed = new Set(now);
  if (listed.has(current)) return current;
  const at = before.indexOf(current);
  if (at < 0) return now[0] ?? null;
  return before.slice(at + 1).find((id) => listed.has(id))
    ?? before.slice(0, at).reverse().find((id) => listed.has(id))
    ?? null;
}

/** The zoom level that keeps the picture the same size on screen when one with
 * another long edge takes its place: the next photo, or the full preview after
 * its small placeholder. Photos of one size keep their exact level. Null is Fit. */
export function zoomForNewSize(zoom: number | null, oldEdge: number, newEdge: number): number | null {
  if (zoom === null || oldEdge === newEdge || oldEdge <= 0 || newEdge <= 0) return zoom;
  return (zoom * oldEdge) / newEdge;
}
