export interface VitestPreset {
  test: {
    include: string[];
    exclude: string[];
    environment: 'node';
    passWithNoTests: boolean;
    restoreMocks: boolean;
    unstubEnvs: boolean;
    unstubGlobals: boolean;
    sequence: { shuffle: boolean };
  };
}

declare const unitPreset: VitestPreset;
export default unitPreset;
