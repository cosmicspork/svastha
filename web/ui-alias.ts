// @svastha/ui (packages/ui) is taken from the repository's own copy by alias
// rather than installed, so an edit there shows up here at once. Shared by
// vite.config.ts and vitest.config.ts; tsconfig.app.json repeats it as `paths`.
import { fileURLToPath } from 'node:url'

export const UI_DIR = fileURLToPath(new URL('../packages/ui/', import.meta.url))

export const uiAlias = [
  { find: /^@svastha\/ui$/, replacement: `${UI_DIR}theme.ts` },
  { find: /^@svastha\/ui\/svelte$/, replacement: `${UI_DIR}svelte/index.ts` },
  { find: /^@svastha\/ui\//, replacement: UI_DIR },
]
