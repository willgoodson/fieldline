# Glossary

Glossary defines the terms Fieldline uses in its screens, its API and these pages, in alphabetical order.

**Action target.** A named destination that workflow **Send to…** and **Notify people** steps deliver to. An admin sets up its URL, credentials and payload under **Operations > Action targets**. Workflow authors name it only by its key. See [Operations](operations.md#set-up-action-targets).

**Assignment.** See **Booking**. In the API and the data model a booking is an assignment: a crew booked for a time window.

**Booking.** A crew booked on a job for a time window, with a start and an end. Overlapping bookings warn and do not block. A booking moves through `scheduled`, `en_route`, `on_site` and finished states, and is `cancelled` when cancelled. See [Dispatch](dispatch.md#book-a-crew).

**Calendar feed.** A read-only iCalendar link (`.ics`) to the bookings of a crew, a person or a department. Anyone with the link can read those bookings. Rotating or turning it off stops the old link at once. See [People and crews: calendar links](people-and-crews.md#share-bookings-with-a-calendar-app).

**Company.** Your own company, or a contractor company. Contractor people and crews see only the jobs given to their company. See [People and crews](people-and-crews.md).

**Crew.** A team that gets booked on jobs. Field people join a crew, and see its jobs in the field app. A crew belongs to a company and a department. See [People and crews](people-and-crews.md#add-a-crew).

**Department.** A part of the office that owns workflow stages and tasks, such as scheduling, QA or billing. Department leads run the jobs in their departments. Field people usually need none.

**Event.** An append-only record of one change, with the actor, the time and the source. Events feed the job history, the change feed (`GET /events`), webhooks and the warehouse export. See [Security: event log](security.md#append-only-event-log).

**External ref.** A job's ID in another system, written as `system:externalId`, such as `bss:SO-88231`. It lets another system find, create and update the same job. A job can have several. See [API: outside IDs](api.md#find-and-update-jobs-by-an-outside-id).

**Form.** A set of fields that crews fill in, such as a safety checklist or an install record. A form has versions; submissions keep the version they were made on. A form counts as the field app's safety checklist when its key or name contains "safety". See [Workflows and forms](workflows-and-forms.md#create-a-form).

**Guard.** A rule on a workflow transition that must pass before a job can move. Examples: required fields, a submitted form, attachments, all tasks done, no open holds, a crew booked, dependencies done, T&M recorded. The server checks guards on every move, so every client follows the same rules. See [Workflows and forms](workflows-and-forms.md#set-rules-for-moving-on).

**Hold.** A typed blocker on a job, with a reason and an owner department. A job is on hold while any hold is open. A hold pauses the job's SLA clock. Holds are added by people, workflow actions or integrations, and cleared by their owners. See [Work orders: hold a job](work-orders.md#hold-a-job).

**Integration.** Here, an inbound integration: another system that sends signed messages to Fieldline, or that Fieldline checks on a schedule. Its mapping says what each message does. See [Integrations](integrations.md).

**Job.** The unit of work: an install, a repair, a locate or a splice. It has a number, a title, a job type, a stage, a priority, a location and custom fields. A job stays on the workflow version it was created on.

**Job type.** Sets a job's workflow, its custom-field schema and its forms. People pick a job type when they create a job. See [Workflows and forms](workflows-and-forms.md#add-a-job-type).

**Mapping.** The rules that turn an inbound integration's message into Fieldline actions: expected fields, named values and steps. It is data, edited on the Mapping tab or as JSON. See [Integrations: the Mapping tab](integrations.md#the-mapping-tab).

**Outbox.** The part of the event pipeline that matches each new event to webhook subscriptions and action targets, relayed by a background worker after the change commits. See [Architecture](architecture.md#how-a-change-moves-through-the-server).

**Person.** A user of Fieldline with a role, a company and optional departments and crews. People sign in with a password or a sign-in code. See [People and crews](people-and-crews.md#add-a-person).

**Project.** A parent job with child jobs. There is no separate project entity. See [Work orders: set a parent job](work-orders.md#set-a-parent-job).

**Role.** What a person may do by default: admin, dispatcher, department lead, field technician, contractor, read only, or service (for an integration). A role sets scopes, which an admin can change per person. See [Admin tasks: roles](admin-tasks.md#roles).

**SLA.** The time a job's current stage must be finished in, set in hours per stage. The SLA clock pauses while a job is on hold. Overdue and due-soon jobs are listed on the board and in SLA reports. See [Operations: SLA](operations.md#watch-slas).

**Scope.** A named permission, such as `jobs:write` or `webhooks:manage`. Scopes decide which pages and actions a person or client can use.

**Stage.** A state a job is in, such as Scheduled or QA Review. Each stage has a category (open, active, done or cancelled), an owning department and an optional SLA. A job is in one stage at a time. Parallel work is tasks inside a stage. See [Workflows and forms](workflows-and-forms.md#edit-a-draft).

**Task.** A piece of work inside a job that belongs to one department. A task is open, in progress, done or cancelled, and is never deleted. See [Work orders: add and work tasks](work-orders.md#add-and-work-tasks).

**T&M code.** A code that crews record time and materials against: labor, equipment, material or unit work. Fieldline stores quantities; prices live in the ERP. See [Workflows and forms: T&M codes](workflows-and-forms.md#manage-tm-codes).

**Transition.** A move from one stage to another, such as Scheduled to In progress. It has guards that must pass and actions that run afterwards. A job changes stage only through a transition. See [Design: workflow engine](../DESIGN.md#workflow-engine).

**Webhook.** An outbound subscription that sends matching events to a URL, signed with Standard Webhooks headers and retried on failure. Its deliveries are at least once. See [Operations: send events to another system](operations.md#send-events-to-another-system) and [Security: signed webhooks](security.md#signed-webhooks-and-inbound-messages).

**Workflow.** The stages, transitions, guards and actions that a job type follows, stored as versioned data and edited in **Workflows**. A workflow is drafted, published, and can be retired. See [Workflows and forms](workflows-and-forms.md).

## Related pages

- [Home](Home.md): the wiki's front page.
- [Workflows and forms](workflows-and-forms.md): stages, transitions, guards and actions in use.
- [Integrations](integrations.md): inbound integrations and their mappings.
- [Operations](operations.md): action targets, webhooks, calendar and SLA settings.
- [Design](../DESIGN.md): the domain model in full.
