"use client";

import { createContext, useContext } from "react";

/** True until a dashboard has its first numbers, so nobody reads a placeholder zero as a result. */
const Context = createContext(false);
export const FirstLoad = Context.Provider;
export const useFirstLoad = () => useContext(Context);
