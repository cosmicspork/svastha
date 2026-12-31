// `bun run dev`: the components on one page (dev/), in either palette.
import { svelte } from '@sveltejs/vite-plugin-svelte'
import { defineConfig } from 'vite'

export default defineConfig({ root: 'dev', plugins: [svelte()] })
