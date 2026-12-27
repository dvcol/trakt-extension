module.exports = {
  root: true,
  plugins: ['@dvcol/presets'],
  extends: ['plugin:@dvcol/presets/vue'],
  // to apply jest linting even-though we use vitest
  settings: { jest: { version: 27 } },
  rules: {
    // Oxfmt checks the same formatting options after style and lint fixes.
    'prettier/prettier': 'off',
    'vue/template-curly-spacing': ['warn', 'never'],
    'import/no-extraneous-dependencies': ['error', { devDependencies: ['/!(src)/**', '**/*.test.*', '**/*.spec.*', '**/*.config.*'] }],
    'vue/no-undef-components': [
      'error',
      {
        ignorePatterns: ['^v-.*'],
      },
    ],
  },
  overrides: [
    { files: ['*.spec.*', '*.test.*', '*.mock.*'], rules: { 'no-console': 'off' } },
    {
      files: ['**/__tests__/**/*', '**/*.{spec,test}.*'],
      // The unqualified Vitest preset now uses flat config. Keep all test checks during the ESLint migration.
      extends: ['plugin:vitest/legacy-all'],
      rules: {
        'vitest/no-hooks': 'off',
        'vitest/max-expects': ['warn', { max: 10 }],
      },
    },
  ],
};
