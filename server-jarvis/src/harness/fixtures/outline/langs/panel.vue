<template>
  <div>{{ title }}</div>
</template>
<script lang="ts">
interface Props {
  title: string;
}

function useTitle() {
  return "ready";
}
</script>
<style>
.panel { color: blue; }
</style>
