# Inbound integrations

An inbound integration lets another system, such as a CRM, a billing system, an 811 one-call center or a GIS, send
signed messages that create and change jobs. You decide what each kind of message does in a **mapping**. No code is
needed, and the same mapping language is used everywhere in the product.

The integration acts through its own service client, so every change it makes is checked by the same workflow guards
as a person's change, and is audited under its name.

You need the `integrations:manage` permission. Everything here is on `/ops/`, tab **Inbound integrations**.

## Add an integration

1. Select **Add integration…**.
2. Under **Start from**, pick **A blank mapping** or a template:
   - **BSS / CRM service orders**: creates a job for each field-work order, updates and cancels it.
   - **811 one-call center**: links locate tickets to jobs, records each utility's answer, clears the locate hold.
   - **GIS network features**: keeps linked GIS features current and holds jobs whose feature is retired.
3. Enter a **Name** and a **Key**. The key is part of the inbound URL.
4. Select **Add integration**.
5. Copy the secret. It is shown once. Select **I have saved the secret**.
6. Give the sender the inbound URL (**Copy inbound URL**) and the secret.

A template is only a starting point. Everything it sets up can be changed on the **Mapping** tab.

## How a message is handled

The sender posts JSON to `POST /integrations/{key}/inbound`, signed per [Standard Webhooks](api.md) with the
integration's secret. A message looks like this:

```json
{ "type": "order.created", "data": { "orderId": "W-1", "orderType": "install", "address": { "line1": "12 Birch Rd" } } }
```

1. The signature is checked. A message id (`webhook-id`) that was already processed or ignored is not run again.
2. The mapping for the message's `type` is found. A type with no mapping is logged as **ignored**.
3. The **expected fields** are checked. A message without them fails, and nothing is changed.
4. The **named values** are worked out.
5. The **steps** run in order.
6. The **result** is recorded in the message log.

A message ends as **processed**, **ignored** or **failed**. A failed message is kept with its error, so you can fix the
cause and replay it. If the server itself has a problem, the sender gets a 5xx answer and should retry; nothing is
logged.

## The Mapping tab

**Settings** are named values that the steps use, such as the name of the external system or which job type each
order type creates. Put the values you expect to change here, so the steps stay the same. Text is stored as text;
a value that starts with `{`, `[`, a digit, `true` or `false` is stored as JSON.

**Message types** has one section per message type. Open a section to edit it:

- **Type** is the value of `type` in the message, for example `order.created`.
- **Expected fields** are paths in `data` with a type (text, number, true or false, object, list or anything). Tick
  **Required** to fail messages that lack them.
- **Named values** are worked out once per message and can be used by name in the steps, for example `jobType`.
- **Steps** say what happens. Pick an operation in **Add step**. The main settings are shown; less common ones are
  under **More options**. **Only when** limits a step to messages where an expression is true. **Save the outcome
  as** gives the step's outcome a name that later steps and the result can use.
- **Result** is what the message log shows for a processed message, for example `number: job.number`.

**Advanced: message envelope** is for senders whose messages are not `{type, data}`. Set **Message type is at** and
**Message data is at**, for example `message.event` and `message.payload`.

**Edit as JSON** shows the whole mapping as JSON, for copying it to another integration or keeping it in version
control.

Select **Save mapping** to save. The mapping is checked first. If anything is wrong, nothing is saved, the problems are
listed at the top, and each one is also shown next to the field it is about. **Discard changes** goes back to the saved
mapping.

## Operations

| Operation | What it does |
|---|---|
| **Create or update job** | Finds the job linked to an external id (for example `crm:W-1`) and updates it, or creates one of the given job type. Sets job fields, custom fields and the cached copy of the external record. A closed job is left alone. |
| **Find job** | Finds a job by external id or by job number. If none is found, the message is ignored, fails or carries on, as you choose. |
| **Update external ref snapshot** | Refreshes the cached copy of an external record and finds the job it is linked to. |
| **Attach external ref** | Links the job to another external id. |
| **Update job fields** | Changes job fields (title, description, priority, address, location, company, parent job, site contact) and custom fields. Only changed values are sent. |
| **Run workflow step** | Runs a workflow transition, with input and a comment. Workflow guards apply. |
| **Cancel job** | Moves the job to a cancelled stage. Without a transition named, the first transition from the current stage to a cancelled stage is used. The reason goes into an input field or the comment. |
| **Add hold** | Adds a hold of a type, with a reason and owner department. Skipped when the job already has an open hold of that type. |
| **Clear hold** | Clears open holds of the given types. |
| **Add note** | Adds a note for everyone or for the office only. |
| **Create task** | Adds a task for a department. Can skip when an open task with the same title exists. |
| **Complete tasks** | Completes open tasks with a title. |
| **Stop** | Ends the message early as processed or ignored, with a reason and result. Use it with **Only when**. |

Every step after a **Find job**, **Create or update job** or **Update external ref snapshot** works on the job that
step found. When a guard refuses a change, the message fails by default; set **If the job refuses the change** to **Carry on**
to continue instead.

Steps are safe to run twice: jobs are matched by external id, an open hold or task is not added again, notes are not
repeated, and only changed fields are sent. That is what makes replays safe.

## Writing values

Every value in a step is a short expression. The **How to write values** box on the Mapping tab has the essentials.

| Write | To get |
|---|---|
| `data.orderId` | a field of the message's data |
| `message.type` | a field of the whole message |
| `settings.system` | a setting |
| `job.number`, `job.stage.category`, `job.customData.tier` | a field of the job a step found |
| `order.created` | a step outcome saved as `order` |
| `"drop_install"` | fixed text (in quotes) |
| `"Order " + data.orderId` | joined text |
| `data.reason ?? "no reason given"` | a fallback for a missing value |
| `data.address?.line1` | a field of an object that may be missing |
| `data.urgent == true ? "high" : "normal"` | a choice |
| `settings.jobTypes[data.orderType]` | a lookup |
| `{status: data.status}`, `["a", "b"]` | an object or a list |
| `filter(data.items, #.status == "open")` | the items of a list that match |
| `map(data.items, #.name)` | one value from each item |
| `remap(data, {"tier": "service_tier"})` | an object with renamed keys, keeping only those keys |

Other functions: `len`, `join`, `upper`, `lower`, `trim`, `string`, `int`, `float`, `any`, `all`, `concat`, `keys`
and `now`. A value that comes out empty is left out. A name that does not exist is reported when you save.

## Test a message

The **Test a message** tab runs a sample message through the mapping without changing anything. It looks jobs up and
checks workflow guards, so the answer matches what would really happen, but it creates, changes and sends nothing, and
logs nothing. Unsaved changes on the Mapping tab are tested, so you can try a change before you save it.

Paste a message and select **Test message**. You see whether it would be processed, ignored or fail, each step with
what it would do (or why it would be skipped or refused), the named values, and the result.

In the message log, **Test this message…** copies a received message into the test tab.

## Message log and replay

The **Messages** tab lists what was received, newest first. **Show** filters by status. Select a row to see the
message, the result and any error. The error names the step that failed.

After you fix the cause (the mapping, the job or the workflow), select **Replay message** to run a failed message
again, or **Replay all failed…** for all of them. Replays use the current mapping.

## Other actions

**Rename…** changes the name. Under **More**: **Rotate secret…** (the old secret stops at once),
**Deactivate integration…**, **Activate integration** and **Delete integration…**. An integration that has received a
message can only be deactivated.

## API

All need `integrations:manage`. See `openapi/openapi.json` for the shapes.

| Call | Use |
|---|---|
| `GET /integrations/presets` | The templates, with their full mapping |
| `GET /integrations/operations` | The operations, their settings and the expected-field types |
| `PUT /integrations/{key}` | Create or change an integration. Send `adapter: "generic"` and the mapping as `config`. A template key as `adapter` starts from that template. An invalid mapping answers 422 `invalid_config` with `details.problems`, each with a JSON `path` and a `message`. |
| `POST /integrations/{key}/dry-run` | Test `message` against the saved mapping, or against `config` when given. Works before the integration exists when `config` is given. |
| `GET /integrations/{key}/messages` | The message log |
| `POST /integrations/{key}/messages/{id}/replay` | Run a failed message again |
| `POST /integrations/{key}/inbound` | Where the sender posts (signed) |

A failed message stores an error with a `code`: `invalid_message` (the message lacks a field or has the wrong shape),
`mapping_failed` (an expression could not be worked out for this message) or the code of the refused change, for
example `guard_failed`. `details.step` says which step.
