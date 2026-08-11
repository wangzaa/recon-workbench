import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { agentApi } from "./server/plugin.js";

export default defineConfig({
  plugins: [react(), agentApi()],
  publicDir: "data",   // serves data/ at the site root: /internal_ledger.xlsx, /known_issues.log
});
