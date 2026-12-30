import { useSyncExternalStore } from "react";

const never = () => () => {};

/** False on the server, and in the first moment in the browser. The server does not know the person's time zone. */
export const useInBrowser = () => useSyncExternalStore(never, () => true, () => false);
