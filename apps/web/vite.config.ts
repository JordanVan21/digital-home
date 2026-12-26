import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { SUPABASE_URL } from "./src/state/cloudConfig";
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      "/planner-api": "http://127.0.0.1:8791",
      // The `places` Edge Function's CORS allows only :5173 and production origins; in dev the
      // app calls it same-origin through here so any port works (src/listings/places.ts).
      "/places-fn": {
        target: `${SUPABASE_URL}/functions/v1/places`,
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/places-fn/, ""),
      },
    },
  },
  build: { chunkSizeWarningLimit: 1500 },
  // The vibe model worker (src/listings/vibe/embedWorker.ts) is an ES module that code-splits.
  worker: { format: "es" },
});
