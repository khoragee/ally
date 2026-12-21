import { resolve } from "node:path";
import { defineConfig } from "vite";

export default defineConfig({
  define: { global: "globalThis" },
  build: {
    target: "es2022",
    chunkSizeWarningLimit: 1500,
    rollupOptions: {
      input: {
        main: resolve(import.meta.dirname, "index.html"),
        pay: resolve(import.meta.dirname, "pay.html"),
        receipt: resolve(import.meta.dirname, "receipt.html"),
        judge: resolve(import.meta.dirname, "judge.html"),
      },
    },
  },
});
