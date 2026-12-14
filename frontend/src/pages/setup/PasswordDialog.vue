<script setup lang="ts">
// Set or reset a person's password (and login name). Their sign-ins end, so they sign in again with the new one.
import { ref } from 'vue';
import { api } from '@/shared/api';
import AppDialog from '@/shared/components/AppDialog.vue';
import { describeError } from '@/shared/problem';
import type { Person } from './SetupMain.vue';

const props = defineProps<{ person: Person }>();
const emit = defineEmits<{ cancel: []; saved: [name: string] }>();

const loginName = ref(props.person.loginName ?? '');
const password = ref('');
const confirm = ref('');
const error = ref('');
const busy = ref(false);

async function save() {
  error.value = '';
  if (password.value !== confirm.value) { error.value = 'The two passwords do not match.'; return; }
  busy.value = true;
  try {
    await api.put('/clients/{id}/password', { path: { id: props.person.id }, body: { password: password.value, loginName: loginName.value.trim() || undefined } });
    emit('saved', props.person.name);
  } catch (err) {
    error.value = describeError(err);
    busy.value = false;
  }
}
</script>

<template>
  <AppDialog id="password-dialog" class="setup-dialog" open :title="`${person.hasPassword ? 'Reset' : 'Set'} password for ${person.name}`" @close="emit('cancel')">
    <form id="password-form" @submit.prevent="save">
      <p class="muted small">They sign in with a login name and password. Setting a password signs them out everywhere. Tell them the password yourself; it is not shown again.</p>
      <label>Login name <input v-model="loginName" name="login_name" autocomplete="off" autocapitalize="none" spellcheck="false" minlength="3" maxlength="64" required></label>
      <label>New password (at least 10 characters) <input v-model="password" name="password" type="password" autocomplete="new-password" minlength="10" required></label>
      <label>Confirm password <input v-model="confirm" name="password_confirm" type="password" autocomplete="new-password" required></label>
      <p id="password-error" class="error" role="alert">{{ error }}</p>
      <menu>
        <button type="button" @click="emit('cancel')">Cancel</button>
        <button type="submit" class="primary" :disabled="busy">{{ person.hasPassword ? 'Reset password' : 'Set password' }}</button>
      </menu>
    </form>
  </AppDialog>
</template>
