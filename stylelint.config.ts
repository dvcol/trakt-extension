import { defineStylelintConfig } from '@dvcol/lint-config/stylelint';

import type { Config } from 'stylelint';

// The newer SCSS preset relaxes selector and function checks used by this project.
const scssRules: Config['rules'] = {
  '@stylistic/scss/declaration-block-single-line-max-declarations': 1,
  'no-descending-specificity': true,
  'no-duplicate-selectors': true,
  'scss/function-no-unknown': [true, { ignoreFunctions: ['global'] }],
};

const config = defineStylelintConfig({
  html: true,
  rules: {
    'color-no-invalid-hex': true,
    'function-linear-gradient-no-nonstandard-direction': true,
    'unit-no-unknown': true,
  },
  overrides: [
    { files: ['**/*.{css,html,less,svelte}'], rules: { 'function-no-unknown': true } },
    { files: ['**/*.{css,html,svelte}'], rules: { '@stylistic/declaration-block-single-line-max-declarations': 1 } },
    { files: ['**/*.scss'], extends: ['stylelint-config-standard-scss'], customSyntax: 'postcss-scss', rules: scssRules },
    {
      files: ['**/*.vue'],
      extends: ['stylelint-config-standard-scss', 'stylelint-config-standard-vue/scss'],
      customSyntax: 'postcss-html',
      rules: { ...scssRules, 'scss/function-no-unknown': [true, { ignoreFunctions: ['global', 'v-bind'] }] },
    },
    { files: ['**/*.svelte'], customSyntax: 'postcss-html' },
    { files: ['**/*.less'], customSyntax: 'postcss-less', rules: { '@stylistic/less/declaration-block-single-line-max-declarations': 1 } },
  ],
});

// Stylelint 18 moved the one-declaration rule into the stylistic plugin.
const stylelint: Config = { ...config, plugins: [config.plugins ?? [], '@stylistic/stylelint-plugin'].flat() };

export default stylelint;
