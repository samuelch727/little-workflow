import type { NextConfig } from "next";

const config: NextConfig = {
  serverExternalPackages: ["@little-stack/harness", "@little-stack/littledb"],
  devIndicators: false,
  agentRules: false,
};
export default config;
