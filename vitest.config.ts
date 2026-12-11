import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest(() => ({
      remoteBindings: false,
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          ROOT_API_KEY: "test-root-key",
          INTERNAL_SIGNING_SECRET: "test-signing-secret",
          PUBLIC_BASE_URL: "http://localhost:8787",
        },
      },
    })),
  ],
});
