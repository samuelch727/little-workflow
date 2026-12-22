import type { NextConfig } from "next";

const config: NextConfig = {
  serverExternalPackages: ["@little-stack/harness", "@little-stack/littledb"],
  devIndicators: false,
  outputFileTracingIncludes: { "/api/chat": ["./agents/data-assistant/**/*.md"] },
};
export default config;
