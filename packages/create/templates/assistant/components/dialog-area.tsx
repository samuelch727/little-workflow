"use client";

import { createContext, type RefObject } from "react";

/**
 * What a dialog covers that is opened in here, so that the rest of the window stays as it is. Without one it covers the
 * window. The element needs the class `dialog-area`, which does the same for the dialogs that the assistant draws.
 */
export const DialogArea = createContext<RefObject<HTMLElement | null> | undefined>(undefined);
