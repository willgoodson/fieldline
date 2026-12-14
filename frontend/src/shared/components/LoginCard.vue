<script setup lang="ts">
// The sign-in card each page shows when nobody is signed in: login name and password, and a link to the code page.
import { ref } from 'vue';
import ThemeToggle from './ThemeToggle.vue';

defineProps<{ title: string; intro?: string; error?: string }>();
const emit = defineEmits<{ submit: [loginName: string, password: string] }>();
const loginName = ref('');
const password = ref('');
const next = `${location.pathname}${location.search}${location.hash}`;

function submit() {
  emit('submit', loginName.value.trim(), password.value);
  password.value = '';
}
</script>

<template>
  <section id="login" class="login">
    <ThemeToggle floating />
    <form id="login-form" class="login-card" @submit.prevent="submit">
      <h1>{{ title }}</h1>
      <p v-if="intro" class="muted">{{ intro }}</p>
      <label>Login name <input v-model="loginName" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" required></label>
      <label>Password <input v-model="password" name="password" type="password" autocomplete="current-password" required></label>
      <p id="login-error" class="error" role="alert">{{ error }}</p>
      <button type="submit" class="primary">Sign in</button>
      <p class="muted signin-code-link"><a :href="`/signin/?next=${encodeURIComponent(next)}`">Have a sign-in code, or a client ID?</a></p>
    </form>
  </section>
</template>
