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
  color-scheme: light dark;
  color: CanvasText;
  font:
    600 32px system-ui,
    sans-serif;
}
</style>
