// For `bun test`: compiles .svelte files for the server, so that a test can
// render a component to HTML with `svelte/server`, with no browser.
//
// The compiler is imported up front and `setup` stays synchronous: Bun does not
// wait for an async `setup`, so a loader registered after an `await` can miss
// the first .svelte imports.
import { plugin } from 'bun'
import { compile } from 'svelte/compiler'

plugin({
  name: 'svelte',
  setup(build) {
    build.onLoad({ filter: /\.svelte$/ }, async ({ path }) => ({
      contents: compile(await Bun.file(path).text(), { filename: path, generate: 'server' }).js.code,
      loader: 'js',
    }))
  },
})
