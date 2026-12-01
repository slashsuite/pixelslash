/**
 * The URL people are told to upload to: the configured public URL when it is set and valid (trailing
 * slashes dropped, any path kept), else the request's origin. A forwarded-protocol header never decides it.
 */
export function serverUrlOf(publicUrl: string | undefined, requestOrigin: string): string {
  const url = publicUrl?.trim();
  if (!url || !URL.canParse(url)) return requestOrigin;
  const { protocol } = new URL(url);
  if (protocol !== "http:" && protocol !== "https:") return requestOrigin;
  return url.replace(/\/+$/, "");
}
