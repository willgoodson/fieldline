<script setup lang="ts">
import { computed, nextTick, ref, watchEffect } from 'vue';
import { api, ifMatch } from '@/shared/api';
import MoreMenu from '@/shared/components/MoreMenu.vue';
import { askFields, confirmDialog } from '@/shared/dialogs';
import { cap, fmtDateTime, humanize } from '@/shared/format';
import { describeError } from '@/shared/problem';
import { departmentName, departments } from '@/shared/reference';
import { toast } from '@/shared/toast';
import CardSection from '../CardSection.vue';
import { type Abilities, type FullJob } from '../util';

const props = defineProps<{ job: FullJob; can: Abilities }>();
const emit = defineEmits<{ changed: [] }>();

type Task = FullJob['tasks'][number];
type Status = Task['status'];
const ORDER: Record<Status, number> = { open: 0, in_progress: 1, done: 2, cancelled: 3 };
const NEXT: Record<Status, [Status, string][]> = {
  open: [['in_progress', 'Start task'], ['done', 'Mark done']],
  in_progress: [['done', 'Mark done'], ['open', 'Reopen task']],
  done: [['open', 'Reopen task']],
  cancelled: [['open', 'Reopen task']],
};
/** A task is never deleted (it is history, and workflow guards count it): cancelling it is how it goes away. */
const CAN_CANCEL: Status[] = ['open', 'in_progress'];

const tasks = computed(() => [...props.job.tasks].sort((a, b) => ORDER[a.status] - ORDER[b.status]));
const openCount = computed(() => tasks.value.filter((t) => t.status === 'open' || t.status === 'in_progress').length);
const finished = computed(() => ['done', 'cancelled'].includes(props.job.stage.category));
const canAdd = computed(() => props.can.tasks && ['open', 'active'].includes(props.job.stage.category));
const myDepartments = computed(() => departments.value.filter((d) => props.can.taskDept(d.key)));

const title = ref('');
/** The add-task form opens on demand. */
const adding = ref(false);
const titleInput = ref<HTMLInputElement | null>(null);
async function startAdd() { adding.value = true; await nextTick(); titleInput.value?.focus(); }
const department = ref('');
const dueAt = ref('');
// The new task's department starts at the job's own stage department, else the first one this person may use.
watchEffect(() => {
  if (department.value && myDepartments.value.some((d) => d.key === department.value)) return;
  department.value = (myDepartments.value.find((d) => d.key === props.job.stage.department) ?? myDepartments.value[0])?.key ?? '';
});

async function add() {
  const due = dueAt.value ? new Date(dueAt.value).toISOString() : null;
  try {
    await api.post('/jobs/{id}/tasks', { path: { id: props.job.id }, body: { title: title.value.trim(), department: department.value, dueAt: due } });
    toast(`${props.job.number}: task added`);
    title.value = '';
    dueAt.value = '';
    adding.value = false;
  } catch (err) { toast(describeError(err), 'err'); }
  emit('changed');
}

async function cancelTask(t: Task) {
  if (!await confirmDialog({
    title: `Cancel “${t.title}”?`,
    message: 'It stays on the job as cancelled and no longer holds up the step. You can reopen it later.',
    okLabel: 'Cancel task', cancelLabel: 'Keep task', danger: true,
  })) return;
  await setStatus(t, 'cancelled');
}

async function edit(t: Task) {
  const v = await askFields(`Edit task`, [
    { name: 'title', label: 'Task', type: 'text', required: true },
    { name: 'description', label: 'Details', type: 'textarea', required: false },
    { name: 'assignee', label: 'Assigned to', type: 'text', required: false },
    { name: 'dueAt', label: 'Due', type: 'datetime', required: false },
  ], { initial: { title: t.title, description: t.description ?? '', assignee: t.assignee ?? '', dueAt: t.dueAt ?? '' }, okLabel: 'Save task' });
  if (!v) return;
  const text = (x: unknown) => (typeof x === 'string' && x.trim() ? x.trim() : null);
  const body = { title: text(v.title) ?? t.title, description: text(v.description), assignee: text(v.assignee), dueAt: typeof v.dueAt === 'string' ? v.dueAt : null };
  try {
    await api.patch('/tasks/{id}', { path: { id: t.id }, body: body as never, headers: ifMatch(t.version) });
    toast(`${body.title}: saved`);
  } catch (err) {
    toast((err as { status?: number }).status === 412 ? 'That task changed while you had it open. Showing the latest.' : describeError(err), 'err');
  }
  emit('changed');
}

async function setStatus(t: Task, status: Status) {
  try {
    await api.patch('/tasks/{id}', { path: { id: t.id }, body: { status }, headers: ifMatch(t.version) });
    toast(`${t.title}: ${humanize(status)}`);
  } catch (err) {
    toast((err as { status?: number }).status === 412 ? 'That task changed while you had it open. Showing the latest.' : describeError(err), 'err');
  }
  emit('changed');
}
</script>

<template>
  <CardSection :title="`Tasks${tasks.length ? ` (${openCount} open)` : ''}`">
    <template v-if="canAdd && !adding" #actions><button type="button" class="link-button small" @click="startAdd">Add task…</button></template>
    <form v-if="canAdd && adding" class="task-form" @submit.prevent="add" @keydown.esc="adding = false">
      <label>New task <input ref="titleInput" v-model="title" name="title" required maxlength="300" placeholder="What needs doing"></label>
      <label>Department
        <select v-model="department" name="department" required aria-label="Department"><option v-for="d in myDepartments" :key="d.key" :value="d.key">{{ d.name }}</option></select>
      </label>
      <label>Due <input v-model="dueAt" name="dueAt" type="datetime-local"></label>
      <menu>
        <button type="button" @click="adding = false">Cancel</button>
        <button type="submit">Add task</button>
      </menu>
    </form>
    <ul v-if="tasks.length" class="plain tasks">
      <li v-for="t in tasks" :key="t.id" class="task-line" :class="`status-${t.status}`">
        <div class="task-text">
          <strong>{{ t.title }}</strong>
          <span v-if="t.status !== 'open'" class="chip" :class="`task-${t.status}`">{{ cap(humanize(t.status)) }}</span>
          <span class="muted small block">{{ departmentName(t.department) }}{{ t.dueAt ? ` · due ${fmtDateTime(t.dueAt)}` : '' }}{{ t.assignee ? ` · ${t.assignee}` : '' }}{{ t.completedAt ? ` · done ${fmtDateTime(t.completedAt)}` : '' }}</span>
          <span v-if="t.description" class="small block">{{ t.description }}</span>
        </div>
        <div v-if="can.taskDept(t.department) && !finished" class="task-actions">
          <button v-if="NEXT[t.status][0]" type="button" class="small" @click="setStatus(t, NEXT[t.status][0]![0])">{{ NEXT[t.status][0]![1] }}</button>
          <MoreMenu :label="`More for ${t.title}`" text="More">
            <button v-for="[status, label] in NEXT[t.status].slice(1)" :key="status" type="button" role="menuitem" @click="setStatus(t, status)">{{ label }}</button>
            <button type="button" role="menuitem" @click="edit(t)">Edit task…</button>
            <button v-if="CAN_CANCEL.includes(t.status)" type="button" role="menuitem" class="danger" @click="cancelTask(t)">Cancel task…</button>
          </MoreMenu>
        </div>
      </li>
    </ul>
    <p v-else-if="!adding" class="muted">No tasks yet.</p>
  </CardSection>
</template>
