/** The retry time named by an HTTP endpoint, in seconds from now. */
export function retryAfterSeconds(headers: Headers): number | undefined {
  const header = headers.get("retry-after")?.trim();
  if (!header) return undefined;
  if (/^\d+$/u.test(header)) {
    const seconds = Number(header);
    return Number.isSafeInteger(seconds) ? seconds : undefined;
  }
  if (!/^[a-z]{3}\b/iu.test(header)) return undefined;
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, (date - Date.now()) / 1000) : undefined;
}
