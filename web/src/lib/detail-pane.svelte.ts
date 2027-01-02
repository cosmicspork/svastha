import { MediaQuery } from 'svelte/reactivity'
import { TABLET, DESKTOP } from '@svastha/ui/breakpoints'
import { paneItem, pressed } from './detail-pane'

export const tablet = new MediaQuery(`min-width: ${TABLET}px`)
export const desktop = new MediaQuery(`min-width: ${DESKTOP}px`)

/** The open items of one list. Given what the list shows, in order, it holds one
 * of them open beside the list from the tablet width, where the host's `.md`
 * element (packages/ui/layout.css) has room for it. Without that, or with
 * nothing listed, rows open in place at every width. */
export class DetailPane {
  #opened = $state.raw<string[]>([])
  #listed: () => string[] | null
  #item = $derived.by(() => (tablet.current ? paneItem(this.#opened, this.#listed() ?? []) : null))

  constructor(listed: () => string[] | null = () => null) {
    this.#listed = listed
  }

  get beside(): boolean {
    return this.#item !== null
  }

  isOpen(key: string): boolean {
    return this.beside ? this.#item === key : this.#opened.includes(key)
  }

  press(key: string): void {
    this.#opened = pressed(this.#opened, key, this.beside)
  }

  /** Show an item that was reached some other way than its row. */
  show(key: string): void {
    if (this.beside) this.#opened = [key]
  }
}
