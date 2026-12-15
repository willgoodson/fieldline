<script setup lang="ts">
// Sign-in page: login name and password, a one-time code from an admin (the link they send fills it in), or a client ID and secret.
// Afterwards it goes back to the page that sent you here, or to the right page for your role.
import { nextTick, onMounted, ref } from 'vue';
import { api } from '@/shared/api';
import TopBar from '@/shared/components/TopBar.vue';
import { ApiError } from '@/shared/problem';
import { homeFor as homeForRole } from '@/shared/nav';
import { accessToken, login, loginWithCode, loginWithPassword } from '@/shared/session';

/** Only a path on this site, never another origin. */
function nextPage(): string | null {
  const next = new URLSearchParams(location.search).get('next');
  return next && next.startsWith('/') && !next.startsWith('//') && !next.startsWith('/signin') ? next : null;
}
const homeFor = (role: string) => nextPage() ?? homeForRole(role);

async function goOn() {
  const { data: me } = await api.get('/me');
  location.replace(homeFor(me.role));
}

// Take the code out of the address bar so it doesn't stay in history once read.
const fromLink = new URLSearchParams(location.hash.slice(1)).get('code');
if (fromLink) history.replaceState(null, '', location.pathname + location.search);

// One way of signing in on screen at a time: a password (most people) or a one-time code (a link from an admin, or the
// "Have a sign-in code?" link on other pages, ?use=code, opens this).
const wantsCode = new URLSearchParams(location.search).get('use') === 'code';
const mode = ref<'password' | 'code'>(fromLink || wantsCode ? 'code' : 'password');
const showPassword = ref(false);
async function pick(m: 'password' | 'code') {
  mode.value = m;
  await nextTick();
  (m === 'code' ? codeInput.value : nameInput.value)?.focus();
}

const loginName = ref('');
const password = ref('');
const passwordRemember = ref(true);
const passwordError = ref('');
const passwordBusy = ref(false);
const nameInput = ref<HTMLInputElement | null>(null);
const code = ref(fromLink ? fromLink.toUpperCase() : '');
const deviceLabel = ref('');
const codeRemember = ref(true);
const codeError = ref('');
const codeBusy = ref(false);
const clientId = ref('');
const clientSecret = ref('');
const secretRemember = ref(true);
const secretError = ref('');
const secretBusy = ref(false);
const alreadyAs = ref<{ name: string; href: string } | null>(null);
const codeInput = ref<HTMLInputElement | null>(null);
const deviceInput = ref<HTMLInputElement | null>(null);

/** Friendly typing: upper case, and the dash goes in by itself. */
function onCodeInput() {
  const raw = code.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  code.value = raw.length > 4 ? `${raw.slice(0, 4)}-${raw.slice(4)}` : raw;
}

const failText = (err: unknown) =>
  err instanceof ApiError && err.status === undefined ? 'Could not reach the server. Check your signal and try again.' : err instanceof Error ? err.message : String(err);

async function submit(busy: { value: boolean }, error: { value: string }, signIn: () => Promise<void>) {
  error.value = '';
  busy.value = true;
  try {
    await signIn();
    await goOn();
  } catch (err) {
    error.value = err instanceof TypeError ? 'Could not reach the server. Check your signal and try again.' : failText(err);
    busy.value = false;
  }
}

const submitPassword = () => submit(passwordBusy, passwordError, async () => {
  try {
    await loginWithPassword(loginName.value.trim(), password.value, { remember: passwordRemember.value });
  } finally {
    password.value = '';
  }
});
const submitCode = () => submit(codeBusy, codeError, () => loginWithCode(code.value.trim(), { remember: codeRemember.value, deviceLabel: deviceLabel.value.trim() || undefined }));
const submitSecret = () => submit(secretBusy, secretError, async () => {
  await login(clientId.value.trim(), clientSecret.value, { remember: secretRemember.value });
  clientSecret.value = '';
});

onMounted(() => {
  if (fromLink) deviceInput.value?.focus(); else nameInput.value?.focus();
  // Already signed in on this device (and no new code to use): say so, with a way on.
  if (accessToken() && !fromLink) {
    api.get('/me').then(({ data: me }) => { alreadyAs.value = { name: me.name, href: homeFor(me.role) }; })
      .catch(() => { /* not signed in after all: the forms are right there */ });
  }
});
</script>

<template>
  <div class="login-page">
    <TopBar bare />
    <main class="login">
      <div class="login-card signin">
        <h1>Sign in</h1>

        <div class="signin-modes" role="group" aria-label="How to sign in">
          <button type="button" :aria-pressed="mode === 'password'" @click="pick('password')">Password</button>
          <button type="button" :aria-pressed="mode === 'code'" @click="pick('code')">Sign-in code</button>
        </div>

        <form v-show="mode === 'password'" id="password-form" class="signin-form" @submit.prevent="submitPassword">
          <label>Login name
            <input ref="nameInput" v-model="loginName" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" required>
          </label>
          <label>Password
            <span class="pw-row">
              <input v-model="password" name="password" :type="showPassword ? 'text' : 'password'" autocomplete="current-password" required>
              <button type="button" class="pw-toggle" :aria-pressed="showPassword" :aria-label="showPassword ? 'Hide password' : 'Show password'" @click="showPassword = !showPassword">{{ showPassword ? 'Hide' : 'Show' }}</button>
            </span>
          </label>
          <label class="inline"><input v-model="passwordRemember" type="checkbox" name="remember"> Keep me signed in on this device</label>
          <p id="password-error" class="error" role="alert">{{ passwordError }}</p>
          <button type="submit" class="primary" :disabled="passwordBusy">{{ passwordBusy ? 'Signing in…' : 'Sign in' }}</button>
        </form>

        <form v-show="mode === 'code'" id="code-form" class="signin-form" @submit.prevent="submitCode">
          <p class="muted">Enter the code your admin gave you. It works once, on this device.</p>
          <label>Sign-in code
            <input
              ref="codeInput" v-model="code" name="code" class="code-input" autocomplete="one-time-code" autocapitalize="characters"
              spellcheck="false" inputmode="text" placeholder="K7QF-M2XR" maxlength="12" :required="mode === 'code'" @input="onCodeInput"
            >
          </label>
          <label><span>Device name <span class="muted">(optional)</span></span>
            <input ref="deviceInput" v-model="deviceLabel" name="device_label" maxlength="80" placeholder="e.g. Work phone">
          </label>
          <label class="inline"><input v-model="codeRemember" type="checkbox" name="remember"> Keep me signed in on this device</label>
          <p id="code-error" class="error" role="alert">{{ codeError }}</p>
          <button type="submit" class="primary" :disabled="codeBusy">{{ codeBusy ? 'Signing in…' : 'Sign in with code' }}</button>
        </form>

        <details id="secret-box">
          <summary>Sign in with a client ID and secret instead</summary>
          <form id="secret-form" class="signin-form" @submit.prevent="submitSecret">
            <label>Client ID <input v-model="clientId" name="client_id" autocomplete="username" required></label>
            <label>Client secret <input v-model="clientSecret" name="client_secret" type="password" autocomplete="current-password" required></label>
            <label class="inline"><input v-model="secretRemember" type="checkbox" name="remember"> Keep me signed in on this device</label>
            <p id="secret-error" class="error" role="alert">{{ secretError }}</p>
            <button type="submit" :disabled="secretBusy">{{ secretBusy ? 'Signing in…' : 'Sign in with client ID' }}</button>
          </form>
        </details>

        <p v-if="alreadyAs" id="signed-in" class="muted">You are already signed in as {{ alreadyAs.name }}. <a :href="alreadyAs.href">Continue to your page</a></p>
      </div>
    </main>
  </div>
</template>
