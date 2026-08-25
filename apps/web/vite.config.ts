import { defineConfig } from "vite";
export default defineConfig({
  root: "apps/web",
  server: {
    port: Number(process.env.WEB_PORT ?? 5173),
    host: true,
    proxy: { "/v1": { target: `http://localhost:${process.env.API_PORT ?? 8080}`, changeOrigin: true } },
  },
  build: { outDir: "../../dist/web", emptyOutDir: true },
});
