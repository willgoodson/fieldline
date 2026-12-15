<script setup lang="ts">
// The sign-in card each page shows when nobody is signed in: login name and password, and a link to the code page.
import { ref } from 'vue';
import TopBar from './TopBar.vue';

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
  <div class="login-page">
    <TopBar bare />
    <section id="login" class="login">
      <form id="login-form" class="login-card" @submit.prevent="submit">
        <h1>Sign in to {{ title }}</h1>
        <p v-if="intro" class="muted">{{ intro }}</p>
        <label>Login name <input v-model="loginName" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" required></label>
        <label>Password <input v-model="password" name="password" type="password" autocomplete="current-password" required></label>
        <p id="login-error" class="error" role="alert">{{ error }}</p>
        <button type="submit" class="primary">Sign in</button>
        <p class="muted signin-code-link"><a :href="`/signin/?use=code&next=${encodeURIComponent(next)}`">Have a sign-in code, or a client ID?</a></p>
      </form>
    </section>
  </div>
</template>
