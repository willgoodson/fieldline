<script setup lang="ts">
// The job's checklist as big tick boxes. Mine can be ticked; the other departments' tasks are read-only.
import { computed, ref } from 'vue';
import { isMine, liveTasks, sortedTasks } from './checklist';
import { departmentName } from './store';
import type { Task } from './types';

const props = defineProps<{ tasks: Task[]; depts: Set<string> }>();
const emit = defineEmits<{ tick: [task: Task, done: boolean] }>();
const sorted = computed(() => sortedTasks(props.tasks, props.depts));
const mine = computed(() => liveTasks(props.tasks).filter((t) => isMine(t, props.depts)));
const doneCount = computed(() => mine.value.filter((t) => t.status === 'done').length);
const locked = ref(new Set<string>());

function change(t: Task, e: Event) {
  locked.value = new Set(locked.value).add(t.id); // until the list reloads
  emit('tick', t, (e.target as HTMLInputElement).checked);
}
</script>

<template>
  <section v-if="sorted.length" class="card-block">
    <header>
      <h3>Checklist</h3>
      <span v-if="mine.length" class="muted small">{{ doneCount }} of {{ mine.length }} done</span>
    </header>
    <ul id="checklist" class="checklist">
      <li v-for="t in sorted" :key="t.id" class="check-item" :class="{ 'is-done': t.status === 'done', 'not-mine': !isMine(t, depts) }">
        <label>
          <input type="checkbox" :checked="t.status === 'done'" :disabled="!isMine(t, depts) || locked.has(t.id)" :data-task-id="t.id" @change="change(t, $event)">
          <span class="check-text">
            <span class="check-title">{{ t.title }}</span>
            <span v-if="t.description" class="muted small">{{ t.description }}</span>
            <template v-if="isMine(t, depts)">
              <span v-if="t.queued" class="muted small">Saved · waiting for signal</span>
              <span v-else-if="t.status === 'done'" class="tap-hint">Done · tap to untick</span>
            </template>
            <span v-else class="muted small">For {{ departmentName(t.department) }}</span>
          </span>
        </label>
      </li>
    </ul>
  </section>
</template>
