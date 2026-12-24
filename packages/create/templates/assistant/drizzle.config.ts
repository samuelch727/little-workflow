import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "sqlite",
  schema: "./lib/schema.ts",
  out: "./drizzle",
  dbCredentials: { url: `${process.env.DATA_FOLDER ?? "data"}/app.sqlite` },
});
