<script lang="ts">
  import { Icon } from '@svastha/ui/svelte'
  import type { IconName } from '@svastha/ui/icons'
  import { describeEvents } from '../lib/timeline'
  import { dayKey, formatDay, formatTime } from '../lib/time'
  import type { DraftEvent } from '../lib/proposals'
  import type { Outcome } from '../lib/suggestions'

  let {
    events,
    outcome,
    name,
    dictionary,
  }: {
    /** Of one category and moment (see suggestions-view.ts). */
    events: DraftEvent[]
    outcome: Outcome
    name: string
    dictionary: Map<string, string>
  } = $props()

  const ICONS: Record<Outcome, IconName> = {
    waiting: 'clock',
    approved: 'check',
    changed: 'edit',
    rejected: 'x',
    dropped: 'x',
  }
  const fact = $derived(describeEvents(events, dictionary))
  const when = $derived.by(() => {
    const at = events[0].effective_at
    if (!at) return ''
    const time = formatTime(at)
    return `${formatDay(dayKey(at))}${time ? `, ${time}` : ''}. `
  })
  const text = $derived(
    {
      waiting: `Waiting for ${name}.`,
      approved: 'Approved. In their record, marked as suggested by you.',
      changed: 'Approved with a change. Their version is in their record.',
      rejected: 'Rejected. Not in their record.',
      dropped: 'Not read. They no longer take suggestions like this from you.',
    }[outcome],
  )
</script>

<div class="row" data-testid="suggestion" data-outcome={outcome}>
  <Icon name={ICONS[outcome]} />
  <span class="body">
    <span>{fact.label} {fact.value}</span>
    <span class="muted small">{when}{text}</span>
  </span>
</div>

<style>
  .row {
    display: flex;
    gap: var(--space-3);
    min-width: 0;
    padding: var(--space-1) 0;
    --icon-size: 20px;
  }

  .row :global(svg) {
    flex: none;
    margin-top: 2px;
  }

  .body {
    display: flex;
    flex-direction: column;
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .small {
    font-size: var(--text-sm);
  }
</style>
