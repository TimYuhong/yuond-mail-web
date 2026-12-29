<template>
  <div class="app-brand">
    <span class="app-brand__mark" aria-hidden="true">YM</span>
    <span class="app-brand__copy">
      <strong>{{ title }}</strong>
      <small>{{ subtitle }}</small>
    </span>
  </div>
</template>

<script setup>
defineProps({
  title: { type: String, default: "Yuond Mail" },
  subtitle: { type: String, default: "管理后台" },
});
</script>
