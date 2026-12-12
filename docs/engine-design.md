# Engine design

Status: implemented · 2026-10-31

How a run gets from a request to its end, and what happens when things break
along the way. This covers roadmap stages B1 to B6. The decisions and the reasons
for them are in the decision log in [objective.md](objective.md).

## The parts

```mermaid
flowchart LR
    Client["Client, cron or webhook"]
    subgraph API["API process"]
        Svc["WorkflowService<br/>checks and records a run"]
    end
    subgraph Sched["Scheduler processes (one leads)"]
        S["Scheduler<br/>plans, admits, reports"]
        O["Outbox relay"]
        T["Cron"]
    end
    subgraph Work["Worker processes"]
        W["Worker slots<br/>claim, heartbeat, run, commit"]
    end
    subgraph DB["MongoDB"]
        Runs[("workflow_runs<br/>summary per run")]
        Events[("run_events<br/>timeline and outbox")]
        Rows[("step_runs<br/>one row per unit of work")]
        Q[("step_queue<br/>jobs under leases")]
    end

    Client -->|"202 + run id"| Svc
    Svc -->|RunStarted| Events
    Svc --> Runs
    S -->|reads| Rows
    S -->|lifecycle events| Events
    S -->|plans rows| Rows
    S -->|admits jobs| Q
    W -->|claims| Q
    W -->|"fenced commits"| Rows
    O -->|reads| Events
    T -->|starts runs| Svc
```

Any process can do all three jobs, and any can be killed at any time. No process
holds state that matters: everything needed to carry on is in the database.

The rule that keeps this simple is **workers write only rows, and the scheduler
writes the story**. A worker reports by updating its row. The scheduler compares
rows with the timeline and appends whatever is missing, so it is the one author
of a run's lifecycle.

## Life of a step

```mermaid
stateDiagram-v2
    [*] --> PENDING: planned, dependencies finished
    PENDING --> QUEUED: admitted, within limits
    QUEUED --> RUNNING: claimed, fence raised
    RUNNING --> SUCCEEDED
    RUNNING --> FAILED: terminal error, or no retry policy
    RUNNING --> DEAD_LETTERED: out of attempts, or workers kept vanishing
    RUNNING --> WAITING: retry backoff, stored wait, or rate limit
    WAITING --> RUNNING: claimed at notBefore
    RUNNING --> QUEUED: handed back during shutdown
    RUNNING --> RUNNING: lease ran out, another worker claimed it (onInterrupted is rerun)
    RUNNING --> PAUSED: outcome unknown, or failed with onFailure pause
    PAUSED --> PENDING: an operator reruns it
    PAUSED --> SUCCEEDED: an operator gives its output
    PAUSED --> FAILED: an operator marks it failed
    PAUSED --> CANCELLED: run cancelled
    RUNNING --> CANCELLED: run cancelled
    PENDING --> SKIPPED: earlier failure, or run cancelled
    QUEUED --> SKIPPED
    WAITING --> SKIPPED
```

Every change is a conditional update, so racing writers cannot corrupt a row.

## What each part does

**The scheduler** runs passes over active runs, on a timer and when nudged. Each
pass is level-triggered: it reads the current state and closes the gap.

1. Adds up any `forEach` step whose items have all finished.
2. Plans rows for steps whose dependencies have finished, evaluating `when` and
   `forEach`.
3. After a failure, skips everything that has not started.
4. Appends events for what the rows have done since the timeline last looked.
5. Admits pending work to the queue, within limits.
6. Ends the run once everything has finished.

Because each pass starts from state rather than from a message, a crash or a
missed nudge costs only time.

**A worker slot** loops: claim a job, take the row (raising its fence), renew the
lease while the task runs, then commit under that fence and acknowledge.

**The queue** only hands out row ids under a visibility timeout. Claiming moves a
job's `visibleAt` forward by the lease, so a job whose worker dies just becomes
visible again. Nothing needs to reap it. With `ORCHALITE_QUEUE=bullmq` the same
port runs on Redis, where a stalled check returns a dead worker's jobs instead,
up to two intervals after the lease.

## What happens when things break

| What breaks | What happens |
| --- | --- |
| Worker dies mid-step | Its renewals stop, the lease runs out, and another worker takes the job. What it does with it follows the step's `onInterrupted`: run it again under the same idempotency key, pause it, or fail it |
| Worker stalls and wakes up after being replaced | Its commit fails the fence check, so its result is dropped. It also aborts its task once it sees the lease is gone |
| Worker dies after commit, before acknowledging | The job comes back, finds the row finished, and is acknowledged |
| A step keeps killing its worker | After 5 lost deliveries it is dead-lettered instead of looping |
| Scheduler dies | Another takes the lease and carries on from state |
| Two schedulers lead for a moment | Harmless: row inserts are idempotent, events claim a unique seq, and cron runs have idempotency keys. Limits may overshoot briefly |
| Process dies between writing an event and its summary | The next append catches the summary up from the events |
| Process dies between queueing a job and marking the row | The next pass queues it again, which changes nothing |
| The queue loses its jobs (Redis without persistence) | The scheduler re-enqueues active rows every 30 seconds, and a job still there is unaffected |
| Client repeats a request | An `Idempotency-Key` returns the first run |
| Worker is deployed | It drains: no new work, a grace period for what is running, then hands back what is safe to repeat and pauses or fails the rest, by `onInterrupted` |
| A step times out, or a write's connection drops | Nobody knows if its effect happened, so it follows `onInterrupted` like a crash does |

What this does not give is exactly-once execution, because nothing can. A step can
run twice. The engine's part is a key that never changes across retries and
redeliveries; a side effect is exactly-once only if its receiver uses that key.
`http.request` and `notify.webhook` send it, `mongo.insert` derives ids from it,
and `mongo.upsert` is naturally repeatable.

## When the outcome is unknown

A failure comes in two kinds, and the engine handles them differently.

- The task **reported an error**: the request was refused, or the answer was a
  503. Nothing happened, so trying again is safe. This is what `retry` is for,
  and `onFailure` says what to do once the tries run out.
- The step was **interrupted**: it timed out, its worker died or shut down, or
  a write got no answer. The request may have landed. Fencing only protects the
  engine's own record, and the idempotency key only helps if the receiver uses
  it. So repeating is a decision, made by `onInterrupted`.

`onInterrupted` is `rerun`, `pause`, `fail` or `final`. A step's own setting
wins; otherwise its task answers, and a task that says nothing gets `pause`.
The built-in tasks answer for themselves: reads, transforms and the MongoDB
tasks are `rerun`, `http.request` is `rerun` for `GET` and `HEAD` and `pause`
for writes, and `notify.webhook` is `pause`. A task that cannot tell whether
its write landed throws `OutcomeUnknownError`, which is routed the same way; a
connection that was refused never left, so that stays an ordinary error.

```mermaid
sequenceDiagram
    autonumber
    participant W as Worker
    participant R as step_runs
    participant S as Scheduler
    participant O as Operator

    W->>R: charge times out: PAUSED, reason outcome_unknown
    Note over W: The job is acknowledged. A paused step holds no slot and no lease
    S->>S: StepPaused. Other branches carry on
    S->>S: nothing else can move: RunPaused
    O->>R: looks at the target, then acts: PAUSED to PENDING, SUCCEEDED or FAILED
    S->>S: paused rows changed: RunResumed, and the run carries on
```

A paused step waits for a person, with no time limit. Each action is one
conditional update from `PAUSED`, so two operators cannot both act.

| Action | What it does |
| --- | --- |
| Rerun | Back to `PENDING` with its tries starting over. The same params keep the idempotency key. Changed params are a different request, so the key gets a version suffix, and the API warns that this can repeat the effect |
| Mark succeeded | The operator supplies the output, checked against the task's output schema, and later steps read it |
| Mark failed | The run fails as usual and earlier steps are undone. The step itself is not, since nobody knows what there is to undo |

Changed params apply to that step row only and are literal values checked
against the task's schema. A `StepResolved` event records the action with the
old and new values. `final` marks a failure that `POST /runs/:id/retry`
refuses. When a worker pauses a step it finds abandoned, it takes the fence, so
the worker that had it cannot commit over an operator's decision.

The scheduler stays the only author of lifecycle events: it derives
`StepPaused`, `StepResumed`, `RunPaused` and `RunResumed` from the rows. A
paused run stays on its list, so a crash between an operator's row update and
anything else costs nothing.

## One run at a time

A workflow's `concurrency` limits steps, not runs, and cron fires on time
whether or not the last run has finished. Two overlapping `release-watcher`
runs would both read the stored version, and both notify. Idempotency keys do
not help, because each run has its own.

`exclusive: { key, onOverlap }` on a definition allows one run at a time per
workflow name and key. It is opt-in, because only the author knows whether
overlap is safe.

```mermaid
stateDiagram-v2
    [*] --> QUEUED: RunStarted, exclusive
    QUEUED --> RUNNING: slot taken (RunAdmitted)
    QUEUED --> QUEUED: slot held, onOverlap queue (RunBlocked)
    QUEUED --> SKIPPED: slot held, onOverlap skip (RunSkipped)
    QUEUED --> CANCELLING: cancelled while waiting
    RUNNING --> [*]: run ends, slot released
```

The lock is a document in `run_slots` whose `_id` is the slot, so the unique
index decides who gets in, however many schedulers try. The leader lease is not
used for this: two schedulers can hold it for a moment, and a lock that is
sometimes held twice is not a lock.

The API only records the run, with its slot resolved from the input. The
scheduler takes the slot before it plans any step, so it stays the only author
of lifecycle events.

| Case | What happens |
| --- | --- |
| Slot free | Runs that wait take it oldest first; a `skip` run takes it at once |
| Slot held, `skip` | The run ends `SKIPPED` with no steps, naming the holder |
| Slot held, `queue` | The run stays `QUEUED` and records who it waits for, once per holder |
| Scheduler dies after taking the slot | The next pass finds the run holds it already, and admits it |
| Scheduler dies after ending a run, before releasing | The next run to want the slot finds its holder ended, and frees it |
| The holder is paused | It keeps the slot. Runs behind it wait, and show which run blocks them |
| A failed run is retried | It needs the slot again: `409` if another run holds it, otherwise it queues. A retried run is never skipped, since it has work to keep |

`cancel` as an overlap policy is left out until a workflow needs it, because it
is the only one that interrupts running work.

## Why a step is not running

"Why is this not running?" is the question an operator asks most, and the
answer lives in the scheduler's head: a dependency, a limit, a backoff. Storing
a reason on every pass would be a write per waiting step per tick, and it would
be stale the moment it was written. So the reason is worked out on read.

`GET /runs/:id` adds `waiting: { code, message, until }` to each step of an
unfinished run that is not running. It reads the run's rows and one count of
work in flight, then asks the same `Admission` object the scheduler admits rows
with which limit, if any, blocks each pending row. Because admission and the
explanation are one function, they cannot drift apart.

| Row | Code |
| --- | --- |
| None yet, a dependency unfinished | `dependency` |
| None yet, dependencies finished | `scheduler` |
| `PENDING`, a limit is full | `step_limit`, `workflow_limit`, `task_limit` or `run_window` |
| `PENDING`, nothing in the way | `scheduler` |
| `QUEUED` | `no_worker` |
| `WAITING` | `retry_backoff`, `rate_limit` or `task_wait`, from `waitReason` |
| `PAUSED` | `paused` |
| Any, in a `QUEUED` run | `run_blocked` |

The one thing stored is `waitReason`, set by the update that already moves a
row to `WAITING`, because the three kinds of wait look alike afterwards. A
`forEach` step sums up its items.

What this does not give: a history of past reasons, or an answer that is still
true a moment later. `no_worker` cannot tell workers that are busy from workers
that are gone, since the engine keeps no list of workers.

## Data-flow warnings

A definition is rejected for what is certainly wrong: an expression that does
not parse, a step read without depending on it, undeclared input. A read of a
field that does not exist is not in that list, because in JSONata it is not an
error. It yields nothing, and the workflow runs on with a missing value. So it
is reported as a warning when the workflow is saved, and never rejected.

The walk that finds which steps an expression reads also collects the plain
names that follow `steps.<id>.output`. Each path is then walked through the
output schema of that step's task:

- An object that names its fields and allows no others is closed: a missing
  field is a warning that lists the fields it has.
- A string, number, boolean or null has no fields, so reading one warns.
- An array is looked through to its items, as a JSONata path maps over it.
  That also makes a `forEach` step, whose output is a list, need no special
  case.
- A union warns only when no branch can hold the field.
- Anything else is open, and the walk stops without a word: no schema, an
  object with no named fields or with extra ones allowed, `$ref`, `allOf`.

The path stops at the first step that is not a plain name, such as a function
or a wildcard, since the shape past it is not known. Filters and indexes keep
the shape, so the walk goes through them.

What this does not do: check that a value's type fits the param it goes into,
or work out the output of `transform` from its expression. Both need type
inference over JSONata, which is a much larger job than following names. A
check that guesses would warn about correct workflows, and a warning people
learn to ignore is worse than none.

## Failure and rollback

```mermaid
sequenceDiagram
    autonumber
    participant S as Scheduler
    participant W as Worker
    participant R as step_runs

    W->>R: charge fails (retryable)
    W->>R: WAITING, notBefore = now + backoff
    Note over W: The job is released until then, and the slot is free
    W->>R: fails again, out of attempts: DEAD_LETTERED
    S->>S: failure seen, skip what has not started
    S->>S: running steps finish, then RunCompensating
    S->>R: plan undo of the latest finished step
    W->>R: undo succeeds
    S->>R: plan undo of the step before it
    W->>R: undo succeeds
    S->>S: RunCompensated
```

A step is only undone after everything built on it. If an undo gives up, the way
back stops and the run ends `COMPENSATION_FAILED`, for a person to look at.

## Fairness and backpressure

Limits are enforced at admission, the move from `PENDING` to `QUEUED`:

- `concurrency` on a `forEach` step, and on a workflow across its runs
- `ORCHALITE_TASK_LIMITS` across all runs
- `ORCHALITE_RUN_WINDOW` for each run

What does not fit stays `PENDING`, so the queue stays short however large a
fan-out is, and a new run is never far from the front. Admission goes over all
runs, one row each in turn, starting from a different run each pass, so freed
slots are shared rather than kept by whichever run just finished something.

Connection rate limits apply when a task looks up its connection. A limited step
gives up its slot and returns once a call is allowed, using no attempt.

## Seeing what happened

| Signal | Where | Use it for |
| --- | --- | --- |
| Timeline | `GET /runs/:id/events` | The full story of one run |
| Traces | `ORCHALITE_TRACES` | One trace per run, one span per attempt, across processes. The trace id is derived from the run id, so nothing is passed between processes |
| Logs | JSON lines on stdout | Filter by `runId`, `stepId` or `traceId` |
| Metrics | `GET /metrics` | `orchalite_queue_depth`, `orchalite_step_duration_seconds`, `orchalite_step_attempts_total`, `orchalite_runs_ended_total`, `orchalite_runs_active` |

Params and outputs are kept out of logs and traces, because they can hold secrets.

## Testing

Failure claims are tested by causing the failure (principle 3):

| Claim | Test |
| --- | --- |
| A killed worker's step finishes elsewhere | `engine/worker-crash.e2e.spec.ts`: `SIGKILL` to a compiled worker process mid-step |
| A stored wait survives a worker restart | `engine/worker-crash.e2e.spec.ts` |
| A stale worker cannot overwrite a newer one | `engine/engine.spec.ts`, "fencing" |
| A step that fails twice has its effect once | `engine/failure-semantics.e2e.spec.ts`: a server that fails after doing the work |
| A 1,000-item fan-out respects its limit and starves nobody | `engine/fan-out.e2e.spec.ts` |
| A webhook automation rolls back | `triggers/triggers.e2e.spec.ts` |
| Cron survives losing its leader | `engine/leader.e2e.spec.ts`: `SIGKILL` to the leading scheduler process |
| A run can be diagnosed from telemetry | `telemetry/operability.e2e.spec.ts` |
| Shutdown drains, and hands back what outlasts it | `telemetry/operability.e2e.spec.ts`: `SIGTERM` to a worker process |
| The whole engine works on BullMQ, through a killed worker and a flushed Redis | `engine/bullmq.e2e.spec.ts` |
| All queue adapters behave the same | `engine/step-queue.spec.ts` |
