<script lang="ts">
  import { navigate } from '../../lib/router.svelte'
  import type { LogTarget } from '../../lib/log-target'
  import Sheet from '../Sheet.svelte'

  let { target, onanother }: { target: LogTarget; onanother: () => void } = $props()

  const done = () => navigate(`#/person/${target.ed}`)
</script>

<Sheet onclose={done}>
  <div data-testid="suggestion-sent">
    <h2>Sent to {target.name}</h2>
    <p>It is not in their record yet. You will see under Your suggestions when they approve, change or reject it.</p>
    <div class="btns">
      <button type="button" onclick={onanother} data-testid="suggestion-another">Suggest another</button>
      <button type="button" class="primary" onclick={done} data-testid="suggestion-done">Done</button>
    </div>
  </div>
</Sheet>

<style>
  h2 {
    margin: 0 0 var(--space-2);
  }

  .btns {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: var(--space-2);
    margin-top: var(--space-4);
  }
</style>
