import firebaseRulesPlugin from '@firebase/eslint-plugin-security-rules';

export default [
  {
    ignores: [
      'dist/**/*',
      'node_modules/**/*',
      'public/**/*',
      'static/**/*',
      'src/**/*',
      'server.ts',
      'vite.config.ts',
      'eslint.config.mjs',
      'firestore.rules.test.ts',
    ],
  },
  firebaseRulesPlugin.configs['flat/recommended'],
];
