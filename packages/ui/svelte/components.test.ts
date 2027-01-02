import { describe, expect, test } from 'bun:test'
import type { Component } from 'svelte'
import { render } from 'svelte/server'
import { ICONS } from '../icons'
import { fiddlehead } from '../mark'
import type { NavItem } from '../bloom'
import { Bloom, Icon, Mark, Rail } from './index'

/** The markup alone: no hydration comments, no scoping classes. */
function html<P extends Record<string, unknown>>(component: Component<P>, props: P): string {
  return render(component as Component<Record<string, unknown>>, { props })
    .body.replace(/<!--[^>]*-->/g, '')
    .replace(/ ?svelte-[a-z0-9]+/g, '')
}

const link = (out: string, label: string) =>
  out.match(/<a [\s\S]*?<\/a>/g)?.find((a) => a.includes(label)) ?? ''

const today: NavItem = { key: 'today', label: 'Today', href: '#/', icon: 'today', current: true }
const meds: NavItem = { key: 'meds', label: 'Medications', href: '#/medications', icon: 'meds' }
const inbox: NavItem = { key: 'inbox', label: 'Suggestions', href: '#/proposals', icon: 'inbox', dot: true }
const settings: NavItem = { key: 'settings', label: 'Settings', href: '#/settings', icon: 'settings' }

test('Mark draws the tier asked for and is hidden from screen readers', () => {
  expect(html(Mark, {})).toContain(`d="${fiddlehead()}"`)
  const small = html(Mark, { small: true })
  expect(small).toContain(`d="${fiddlehead(true)}"`)
  expect(small).toContain('aria-hidden="true"')
})

test('Icon draws the named icon and is hidden from screen readers', () => {
  const out = html(Icon, { name: 'bell' })
  expect(out).toContain(ICONS.bell)
  expect(out).toContain('aria-hidden="true"')
})

describe('Bloom', () => {
  test('closed, the petals cannot be reached by keyboard or screen reader', () => {
    const out = html(Bloom, { items: [today, meds] })
    expect(out).toContain('aria-expanded="false"')
    expect(link(out, 'Today')).toMatch(/ inert/)
    expect(link(out, 'Medications')).toMatch(/ inert/)
  })

  test('open, every petal is a named link in order', () => {
    const out = html(Bloom, { items: [today, meds], open: true })
    expect(out).toContain('aria-expanded="true"')
    expect(out).not.toMatch(/ inert/)
    expect(link(out, 'Today')).toContain('href="#/"')
    expect(out.indexOf('aria-label="Today"')).toBeLessThan(out.indexOf('aria-label="Medications"'))
  })

  test('only the current screen is marked as current', () => {
    const out = html(Bloom, { items: [today, meds], open: true })
    expect(link(out, 'Today')).toContain('aria-current="page"')
    expect(link(out, 'Medications')).not.toContain('aria-current')
  })

  test('the waiting dot is also said in words, on the mark and on the petal', () => {
    const quiet = html(Bloom, { items: [today], open: true })
    expect(quiet).not.toContain('waiting')
    const out = html(Bloom, { items: [today, inbox], open: true, dot: true })
    expect(out).toContain('aria-label="Navigate, something is waiting for you"')
    expect(link(out, 'Suggestions')).toContain('aria-label="Suggestions, something is waiting for you"')
    expect(link(out, 'Today')).not.toContain('waiting')
  })
})

test('an item that opens something in place is a button that says so, not a link', () => {
  const log: NavItem = { key: 'log', label: 'Log', icon: 'log', primary: true }
  const button = /<button [^>]*aria-haspopup="dialog"[^>]*>/
  const open = html(Bloom, { items: [today, log], open: true })
  expect(open.match(button)?.[0]).toContain('aria-label="Log"')
  const rail = html(Rail, { items: [today, log], home: { href: '#/', label: 'Home' } })
  expect(rail).toMatch(button)
  expect(rail).not.toContain('href="undefined"')
  expect(link(rail, 'Log')).toBe('')
})

describe('Rail', () => {
  const home = { href: '#/', label: 'Svastha, go to Today' }

  test('lists the items, then the fixed ones, and names where the mark goes', () => {
    const out = html(Rail, { items: [today, inbox], fixed: [settings], home })
    expect(link(out, 'go to Today')).toContain('href="#/"')
    expect(out.indexOf('Suggestions')).toBeLessThan(out.indexOf('Settings'))
    expect(link(out, '<span>Today')).toContain('aria-current="page"')
    expect(link(out, 'Suggestions')).toContain('something is waiting for you')
  })

  test('leaves the foot out with nothing fixed', () => {
    expect(html(Rail, { items: [today], home })).not.toContain('class="foot')
  })
})
