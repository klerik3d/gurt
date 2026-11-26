import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import tseslint from 'typescript-eslint'
import agentPluginBoundaries from './scripts/lib/agent-plugin-boundaries.mjs'
import { dpmBoundaries, rpmBoundaries } from './scripts/lib/pm-boundaries.mjs'

export default tseslint.config(
  { ignores: ['out/**', 'dist/**', 'node_modules/**', 'resources/**'] },

  js.configs.recommended,

  // TypeScript sources. `projectService` resolves each file to its real project
  // through the solution-style tsconfig.json (node config for main/preload/
  // shared, web config for the renderer), which is what the type-aware rules
  // below need.
  {
    files: ['src/**/*.{ts,tsx}', 'packages/*/src/**/*.ts', 'electron.vite.config.ts'],
    extends: [tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname }
    },
    rules: {
      // One import statement per module: a type and a value from the same
      // module share it, with an inline `type` qualifier on the type names
      // (`import { X, type Y } from 'm'`). A purely type-only import stays
      // `import type { ... }`. See "Imports" in docs/development.md.
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'inline-type-imports', disallowTypeAnnotations: false }
      ],
      '@typescript-eslint/no-import-type-side-effects': 'error',
      'no-duplicate-imports': ['error', { allowSeparateTypeImports: false }],
      // tsc already resolves every identifier, and no-undef cannot see type-only
      // declarations — leaving it on only produces false positives here.
      'no-undef': 'off',
      // `_name` is the codebase's existing "deliberately unused" marker — the
      // omit half of a rest destructuring, a parameter kept for its position.
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }
      ],
      // Off by design, not by surrender. Nearly every `async` without an `await`
      // in this codebase is satisfying a promise-returning contract somebody
      // else declared — the GurtApi surface reached over ipcMain.handle, the
      // ForgeProvider seam, an MCP SDK tool handler — where dropping `async`
      // would be a type error, not a cleanup. The rule cannot see the contract,
      // so it only ever fires on those.
      '@typescript-eslint/require-await': 'off'
    }
  },

  {
    files: ['src/main/**/*.ts', 'src/preload/**/*.ts', 'src/shared/**/*.ts', 'src/rpm/main/**/*.ts', 'src/dpm/main/**/*.ts', 'electron.vite.config.ts'],
    languageOptions: { globals: globals.node }
  },

  {
    files: ['src/renderer/**/*.{ts,tsx}', 'src/rpm/ui/**/*.{ts,tsx}', 'src/dpm/ui/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    languageOptions: { globals: globals.browser },
    rules: {
      // The two classic hook rules. The rest of the plugin's `recommended`
      // preset is the React Compiler rule set; this app does not run the
      // compiler, so those are out of scope here.
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error'
    }
  },

  // Agent plugins (docs/requirements-agent-plugins.md §4): the core reaches a
  // plugin only through the two list files in src/plugins/agents/, and a
  // plugin reaches nothing but the contract (src/shared/agentPlugin.ts), its
  // own folder and npm packages. Decided on resolved paths — see the rule.
  {
    files: ['src/**/*.{ts,tsx}'],
    plugins: { gurt: { rules: { 'agent-plugin-boundaries': agentPluginBoundaries } } },
    rules: { 'gurt/agent-plugin-boundaries': 'error' }
  },

  // RPM (t3v2 §1): src/rpm/{core,main,ui} are reached only through their
  // index files, RPM takes nothing but types from the app, and core/ui stay
  // free of Node. Decided on resolved paths — see the rule.
  {
    files: ['src/**/*.{ts,tsx}'],
    plugins: { rpm: { rules: { boundaries: rpmBoundaries } } },
    rules: { 'rpm/boundaries': 'error' }
  },

  // DPM (requirements-delivery.md §14 T2): the same boundaries as RPM's, and
  // from RPM only types of src/rpm/core — nothing of rpm/main or rpm/ui. RPM
  // imports nothing of DPM. One shared rule module, one rule per manager.
  {
    files: ['src/**/*.{ts,tsx}'],
    plugins: { dpm: { rules: { boundaries: dpmBoundaries } } },
    rules: { 'dpm/boundaries': 'error' }
  },

  // Test and smoke scripts: plain ESM run straight through node, not part of a
  // tsconfig, so the type-aware rules cannot apply. Playwright smoke drivers
  // pass browser-context callbacks to page.evaluate(), hence the DOM globals.
  {
    files: ['scripts/**/*.mjs', 'packages/*/test/**/*.mjs', 'packages/*/scripts/**/*.mjs'],
    extends: [tseslint.configs.disableTypeChecked],
    languageOptions: { globals: { ...globals.node, ...globals.browser } }
  }
)
