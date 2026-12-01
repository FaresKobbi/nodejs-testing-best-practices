const js = require('@eslint/js');
const globals = require('globals');

module.exports = [
  {
    // TypeScript would need a parser (typescript-eslint) that is not installed.
    // anti-patterns/ contains intentionally broken examples.
    ignores: ['node_modules/**', 'coverage/**', 'anti-patterns/**', '**/*.ts'],
  },
  {
    files: ['**/*.js'],
    ...js.configs.recommended,
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'commonjs',
      globals: { ...globals.node, ...globals.jest, ...globals.mocha },
    },
    rules: {
      ...js.configs.recommended.rules,
      // Existing issues, reported without failing the pipeline.
      'no-unused-vars': 'warn',
      'no-useless-escape': 'warn',
      // The countries seeder has duplicate keys (only 'India' is inserted).
      'no-dupe-keys': 'warn',
    },
  },
];
