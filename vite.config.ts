import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react-swc";
import path from "path";

// A build without these opens to a blank window (this happened with v1.0.2).
function requireBackendSettings(mode: string) {
  const env = loadEnv(mode, process.cwd(), "VITE_");
  const url = env.VITE_SUPABASE_URL ?? "";
  const key = env.VITE_SUPABASE_PUBLISHABLE_KEY ?? "";
  if (!url.startsWith("https://") || !key) {
    throw new Error("Set VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY before building.");
  }
  if (key.startsWith("sb_secret_")) {
    throw new Error("Never build with a Supabase secret key. Use the publishable key.");
  }
}

export default defineConfig(({ command, mode }) => {
  if (command === "build") requireBackendSettings(mode);
  return {
  base: "./",
  server: {
    host: "::",
    port: 8080,
  },
  build: {
    outDir: "dist",
  },
  plugins: [react()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
};
});
