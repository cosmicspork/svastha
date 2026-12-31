import { expect, test } from 'bun:test'
import { render } from 'svelte/server'
import { fiddlehead } from '../mark'
import { Mark } from './index'

test('Mark draws the tier asked for and is hidden from screen readers', () => {
  expect(render(Mark).body).toContain(`d="${fiddlehead()}"`)
  const small = render(Mark, { props: { small: true } }).body
  expect(small).toContain(`d="${fiddlehead(true)}"`)
  expect(small).toContain('aria-hidden="true"')
})
