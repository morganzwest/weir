// `@weirlabs/cli/config`: the type of weir.config.ts, which says which workspace a repository's
// flows belong to and where they live.
//
//   import { defineConfig } from "@weirlabs/cli/config";
//   export default defineConfig({ workspace: "ws_…", flowsDir: "weir/flows" });

export interface WeirConfig {
  /** The API host; defaults to the profile's host. */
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
