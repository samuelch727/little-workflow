import { helperTool, type HelperAccess } from "../helpers.ts";

/** The app gives the assistant this access with every message, in `userToken` in lib/littledb.ts. */
export default helperTool(({ extraBody }) => (extraBody as { params?: { helpers?: HelperAccess } } | undefined)?.params?.helpers);
