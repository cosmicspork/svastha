import '@svastha/ui/index.css' // fonts, tokens, then the base styles
import { mount } from 'svelte'
import App from './App.svelte'
import { notifyAppUpdate } from './lib/notifications'
import { setUpdateHandler } from './lib/pwaUpdate'
import { nativeShell } from './lib/native'

const app = mount(App, {
  target: document.getElementById('app')!,
})

// Dev has no service worker; `virtual:pwa-register` only resolves under the
// vite-plugin-pwa build, so guard the import to keep `bun run dev` working.
//
// registerType is 'prompt' (vite.config.ts): a waiting update never activates
// on its own. onNeedRefresh fires once a new build has installed and is ready
// to take over, at which point we stash the `updateSW` handle for later (the
// user may not tap the notification for a while) and let the notification
// center surface it rather than swapping the app out from under them.
//
// The native shell has no service worker at all (see vite.config.ts).
if (import.meta.env.PROD && !nativeShell) {
  import('virtual:pwa-register').then(({ registerSW }) => {
    const updateSW = registerSW({
      onNeedRefresh() {
        setUpdateHandler(updateSW)
        void notifyAppUpdate(__APP_VERSION__)
      },
    })
  })
}

export default app
