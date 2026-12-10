declare module "cloudflare:workers" {
  interface ProvidedEnv extends Env {
    ROOT_API_KEY?: string;
    INTERNAL_SIGNING_SECRET?: string;
    PUBLIC_BASE_URL?: string;
    TEST_MIGRATIONS?: unknown;
  FALLBACK_FORWARD_ADDRESS?: string;
  }
}

interface Env {
  TEST_MIGRATIONS?: unknown;
  PUBLIC_BASE_URL?: string;
  ROOT_API_KEY?: string;
  INTERNAL_SIGNING_SECRET?: string;
  PUBLIC_BASE_URL?: string;
  FALLBACK_FORWARD_ADDRESS?: string;
}

interface GlobalProps {
  mainModule: typeof import("./index");
  durableNamespaces: "Mailbox";
}
