import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";

export default defineConfig(({ mode }) => {
  // Dev only: the beta API's CORS admits the production origin alone, so the dev server relays /beta-api to it.
  const env = loadEnv(mode, import.meta.dirname, "VITE_");
  const betaTarget = env.VITE_BETA_PROXY_TARGET;
  return {
    plugins: [react(), tailwindcss()],
    resolve: { alias: { "@": path.resolve(import.meta.dirname, "src") } },
    server: {
      port: 5173,
      strictPort: true,
      proxy: {
        ...(betaTarget && { "/beta-api": { target: betaTarget, changeOrigin: true, rewrite: (p: string) => p.replace(/^\/beta-api/, "") } }),
        // Aleph's CORS admits the production origin alone.
        "/aleph-api": { target: env.VITE_ALEPH_PROXY_TARGET || "https://api2.aleph.im", changeOrigin: true, rewrite: (p: string) => p.replace(/^\/aleph-api/, "") },
      },
    },
  };
});
