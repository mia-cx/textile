<script lang="ts">
import Console from '#lib/components/Console.svelte'

let { children } = $props()
</script>

<Console here="/servers">
  {@render children()}
</Console>
