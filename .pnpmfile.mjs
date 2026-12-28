export const hooks = {
  /** The published entry exports a URL and types. Only its declarations import Vue. */
  beforePacking(manifest) {
    return { ...manifest, dependencies: { vue: manifest.dependencies.vue } };
  },
};
