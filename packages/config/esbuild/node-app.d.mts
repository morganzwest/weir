export interface BuildNodeAppOptions {
  /** Entry files relative to the app directory. Default `['src/main.ts']`. */
  entryPoints?: string[];
  /** Output directory relative to the app directory. Default `dist`. */
  outdir?: string;
}

export declare function buildNodeApp(options?: BuildNodeAppOptions): Promise<void>;
