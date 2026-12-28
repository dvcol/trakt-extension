import { defineOxlintConfig } from '@dvcol/lint-config/oxlint';

import type { OxlintConfig } from 'oxlint';

const config: OxlintConfig = defineOxlintConfig({
  ignorePatterns: [
    'dist/**',
    'coverage/**',
    // The consumer runs against an unpacked library with its own compiler settings.
    'test/package/consumer.mts',
    // Keep the Node preset out of the Vue and Vite projects until their own migration.
    'src/**',
    'env.d.ts',
    'vitest.setup.ts',
    'vite.config.ts',
    'eslint.config.js',
  ],
  // Integration suites share the command fixture and read the project's own package metadata.
  overrides: [{ files: ['test/**/*.ts'], rules: { 'import/no-relative-parent-imports': 'off' } }],
});

export default config;
