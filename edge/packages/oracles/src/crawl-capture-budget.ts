// Limits for a single shared daily capture. The normal archival command also
// serves manually selected intervals and keeps its existing behavior.
export const dailyCaptureLimits = {
  listPagesPerPass: 128,
  selectedObjects: 40_000,
  selectedBytes: 96 * 1024 * 1024,
} as const;

export function dailyCaptureLimit(pages: number, objects: number, bytes: number) {
  if (pages > dailyCaptureLimits.listPagesPerPass) return "listing pages";

  if (objects > dailyCaptureLimits.selectedObjects) return "objects";

  if (bytes > dailyCaptureLimits.selectedBytes) return "bytes";

  return null;
}
