<script setup lang="ts">
// A "More" button that opens a short list of secondary actions, so a view can show one primary action and keep the rest
// one click away. Items are <button role="menuitem"> or <a role="menuitem"> in the default slot. Escape, a click outside
// or picking an item closes it; arrow keys move between items.
import { nextTick, onBeforeUnmount, ref } from 'vue';

withDefaults(defineProps<{ label?: string; text?: string }>(), { label: 'More actions', text: 'More' });
const open = ref(false);
const root = ref<HTMLElement | null>(null);
const list = ref<HTMLElement | null>(null);
const toggleBtn = ref<HTMLButtonElement | null>(null);

// The list is position: fixed under the button, so a table or card that scrolls or clips does not cut it off.
const pos = ref<{ top: string; right: string } | { bottom: string; right: string }>({ top: '0px', right: '0px' });
function place() {
  const r = toggleBtn.value?.getBoundingClientRect();
  if (!r) return;
  const right = `${Math.max(8, window.innerWidth - r.right)}px`;
  const below = window.innerHeight - r.bottom;
  pos.value = below < 240 && r.top > below ? { bottom: `${window.innerHeight - r.top + 4}px`, right } : { top: `${r.bottom + 4}px`, right };
}
const onMove = () => close(false);

const items = () => [...(list.value?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])') ?? [])];

function onDoc(e: Event) { if (root.value && !root.value.contains(e.target as Node)) close(false); }
async function show() {
  place();
  open.value = true;
  document.addEventListener('pointerdown', onDoc);
  window.addEventListener('resize', onMove);
  window.addEventListener('scroll', onMove, true);
  await nextTick();
  items()[0]?.focus();
}
function close(refocus = true) {
  if (!open.value) return;
  open.value = false;
  document.removeEventListener('pointerdown', onDoc);
  window.removeEventListener('resize', onMove);
  window.removeEventListener('scroll', onMove, true);
  if (refocus) toggleBtn.value?.focus();
}
const toggle = () => (open.value ? close() : void show());

function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape') { e.preventDefault(); close(); return; }
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  e.preventDefault();
  const all = items();
  const i = all.indexOf(document.activeElement as HTMLElement);
  all[(i + (e.key === 'ArrowDown' ? 1 : all.length - 1)) % all.length]?.focus();
}
// Picking an item closes the menu. Focus goes back to the More button first (capture phase, before the item's own
// handler), so a dialog the item opens returns focus there when it closes.
function onPick(e: MouseEvent) {
  if (!(e.target as HTMLElement).closest('[role="menuitem"]')) return;
  toggleBtn.value?.focus({ preventScroll: true });
  setTimeout(() => close(false));
}

onBeforeUnmount(() => close(false));
</script>

<template>
  <div ref="root" class="more-menu" @keydown="onKey">
    <button ref="toggleBtn" type="button" class="more-toggle" aria-haspopup="menu" :aria-expanded="open" :aria-label="label" @click="toggle">
      {{ text }} <span aria-hidden="true">▾</span>
    </button>
    <div v-show="open" ref="list" class="more-list" role="menu" :aria-label="label" :style="pos" @click.capture="onPick">
      <slot />
    </div>
  </div>
</template>

<style>
.more-menu { position: relative; display: inline-block; }
.more-toggle { min-height: 36px; }
.more-list {
  position: fixed; z-index: 900; max-height: 70vh; overflow-y: auto; min-width: 220px; display: grid; padding: 8px 0;
  background: var(--panel-raised); border: 1px solid var(--line); border-radius: var(--radius); box-shadow: 0 6px 24px rgb(var(--shadow-rgb) / .16);
}
.more-list > [role="menuitem"] {
  display: block; width: 100%; text-align: left; border: 0; border-radius: 0; background: transparent; padding: 10px 16px; min-height: 40px;
  color: var(--ink); text-decoration: none; font-size: 14px; cursor: pointer;
}
.more-list > [role="menuitem"]:disabled { color: var(--muted-2); cursor: default; }
.more-list > [role="menuitem"]:hover:not(:disabled), .more-list > [role="menuitem"]:focus-visible { background: var(--subtle); outline: none; }
.more-list > [role="menuitem"].danger { color: var(--danger-ink); }
.more-list > hr { border: 0; border-top: 1px solid var(--line); margin: 8px 0; }
@media print { .more-menu { display: none; } }
</style>
