import { describe, expect, it } from 'vitest'
import { paneItem, pressed } from '../detail-pane'

describe('paneItem', () => {
  it('shows the first item until one is picked', () => {
    expect(paneItem([], ['a', 'b'])).toBe('a')
    expect(paneItem(['b'], ['a', 'b'])).toBe('b')
  })

  it('falls back when a filter takes the picked item away', () => {
    expect(paneItem(['b'], ['a', 'c'])).toBe('a')
    expect(paneItem(['a', 'b'], ['a', 'c'])).toBe('a')
    expect(paneItem(['b'], [])).toBeNull()
  })
})

describe('pressed', () => {
  it('opens and closes each row on its own where they open in place', () => {
    expect(pressed(['a'], 'b', false)).toEqual(['a', 'b'])
    expect(pressed(['a', 'b'], 'a', false)).toEqual(['b'])
  })

  it('swaps the one shown where there is a pane, and never empties it', () => {
    expect(pressed(['a', 'b'], 'c', true)).toEqual(['c'])
    expect(pressed(['a'], 'a', true)).toEqual(['a'])
  })
})
