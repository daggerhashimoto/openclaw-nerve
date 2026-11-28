/**
 * Page reload seam for the service-worker update flow. `window.location` is
 * not configurable in a browser (or in jsdom under Vitest's VM pools), so
 * tests replace this module instead of redefining the global.
 */
export function reloadPage(): void {
  window.location.reload();
}
