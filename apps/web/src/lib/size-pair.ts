/**
 * "W×H → W×H" with no-break spaces round the arrow, so the pair wraps as one unit and the arrow
 * never starts a line.
 */
export function sizePair(result: {
  mainWidth: number;
  mainHeight: number;
  branchWidth: number;
  branchHeight: number;
}): string {
  return `${result.mainWidth}×${result.mainHeight}\u00a0→\u00a0${result.branchWidth}×${result.branchHeight}`;
}
