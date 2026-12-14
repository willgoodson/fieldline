<script setup lang="ts">
// The sign-in card each page shows when nobody is signed in: client ID and secret, and a link to the code page.
import { ref } from 'vue';
import ThemeToggle from './ThemeToggle.vue';

defineProps<{ title: string; intro?: string; error?: string }>();
const emit = defineEmits<{ submit: [clientId: string, secret: string] }>();
const clientId = ref('');
const secret = ref('');
const next = `${location.pathname}${location.search}${location.hash}`;

function submit() {
  emit('submit', clientId.value.trim(), secret.value);
  secret.value = '';
}
</script>

<template>
  <section id="login" class="login">
    <ThemeToggle floating />
    <form id="login-form" class="login-card" @submit.prevent="submit">
      <h1>{{ title }}</h1>
      <p v-if="intro" class="muted">{{ intro }}</p>
      <label>Client ID <input v-model="clientId" name="client_id" autocomplete="username" required></label>
      <label>Client secret <input v-model="secret" name="client_secret" type="password" autocomplete="current-password" required></label>
      <p id="login-error" class="error" role="alert">{{ error }}</p>
      <button type="submit" class="primary">Sign in</button>
      <p class="muted signin-code-link"><a :href="`/signin/?next=${encodeURIComponent(next)}`">Have a sign-in code?</a></p>
    </form>
  </section>
</template>
