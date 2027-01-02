# @svastha/ui

Svastha's design tokens, base styles, fonts and theme handling, with Svelte 5
components on top. Plain CSS and small TypeScript modules; only
`@svastha/ui/svelte` needs Svelte. Private to this repository.

`web` compiles it from source by alias (`web/ui-alias.ts`), so there is no build
step and an edit here shows up in the dev server at once.

```ts
import '@svastha/ui/index.css' // fonts.css, tokens.css, then base.css
import { applyTheme } from '@svastha/ui'
import { Bloom, Rail } from '@svastha/ui/svelte'
```

- `tokens.css`: every colour, type, spacing, shape and layout value. Nothing
  else chooses one. Each colour is a `light-dark()` pair.
- `base.css`: the reset, element defaults and shared classes.
- `layout.css`: the tablet and desktop page layouts, `.md` (a list with its open
  item beside it), `.split` (two columns) and `.dock` (a bottom bar's contents). `breakpoints.ts` has the two widths.
- `fonts.css`: the three faces the tokens name, from the files in `fonts/`.
- `theme`: `applyTheme('light' | 'dark' | 'system')`. The app stores the choice.
- `mark`: the fiddlehead as geometry, which the app icons are drawn from too.
- `icons`: `ICONS`, the line icons by name, drawn by `Icon`.
- `bloom`: the phone navigation's plan, geometry, hit test and release rules.
- `svelte`: components. They take data as props and never read the vault.
  `Bloom` is the navigation below 720px and `Rail` from there up, so a page
  renders both from the same items and CSS shows one.

Colour rules: amber text uses `--flare-ink`, because `--flare` is too light to
read; the edge of a control uses `--border-strong`; text on fern uses
`--on-action`. `tokens.test.ts` checks these pairings in both palettes.

```sh
bun run dev     # every component and icon on one page, from packages/ui
just ui-check   # install, type check and test, from the repository root
```

The files in `fonts/` are under the SIL Open Font License 1.1, in
`fonts/*-OFL.txt`, not this repository's licence.
