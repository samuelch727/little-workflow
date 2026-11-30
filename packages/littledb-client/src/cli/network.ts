import { NetworkRequestError } from "../network-diagnostics.js";
export { formatNetworkError as formatCliError } from "../network-diagnostics.js";

/** Keep destination and cause information at the CLI boundary only. */
export const cliFetch: typeof fetch = async (input, init) => {
  try {
    return await globalThis.fetch(input, init);
  } catch (cause) {
    let origin = "LittleDB";
    try {
      origin = new URL(input instanceof Request ? input.url : String(input)).origin;
    } catch { /* Invalid URLs are described by the original cause. */ }
    throw new NetworkRequestError(origin, cause);
  }
};
