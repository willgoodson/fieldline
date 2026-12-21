# Workflows and forms

Workflows and forms covers how a job type moves through stages, the rules and actions on each move, and the forms and T&M codes crews use.

![Workflow editor](../images/workflow-editor.png)

Page: `/admin/`. It needs the `admin:config` permission. The tabs are **Workflows**, **Forms** and **T&M codes**.

## Create a workflow

1. On **Workflows**, select **New workflow…** above the list.
2. Enter the **Name**. Check the **Key**. It can't change later.
3. Under **Start from**, pick **Blank: New → In progress → Done**, or a copy of an existing workflow.
4. Select **Create workflow**.

The new workflow is a draft. It is not used until you publish it.

## Read a workflow

Pick a workflow on the left. Each shows its version and status, for example `v3 · draft`.

- **Overview**: a diagram of stages, and a card for each transition with **Allowed when** and **Then**.
- **Edit draft**: the editor.
- **In-flight jobs**: running jobs by version.
- **Job types**: the job types that use it.

**Version** switches between published versions.

## Edit a draft

1. On **Edit draft**, select **Start a draft** at the top. If a draft exists, skip this.
2. Choose **Visual** or **JSON**.
3. Change the workflow.
4. Select **Save draft**. Ctrl+S also saves.

**Checks** validates as you type. Select a problem to jump to it. **Publish draft…** stays off until the definition is valid. **Unsaved changes** shows when you have edits to save. **Discard draft…** drops the draft.

### Visual editor

- **Add stage** adds a stage. Drag stages to move them.
- **Add transition…** opens a small form: pick **From** and **To**, and optionally a **Step name**. For **To**, **New stage…** adds a stage as well, with its name and **Department**. New stages are placed clear of the others. You can also drag from the round handle on a stage's right edge onto another stage.
- Select a stage and use the arrow keys to move it (Shift for bigger steps).
- **Workflow settings** sets the **Initial stage** and the actions that run when a job is created.
- Select a stage or a transition to edit it on the right.

A stage has a **Key**, **Name**, **Category**, **Department**, **SLA (hours)** and **Description**. Categories are open, active, done and cancelled. **Delete stage…** removes it.

A transition has a **Key**, **Name**, **From**, **To**, **Who can do this** and **Description**. **From** can be **Any open or active stage (\*)**. No role ticked means any role.

## Set rules for moving on

Rules sit under **Allowed when** on a transition. Select **Add rule…** and pick one. Use ↑ and ↓ to reorder, ✕ to remove.

The rules are:

- **Job fields filled in**: the step asks for any that are empty.
- **Ask the person for input**
- **No open holds**
- **All tasks done**: for the stage or the whole job, optionally one department.
- **Job field has one of these values**
- **Job has a location**
- **Job is assigned to an organization**
- **A crew is booked**
- **Form submitted**
- **Attachments added**: a minimum, a kind and a tag.
- **Every job it depends on is done**
- **Child jobs finished**
- **Time & material recorded**
- **Time & material reviewed**

With no rules, anyone the role allows can take the step.

## Set actions

Actions sit under **Workflow actions** on a transition, or on **Workflow settings** for job creation. Select **Add workflow action…** and pick one:

- **Create a task**
- **Put the job on hold**
- **Clear holds**
- **Cancel open tasks**
- **Send to…**: sends the job to an action target.
- **Notify people**: alerts the booked crew, departments or roles. The message can use `{number}`, `{title}`, `{stage}` and `{address}`. Tick **Urgent** for an urgent banner in the field app. **Also send to (optional)** adds a target.
- **Create child jobs**

Targets are set up under **Operations**. See [Operations](operations.md).

## Publish a draft

1. Select **Publish draft…**.
2. Read the comparison with the latest version.
3. Select **Publish workflow**.

New jobs use the new version at once. Jobs already running keep theirs.

## Migrate jobs to a new version

1. Open **In-flight jobs**.
2. Under **Move in-flight jobs to another version**, pick **From version** and **To version**.
3. For each stage the new version lacks, pick where its jobs go.
4. Select **Preview migration**.
5. Select **Migrate jobs…**, then confirm with **Migrate jobs**.

If any job has no matching stage, nothing moves. Map it and preview again. Migration runs no rules or actions. It is recorded in each job's history.

## Retire, restore or delete a workflow

These are under **More**, next to **Version** at the top of the workflow.

- **Retire workflow…**: no new jobs start on it. Running jobs finish. Its job types are switched off.
- **Restore workflow**: reverses it. Switch the job types back on in **Job types**.
- **Delete workflow…**: only for a workflow no job or job type uses.

## Add a job type

Job types are what people pick when creating a job.

1. Open **Job types** on a published workflow.
2. Select **Add job type…**.
3. Enter **Name**, check **Key**, and optionally **Description**.
4. Pick the **Workflow** and **Default priority**.
5. Add **Job fields**. See below.
6. Select **Add job type**.

Use **Edit job type…** to change one. **Switch off job type…** stops new jobs of that type. **Switch on job type** reverses it. **Delete job type…** removes one that was never used.

## Build fields

The same builder is used for job types and forms. The **Fields** view has:

- **Add field**. The new field opens with its **Label** box focused; the **Key** follows the label until you change it. Expand a field to set its **Label**, **Key**, **Type**, **Required** and **Help text**.
- Types: **Text**, **Long text**, **Number**, **Whole number**, **Yes / no**, **Choice**, **Date**, **Date and time**, **Table of rows**.
- **Choice** takes **Add option** rows. **Table of rows** takes **Add column**.
- ↑ and ↓ reorder. **Remove field** deletes.
- **Preview** shows what people will see.

**JSON** is for advanced edits.

On a job type, leave **Required** off unless every job always has the field. Workflow rules decide when a field is needed.

## Create a form

1. Open the **Forms** tab.
2. Select **Create form**.
3. Enter **Name**, check **Key** and optionally **Description**.
4. Under **Used on job types**, tick types. Tick none for every type.
5. Add fields.
6. Select **Publish form**.

Each change publishes a new version. Select **Edit…** on a form (it opens as a new version), edit, then **Publish v2** (the next number). Past submissions keep their version. Phones pick up the new version on their next sync.

**More**, **Retire form…** hides a form from crews. **Re-enable form** reverses it. **Show retired forms** lists them.

A form counts as the safety checklist in the field app when its key or name contains "safety".

To require a form, add the **Form submitted** rule to a step.

## Manage T&M codes

Open the **T&M codes** tab. Codes are what crews record time and materials against. Fieldline stores quantities, not prices.

To add one:

1. Select **Add code…**.
2. Enter the **Code**, in capitals. It can't change later.
3. Enter the **Name**, pick the **Kind** (Labor, Equipment, Material, Unit work) and enter the **Unit**.
4. Select **Add code**.

A code's kind and unit can't change once entries use it. Add a new code instead.

To import many:

1. Select **Import codes…**.
2. Paste rows of `code,kind,name,unit`. A fifth column `active` is optional.
3. Select **Preview import**.
4. Select **Apply** (the button shows the count).

On a row: **Edit…**, and under **More**: **Deactivate code…** (existing entries stay), **Activate code**, and **Delete code…** (only if unused). Inactive codes are marked **Inactive**. **Search code or name** and the kind and status filters narrow the list.

## Related pages

- [Glossary](glossary.md)
- [Dispatch](dispatch.md)
- [Work orders](work-orders.md)
- [Operations](operations.md#set-up-action-targets)
- [Admin tasks](admin-tasks.md)
- [Decisions and known gaps](decisions-and-known-gaps.md)
