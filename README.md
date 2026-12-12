# OrchaLite

A lightweight workflow orchestration engine built with NestJS that allows you to define and execute workflows as Directed Acyclic Graphs (DAGs) of tasks.

Where the project is heading: [objective and roadmap](docs/objective.md) · [architecture diagrams](docs/architecture.md) · [high-level design of the current system](docs/hld.md)

## Features

- **Declarative workflows**: JSON definitions of steps and dependencies, run as a DAG
- **Expressions**: JSONata in `{{ ... }}` wires run input and earlier outputs into params
- **Control flow**: `when` to skip steps, `forEach` to run a step per item
- **Generic tasks**: HTTP, transform, filter, MongoDB and webhook primitives, discovered as plugins
- **Validation up front**: graph, expressions, references and params schemas are checked before anything runs
- **Stored, versioned definitions** and **encrypted connections** for credentials
- **Web UI**: edit, graph, run, store, and watch notifications arrive

## Prerequisites

- Node.js 18 or higher
- MongoDB (local or Atlas)

## Installation

```bash
# Clone the repository
git clone https://github.com/yourusername/orchalite.git
cd orchalite

# Install dependencies
npm install

# Create .env file
cp .env.example .env
# Edit .env with your configuration
```

## Environment Variables

Create a `.env` file in the root directory with the following variables:

```env
# Encryption key for connections (named credentials); without it /connections is disabled
# Generate one with: openssl rand -base64 32
ORCHALITE_SECRET_KEY=

# MongoDB Configuration
MONGODB_URI=mongodb://localhost:27017/orchalite
# For MongoDB Atlas, use:
# MONGODB_URI=mongodb+srv://<username>:<password>@<cluster>.mongodb.net/orchalite

# Application Configuration
PORT=3000
NODE_ENV=development
```

## Running the Application

```bash
# Development
npm run start

# Watch mode
npm run start:dev

# Production
npm run start:prod
```

## Defining Workflows

A workflow definition is JSON:

- `name`
- `input` (optional): the values a run must supply, by name. Each is a JSON
  Schema type name (`string`, `number`, `integer`, `boolean`, `object`,
  `array`) or a full JSON Schema; one with a `default` is optional.
- `steps`, where each step has:
  - `id`: Unique identifier for the step
  - `task`: Name of the task to execute
  - `params`: Parameters for the task, which may contain expressions
  - `dependsOn`: Array of step IDs this step depends on
  - `when` (optional): a `{{ ... }}` condition; when false, the step and
    everything downstream of it is skipped
  - `forEach` (optional): a `{{ ... }}` list; the step runs once per item, and
    its params can read `item` and `index`. Its output is the list of outputs.

### Expressions

A string in `params` can contain [JSONata](https://jsonata.org) expressions in
`{{ ... }}`. They read the run input as `input.<name>` and an upstream step's
output as `steps.<id>.output`, and are resolved just before the step runs.

- A string that is one expression, such as `"{{ steps.fetch.output }}"`,
  becomes the expression's value, of any type.
- A string that mixes text and expressions, such as `"org:{{ input.org }}"`,
  becomes a string.
- Inside a filter, `$$` reaches the root again:
  `"{{ steps.fetch.output[stargazers_count >= $$.input.minStars] }}"`.
  JSONata returns a single match as a value rather than a one-item array;
  append `[]` to always get an array.

A definition is checked before any step runs. Expressions must parse, may only
read steps the step depends on (directly or indirectly), and may only read
declared input.

Saving a workflow also returns `warnings` for reads that cannot work: a path
such as `steps.fetch.output.statusCode` when `http.request` has no such field.
A warning never stops a save or a run. The check only covers plain paths into
outputs whose fields the task names, so it says nothing about `transform`,
`mongo.findOne`, a response `body`, or a path that goes through a function.

### Control flow

```json
{ "id": "check", "task": "http.request", "forEach": "{{ input.endpoints }}",
  "params": { "url": "{{ item }}", "throwOnError": false }, "dependsOn": [] },
{ "id": "down", "task": "filter",
  "params": { "items": "{{ steps.check.output }}", "where": "ok = false" }, "dependsOn": ["check"] },
{ "id": "alert", "task": "notify.webhook", "when": "{{ $count(steps.down.output) > 0 }}",
  "params": { "url": "{{ input.webhookUrl }}", "payload": { "text": "{{ $join(steps.down.output.url, ', ') }} down" } },
  "dependsOn": ["down"] }
```

`forEach` runs items one at a time and is capped at 1,000 items; each item gets
its own idempotency key (`runId:stepId:index`). A skipped step's result says
why: `when was false`, or `dependency "x" was skipped`.

### Example workflows

[`public/examples.json`](public/examples.json) holds the examples offered in
the web UI; an end-to-end test runs each of them.

| Example | Shows |
| --- | --- |
| `uptime-alert` | `forEach` over endpoints, `filter`, a `when`-guarded notification |
| `release-watcher` | Reads the last seen release from MongoDB, notifies only on a change, then records it |
| `popular-repos` | Search, filter, reshape and store, with primitives only |
| `branching-example` | Two steps reading one upstream output |
| three invalid ones | What submit-time validation catches |

The uptime and release examples notify the built-in [webhook inbox](#webhook-inbox).

## Available Tasks

`GET /tasks` lists every task with JSON Schemas for its params and output. A
step's params are checked against the schema when the workflow is submitted
(values that are expressions are checked once resolved, just before the step
runs), so a typo in a param name or a wrong type is rejected up front.

| Task | Does | Key params | Output |
| --- | --- | --- | --- |
| `http.request` | Calls an HTTP endpoint | `url`, `connection`, `method`, `query`, `headers`, `body`, `timeoutMs`, `throwOnError` | `{ url, ok, status, headers, body, durationMs, error? }` |
| `transform` | Returns `value` once its expressions are resolved, to reshape data | `value` | the value |
| `filter` | Keeps items for which a JSONata condition holds | `items`, `where` (per item, reads `vars` as `$name`), `vars` | the kept items |
| `mongo.insert` | Inserts documents into a collection | `collection`, `documents`, `timestampField` | `{ insertedCount }` |
| `mongo.findOne` | Reads one document by field equality | `collection`, `filter` | the document without `_id`, or `null` |
| `mongo.upsert` | Updates the document matching a filter, creating it if missing | `collection`, `filter`, `set`, `timestampField` | `{ created, modified }` |
| `notify.webhook` | POSTs JSON, failing unless the answer is 2xx | `url`, `connection`, `payload`, `headers` | `{ status }` |
| `delay` | Waits, in process, up to 60s | `ms` | `{ waitedMs }` |

`http.request` fails the step on a network error or a non-2xx status. With
`throwOnError: false` it reports them in the output instead, which suits a
health check.

`filter`'s `where` is code, so it may not contain `{{ ... }}`: splicing data
into it would let the data change the condition. Pass values in through `vars`.
For the same reason, MongoDB filters are equality only: field names cannot
start with `$` and values are scalars, so data cannot become an operator.

## Connections

A connection holds credentials for HTTP calls, so definitions never contain
secrets. Its headers and query params are encrypted with AES-256-GCM using
`ORCHALITE_SECRET_KEY`, bound to the connection's name, and never returned by
the API.

```bash
curl -X PUT localhost:3000/connections/github -H 'Content-Type: application/json' \
  -d '{ "type": "http", "baseUrl": "https://api.github.com", "headers": { "Authorization": "Bearer <token>" } }'
```

A step then uses `"connection": "github"` with a relative `url` such as
`/repos/nestjs/nest/releases/latest`. The credentials are only sent to URLs
under the connection's `baseUrl`; pointing an absolute `url` elsewhere fails the
step. For a webhook whose URL is itself the secret (Slack), store the URL as the
`baseUrl` and give `notify.webhook` only the connection.

## Webhook inbox

`POST /inbox/<channel>` records any JSON payload in memory (the latest 100), and
`GET /inbox` lists them. It is a local stand-in for Slack or similar, so the
alerting examples can be tried without an account; the web UI shows it.

## Web UI

With the app running, open http://localhost:3000 for a single-page UI (`public/index.html`, no build step):

- Edit a workflow as JSON, or load one of the built-in examples
- Give the run its input as JSON
- Save the workflow as a new stored version, and load or run stored workflows
- Add and delete connections (secrets are write-only)
- Watch notifications arrive in the webhook inbox
- See the steps drawn as a dependency graph, with problems (unknown steps or tasks, cycles) flagged as you type, `forEach` and `when` steps marked, and skipped steps greyed out after a run
- Browse the task catalogue with each task's params and output schemas
- Run it and inspect each step's output, or the error and the step that failed
- Browse past runs in the run history panel, filter them by status, and open one to see a timeline of its steps, its input, outputs and errors, which stored version ran, or load it back into the editor. `/#run=<id>` opens a run directly

Results appear when the whole run has finished; there is no live progress yet.

### Canvas builder

http://localhost:3000/builder.html is a drag-and-drop editor for the same
definitions ([details](docs/builder.md)):

- Workflows are plans: open any stored workflow or version, edit it, and save it
  as the next version (`POST /workflows`). New plans, templates and uploads the
  server rejects stay as drafts in the browser until they are saved
- Drag tasks onto a canvas, connect steps by dragging between them, and edit
  params in forms built from each task's schema, with `{{ }}` references to
  insert, and `when` and `forEach` per step
- Declare run inputs; the run form checks values before anything is sent, and
  a stored, unchanged plan runs as its version so history records which one ran
- Upload or download JSON, or start from one of the examples

## API Endpoints

### GET /tasks
Returns the task catalogue: name, version, description, and the JSON Schemas of
each task's params and output.

### POST /workflow/run
Starts a run of a workflow definition with the given input.

**Request Body:**
```json
{
  "definition": {
    "name": "workflow-name",
    "input": { "org": "string" },
    "steps": [
      { "id": "step-id", "task": "task-name", "params": { "org": "{{ input.org }}" }, "dependsOn": [] }
    ]
  },
  "input": { "org": "nestjs" }
}
```

**Response:** `202` with the run id, once the run is accepted. Follow it with
`GET /runs/:id/result`:

```json
{ "runId": "…", "status": "RUNNING" }
```

With `?wait=true` the request stays open until the run ends, for up to 60
seconds, and returns its result with `200`, the failed step with `500`, or the
same `202` if the run is still going:

```json
{ "runId": "…", "status": "SUCCEEDED", "steps": {
    "step-id": { "status": "succeeded", "output": "…" },
    "each-step": { "status": "succeeded", "output": ["…"], "iterations": 1 },
    "later": { "status": "skipped", "reason": "when was false" } } }
```

`400` lists every problem with the definition (`Invalid workflow definition`)
or the input (`Invalid run input`).

An `Idempotency-Key` header makes a repeated request return the first run
instead of starting another. Reusing a key for a different request is a `409`.

### Step options

```json
{
  "id": "charge",
  "task": "http.request",
  "params": { "method": "POST", "url": "https://pay.example/charge" },
  "dependsOn": ["reserve"],
  "retry": { "maxAttempts": 3, "backoffMs": 1000, "multiplier": 2, "maxBackoffMs": 60000 },
  "timeoutMs": 10000,
  "compensate": { "task": "http.request", "params": { "method": "POST", "url": "https://pay.example/refund", "body": { "id": "{{ steps.charge.output.body.id }}" } } }
}
```

| Field | Means |
| --- | --- |
| `retry` | Tries in total, with exponential backoff and jitter. Once by default. Errors a task marks terminal, such as most HTTP 4xx, are not retried. Out of attempts, the step goes to `/dead-letters` |
| `timeoutMs` | Limit for one attempt; 5 minutes by default. The task's `signal` is aborted |
| `compensate` | Undoes this step if a later step fails. Finished steps are undone latest first, and the run ends `COMPENSATED`, or `COMPENSATION_FAILED` if an undo gives up |
| `onInterrupted` | What to do when the step is stopped before it answers, so nobody knows if its effect happened: a timeout, a worker that died or shut down, or a write whose connection dropped. `rerun` runs it again, `pause` holds it for a person, `fail` fails it saying the outcome is unknown, and `final` fails it and refuses to retry the run. By default the task decides (`GET /tasks` shows how), and a task that does not say is paused |
| `onFailure` | What to do once the step has reported an error and has no tries left: `fail` (the default), `pause`, or `final` |
| `when`, `forEach` | Run the step conditionally, or once per item |
| `concurrency` | On a `forEach` step: items in flight at once. On a definition: steps in flight across all its runs |

### One run at a time

A definition can stop its runs from overlapping. It is off by default.

```json
{ "name": "release-watcher", "exclusive": { "key": "{{ input.repo }}", "onOverlap": "skip" }, "steps": [] }
```

| Field | Means |
| --- | --- |
| `key` | One run at a time per workflow name and key. It can read `input` only. Without it, every run of the workflow shares one slot |
| `onOverlap` | `skip`: a run that finds another going ends at once as `SKIPPED`, with no steps run. `queue`: it waits as `QUEUED` and runs get their turn oldest first |

A run that is waiting or was skipped names the run holding the slot in
`blockedBy`. A paused run keeps its slot, so runs behind it wait until someone
deals with the paused step. Retrying a failed run needs the slot again, and is
refused with `409` while another run holds it.

### Stored workflows

| Endpoint | Does |
| --- | --- |
| `POST /workflows` | Validates a definition and stores it as the next version of its `name`; resubmitting the latest unchanged returns that version (`created: false`). The response lists `warnings` about output fields a step reads that its upstream task does not produce |
| `GET /workflows` | Each name with its latest version and version count |
| `GET /workflows/:name` | The latest version |
| `GET /workflows/:name/versions`, `GET /workflows/:name/versions/:version` | History, and one version |
| `POST /workflows/:name/runs` | Starts a run of a stored version (`{ input, version? }`, latest by default), the same way as `POST /workflow/run`; the response adds `workflow: { name, version }` |

Versions are immutable. A unique index on `(name, version)` settles concurrent
saves: each reads the latest version and tries to claim the next, and a loser
reads again.

### Runs

Every run the engine accepts is recorded in MongoDB: an append-only timeline in
`run_events`, one summary per run in `workflow_runs`, and the work itself in
`step_runs`. Runs whose definition or input is rejected are not recorded. See
[the engine design](docs/engine-design.md) and
[the history design](docs/run-history-design.md).

| Endpoint | Does |
| --- | --- |
| `GET /runs?status=FAILED&name=...&limit=20&before=<runId>` | Run summaries, newest first; `before` pages to older runs |
| `GET /runs/:id` | One run: status, input, the stored workflow version if any, the run it is waiting for (`blockedBy`), and each step's status, timing, retries, error or skip reason |
| `GET /runs/:id/result` | The run's status and each step's full output |
| `GET /runs/:id/events` | The full timeline (outputs over 256 KB appear as a preview) |
| `POST /runs/:id/cancel` | Skips what has not started and aborts what has; the run ends `CANCELLED`. Finished steps are not undone. A `QUEUED` or `PAUSED` run can be cancelled too |
| `POST /runs/:id/retry` | Runs a `FAILED` or `CANCELLED` run again from where it stopped; what succeeded stands. Refused with `409` if a step failed as `final` |
| `GET /dead-letters` | Steps the engine gave up on, and why |
| `GET /paused`, `GET /runs/:id/paused` | Steps waiting for a person, with why, the params a rerun would send and its idempotency key |
| `POST /runs/:id/steps/:stepId/rerun` | Runs a paused step again. With no body it keeps its idempotency key; `{ "params": {...} }` replaces its params and gets a new key, so it can repeat the effect if the first request landed. `index` names one item of a `forEach` step, here and below |
| `POST /runs/:id/steps/:stepId/succeed` | Ends a paused step as succeeded with `{ "output": ... }`, which later steps read |
| `POST /runs/:id/steps/:stepId/fail` | Ends a paused step as failed, with an optional `reason`. The run fails as usual, undoing earlier steps |
| `GET /metrics` | Prometheus metrics: queue depth, step latency, attempts by outcome, runs, steps interrupted and steps paused |

While a run is unfinished, each step in `GET /runs/:id` that is not running
carries `waiting: { code, message, until? }`. The codes are stable; the
messages are for people and may change. It is worked out when you ask, so it
describes that moment and keeps no history.

| Code | The step is waiting for |
| --- | --- |
| `dependency` | An earlier step, named in the message |
| `scheduler` | Nothing but the scheduler's next pass |
| `step_limit`, `workflow_limit`, `task_limit`, `run_window` | Room under a concurrency limit: the step's, the workflow's, the task's, or the run's window |
| `no_worker` | A worker. They are all busy, or none is running; the engine cannot tell which |
| `retry_backoff`, `rate_limit`, `task_wait` | A set time (`until`): the backoff before a retry, a connection's rate limit, or a wait the task asked for |
| `paused` | A person |
| `run_blocked` | Another run of the same exclusive workflow, named in the message |

A `forEach` step sums up its items under the commonest reason.

### Triggers

| Endpoint | Does |
| --- | --- |
| `PUT /triggers/:name` | Creates or replaces a trigger on a stored workflow: `{ type: "cron", workflow, cron, input? }` or `{ type: "webhook", workflow, input?, secret? }`. A generated secret is returned once |
| `GET /triggers`, `DELETE /triggers/:name` | Lists without secrets, deletes |
| `POST /hooks/:name` | Delivers a signed event, starting a run. A repeated `X-Orchalite-Delivery` is one run |

Cron is in UTC, with an optional leading seconds field. A webhook's `input` is a
template over the delivery, such as `{ "order": "{{ body }}" }`; it defaults to
`{ "body": "{{ body }}" }`. To sign a delivery, send the Unix time as
`X-Orchalite-Timestamp` and, as `X-Orchalite-Signature`, `sha256=` plus the
hex HMAC-SHA256 of `<timestamp>.<raw body>` with the secret.

### Connections and inbox

| Endpoint | Does |
| --- | --- |
| `PUT /connections/:name` | Creates or replaces `{ type: "http", baseUrl, headers?, query?, rateLimit?: { perSecond, burst? } }`; returns only the names of secret values. The rate limit is shared by every worker |
| `GET /connections` | Lists connections without secrets |
| `DELETE /connections/:name` | Deletes one |
| `POST /inbox/:channel`, `GET /inbox`, `DELETE /inbox` | The local webhook inbox |

## Running the engine

One process does everything by default. To split it, start one process per role
against the same MongoDB:

```bash
ORCHALITE_ROLES=api       node dist/main    # HTTP API and UI
ORCHALITE_ROLES=scheduler node dist/main    # Run more than one; a leader is elected
ORCHALITE_ROLES=worker    node dist/main    # Run as many as you need
```

Any of them can be killed at any time without losing work.

| Variable | Default | Means |
| --- | --- | --- |
| `ORCHALITE_ROLES` | `api,scheduler,worker` | What this process does |
| `ORCHALITE_QUEUE` | `mongo` | The step queue: `mongo`, or `bullmq` to use Redis |
| `REDIS_URL` | `redis://127.0.0.1:6379` | Where BullMQ finds Redis |
| `ORCHALITE_STALLED_INTERVAL_MS` | 5000 | With BullMQ, how often to look for a dead worker's jobs; they return within two of these after the lease |
| `ORCHALITE_QUEUE_RESTORE_MS` | 30000 | How often the scheduler puts back jobs a queue has lost |
| `ORCHALITE_LEASE_MS` | 30000 | How soon a dead worker's step is picked up |
| `ORCHALITE_WORKER_SLOTS` | 8 | Steps one worker process runs at a time |
| `ORCHALITE_RUN_WINDOW` | 16 | Steps of one run in flight at a time |
| `ORCHALITE_TASK_LIMITS` | none | In-flight limits by task, as `http.request=10,mongo.insert=5` |
| `ORCHALITE_STEP_TIMEOUT_MS` | 300000 | Limit for an attempt with no `timeoutMs` |
| `ORCHALITE_MAX_LOST_DELIVERIES` | 5 | How many workers may vanish holding a step before it is dead-lettered |
| `ORCHALITE_SHUTDOWN_GRACE_MS` | 20000 | How long a stopping worker lets steps finish |
| `ORCHALITE_LEADER_TTL_MS` | 15000 | How soon a dead leader is replaced |
| `ORCHALITE_SCHEDULER_INTERVAL_MS` | 500 | How often the scheduler looks over all active runs |
| `ORCHALITE_WORKER_POLL_MS` | 250 | How often an idle worker looks for work |
| `ORCHALITE_EVENTS_WEBHOOK_URL` | none | Where the outbox publishes run events |
| `ORCHALITE_TRACES` | none | `otlp` (using `OTEL_EXPORTER_OTLP_ENDPOINT`) or `console` |
| `ORCHALITE_METRICS_PORT` | none | Serves `/metrics` from a process with no API role |

## Project Structure

```
src/
├── main.ts                 # Application entry point
├── app.module.ts           # Root module, MongoDB connection
├── api.module.ts           # Every HTTP feature module
├── definitions/            # /workflows: versioned definition store
├── connections/            # /connections: SecretBox (AES-256-GCM), service
├── inbox/                  # /inbox: local webhook target
├── engine/                 # What makes runs durable
│   ├── scheduler.ts              # Decides what happens next in each run
│   ├── worker.ts                 # Runs steps under a lease: retries, timeouts, fencing
│   ├── step-run.ts               # A unit of work and its states
│   ├── step-queue.ts             # StepQueue port, with MongoDB, BullMQ and in-memory adapters
│   ├── rate-limiter.ts           # Connection rate limits (GCRA)
│   ├── leader-lock.ts, leader-election.ts  # One scheduler leads
│   ├── outbox.ts                 # Publishes run events
│   └── engine.service.ts         # Starts this process's roles
├── runs/                   # /runs: run history as events plus a summary per run
│   ├── run-recorder.ts           # Appends events with optimistic concurrency
│   ├── run-projection.ts         # Pure fold of events into a summary; the state machine
│   ├── run-store.ts              # RunStore port
│   ├── mongo-run-store.ts        # run_events, workflow_runs, step_runs
│   └── in-memory-run-store.ts    # For tests
├── triggers/               # /triggers and /hooks: cron and signed webhooks
├── telemetry/              # Structured logs, traces, metrics
├── workflows/              # HTTP API
│   ├── workflow.controller.ts    # POST /workflow/run
│   ├── tasks.controller.ts       # GET /tasks
│   ├── workflow.service.ts
│   └── dto/workflow.dto.ts
├── orchestrator/           # Workflow engine
│   ├── workflow-definition.ts    # Validates and compiles a definition
│   ├── task-registry.service.ts  # Discovers @TaskHandler providers
│   └── schema-validator.ts       # Ajv
├── expressions/
│   └── template.ts               # {{ }} templates, JSONata, reference checks
├── tasks/                  # Task contract and the built-in tasks
│   ├── task.interface.ts         # Task and TaskContext
│   ├── task-handler.decorator.ts # @TaskHandler({ name, version, description })
│   ├── tasks.module.ts           # Built-in task catalogue
│   └── *.task.ts
└── testing/                # Test helpers: task contexts, local HTTP server, throwaway MongoDB
```

Tests that need MongoDB start a throwaway instance with `mongodb-memory-server`,
using the `mongod` on the PATH when there is one. BullMQ tests start a throwaway
`redis-server` on a free port, and are skipped if there is none on the PATH,
except in CI, where that is a failure.

`npm run test:cov` also measures coverage and fails below the thresholds in
`package.json`, which is what CI runs. It counts every source file, tested or
not, except `main.ts` and `app.module.ts`, which only run in the spawned
processes of the end-to-end tests, where coverage is not collected. Raise the
thresholds as coverage grows, and cover new code rather than lowering them.

## Adding New Tasks

1. Create a task class in `src/tasks/`: implement `Task`, describe its params
   and output with [TypeBox](https://github.com/sinclairzx81/typebox) schemas,
   and mark it with `@TaskHandler({ name, version })`
2. List it in the `providers` of `TasksModule` (or any module in the app)

`TaskRegistry` discovers it at startup; no engine code changes. A step's `task`
field uses the name and gets the latest version.

```typescript
import { Static, Type } from '@sinclair/typebox';
import { Task, TaskContext } from './task.interface';
import { TaskHandler } from './task-handler.decorator';

const GreetParamsSchema = Type.Object({ name: Type.String() });
type GreetParams = Static<typeof GreetParamsSchema>;

@TaskHandler({ name: 'greet', version: 1 })
export class GreetTask implements Task<GreetParams, string> {
  readonly paramsSchema = GreetParamsSchema;
  readonly outputSchema = Type.String();

  async execute({ params, logger }: TaskContext<GreetParams>): Promise<string> {
    logger.log(`Greeting ${params.name}`);
    return `Hello, ${params.name}`;
  }
}
```

The context also carries an abort `signal`, the `attempt` number and an
`idempotencyKey` stable per run and step across retries. A step can run more than
once, so use that key to make side effects safe to repeat. Throw
`TerminalTaskError` for a failure a retry cannot fix, and `SuspendTask` to wait
without holding a worker. Params are validated against
`paramsSchema` before `execute` runs, with defaults filled in. For checks a
schema cannot express, implement `validate(params)`; it runs at submit time on
the params as written.

## Errors

- `400 Invalid workflow definition` lists every problem with a definition at once
- `400 Invalid run input` lists every problem with the input
- `409` for a key reused on a different request, or an action a run's state does not allow
- With `?wait=true`, `500` names the step that failed (`stepId`, `task`), why, how the run ended, and the `runId` to look up in `/runs`

## What comes next

Horizon 1 of the [roadmap](docs/objective.md) is complete. Horizon 2 is the event-driven core: Kafka, a Cassandra
adapter, and a separate read store.

## Contributing

1. Fork the repository
2. Create your feature branch (`git checkout -b feature/amazing-feature`)
3. Commit your changes (`git commit -m 'Add amazing feature'`)
4. Push to the branch (`git push origin feature/amazing-feature`)
5. Open a Pull Request

## License

This project is licensed under the MIT License - see the LICENSE file for details. 