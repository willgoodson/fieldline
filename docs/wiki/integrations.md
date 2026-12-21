# Inbound integrations

Inbound integrations let another system send signed messages that create and change jobs, with a mapping you edit in the browser.

![Inbound integrations](../images/integrations.png)

An inbound integration lets another system, such as a CRM, a billing system, an 811 one-call center or a GIS, send
signed messages that create and change jobs. You decide what each kind of message does in a **mapping**. No code is
needed, and the same mapping language is used everywhere in the product.

The integration acts through its own service client, so every change it makes is checked by the same workflow guards
as a person's change, and is audited under its name.

You need the `integrations:manage` permission. Everything here is on `/ops/`, tab **Inbound integrations**.

## Add an integration

1. Select **Add integration…**.
2. Under **How work arrives**, keep **They send to Fieldline** (the other system posts signed messages). For a system
   that can only list its records, pick **Fieldline checks their URL** instead; see
   [Check a URL instead](#check-a-url-instead-pull-mode).
3. Enter a **Name**. The **Key** is filled in from the name (lowercase letters, digits, `-` and `_`, starting with a
   letter); change it if you like. The key is part of the inbound URL and can't be changed later.
4. Under **Start the mapping from**, pick **A blank mapping** or a template:
   - **BSS / CRM service orders**: creates a job for each field-work order, updates and cancels it.
   - **811 one-call center**: links locate tickets to jobs, records each utility's answer, clears the locate hold.
   - **GIS network features**: keeps linked GIS features current and holds jobs whose feature is retired.
5. Select **Add integration**.
6. Copy the secret. It is shown once. Select **I have saved the secret**.
7. Give the sender the inbound URL (**Copy inbound URL**) and the secret.

A template is only a starting point. Everything it sets up can be changed on the **Mapping** tab.

## How a message is handled

The sender posts JSON to `POST /integrations/{key}/inbound`, signed with the integration's secret (see
[Sign inbound messages](#sign-inbound-messages)). A message looks like this:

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

## Sign inbound messages

Every message must be signed, following the [Standard Webhooks](https://www.standardwebhooks.com/) spec. A message
with a missing or wrong signature is refused with `401` and is not logged.

- **The secret** looks like `whsec_` followed by base64, for example `whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2La`. The key is
  the part after `whsec_`, **base64-decoded**. Do not use the secret text itself as the key.
- **The signed text** is `<webhook-id>.<webhook-timestamp>.<body>`: the message id, a dot, the timestamp, a dot, and
  the exact bytes of the body you send.
- **The signature** is HMAC-SHA256 of the signed text with the key, base64-encoded, with `v1,` in front.

Send three headers with each message:

| Header | Value |
|---|---|
| `webhook-id` | A unique id for this message, for example `msg_2KWPBgLlAfxdpx2AI54pPJ85f4W`. Send the same id when you retry; a message that was already processed or ignored is not run again. |
| `webhook-timestamp` | When you sent it, in whole seconds since 1970 (Unix time). It must be within 5 minutes of the server's clock. |
| `webhook-signature` | `v1,<base64 signature>`. Several signatures separated by spaces are allowed (useful while rotating a secret). |

Also send `Content-Type: application/json`. An example in Node.js (18 or later):

```js
import crypto from 'node:crypto';

const secret = process.env.FIELDLINE_SECRET;          // whsec_...
const url = 'https://fieldline.example.com/integrations/crm/inbound';
const body = JSON.stringify({ type: 'order.created', data: { orderId: 'W-1', orderType: 'install' } });

const id = `msg_${crypto.randomUUID()}`;
const timestamp = Math.floor(Date.now() / 1000).toString();
const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
const signature = crypto.createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64');

const res = await fetch(url, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'webhook-id': id, 'webhook-timestamp': timestamp, 'webhook-signature': `v1,${signature}` },
  body,
});
console.log(res.status, await res.json());
```

Sign exactly the string you send: if you build the body again after signing (for example, with different spacing),
the signature no longer matches. The answer is `200` with the logged message (or `duplicate: true` for a repeated
id), `4xx` when the message failed (it is logged, so you can fix the cause and replay it), and `5xx` when the server
had a problem (nothing is logged; retry later). The [Standard Webhooks libraries](https://github.com/standard-webhooks/standard-webhooks)
for other languages sign the same way.

## The Mapping tab

**Settings** are named values that the steps use, such as the name of the external system or which job type each
order type creates. Put the values you expect to change here, so the steps stay the same. Text is stored as text;
a value that starts with `{`, `[`, a digit, `true` or `false` is stored as JSON.

**Message types** has one section per message type. Open a section to edit it:

- **Type** is the value of `type` in the message, for example `order.created`.
- **Expected fields** are paths in `data` with a type (text, number, true or false, object, list or anything). Tick
  **Required** to fail messages that lack them.
- **Named values** are worked out once per message and can be used by name in the steps, for example `jobType`.
- **Steps** say what happens. Under the list of steps, choose an operation in **Choose an operation…** and select
  **Add step**; the new step opens with the cursor in its first box. The main settings are shown; less common ones
  are under **More options**. For **Find job**, the settings of the **Match by** choice are shown: **External system**
  and **External id** for an external ref, **Job number** for a job number. **Only when** limits a step to messages where an expression is true. **Save the outcome
  as** gives the step's outcome a name that later steps and the result can use.
- **Result** is what the message log shows for a processed message, for example `number: job.number`.

**Advanced: message envelope** is for senders whose messages are not `{type, data}`. Set **Message type is at** and
**Message data is at**, for example `message.event` and `message.payload`.

**Edit as JSON** shows the whole mapping as JSON, for copying it to another integration or keeping it in version
control.

Select **Save mapping** to save. The mapping is checked first. If anything is wrong, nothing is saved, the problems are
listed at the top, each one is also shown next to the field it is about, and the cursor moves to the first of them. **Discard changes** goes back to the saved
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

The sample starts as a message of the first type, with each expected field filled with a placeholder of its type
(`"text"`, `1`, `true`, `{}`, `[]`). Pick another type under **Sample of** and select **Fill in a sample**, then put
real values in. Select **Test message**. You see whether it would be processed, ignored or fail, each step with what
it would do in plain words (job types, departments and stages by name), or why it would be skipped or refused, the
named values, and the result.

In the message log, **Test this message…** copies a received message into the test tab.

## Check a URL instead (pull mode)

Many systems can't send webhooks but can list their records over HTTP. For those, pick **Fieldline checks their URL**
under **How work arrives** when you add the integration (or later, under **Edit…**). Fieldline then fetches the URL on
a schedule and turns each new item in the answer into a message. Every item goes through the same mapping, the same
message log, **Test a message** and **Replay** as a message that was sent in.

The settings:

| Setting | What it does |
|---|---|
| **URL to check** | Fieldline sends a `GET` to this `http://` or `https://` URL. Put filters the source supports in the query string, such as `?status=open&updated_since=2026-12-01`. |
| **Check every (minutes)** | At least 1, at most 1440. Default 5. |
| **Answer format** | **JSON**, or **CSV** with a header row (comma, semicolon or tab). In CSV every value is text. |
| **Where the items are** | JSON only. The path to the list in the answer, such as `data.orders`. Leave it empty when the answer itself is the list. An expression over `response` also works, for example `filter(response.data.orders, #.status != "draft")`. |
| **Message id** | An expression over `item` that tells items apart, for example `item.id + ':' + item.updated_at`. An item whose id is already in the message log is skipped. |
| **Message type** | **The same for every item** (one fixed type), or **Worked out from each item** with an expression over `item`, for example `item.status == "cancelled" ? "order.cancelled" : "order.changed"`. |
| **Add credentials…** | A bearer token (sent as `Authorization: Bearer …`), or a username and password (HTTP Basic). They are stored encrypted, never shown again, and kept when you edit other settings. **Remove credentials** deletes them. |
| **Extra headers** | Headers that are not secret, such as an account id. Credentials don't belong here. |

Each item becomes the message `{"type": <the type>, "data": <the item>}`, so the mapping reads the item's fields as
`data.…`, exactly as for a sent message.

**Choosing the message id.** The id decides what counts as new. With `item.id` alone, each record is handled once:
later changes to it are not picked up. Add a field that changes whenever the record changes, such as `updated_at` or a
version number, and a changed record gets a new id and runs again (an `upsertJob` step then updates the job it made).
Numbers in ids need no conversion, but joining a number to text does: `string(item.id) + ':' + item.version`.

**When checks run.** A check runs at the interval, right after you save new settings, and when you select **Check
now**. One check handles at most 500 new items; the rest wait for the next one. Answers larger than 5 MB are refused,
and the source has 20 seconds to answer. When several Fieldline servers run, only one checks a given integration at a
time. Inactive integrations are not checked.

**When a check fails.** The integration shows **Last check**, **Next check** and, after a failure, why it failed in
words, for example `HTTP 503 Service Unavailable: maintenance until 14:00`,
`Connection refused by crm.example.com:443: nothing is listening on that port` or
`Items path data.order is not in the answer; lists found: data.orders.`. After two or more failed checks in a row,
Fieldline waits longer before it tries again (twice the interval, then four times, up to 6 hours). A successful check,
**Check now** or new settings reset this. An item whose id or type can't be worked out is skipped and named in the
status; the other items still run.

**Redirects and blocked addresses.** A check follows at most 3 redirects, to `http://` or `https://` only. Every
connection, each redirect's included, is checked against the server's
[outbound network rules](operations.md#outbound-network-safety): link-local addresses such as cloud metadata
(169.254.169.254) are never fetched, and the check fails with the reason in words, for example
`Blocked: shop.internal resolves to 169.254.169.254, a link-local address (cloud metadata). Fieldline does not send to
link-local addresses.` A URL whose host is such an IP literal is refused when you save it.

**Pushed messages are refused.** An integration that checks a URL takes its items from that URL only. A message sent
to its inbound URL (`POST /integrations/{key}/inbound`), even a correctly signed one, answers `409 Conflict`
(`integration_polls`) and is not stored: the message says the integration checks a URL instead. Switch the
integration back to **They send to Fieldline** to receive pushed messages again.

**Try it before it runs.** On **Test a message**, **Fetch items** fetches the URL once and lists the first 20 items,
each with its message id, its type, whether it is new or already seen, and what it would do (a dry run with your
unsaved mapping, if any). Nothing is saved or logged. **Test this item step by step** copies an item into the message
test below it.

### Worked example: open orders from a shop API

The shop answers `GET https://shop.example.com/api/orders?status=open` (with a bearer token) like this:

```json
{
  "data": {
    "orders": [
      { "id": "SO-1041", "updated_at": "2026-12-15T11:12:00Z", "status": "open", "kind": "install",
        "address": { "line1": "12 Birch Rd", "city": "Austin" } },
      { "id": "SO-1043", "updated_at": "2026-12-15T12:05:00Z", "status": "cancelled", "kind": "install",
        "address": { "line1": "9 Oak Ave", "city": "Round Rock" } }
    ]
  },
  "meta": { "page": 1 }
}
```

1. Select **Add integration…**, pick **Fieldline checks their URL**, name it `Shop orders` and start from a blank
   mapping.
2. Fill in:
   - **URL to check**: `https://shop.example.com/api/orders?status=open`
   - **Where the items are**: `data.orders`
   - **Message id**: `item.id + ':' + item.updated_at`
   - **Message type**: **Worked out from each item**,
     `item.status == "cancelled" ? "order.cancelled" : "order.changed"`
   - **Add credentials…** → **Bearer token**: the shop's API token.
3. Select **Add integration**. On the **Mapping** tab add two message types:
   - `order.changed`: expected field `id` (text), one **Create or update job** step with external id `data.id`, job
     type `"drop_install"`, title `"Install – " + data.address.line1` and address `data.address`.
   - `order.cancelled`: **Find job** by external id `data.id` (if missing: ignore), then **Cancel job** with
     the reason `"Cancelled in the shop"`.
4. On **Test a message**, select **Fetch items**: SO-1041 *would be processed*, SO-1043 *would be ignored* (no job
   yet). Save the mapping.
5. Select **Check now**. The status reads `Last check just now: 2 items, 2 new (1 processed, 1 ignored)`, and the
   **Messages** tab shows both. The next check finds the same two ids and skips them. When the shop changes SO-1041,
   its `updated_at` changes, so its id is new and the job is updated.

The same over the API:

```http
PUT /integrations/shop
{ "adapter": "generic", "name": "Shop orders", "mode": "poll",
  "poll": { "url": "https://shop.example.com/api/orders?status=open", "intervalMinutes": 5, "format": "json",
            "itemsPath": "data.orders", "messageId": "item.id + ':' + item.updated_at",
            "typeExpr": "item.status == \"cancelled\" ? \"order.cancelled\" : \"order.changed\"",
            "auth": { "kind": "bearer", "token": "…" } },
  "config": { "settings": {}, "messages": [ … ] } }
```

The answer shows the token as `********`. Send `********` back (or leave `auth` out) to keep it; `"auth": null`
removes it.

## Message log and replay

The **Messages** tab lists what was received, newest first: when, the type, what it is **About** (the job it touched,
and the external id or job number the mapping reads from it), the status and the outcome. **Show** filters by status.
Select **View** on a row to see why a message failed, in words and with the step number, and the sender's message
id. **Details** holds the raw JSON of the error, the result and the message as received. On a phone each message is a
card.

A failed message fails the same way again until something changes: replaying runs the same mapping on the same data.
The log says so under the error. After you fix the cause (the mapping, the job or the workflow), select **Replay** to
run a failed message again, or **Replay all failed…** for all of them. Replays use the current mapping.

## Other actions

**Edit…** changes the name, how work arrives and the URL check's settings. Under **More**: **Rotate secret…** (for
integrations that are sent messages; the old secret stops at once),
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
| `GET /integrations/{key}/messages` | The message log. Each message has `jobNumber` (the job it touched) and `reference` (the external id or job number the current mapping reads from it), or null. |
| `POST /integrations/{key}/messages/{id}/replay` | Run a failed message again |
| `POST /integrations/{key}/inbound` | Where the sender posts (signed). 409 `integration_polls` when the integration checks a URL instead |
| `POST /integrations/{key}/poll-now` | Check a polling integration's URL now. Answers `status` (`ok` or `failed`), a readable `error`, `counts` (fetched, new, seen, processed, ignored, failed, skipped) and the logged `messages`. 409 `not_polling`, `integration_inactive` or `poll_running`. |
| `POST /integrations/{key}/poll-preview` | Fetch the URL once and dry-run the first 20 items. Nothing is saved. `poll` tests draft settings, `config` a draft mapping. |

`PUT /integrations/{key}` takes `mode` (`push` or `poll`) and `poll` (the settings above; see
[Check a URL instead](#check-a-url-instead-pull-mode)). Problems with them answer 422 `invalid_poll` with
`details.problems`. Integrations in the list have `mode`, `poll` (credentials masked) and `pollStatus` (`lastAt`,
`status`, `error`, `nextAt`, `failures`, `counts`, `running`).

A failed message stores an error with a `code`: `invalid_message` (the message lacks a field or has the wrong shape),
`mapping_failed` (an expression could not be worked out for this message) or the code of the refused change, for
example `guard_failed`. `details.step` says which step.

## Related pages

- [Integrations roadmap](integrations-roadmap.md)
- [Operations](operations.md)
- [API](api.md)
- [Security](security.md)
- [Troubleshooting](troubleshooting.md)
- [Glossary](glossary.md)
