import type { BaselineSnapshot } from "./baselines";

/** A candidate's shot without the columns only the pick reads. */
export const baselineOf = ({
  id,
  name,
  platform,
  browser,
  viewport,
  theme,
  ignore,
  envFingerprint,
  imageKey,
  imageSha256,
  imageSize,
}: BaselineSnapshot): BaselineSnapshot => ({
  id,
  name,
  platform,
  browser,
  viewport,
  theme,
  ignore,
  envFingerprint,
  imageKey,
  imageSha256,
  imageSize,
});
