import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";

export default defineConfig({
  root: path.resolve(__dirname, "src/web"),
  plugins: [react()],
  build: {
    outDir: path.resolve(__dirname, "dist/web"),
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    port: 5179,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:4789",
        changeOrigin: true,
        headers: {
          origin: "http://127.0.0.1:4789",
        },
      },
      "/media": {
        target: "http://127.0.0.1:4789",
        changeOrigin: true,
        headers: {
          origin: "http://127.0.0.1:4789",
        },
      },
    },
  },
});
