<template>
  <main class="app-placeholder">{{ title }}</main>
</template>

<script setup lang="ts">
const title = 'FoleyStage';
</script>

<style lang="scss" scoped>
.app-placeholder {
  position: fixed;
  inset: 0;
  display: grid;
  place-items: center;
  background-color: var(--page-bg-color);
  color: var(--text-color);
  font: 600 32px var(--font-sans);
}
</style>
