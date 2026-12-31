<script lang="ts">
  import { ICONS, type IconName } from '../icons'

  let { name }: { name: IconName } = $props()
</script>

<!-- 20px unless the parent sets --icon-size. Always decorative: the control or
     the text beside it carries the name. -->
<svg viewBox="0 0 24 24" aria-hidden="true">
  {@html ICONS[name]}
</svg>

<style>
  svg {
    display: block;
    flex: none;
    width: var(--icon-size, 20px);
    height: var(--icon-size, 20px);
    fill: none;
    stroke: currentColor;
    stroke-width: 1.7;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
</style>
