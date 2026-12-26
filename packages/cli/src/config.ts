// `@weirlabs/cli/config`: the type of weir.config.ts, which says which workspace a repository's
// flows belong to and where they live.
//
//   import { defineConfig } from "@weirlabs/cli/config";
//   export default defineConfig({ host: "https://api.your-domain.example", workspace: "ws_…" });

export interface WeirConfig {
  /**
   * Your server's API address, for example `https://api.your-domain.example`. Used with
   * WEIR_API_KEY when WEIR_API_URL is not set, and by a first `weir login` without --host. There is
   * no default. A saved profile keeps its own host.
   */
  host?: string;
  /** The workspace (`ws_…`) these flows belong to. Commands refuse a credential for another. */
  workspace: string;
  /** Folder of flow files, relative to weir.config.ts (default `weir/flows`). */
  flowsDir?: string;
  /** The profile to use here when WEIR_API_KEY is not set. */
  profile?: string;
}

/** Returns the config unchanged; it exists for type checking and editor completion. */
export function defineConfig(config: WeirConfig): WeirConfig {
  return config;
}
