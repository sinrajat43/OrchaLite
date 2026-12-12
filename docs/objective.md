# OrchaLite objective and roadmap

This is the living reference for where the project is going and why. Revisit it
when starting a stage, tick items off as they land, and record decisions in the
log at the bottom. Diagrams of the current and target architecture are in
[architecture.md](architecture.md).

Last updated: 2026-10-31 (end of phase B)

The doc works at two levels:

- The **north star** is the long-term direction. It is split into horizons and
  is deliberately light on detail.
- The **current objective** is what is being built now. It is horizon 1 of the
  north star and has the detailed roadmap.

## North star

> Build a distributed durable-execution platform: a small Temporal or Step
> Functions that runs as a cluster, serves several tenants, and loses no work
> when nodes die.

### Horizons

Each horizon is usable on its own. Only the current one is planned in detail;
later ones stay as one-line goals until they start, because their designs will
change with what earlier horizons teach.

| Horizon | What exists at the end | Architecture it covers |
| --- | --- | --- |
| **1. Single-node engine** (current, phases A and B below) | Generic tasks, durable runs, retries and sagas, on MongoDB | Plugin architecture, state machines, queues and leases, idempotency |
| **2. Event-driven core** | Event-sourced run history, Kafka event stream and triggers, Cassandra storage adapter, a separate read store for searching runs | Event sourcing, CQRS, log-based messaging, query-first data modelling, change data capture |
| **3. Clustered engine** | Several engine nodes sharing the load; runs are sharded across them and move when a node dies | Sharding and consistent hashing, leader election, fencing tokens, membership and rebalancing, durable timers at scale |
| **4. Platform** | Tenants with auth and quotas; workers in any language over gRPC; app connectors with OAuth; a drag-and-connect editor | Multi-tenancy and isolation, rate limiting, API and SDK design, protocol versioning, upgrading workflows that are mid-run |
| **5. Production-grade** | Kubernetes deployment, workers autoscaling on queue depth, dashboards and alerts, backup and restore | Capacity and autoscaling, SLOs, zero-downtime upgrades, chaos and load testing |

Horizon 3 is the big step. Going from one engine node to several is where most
of the hard distributed-systems problems are.

### Finish line

The north star is reached when this demo passes:

- Start a three-node cluster and launch 100,000 workflows.
- Kill nodes and workers at random while they run.
- Every workflow finishes, with no side effect lost or duplicated, and the
  dashboards show what happened.

### Where Kafka and Cassandra fit

Both arrive in horizon 2 as swappable backends behind the storage and queue
interfaces built in horizon 1. Neither is needed for the load; they are here
for what they teach.

| | Good fit | Poor fit |
| --- | --- | --- |
| **Kafka** | Stream of run and step events (fed by the outbox from stage B5); triggers that start a workflow from a topic; a `kafka.publish` task | Dispatching steps to workers: no per-message acknowledgement, no delayed delivery, and one slow message blocks its partition |
| **Cassandra** | Run history as an append-only event log partitioned by run id; high write volume; expiry of old runs with TTL | "Find all ready steps" or "list runs by status": every query needs its own table, and using a table as a queue is an anti-pattern |

Port to them from a working MongoDB version rather than starting on them. The
port is where the differences become visible.

## Current objective (horizon 1)

Turn OrchaLite into a small, general-purpose, durable **workflow orchestration
engine**.

- **General-purpose**: a workflow is declared as JSON and built from generic
  steps (HTTP call, transform, filter, store, notify), so new jobs are new
  definitions, not new engine code.
- **Durable**: a run is persisted as it progresses, survives process crashes,
  retries failed steps, and can be inspected, cancelled and resumed.

In the family of Temporal, Airflow, AWS Step Functions and n8n, the closest
models are Step Functions and n8n: declarative definitions rather than workflows
written as code.

## Why

The priority is **learning backend architecture in depth**. Being usable for
real jobs comes second, and matters mainly because real use cases keep the
design honest.

OrchaLite will not beat the existing tools. The value is in building each hard
part by hand and understanding why those tools are designed the way they are.

## Principles

1. **Build the concept, then consider the library.** Implement leases, retries
   and the state machine by hand first. Swap in a library (for example BullMQ)
   only behind an interface, once the hand-built version works.
2. **Every stage names what it teaches.** If a piece of work has no
   architectural lesson and no use case needs it, it waits.
3. **Prove durability with failure tests.** A stage that claims crash safety is
   done when a test kills a worker mid-run and the run still completes.
4. **Validate early.** A bad definition should be rejected at submit time, not
   fail halfway through a run.
5. **Keep the definition language small.** It is configuration with
   expressions, not a programming language.

## Where the project is today

As of 2026-12-12, phases A and B are done and merged, and phase C is built
(C1 to C4, on branches not yet merged). See [engine-design.md](engine-design.md) for how the
durable engine works.

- Workflows are JSON definitions with declared `input`, `{{ }}` JSONata
  expressions over input and upstream outputs, and `when` and `forEach` on
  steps. A definition is fully checked before anything runs: graph, tasks,
  expressions and what they reference, input schema, params schemas.
- Tasks are `@TaskHandler` classes found through Nest's `DiscoveryService`,
  each with TypeBox (JSON Schema) params and output, listed at `GET /tasks`.
- Definitions can be stored as immutable versions (`/workflows`) and run by
  name. Credentials live in encrypted connections (`/connections`).
- A run request returns `202`. The API records the run, a leader-elected
  scheduler decides what is ready, and workers claim steps under a lease. Each
  part can be its own process (`ORCHALITE_ROLES`), and killing any of them loses
  no work.
- Steps can retry with backoff, time out, wait durably, run in parallel under
  limits, and undo earlier steps when a later one fails. Side effects are made
  safe to repeat with idempotency keys.
- A step that is stopped with its outcome unknown is rerun, paused or failed
  as it or its task says, and a paused step waits for a person to rerun it or
  say how it ended.
- A workflow can be `exclusive`, so its runs do not overlap: an extra run is
  skipped or queued, per key.
- Each step of an unfinished run says what it is waiting for: a dependency, a
  limit, a worker, a backoff, a person or another run.
- Cron and signed webhook triggers start runs, and run events are published
  through an outbox.
- Logs, traces and metrics cover every attempt, and runs can be cancelled or
  retried from where they failed.
- The web UI edits, graphs, runs and stores workflows, follows runs live, and
  shows their history; a canvas builder (`/builder.html`) edits stored plans.

Known limits, none blocking horizon 1:

- Triggers have an API only; neither UI page manages them yet.
- Each pass of the scheduler reads all of a run's rows, so very large fan-outs
  spend most of their time in scheduling.
- Queued and paused runs are read by the scheduler on every tick.
- The canvas builder does not show paused steps or edit `onInterrupted` and
  `onFailure`; the classic page does.
- Idempotency keys never expire.

## Target design

### Workflow definition

Definitions are stored once and run many times with different input. Steps
reference run input and earlier outputs by name through expressions.

```json
{
  "name": "popular-repos",
  "input": { "org": "string", "minStars": "number" },
  "steps": [
    { "id": "fetch", "task": "http.request",
      "params": { "connection": "github-main",
                  "url": "/search/repositories",
                  "query": { "q": "org:{{ input.org }}", "sort": "stars" } } },
    { "id": "popular", "task": "filter", "dependsOn": ["fetch"],
      "params": { "items": "{{ steps.fetch.output.body.items }}",
                  "where": "stargazers_count >= input.minStars" } },
    { "id": "save", "task": "mongo.insert", "dependsOn": ["popular"],
      "params": { "collection": "repos",
                  "documents": "{{ steps.popular.output }}" } }
  ]
}
```

### Task contract

A task is an injectable class that describes itself. The engine never needs to
change when a task is added.

```ts
@TaskHandler({ name: 'http.request', version: 1 })
export class HttpRequestTask implements Task<HttpParams, HttpOutput> {
  readonly paramsSchema = HttpParamsSchema;   // validated at submit time
  readonly outputSchema = HttpOutputSchema;   // lets later steps be checked

  async execute(ctx: TaskContext<HttpParams>): Promise<HttpOutput> {
    // ctx.params          resolved params, expressions already evaluated
    // ctx.signal          AbortSignal for timeout and cancellation
    // ctx.connections     named credentials, never in the definition
    // ctx.attempt         1-based attempt number
    // ctx.idempotencyKey  stable per run + step, for safe retries
    // ctx.logger          tagged with run id and step id
  }
}
```

### Runtime

The API records intent, a scheduler decides which steps are ready, and workers
execute them under a lease. See diagrams 3 and 4 in
[architecture.md](architecture.md).

## Roadmap

This is the roadmap for horizon 1. Two phases. Generality comes first because the task contract and wiring model
decide what a persisted step record has to store.

### Phase A: generality

- [x] **A1. Task contract and registry** (done 2026-10-25)
  - Build: the `Task` interface and `TaskContext` above, a `@TaskHandler`
    decorator, discovery through Nest's `DiscoveryService`, and the three
    existing tasks ported onto it with behaviour unchanged.
  - Teaches: plugin architecture, inversion of control, the open/closed
    principle.
  - Done when: adding a task means adding one file, and no engine file changes.

- [x] **A2. Expression-based data wiring** (done 2026-10-25)
  - Build: run-level `input`, `{{ ... }}` expressions over `input` and
    `steps.<id>.output`, resolved just before a step runs. Positional input is
    removed.
  - Teaches: designing a small DSL, safe evaluation without `eval`, static
    checks (an expression may only reference a step it depends on).
  - Done when: the GitHub pipeline runs with explicit wiring, and a reference
    to a non-dependency is rejected at submit time.

- [x] **A3. Generic primitives and task catalogue** (done 2026-10-25)
  - Build: `http.request`, `transform`, `filter`, `mongo.insert`,
    `notify.webhook`, `delay`; a schema per task; `GET /tasks` listing names,
    versions and schemas; params validated against the schema at submit time.
  - Teaches: schema-driven validation, self-describing APIs.
  - Done when: the GitHub pipeline is expressed with primitives only and the
    three GitHub tasks are deleted.

- [x] **A4. Stored definitions, connections and control flow** (done 2026-10-25)
  - Build: `POST /workflows` to store a versioned definition; named
    connections for credentials, encrypted at rest; `when` (conditional step)
    and `forEach` (fan-out over a list).
  - Teaches: definition versioning, secret handling, how control flow changes
    a static DAG into a dynamic one.
  - Done when: the release watcher or uptime alert use case runs end to end.

### Phase B: durability

- [x] **B1. Persisted run as a state machine** (done 2026-10-31)
  - Build: `POST /workflows/:name/runs` and `POST /workflow/run` returning `202`
    and a run id; `workflow_runs` and `run_events`; status transitions checked
    by a state machine and written as conditional updates with a version check;
    `GET /runs/:id` and `GET /runs/:id/result`. See
    [run-history-design.md](run-history-design.md).
  - Teaches: asynchronous API design, state machines, optimistic concurrency,
    separating a definition from an execution.
  - Done when: a run's full history can be read back after the process
    restarts.

- [x] **B2. API, scheduler and workers split** (done 2026-10-31)
  - Build: a scheduler that queues ready steps; workers that claim a step with
    a lease and heartbeat; requeue on lease expiry, on a `StepQueue` port with
    MongoDB (`findOneAndUpdate`) and BullMQ adapters; `ORCHALITE_ROLES` to run
    each part as its own process; `delay` as a stored wait. See
    [engine-design.md](engine-design.md).
  - Teaches: at-least-once delivery, leases and visibility timeouts, crash
    recovery, ports and adapters.
  - Done when: a test kills a worker mid-step and the run completes on another
    worker.

- [x] **B3. Failure semantics** (done 2026-10-31)
  - Build: per-step `retry` with exponential backoff and jitter; `timeoutMs`
    through `AbortSignal`; retryable versus terminal errors; a dead-letter state
    with `GET /dead-letters`; idempotency keys on the trigger API (the
    `Idempotency-Key` header) and on task side effects.
  - Teaches: why "exactly once" is at-least-once plus idempotency.
  - Done when: a step that fails twice then succeeds produces its side effect
    exactly once.

- [x] **B4. Parallelism and backpressure** (done 2026-10-31)
  - Build: independent steps run concurrently; `forEach` fans out across
    workers; `concurrency` on a `forEach` step and on a workflow,
    `ORCHALITE_TASK_LIMITS` per task, a window per run; `rateLimit` per connection.
  - Teaches: bounded concurrency, fairness, backpressure.
  - Done when: a 1,000-item fan-out respects a configured limit and one large
    run cannot starve others.

- [x] **B5. Sagas and triggers** (done 2026-10-31)
  - Build: `compensate` on a step, undoing finished steps in reverse on failure;
    cron triggers guarded by a leader lock; webhook triggers (`POST /hooks/:name`)
    with signature verification; `run_events` as a transactional outbox.
  - Teaches: consistency without distributed transactions, leader election,
    reliable event publishing.
  - Done when: the webhook automation use case rolls back cleanly when its
    last step fails.

- [x] **B6. Operability** (done 2026-10-31)
  - Build: structured logs with run and step correlation ids; OpenTelemetry
    traces with one span per attempt (`ORCHALITE_TRACES`); `GET /metrics` for
    queue depth, step latency and retry rate; graceful shutdown that drains
    in-flight steps; `POST /runs/:id/cancel` and `POST /runs/:id/retry`.
  - Teaches: what it takes to run and debug a distributed system in
    production.
  - Done when: a failed run can be diagnosed from telemetry alone, without
    reading the database by hand.

### Phase C: closing the gaps

Agreed 2026-11-01, after reviewing phase B against the finish line. It comes
before horizon 2, so that horizon 2 ports a finished state machine.

- [x] **C1. Failure routing and a manual pause** (done 2026-12-12)
  - Build: `onInterrupted` (`rerun`, `pause`, `fail`, `final`) and `onFailure`
    (`fail`, `pause`, `final`) on a step, with tasks declaring their own
    answer; a `PAUSED` step state that only a person ends, by rerunning it
    (same or changed params) or marking it succeeded or failed; a `PAUSED` run
    status; `final` failures that a retry refuses.
  - Teaches: the difference between "it failed" and "nobody knows", and why
    at-least-once delivery needs a human in the loop where the receiver cannot
    deduplicate.
  - Done when: a write that times out is not repeated without a person saying
    so, and that person can finish the run either way.

- [x] **C2. Exclusive runs** (done 2026-12-12)
  - Build: `exclusive: { key, onOverlap: skip | queue }` on a definition; a
    slot document with a unique key as the lock; a `SKIPPED` run status and a
    `QUEUED` one.
  - Teaches: mutual exclusion through a unique index, and why a lease is not
    a lock.
  - Done when: two overlapping `release-watcher` runs notify once.

- [x] **C3. Why a step is not running** (done 2026-12-12)
  - Build: `waiting: { code, message, until }` on each unfinished step in
    `GET /runs/:id`, worked out on read by the function admission uses.
  - Teaches: making a scheduler's decisions observable without storing them.
  - Done when: every unfinished step of a run says what it is waiting for.

- [x] **C4. Data-flow warnings at save time** (done 2026-12-12)
  - Build: check that `steps.<id>.output...` paths exist where the task's
    output schema names its fields. Warnings only.
  - Teaches: static checks over schemas, and where they have to stop.
  - Done when: a typo in an output path is reported when a workflow is saved.

## Target use cases

These are the yardsticks. A stage is worth doing if it moves one of them
closer.

| Use case | Steps | First possible after |
| --- | --- | --- |
| Popular repos snapshot | search GitHub, filter by stars, store | A3 |
| API-to-API sync | fetch from A, reshape, POST to B | A3 |
| **Release watcher** (near-term target) | fetch latest releases, compare with stored version, notify on change | A4 |
| **Uptime alert** (near-term target) | call endpoints, and when one is down, notify | A4 |
| Multi-org report | for each org, run the fetch and filter chain, combine | A4 |
| Daily digest on a schedule | cron trigger, fetch, summarise, post | B5 |
| **Webhook automation with rollback** (durable target) | receive event, enrich, act on two systems, undo the first if the second fails | B5 |
| Long waits | send, wait three days, follow up | B2 (durable `delay`) |

## Out of scope for horizon 1

Several of these come back in later horizons, noted on each item.

- **Arbitrary user code** (a `script` task). It needs sandboxing, which is a
  project of its own.
- **Tasks in other languages or processes.** It needs a worker protocol over
  the network. Returns in horizon 4.
- **A full drag-and-connect editor.** A first canvas builder exists
  (`/builder.html`, see [builder.md](builder.md)), built as parallel work on top
  of `GET /tasks` schemas and `/workflows`. Collaboration, undo, zoom and
  connectors with OAuth remain horizon 4.
- **Multi-tenancy and authentication.** Single user, trusted network. Returns
  in horizon 4.
- **Kafka, Cassandra and running as a cluster.** Horizons 2 and 3.

## Open decisions

| Decision | Options | Leaning |
| --- | --- | --- |
| Where large step outputs live (needed for B1) | inline in `step_runs`, separate collection, object storage | Decided 2026-10-31: in full on the row, up to 8 MB; a preview over 256 KB in the event |
| Run history model (needed for B1) | mutable status documents, append-only events with status derived from them | Decided 2026-10-25: event-sourced (`run_events`) with a projected summary (`workflow_runs`) |
| Try Kafka as the step dispatch queue | yes as a side experiment, no | Open, and not attempted in B2. Its limits with retries and delays are a useful lesson, but it is not the queue to keep. The `StepQueue` contract tests would show those limits directly |

## Decision log

| Date | Decision | Reason |
| --- | --- | --- |
| 2026-10-04 | Objective set: general-purpose, durable workflow orchestration engine; architecture learning is the priority | See "Why" |
| 2026-10-04 | Declarative JSON definitions, not workflows as code | Smaller surface, validates at submit time, closest to the existing design |
| 2026-10-04 | Generality (phase A) before durability (phase B) | The task contract and wiring model decide what a persisted step record stores |
| 2026-10-04 | Use an existing expression language, not a custom one or `eval` | Safety, and the lesson is in integrating a DSL, not writing a parser |
| 2026-10-04 | North star set: a distributed durable-execution platform in five horizons; the current objective becomes horizon 1 and is unchanged | Gives Kafka, Cassandra, clustering and multi-tenancy a place without widening the current work |
| 2026-10-04 | Kafka and Cassandra come in horizon 2 as adapters, ported from a working MongoDB version | Learning the engine design and their constraints at the same time would slow both |
| 2026-10-04 | Model on Step Functions (declarative, event-driven), not Airflow or a canvas-first product | The backend lessons are in the engine; a canvas is a layer on top and stays possible |
| 2026-10-25 | Task schemas are TypeBox (JSON Schema), validated with Ajv from A3 | The schema is the language-neutral contract for `GET /tasks` and horizon 4 workers, with TS types inferred from it. `@sinclair/typebox` 0.34, because the `typebox` 1.x package is ESM-only and the app is CommonJS |
| 2026-10-25 | A task registers by being listed as a provider in a Nest module (`TasksModule` for built-ins) | Nest only instantiates declared providers. The engine (`TaskRegistry`, runner, service) never changes; scanning the filesystem for task files would hide that wiring |
| 2026-10-25 | A step's `task` name resolves to the latest registered version | Pinning a version in the definition belongs with stored, versioned definitions in A4 |
| 2026-10-25 | Until A2, `TaskContext` carries the positional `input`; `signal` is never aborted and `attempt` is always 1 | Keeps A1 a behaviour-preserving port; B3 adds timeouts and retries |
| 2026-10-25 | Expressions are JSONata inside `{{ }}`: a string that is one expression keeps the value's type, mixed text interpolates to a string | JSONata reshapes as well as queries. Whole-string expressions let a param carry an array or object, not just text |
| 2026-10-25 | Static checks read the JSONata AST: a root path `steps.<id>` must name an upstream step (direct or indirect), `input.<name>` a declared input, and any other root name is rejected | Catches wiring mistakes and typos at submit time. Paths inside filters are relative to an item and are skipped; at run time a step's scope only holds upstream outputs anyway |
| 2026-10-25 | Run input is declared as type names or JSON Schema and checked with Ajv, defaults filled in | Same schema language as task params, so A3 reuses the validator |
| 2026-10-25 | Params are validated twice: at submit time against the schema, skipping any location holding an expression, and again once resolved, filling in defaults | Catches typos and wrong literals up front without guessing what an expression will produce |
| 2026-10-25 | Tasks can add a `validate(params)` hook for checks a schema cannot express | `filter` uses it to compile its condition at submit time and to forbid `{{ }}` inside it |
| 2026-10-25 | `filter`'s condition is JSONata per item with values passed through `vars`, never spliced in with `{{ }}` | Splicing data into code is injection; binding values as variables keeps data and code apart |
| 2026-10-25 | `http.request` fails on a network error or non-2xx unless `throwOnError: false`, which reports it in the output | Failing is the safe default; the uptime alert needs "down" as data, not as a failed run |
| 2026-10-25 | `delay` is in process and capped at 60 seconds | It holds the HTTP request open until runs leave the request in B1-B2, where it becomes durable |
| 2026-10-25 | Example workflows live in `public/examples.json`; the UI loads them and an end-to-end test runs them against a fake GitHub and a throwaway MongoDB | The examples in the UI cannot drift from what the engine accepts |
| 2026-10-25 | Definition versions are immutable rows claimed through a unique `(name, version)` index, retried on conflict; an unchanged resubmission returns the latest version | Optimistic concurrency without locks; a test removes the index and sees concurrent saves collide |
| 2026-10-25 | Connections hold headers and query params encrypted with AES-256-GCM, keyed by `ORCHALITE_SECRET_KEY`, with the connection name as associated data | Authenticated encryption detects tampering, and the name binding stops a ciphertext being copied onto another connection. Key rotation is not built yet; each value records a key id so a wrong key fails clearly |
| 2026-10-25 | A connection's credentials are only sent to URLs under its `baseUrl` | Otherwise a definition could point a stored credential at any host |
| 2026-10-25 | `when` is evaluated once; a skipped step skips everything downstream of it | Simple and predictable; join rules such as "run if any dependency succeeded" can come later if a use case needs them |
| 2026-10-25 | `forEach` runs items one at a time, capped at 1,000, each with its own idempotency key | Keeps A4 about control flow; parallel fan-out and fairness are B4 |
| 2026-10-25 | `mongo.findOne` and `mongo.upsert` take equality-only filters | The release watcher needs to read and write state; equality filters keep expression data from becoming query operators |
| 2026-10-25 | A local webhook inbox (`/inbox`) receives notifications | The alerting use cases can be tried and tested end to end without an external service |
| 2026-10-25 | `POST /workflow/run` takes `{ definition, input }` and returns `{ runId, steps: { <id>: { status, output } } }` | Separates a definition from one run's input, ahead of stored definitions in A4; the response mirrors the `steps.<id>.output` expression scope |
| 2026-10-25 | Run history as an append-only event log per run plus a summary rebuilt from it by a pure projection; the runner reports through hooks and knows nothing of storage | Starts B1's event-sourced model while runs still execute in the request; the RunStore port keeps a Cassandra or Kafka adapter possible in horizon 2 |
| 2026-10-25 | A run is recorded only once the engine accepts its definition and input; each run records its input with defaults and the stored version it came from | Rejected requests are not runs; the version link makes history meaningful as workflows change |
| 2026-10-25 | Outputs over 256 KB are stored as a preview; all history is kept (no TTL) | Bounded event size without a second store yet; retention can be added when it matters |
| 2026-10-25 | A canvas builder ships as a separate page next to the classic UI, storing plans through `/workflows` and keeping only drafts and layout in the browser | Built in parallel with phase A without touching engine code; one source of truth for definitions |
| 2026-10-31 | Run requests return `202` with a run id; `?wait=true` holds the request open by polling the run's state, and returns `200` or the failed step's `500` | Execution no longer depends on the request. The wait only reads state, so it keeps working once API and workers are separate processes |
| 2026-10-31 | `lastSeq` is the run's version: an append claims the next seq through the unique `(runId, seq)` index and retries on a collision; the summary is replaced only if its `lastSeq` is unchanged | Optimistic concurrency without locks, so any number of writers can share a run. A summary left behind by a crash catches up from the events on the next append |
| 2026-10-31 | The projection rejects any event its state machine does not allow from the current state | A stale writer or an engine bug fails loudly instead of quietly rewriting history |
| 2026-10-31 | The scheduler reads each run through `readRun`, which catches its summary up from the events before deciding anything | A process dying between the two writes left a stale summary, and the next scheduler repeated the event, was refused, and did so forever. The failover test caught it: repairing on append was not enough, because the append was what failed |
| 2026-10-31 | `step_runs` holds each unit of work and its full output; `run_events` stays the timeline. Workers write only rows, and the scheduler derives lifecycle events by comparing rows with the summary | Items and leases need atomic per-row updates that a single summary document would turn into contention. One author per run keeps the timeline simple, and comparing state makes every pass safe to repeat after a crash. This settles where large outputs live: in full on the row, as a preview in the event |
| 2026-10-31 | The scheduler is level-triggered and idempotent, so several can run at once | A crash or missed nudge only costs time; the next pass closes the gap. In-process nudges exist purely for latency |
| 2026-10-31 | The queue uses a visibility timeout: claiming moves `visibleAt` forward by the lease | Expiry needs no reaper, because a dead worker's job simply becomes visible again |
| 2026-10-31 | Each worker that takes a row raises its fencing token and can commit only under that value | A lease cannot stop a paused worker from waking up and writing. The check has to be at the write, not the claim |
| 2026-10-31 | A job holds only the row id | All state stays in one place, so losing or duplicating a job costs nothing and any queue can be swapped in |
| 2026-10-31 | BullMQ runs in manual fetch mode behind `StepQueue`; MongoDB stays the default (`ORCHALITE_QUEUE`) | The worker loop, leases and fencing stay the engine's own, so the two queues can be compared directly. BullMQ's retries and stalled limit stay out of the way, because the engine already counts both |
| 2026-10-31 | The contract only promises that a lost job comes back, not when | The MongoDB queue returns one exactly at the end of its lease. BullMQ needs a stalled check to notice, up to two intervals later. That is the real difference between a visibility timeout and a lock with a sweeper |
| 2026-10-31 | The scheduler re-enqueues active rows every 30 seconds | Redis can lose data that MongoDB would keep. Because rows are the truth and enqueueing is idempotent, a lost queue costs only time; a test flushes Redis mid-run and the run still finishes |
| 2026-10-31 | `delay` throws `SuspendTask`: the job comes back at the wake-up time with `ctx.resumed` set; the cap rises to 90 days | A wait is a timestamp in the database, surviving restarts and holding no worker |
| 2026-10-31 | The kill test runs compiled workers as real child processes and sends `SIGKILL` | An in-process stand-in cannot prove crash recovery (principle 3) |
| 2026-10-31 | Any error is retryable unless the task throws `TerminalTaskError`; expressions and invalid params are always terminal, and HTTP 4xx is terminal except 408, 425 and 429 | Retrying is the safe default for unknown failures; what cannot change on a retry should fail at once |
| 2026-10-31 | A step with no `retry` is tried once; every attempt has a timeout, 5 minutes by default | Retrying a side effect should be a decision in the definition, but a hung task must never hold a slot forever |
| 2026-10-31 | `DEAD_LETTERED` means a step meant to be retried ran out of attempts, or workers vanished 5 times holding it; a step with no policy that fails is just `FAILED` | Dead letters are the operator's list of work that might have succeeded. A crash does not use up a retry, but it cannot be unlimited: a step that kills its worker would loop forever |
| 2026-10-31 | A task's own side effects use `ctx.idempotencyKey`: `http.request` (writes) and `notify.webhook` send it as `Idempotency-Key`, and `mongo.insert` derives `_id` from it | Only the receiver can make a repeat harmless, so the engine's job is to hand it a key that never changes across retries and redeliveries |
| 2026-10-31 | A trigger's idempotency key is claimed through a unique index before the run is recorded, with a fingerprint of the request; reuse for something else is a `409`. Keys do not expire yet | A repeat that finds the key but no run finishes the job, so a crash between the two writes is safe |
| 2026-10-31 | Limits are enforced by admission, when the scheduler moves a row from `PENDING` to `QUEUED`, not by workers refusing jobs | Work that does not fit stays out of the queue, which is backpressure at the source, and it works the same for any queue |
| 2026-10-31 | Admission is one pass over all runs, taking one row per run in turn from a rotating start, with a window per run (16 by default) | A pass per run would hand each freed slot to whichever run just finished something, so a large run would keep them. The window keeps the queue short so a new run is never far from the front |
| 2026-10-31 | A retry's backoff holds its slot, while a stored wait does not | Retries would otherwise all come back at once past the limit. A stored wait does no work, and cannot be admitted again |
| 2026-10-31 | A workflow's `concurrency` limits steps in flight across its runs, not how many runs overlap | It is what the roadmap asked for. Limiting overlapping runs, with a policy for what happens to the extra ones, is still open |
| 2026-10-31 | Connection rate limits use GCRA, one timestamp per connection updated atomically; a limited step gives up its slot and returns when a call is allowed, using no attempt | No counters to reset and no window-edge bursts. Nothing happened, so it is not a failure |
| 2026-10-31 | A saga undoes finished steps that declare `compensate`, each after everything built on it; a failed undo stops the way back and ends the run `COMPENSATION_FAILED` | Order matters when one step built on another. Carrying on past a failed undo could undo things in a state nobody planned for, so it stops and asks for a person |
| 2026-10-31 | The step that failed is not undone, and `compensate` cannot be combined with `forEach` | A failed step is expected to have had no lasting effect, or to be safe to repeat. Undoing part of a fan-out needs its own design, and no use case needs it yet |
| 2026-10-31 | Undos retry 5 times by default, even where the step itself has no `retry` | A rollback that gives up leaves real inconsistency |
| 2026-10-31 | One scheduler leads through a lease in `engine_locks`; the others stand by. Everything it does stays safe to overlap | A lease cannot rule out two leaders for a moment, so it is not trusted for correctness. It makes limits exact and avoids duplicate work; idempotency keys keep overlaps harmless |
| 2026-10-31 | A cron run's idempotency key names its scheduled time; a trigger that missed several times fires once. Cron is UTC, with an optional seconds field | Moving the trigger on and starting the run cannot be atomic, and the key makes that safe. A burst of catch-up runs after an outage is rarely what anyone wants |
| 2026-10-31 | Webhook signatures are HMAC-SHA256 over `timestamp.rawBody`, compared in constant time, with 5 minutes of tolerance; secrets are encrypted at rest and a generated one is shown once | Signing the exact bytes received means re-serialising cannot break it or hide a change, and the timestamp limits replay. A repeated delivery id is one run |
| 2026-10-31 | `run_events` is the outbox, with a `published` flag behind a partial index; a relay publishes at-least-once to a webhook, with Kafka as a later adapter | The usual outbox exists to write a change and its event atomically. In an event log they are one insert, so no transaction is needed. Consumers deduplicate by `(runId, seq)` |
| 2026-10-31 | A run's trace id is a hash of its id, and the run's span id another; step spans name that as a remote parent, and the scheduler writes the run span at the end | Spans from separate processes join one trace with nothing passed between them, so a job only ever needs the row id |
| 2026-10-31 | One span per attempt rather than per step; logs are JSON lines with `runId`, `stepId` and `traceId`; neither carries params or outputs | Retries are what you need to see in a failure. Params can hold secrets, and logs travel further than the database |
| 2026-10-31 | Metrics use `prom-client`, with gauges read from the database at scrape time; a process with no API can expose them through `ORCHALITE_METRICS_PORT` | The lesson is in what to measure, not the text format. Reading depth at scrape time means it cannot drift |
| 2026-10-31 | Shutdown drains: no new work, running steps get a grace period (20 seconds), then are aborted and handed straight back, using no attempt | Deploys are routine and should not look like crashes, or make anything wait out a lease |
| 2026-10-31 | Cancelling skips what has not started and aborts what has, through a flag workers check every second; it does not run compensations | Cancel means stop. Whether to reverse finished work is a separate decision, and no use case has needed it yet |
| 2026-10-31 | Retrying a run deletes the rows that did not succeed and lets the scheduler plan them again, for `FAILED` and `CANCELLED` runs only; idempotency keys stay the same | Planning is already idempotent, so succeeded steps and forEach items stand with no extra code. A `COMPENSATED` run has been undone, so running its tail again would act on state that is gone. An unchanged key means a step that did take effect is not done twice |
| 2026-12-12 | A step stopped with its outcome unknown follows `onInterrupted`; one that reported an error follows `retry`, then `onFailure`. An interrupted step is paused unless it or its task says otherwise | A reported error means nothing happened. A timeout or crash means the request may have landed, and only the author knows if repeating it is safe. This changes B3, where a timeout was one more retryable error |
| 2026-12-12 | Tasks declare `onInterrupted` on the task object, as a value or a function of the step's params as written; `http.request` reruns reads and pauses writes | It is known when the definition is compiled, so the worker needs no extra read to decide |
| 2026-12-12 | A write with no response throws `OutcomeUnknownError` unless the request never left (connection refused, DNS) | The task's own network timeout is as unknown as the engine's, and retrying it under `retry` would be the duplicate this phase exists to stop |
| 2026-12-12 | A worker that finds a row still `RUNNING` treats it as interrupted, even though the worker before it may have died before calling the task | It cannot tell the two apart without a write per step, and pausing a step that never ran costs a click where rerunning one that did can cost a duplicate |
| 2026-12-12 | `PAUSED` holds no slot, lease or job, and has no time limit; the worker that pauses an abandoned row takes its fence | Nothing is running. The fence stops a stalled worker from committing over an operator's decision |
| 2026-12-12 | Operator actions are conditional updates of the row from `PAUSED`; the scheduler derives every lifecycle event from rows, and keeps paused runs on its list | Two operators cannot both act, and a crash mid-action leaves nothing to repair. The cost is one read of each paused run per tick |
| 2026-12-12 | A rerun with unchanged params keeps the idempotency key; changed params add a version suffix (`run:step:v2`), with a warning. Changed params are literal, apply to that row only and are schema-checked | The key identifies a request. A different request under the same key would be dropped or mixed up by a receiver that honours it |
| 2026-12-12 | Marking a step succeeded requires an output that fits the task's output schema | Later steps read it through expressions, and a wrong shape would fail them somewhere less obvious |
| 2026-12-12 | `final` is a flag on a failed step, carried in `StepFailed`, which `POST /runs/:id/retry` checks | Retry deletes failed rows, so the summary has to be what remembers |
| 2026-12-12 | `exclusive: { key, onOverlap: skip or queue }` on a definition allows one run at a time per name and key, and is off by default. There is no numeric limit and no `cancel` policy | Only the author knows whether overlap is safe. One at a time is what the use cases need, and `cancel` is the only policy that interrupts running work |
| 2026-12-12 | The lock is a `run_slots` document with the slot as its `_id`, not the leader lease | A lease can briefly have two holders. A unique index cannot |
| 2026-12-12 | The API records an exclusive run as `QUEUED` with its slot resolved from input; the scheduler takes the slot before planning steps, and frees it after the run's last event | The scheduler stays the one author of lifecycle events. Releasing after the event means a crash in between leaves a slot held by an ended run, which the next run to want it detects and frees |
| 2026-12-12 | The key can read `input` only, and must resolve to text, a number or a boolean of at most 200 characters | It is worked out before any step runs, and it becomes a document id |
| 2026-12-12 | Queued runs go oldest first by run id; a `skip` run that finds the slot free takes it without checking the queue | Run ids sort by start time. The two policies only mix across versions of one workflow, where strict order matters little |
| 2026-12-12 | A retried run of an exclusive workflow queues for its slot and is never skipped; the API refuses the retry with `409` while another run holds the slot | It has finished steps to keep. The check and the retry are not atomic, so the queue is what makes the race safe |
| 2026-12-12 | Why a step is waiting is worked out on read, from the rows and one count of work in flight; only a `WAITING` row's reason is stored | A stored reason costs a write per waiting step per pass and is stale at once. The cost moves to the reader, and there is no history of past reasons |
| 2026-12-12 | The limit check moved out of the scheduler into `Admission`, which both admission and `GET /runs/:id` use | One function decides and explains, so the explanation cannot say something the scheduler would not do |
| 2026-12-12 | A `scheduler` code was added to the agreed list, for a step with nothing in its way but the next pass | Without it such a step would have no answer, or a wrong one, for as long as a pass takes |
| 2026-12-12 | Data-flow problems are warnings on save, never rejections, and are not repeated when a run starts | Reading a missing field is not an error in JSONata, and the check cannot be sure for every schema. Rejecting would block workflows that run fine |
| 2026-12-12 | The check follows plain names only and treats any schema it does not fully understand as open | A wrong warning costs more trust than a missed one. No type-fit check and no inference for `transform`: both need type inference over JSONata |
| 2026-12-12 | Run summaries are stored with `minimize: false` | Mongoose dropped empty objects from the stored definition, so a step with `"payload": {}` lost a required param and its run failed. Found while testing C3; in phase B since the summary held the definition |
