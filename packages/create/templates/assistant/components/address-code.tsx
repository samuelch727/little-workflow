import { renderSVG } from "uqr";

/** Whether nobody but this computer can open the app where it is open now. */
export const onlyHere = () => /^(?:localhost|127\.0\.0\.1|\[::1\])$/u.test(window.location.hostname);

/** Brings an address to a phone, by its camera. Always dark on white, or a camera can't read it. */
export const AddressCode = ({ address, label }: { address: string; label: string }) =>
  <div className="size-32 shrink-0 rounded-lg bg-white p-1" role="img" aria-label={label} dangerouslySetInnerHTML={{ __html: renderSVG(address, { border: 1 }) }} />;
