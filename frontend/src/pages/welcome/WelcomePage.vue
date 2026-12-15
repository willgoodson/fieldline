<script setup lang="ts">
// First-run setup: name the organization, create the first admin, choose whether to start from the fiber starter set.
// Only open while the system has no admin (GET /setup/status); afterwards it goes to the sign-in page. When done, the
// new admin is signed in with the password they just chose and lands on /people/ to add people.
import { computed, onMounted, ref } from 'vue';
import TopBar from '@/shared/components/TopBar.vue';
import { fetchSetupStatus } from '@/shared/mount';
import type { Problem } from '@/shared/problem';
import { loginWithPassword } from '@/shared/session';

const ready = ref(false);
const minLength = ref(10);
const organization = ref('');
const displayName = ref('');
const loginName = ref('');
const password = ref('');
const confirm = ref('');
const starterSet = ref(true);
const error = ref('');
const busy = ref(false);
const orgInput = ref<HTMLInputElement | null>(null);

const mismatch = computed(() => confirm.value !== '' && confirm.value !== password.value);
/** The length check shows once the person has left the password field (or tries to submit), not on the first keystroke. */
const pwLeft = ref(false);
const shortNow = computed(() => password.value !== '' && [...password.value].length < minLength.value);
const tooShort = computed(() => pwLeft.value && shortNow.value);

onMounted(async () => {
  const status = await fetchSetupStatus();
  if (status && !status.needsSetup) { location.replace('/signin/'); return; }
  if (status) minLength.value = status.minPasswordLength;
  ready.value = true;
  setTimeout(() => orgInput.value?.focus());
});

async function submit() {
  error.value = '';
  pwLeft.value = true;
  if (shortNow.value) { error.value = `The password needs at least ${minLength.value} characters.`; return; }
  if (password.value !== confirm.value) { error.value = 'The two passwords do not match.'; return; }
  busy.value = true;
  try {
    const res = await fetch('/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        organizationName: organization.value.trim(), displayName: displayName.value.trim(),
        loginName: loginName.value.trim(), password: password.value, starterSet: starterSet.value,
      }),
    });
    if (!res.ok) {
      const problem = (await res.json().catch(() => null)) as Problem | null;
      if (res.status === 409) { location.replace('/signin/'); return; } // somebody else finished setup first
      throw new Error(problem?.detail || problem?.title || `Setup failed (HTTP ${res.status}).`);
    }
    await loginWithPassword(loginName.value.trim(), password.value, { remember: true });
    location.replace('/people/');
  } catch (err) {
    error.value = err instanceof TypeError ? 'Could not reach the server. Check your connection and try again.' : err instanceof Error ? err.message : String(err);
    busy.value = false;
  }
}
</script>

<template>
  <div class="login-page">
    <TopBar bare />
    <main class="login welcome">
      <form v-if="ready" id="welcome-form" class="login-card" @submit.prevent="submit">
        <h1>Welcome to Fieldline</h1>
        <p class="muted">Set up your organization and the first admin. You can add people next.</p>

        <fieldset>
          <legend>Organization</legend>
          <label>Organization name
            <input ref="orgInput" v-model="organization" name="organization" autocomplete="organization" maxlength="120" required placeholder="e.g. Lakeside Fiber">
          </label>
        </fieldset>

        <fieldset>
          <legend>First admin</legend>
          <label>Your name <input v-model="displayName" name="display_name" autocomplete="name" maxlength="120" required></label>
          <label>Login name
            <input v-model="loginName" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" minlength="3" maxlength="64" required aria-describedby="login-hint">
          </label>
          <p id="login-hint" class="muted hint">3 to 64 characters: letters, digits and . _ @ + -</p>
          <label>Password
            <input v-model="password" name="password" type="password" autocomplete="new-password" :minlength="minLength" required aria-describedby="password-hint" :aria-invalid="tooShort" @blur="pwLeft = true">
          </label>
          <p id="password-hint" class="hint" :class="tooShort ? 'error' : 'muted'">{{ tooShort ? `Too short: at least ${minLength} characters.` : `At least ${minLength} characters.` }}</p>
          <label>Confirm password
            <input v-model="confirm" name="password_confirm" type="password" autocomplete="new-password" required :aria-invalid="mismatch" :aria-describedby="mismatch ? 'mismatch' : undefined">
          </label>
          <p v-if="mismatch" id="mismatch" class="error" role="alert">The two passwords do not match.</p>
        </fieldset>

        <fieldset>
          <legend>Starting point</legend>
          <label class="inline starter">
            <input v-model="starterSet" type="checkbox" name="starter_set">
            <span>Start with the fiber starter set <span class="muted block">Departments, job types, workflows and forms for drops, splicing, fiber cuts and builds. You can change all of it later.</span></span>
          </label>
        </fieldset>

        <p id="welcome-error" class="error" role="alert">{{ mismatch ? '' : error }}</p>
        <button type="submit" class="primary" :disabled="busy">{{ busy ? 'Setting up…' : 'Create admin account' }}</button>
      </form>
    </main>
  </div>
</template>
