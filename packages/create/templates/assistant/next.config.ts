import type { NextConfig } from "next";

// The app's address when other devices open it too, such as an iPad.
const site = process.env.BETTER_AUTH_URL;

const config: NextConfig = {
  serverExternalPackages: ["@little-stack/harness", "@little-stack/littledb"],
  devIndicators: false,
  allowedDevOrigins: site ? [new URL(site).hostname] : [],
};
export default config;
