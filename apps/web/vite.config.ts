import { defineConfig, type PreviewServer, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";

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
  plugins: [react(), workerSecurityHeaders],
  server: { port: 5173, strictPort: true },
  preview: { port: 4173, strictPort: true },
});
