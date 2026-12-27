import { defineOxfmtConfig } from '@dvcol/lint-config/oxfmt';

import type { OxfmtConfig } from 'oxfmt';

const config: OxfmtConfig = defineOxfmtConfig({
  ignorePatterns: ['CHANGELOG.md', 'pnpm-lock.yaml', 'dist/**', 'coverage/**'],
  arrowParens: 'avoid',
  // ESLint checks manifest ordering. Preserve lifecycle and lint-staged task order.
  sortPackageJson: false,
  overrides: [
    { files: ['**/*.vue'], options: { printWidth: 90 } },
    // The bulb's SVG rect exceeds the Vue template limit of five attributes per line.
    { files: ['src/components/icons/IconLightBulb.vue'], options: { singleAttributePerLine: true } },
  ],
});

export default config;
