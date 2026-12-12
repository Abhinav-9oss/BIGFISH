import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

function omitBundledOnnxWasm(): Plugin {
  return {
    name: "bigfish-external-onnx-wasm",
    generateBundle(_options, bundle) {
      // local-model.worker.ts explicitly pins wasmPaths to the exact matching
      // Transformers.js CDN release. Remove the unused local copy so Pages'
      // 25 MiB per-asset limit is not exceeded.
      for (const [fileName, output] of Object.entries(bundle)) {
        if (output.type === "asset" && /^assets\/ort-wasm.*\.wasm$/i.test(fileName)) {
          delete bundle[fileName];
        }
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), omitBundledOnnxWasm()],
  server: { port: 5173, strictPort: true },
  preview: { port: 4173, strictPort: true },
  build: {
    rollupOptions: {
      input: {
        bigfish: new URL('./index.html', import.meta.url).pathname,
        nexus: new URL('./nexus.html', import.meta.url).pathname,
      },
    },
  },
});
