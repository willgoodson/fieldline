<script setup lang="ts">
// The Credentials section of a webhook or action target: shown when the preset needs one or credentials are saved,
// otherwise one step away behind "Add credentials…". Saved values are never shown, only "Set · ends in 1234".
import { computed } from 'vue';
import { fieldAttrs, type Errors } from './formErrors';
import { AUTH_KINDS, describeAuth, editing, labels, type AuthView, type CredState, type PresetCredential } from './credentials';

const props = defineProps<{ state: CredState; saved: AuthView | null; need: PresetCredential | null; errors: Errors; uid: string; url: string }>();

const s = props.state;
const isEmail = computed(() => /^mailto:/i.test(props.url.trim()));
const shown = computed(() => !isEmail.value && (!!props.saved || s.open));
const typing = computed(() => editing(s, props.saved));
/** A preset fixes the type (and the header); otherwise the kind is picked here. */
const fixed = computed(() => (props.need && props.need.type === s.type ? props.need : null));
const l = computed(() => labels(s, props.need));
const addLabel = computed(() => (props.need ? `Add ${props.need.label.toLowerCase()}…` : 'Add credentials…'));
const sentAs = computed(() => {
  if (s.type === 'bearer') return 'Sent as Authorization: Bearer …';
  if (s.type === 'basic') return 'Sent as Authorization: Basic …';
  if (s.type === 'header' && fixed.value) return `Sent as ${fixed.value.name}: ${fixed.value.prefix ? `${fixed.value.prefix} ` : ''}…`;
  if (s.type === 'secret') return 'Not sent as a header: the template puts it where the API wants it, as {{ secret }}.';
  return '';
});
const hint = computed(() => [fixed.value?.help, sentAs.value].filter(Boolean).join(' '));
const ends = computed(() => (props.saved?.last4 ? `Set · ends in ${props.saved.last4}` : 'Set'));

function close() {
  if (props.saved) s.replacing = false;
  else s.open = false;
}
/** The field the hint goes under: the one secret of the type. */
const hintOn = computed(() => ({ bearer: 'authToken', basic: 'authPassword', header: 'authValue', secret: 'authValue' })[s.type]);
const attrs = (name: string) => fieldAttrs(props.errors, props.uid, name, hintOn.value === name && !!hint.value);
</script>

<template>
  <div v-if="!isEmail" class="credentials">
    <button v-if="!shown" type="button" class="link-button add-credentials" @click="s.open = true">{{ addLabel }}</button>
    <fieldset v-else>
      <legend>Credentials</legend>
      <div v-if="saved && !typing" class="cred-saved">
        <p :class="{ removed: s.remove }">
          <strong>{{ describeAuth(saved) }}</strong>
          <span class="muted"> · {{ s.remove ? 'Removed when you save' : ends }}</span>
        </p>
        <div class="cred-actions">
          <template v-if="!s.remove">
            <button type="button" class="small" @click="s.replacing = true">Replace</button>
            <button type="button" class="small link-button danger" @click="s.remove = true">Remove</button>
          </template>
          <button v-else type="button" class="small" @click="s.remove = false">Keep them</button>
        </div>
      </div>
      <template v-else>
        <label v-if="!fixed">Kind
          <select v-model="s.type" name="authType">
            <option v-for="k in AUTH_KINDS" :key="k.type" :value="k.type">{{ k.label }}</option>
          </select>
        </label>
        <label v-if="s.type === 'bearer'">{{ l.token }}
          <input v-model="s.token" v-bind="attrs('authToken')" type="password" autocomplete="new-password" spellcheck="false">
          <span v-if="errors.authToken" :id="`${uid}-authToken-err`" class="field-error">{{ errors.authToken }}</span>
          <span v-else :id="`${uid}-authToken-hint`" class="field-hint">{{ hint }}</span>
        </label>
        <div v-else-if="s.type === 'basic'" class="form-row">
          <label>{{ l.username }}
            <input v-model="s.username" v-bind="attrs('authUsername')" autocomplete="off" spellcheck="false">
            <span v-if="errors.authUsername" :id="`${uid}-authUsername-err`" class="field-error">{{ errors.authUsername }}</span>
          </label>
          <label>{{ l.password }}
            <input v-model="s.password" v-bind="attrs('authPassword')" type="password" autocomplete="new-password" spellcheck="false">
            <span v-if="errors.authPassword" :id="`${uid}-authPassword-err`" class="field-error">{{ errors.authPassword }}</span>
            <span v-else :id="`${uid}-authPassword-hint`" class="field-hint">{{ hint }}</span>
          </label>
        </div>
        <div v-if="s.type === 'header' && !fixed" class="form-row">
          <label>Header
            <input v-model="s.name" v-bind="attrs('authName')" autocomplete="off" spellcheck="false" placeholder="X-Api-Key">
            <span v-if="errors.authName" :id="`${uid}-authName-err`" class="field-error">{{ errors.authName }}</span>
          </label>
          <label>Prefix (optional)
            <input v-model="s.prefix" v-bind="attrs('authPrefix')" autocomplete="off" spellcheck="false" placeholder="e.g. Token">
            <span v-if="errors.authPrefix" :id="`${uid}-authPrefix-err`" class="field-error">{{ errors.authPrefix }}</span>
          </label>
        </div>
        <label v-if="s.type === 'header' || s.type === 'secret'">{{ l.value }}
          <input v-model="s.value" v-bind="attrs('authValue')" type="password" autocomplete="new-password" spellcheck="false">
          <span v-if="errors.authValue" :id="`${uid}-authValue-err`" class="field-error">{{ errors.authValue }}</span>
          <span v-else-if="hint" :id="`${uid}-authValue-hint`" class="field-hint">{{ hint }}</span>
        </label>
        <p class="muted small cred-note">
          Stored encrypted and never shown again.
          <button v-if="saved || !need?.required" type="button" class="small link-button" @click="close">{{ saved ? 'Keep the saved ones' : 'Don’t use credentials' }}</button>
        </p>
      </template>
    </fieldset>
  </div>
</template>
