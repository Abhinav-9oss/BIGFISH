import { defineConfig, type Plugin, type PreviewServer, type ViteDevServer } from "vite";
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


const workerCsp = "default-src 'none'; script-src 'unsafe-eval'; connect-src 'none'; img-src 'none'; media-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; worker-src 'none'";

const workerSecurityHeaders = {
  name: "nexus-worker-security-headers",
  configureServer(server: ViteDevServer) {
    server.middlewares.use((request, response, next) => {
      if (request.url?.split("?")[0] === "/nexus-worker.js") {
        response.setHeader("Content-Security-Policy", workerCsp);
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
      }
      next();
    });
  },
  configurePreviewServer(server: PreviewServer) {
    server.middlewares.use((request, response, next) => {
      if (request.url?.split("?")[0] === "/nexus-worker.js") {
        response.setHeader("Content-Security-Policy", workerCsp);
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
      }
      next();
    });
  },
};

export default defineConfig({
  plugins: [react(), omitBundledOnnxWasm(), workerSecurityHeaders],
  server: { port: 5173, strictPort: true },
  preview: { port: 4173, strictPort: true },
  build: {
    rollupOptions: {
      input: {
        bigfish: new URL("./index.html", import.meta.url).pathname,
        nexus: new URL("./nexus.html", import.meta.url).pathname,
      },
    },
  },
});
