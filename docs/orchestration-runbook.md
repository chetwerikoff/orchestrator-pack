# Orchestration runbook

This is the shared, model-neutral operating guide for supervised work in
`orchestrator-pack`. The live GitHub Issue is the task specification. `AGENTS.md`,
current repository/GitHub state, installed version-matched Orca guidance, and the
owners named below remain authoritative.

## Mandatory read order

Before acting as an orchestrator or manager:

1. Read live `AGENTS.md`.
2. Read this runbook.
3. Read the binding live Issue/task.
4. Read task-authoring/tiering policy when creating or revising an Issue.
5. When Orca is involved, read the installed version-matched Orca orchestration guide.
6. Re-read the exact current assignment/runtime/PR/CI/review facts immediately before effects.

Workers follow the `## Worker lifecycle` section before their first side effect.

## Roles and completion

### Orchestrator

The orchestrator owns top-level ambiguity, recovery, reassignment, termination, and
architect/operator escalation. It acts from authoritative state and never infers
completion from prose, terminal appearance, process existence, or silence.

### Manager

A manager owns the complete manager workflow, not one LLM turn. Child
author/reviewer/lens completion never settles the parent manager Task.

Create-Issue procedure is owned by `.cursor/skills/create-issue-draft/SKILL.md`.
Execute-Issue multi-turn procedure is owned by
`docs/chatgpt-task-execution-runbook.md`; one-turn Browser-GPT mechanics are owned by
`docs/browser-gpt-turn-runbook.md`.

For manager-controlled Browser-GPT implementation, after settled review
the same manager Dispatch remains nonterminal. Required scenario-bearing smoke
continues in that Dispatch under phase `smoke` (`execute:smoke`); no smoke worker,
new work class, or smoke supervisor is created. The manager resolves the exact
Issue-bound PR/current head H with tracked `scripts/gh`, runs the Issue plan in one
temporary detached Git worktree at H, publishes with `worker-smoke-run publish`,
removes only that worktree, and confirms its canonical `origin/main` worktree is
unchanged (procedure:
`### Worker smoke`). The orchestrator does not wait for scheduler `ready_for_review`.
A proved assertion FAIL enters the existing fixer continuation and an explicit smoke
on the corrected head without reopening the settled pack-review stage.

The manager starts pack review with
`npm run --silent pack-gpt-review -- --project <PROJECT_ID> --session-id <MANAGER_SESSION_ID> --pr-number <PR_NUMBER>`
when it will park on the existing review-completion notification. The session id is the exact
already-owned supervised session identity, never inferred from branch/worktree/title/PID. If no
such binding is available, omit `--session-id` and use the [Long-review recipe](#long-review-recipe)
to consume its terminal result; do not wait for an unbound `workerNotification`.
The manager never manufactures scheduler, WorkerStatus, WorkerReport, or review-candidate state.

### Worker

A worker owns one bounded implementation through scoped changes, local verification,
PR/head publication, required CI, required pack review, review fixes, required smoke
run by the worker itself on its PR checkout, and truthful completion. Detailed obligations live in
`## Worker lifecycle`; do not restate them elsewhere.

### Reconciler

The reconciler returns only:

```text
noop | continue | orchestrator_required
```

It never sends `worker_done`, never terminates a live attempt, and never becomes a
second sender.

### Architect

The architect is a one-shot architecture/specification role. It is not a fleet
observer, scheduler, retry service, or recovery daemon.

## Executor profiles by role, tier, and smoke complexity

`scripts/executor-profile-policy.ts` is the sole semantic owner of executor
selection, validation, translation, route admission, and refusal semantics. Resolve
one profile immediately before new work:

```text
manager -> manager profile
T1 worker -> T1 profile
T2 worker -> T2 profile
T3 worker -> T3 profile
merge Task -> merge profile (default OpenCode / openai/gpt-6-luna / medium)
routine smoke -> routine-smoke profile
complex smoke -> complex-smoke profile
```

Tracked profile names follow one pattern:
`PACK_EXECUTOR_{MANAGER|T1|T2|T3|MERGE|SMOKE_ROUTINE|SMOKE_COMPLEX}_{AGENT|MODEL|EFFORT}`.
Concrete model/effort values remain operator-local and never enter tracked task or
PR metadata.

Supported executor families are Cursor, OpenCode, and Claude Code. Admission
must prove the selected model/effort route through the policy owner and fail
closed with the closed vocabulary:

```text
executor_route_unavailable
executor_effort_channel_unavailable
executor_route_mismatch
```

`executor_route_mismatch` is task-only. Do not add a fallback family, compatibility
token, second registry, heuristic selector, or silently drop effort. Firefighter
work reuses the routine/complex smoke profiles.

### Supervised Task launch assistant

The canonical composition point for supervised manager/T1/T2/T3 starts is
`scripts/pr2-foundation/supervised-task-launch-assistant.ts`. It owns internal
double-null timing, selector resolution, ff-only refresh steps, structured envelopes,
and provider-recovery internals. Agents preserve only the obligations below.

Before effects, pass the assistant's repository/runtime/profile preflight. A fresh
worktree must have supported setup proof **and be clean after setup**; a reused
worktree must have supported reuse proof. T1/T2/T3 reuse of a dirty existing
worktree requires the exact current Issue-owned predecessor assignment plus
native terminal/gone Dispatch and matching producer worktree ID, a unique
non-default Git branch and unchanged HEAD/status. A fresh continuation Task
may differ from the predecessor Task; the old assignment's Dispatch remains
the exact ownership anchor. Reuse does not fetch or mutate local bytes.
For manager continuation, the exact Run/Task and caller-supplied
worktree selector must identify one manager-local non-main branch owned by exactly
one worktree. A clean ancestor can follow the assistant's ff-only `origin/main`
refresh. An existing dirty checkout requires native exact Run/Task
membership, a current orchestrator-role predecessor assignment, and its
terminal/gone producer witness matching the selected worktree; a PR alone
does not grant permission to touch another Task's uncommitted bytes. Clean
non-ancestor PR/HEAD reuse remains distinct. Recheck unchanged status
bytes, branch and HEAD, and do not refresh dirty worktrees.
Fresh manager worktrees
must be clean. Never reset, stash, rebase, merge, force-repair, replace the
worktree, or mutate the shared primary checkout as recovery.

It is a continuation-safe launch assistant, not a lifecycle authority. It owns
only the shared mechanical sequence: Node/repository preflight; the production
profile/route admission edge; manager Run/Task admission; supported worktree
setup/reuse proof; at most one fresh RuntimeAdapter-created internal terminal;
fresh-start Dispatch admission; launch timing/diagnostics; and the call to the
existing supervised-start boundary. For numbered non-merge launches the one
persisted claim is an owner-bearing launch intent in the existing assignment
store, keyed by selected project, Issue and assignment role, exclusive across
roles of the same Issue. It records the derived name and actual observed path,
Task and available mutation request ID. Store transitions use the existing
crash-recoverable lock; ten attempts with 200ms linear backoff allow up to nine
seconds of waiting for an incumbent claim. Only a proven-dead owner permits
takeover; successful assignment publication consumes the intent atomically.
The optional top-level field is not an assignment row. Older binaries can read
the assignments but can drop the intent when rewriting the store; lost intent
is not evidence of native absence, and continuation still requires exact native
correlation. There is no second store, lock service, queue, WorkerReport/WorkerStatus
or scheduler.

The supported `--worktree` CLI selects and validates the existing
`exact_terminal_worktree` executor route before effects, rather than silently
defaulting Cursor to `provider_new_top_level`. For new
`--worktree-name` starts, an atomic provider call cannot witness fresh-tree
cleanliness before it dispatches input. The assistant therefore selects the
already admitted exact-terminal split setup path: complete the setup hook,
observe clean Git status, then spawn and invoke supervised start.
Explicit provider-mode requests without a native pre-dispatch clean witness
fail closed; a post-start receipt is not an equivalent witness.

The calling shell first exports the matching stable profile names. The profile
checkpoint validates the closed executor family, the Cursor/OpenCode model catalog
or Claude Code's closed model IDs, model/effort request channels, caller `startMode`
when present, and child inheritance before any manager Task or runtime effect.
Claude Code uses native `claude --help` to prove `--model` and `--effort` on the
installed CLI; it has no model catalog command or context selector. The assistant
admits Claude only on the exact-terminal route and, before supervised start,
reads the bound native terminal command and screen footer to confirm the running
Claude Code model and effort against the requested profile. Neither a constructed
argv nor generic terminal liveness suffices. New and `--existing-terminal` manager
routes apply the same check. The returned admitted route is attempt state: later
recovery reuses it and never re-reads mutable live profile values.

Invoke through the canonical wrapper under the Node major declared in `scripts/toolchain/node-version.json`. For numbered non-merge launches, the exact
Task title key is `opk:<project>#<issue>:<role>` (manager = orchestrator, T1–T3
= worker). The derived unsuffixed worktree name is
`opk-<project>-<issue>-<role>`; omit `--worktree-name` or supply that exact
name. Other names refuse before allocation. An explicit `--worktree` remains
a separate, proven-reuse target and must pass existing validation. Unnumbered
and merge routes keep their existing selector contract.

T1–T3 — canonical numbered worker launch:

```bash
node --experimental-strip-types scripts/lib/Invoke-TypeScriptCli.ts \
  --script scripts/pr2-foundation/supervised-task-launch-assistant.ts -- \
  --repository <owner/repo> --work-class <t1|t2|t3> --issue-number <N> \
  --task <task-id> --base-branch <base-ref>
```

Manager with an existing Task uses `--work-class manager --run <run-id> --task
<task-id> --worktree <worktree-selector>`. Numbered manager creation uses
`--work-class manager --run <run-id> --issue-number <N> --manager-brief
<caller-serialized-brief> --base-branch origin/main` (derived name omitted).
Unnumbered manager creation still supplies `--worktree-name <name>`.

For Issue #2754, an explicit **one-at-a-time, operator-serialized**
`--worktree` restore/switch may reuse the *same* Task or a new Task only
after both early and final admission correlate the old terminal Dispatch,
Issue/Run/old-and-new Task, assignment and exact worktree, a complete
unscoped native `orca terminal list` census through
`listWorkersAsync({workspace: selectedPath})` with
`truncated=false`, exact integer `totalCount` and **zero target rows**
(including idle/exited/pinned), plus two successful empty Linux /proc
CWD/descendant scans through `collectProcessEvidence`. These read-only
snapshots do not establish atomic one-live-writer or full agent-PID/CWD
coverage; simultaneous restorers of the same worktree are **unsupported**.
For any ambiguous prior effect, stop and reconcile exact native Dispatch and
terminal identities with the coordinator; never automatically clear the dirty
checkout or assume a failed attempt had no side effects. An ordinary fresh launch does **not** run native prune: selected-repository
`git worktree list --porcelain` must show a single exact vanished temporary
registration matching the operator-selected name, with an available parent,
and `git worktree prune --dry-run --verbose --expire=now` must identify
only its exact Git-admin record before native prune. Any other prunable row,
unavailable mount or ambiguous preview refuses for explicit operator inspection
and locking/restoration of retained worktrees; Git-native manual repair is
preferred to destructive guessing. See
[operator commands](target_repo_setup.md#operator-serialized-quiescent-dirty-worktree-handover-issue-2754).

The existing scoped `supervised-worker-start.ts stop-external` CLI (syntax in
`docs/target_repo_setup.md`) provides fresh-instance **read-only** exact
Issue/Run/Task/assignment/Dispatch/worktree/terminal-generation admission.
It currently returns `unsupported` or `stop_unknown` with the supported
coordinator/operator remedy: no installed generation-safe close plus same-Dispatch
abandon has been proven, so this CLI does **not** claim or effect `stopped`.
An externally bound stop must re-verify terminal handle **and generation**,
Issue, Task, Run, assignment, Dispatch and worktree. Where the installed Orca
producer supports both exact effects, close the exact pane, abandon its
exact Dispatch, and independently read back terminal absence and same-Dispatch
termination. Unsupported/partial/unknown close or missing read-back is never
`stopped`, and a worktree-wide kill is forbidden. No new public stop RPC or
guessed native abandon command is authorized.

B5 hook installation for the selected manager worktree is family-based:
`workClass=manager` **and not Claude** installs B5; a resolved Claude-family
manager local route must be unguarded. On reuse the previous B5 remains
effective through *final* native Dispatch/assignment/quiescence admission:
only after that check succeeds and immediately before Claude's spawn may the
exact recorded original `core.hooksPath` and guard keys be restored. A
refused admission leaves the old manager guard intact; ambiguous restoration
also refuses.
Independent sibling managers retain their own effective guards and original
hook chains. B5 proofs remain disposable per-push; verified parent
`uv.lock` enables `uv export --frozen --offline` and isolated hash-locked
`uv run` without `--offline`, with uv/network failure reported for a push
retry, not false authorization. OpenCode task/smoke requires a validated
absolute `PACK_EXECUTOR_OPENCODE_BIN` for all probes, overlay and spawn.
Inherited Bash permissions remain in place; terminal launcher containment
denies are appended for codex, codex exec, agent-launch and bsk command-text patterns,
including common environment-prefix, subshell and path-prefixed forms. This
does not establish shell-parser behavior for quoting or encoding obfuscation,
which remains unsupported native evidence. Synthetic permission maps cannot
substitute for installed native-effect observation.

The B5 structural declaration-only exception (AC15) remains **disabled**
until an administrator positively verifies the effective required current-head
`PR scope guard` on `main` (including missing/red/stale ordinary-merge
refusal), or an equivalent existing mandatory pack-owned merge authority.
An optional CI check is insufficient. Until then use canonical
producer-generated declarations and the existing authorized worker/PR path,
without hook-time GitHub reads or new content validators.

Launch/status/`nextAction` handling is owned once in `## Deterministic reconciliation`.

## Supervised initial delivery and WorkerAssignment

Supervised starts finish through
`scripts/pr2-foundation/supervised-worker-start.ts::runSupervisedWorkerStart`.
Publish a local WorkerAssignment only after Orca returns a proven `ready` receipt
with both Task and Dispatch identity. Failed, malformed, or outcome-unknown startup
does not publish a successful assignment. After reboot, an adapter-unresolved
predecessor is replaceable only through the exact fenced Task/Dispatch native
terminal-state plus worker-absent witness; the previous terminal must not be
reused. A failed/abandoned Dispatch on the same Task may pass both assistant
observations only while its exact local assignment still matches. Live and
unknown workers remain protected; the reconciliation module is not a CLI or a
substitute for this start admission.

When a manager starts before an Issue exists, store the assignment by its canonical
Task/Dispatch deliverable identity and attach the positive Issue later to that same
record. Recognized `issue-<N>` stores migrate only through the existing assignment
store path; never create an alias, dual lookup, or second writer.

`scripts/lib/worker-assignment-store.ts` owns durable record fields and
dead-observation mechanics. Agent-facing publication, migration, and exact-binding
rules stay here; the field inventory does not.

## Exact local runtime binding

Runtime effects require the registered RuntimeAdapter to resolve the current
assignment to an exact adapter-produced `{runtime,id,generation}` identity in
memory. Missing, stale, ambiguous, remote/not-applicable, unsupported, reused, or
mismatched evidence fails closed and performs no routine effect.

Never authorize effects from PR/session/title/path/pane/PID heuristics or a stale
handle. Re-read the exact current runtime identity before each effect.

## S1 — single observation authority

`scripts/pr2-foundation/fleet-observer.ts` is the only S1 observer. Do not add
another observer, idle detector, pane debounce, or monitor. The only exception is
the advisory fleet alarm in `docs/fleet-alarm.md`, which may wake the coordinator
but never authorizes unit effects.

Process, pane, spinner, heartbeat, or process existence is not progress or completion
evidence.

## S1 continuity across bounded scheduler children

`scripts/pr2-foundation/fleet-observer.ts` and `scheduler.ts` own S1 snapshot,
activation-lineage, classification, and continuity mechanics. Agents do not
reconstruct or persist those mechanics elsewhere. Each bounded child still re-reads
current assignments and current adapter identities before any effect.

## S2 — single routine continuation actuator

`scripts/pr2-foundation/fleet-nudge-actuator.ts` is the only routine continuation
sender. Its stores own episode, budget, claim, gate, and journal mechanics.

Do not dual-send through Orca mail or another transport. `dispatch_unknown` is
uncertain and never authorizes automatic resend or alternate transport.

## Bound-run inbox drain and acknowledgement

At each guarded lifecycle boundary, drain the exact bound Run through
`RuntimeAdapter.checkInbox` until authoritative empty or the existing deadline.
Process every message in one Delivery before acknowledging it. If any message
fails, do not acknowledge the Delivery and do not advance.

Exactly one acknowledgement is issued per Delivery, never per message. Missing,
malformed, foreign, unsupported, ambiguous, duplicate/concurrent-ack, or
deadline-exhausted evidence is not empty and never authorizes resend.

Role obligations are mandatory:

- **Manager:** drain before starting or claiming the next authoring/review round, immediately before manager `worker_done`, and immediately before ending a turn without `worker_done`.
- **Worker:** drain immediately before worker `worker_done` and before emitting a blocker/escalation that hands control upward.
- **Coordinator / flow-manager / orchestrator acting on the bound Run:** drain before issuing a reply, ruling, escalation decision, or dispatch, and again before reporting its own turn complete.

Supervised agents do not emit `type: heartbeat` / `subject: alive` control chatter merely to assert liveness.
A supervised agent with no actionable report sends nothing.
A supervised manager emits `worker_done --outcome succeeded` exactly once, and only after acceptance satisfies its existing whole-task completion contract.
`recoverable`, `external_pause`, and `contract_defect` never complete or settle the parent task.
A manager sends `worker_done --outcome failed` only after a direct coordinator/operator cancellation message, never because a repository-owned check refused or paused work.
S1 remains the sole liveness observer.

## Create-Issue GitHub completion

For create-Issue author/reviewer/lens work, workflow completion is determined
from the live GitHub Issue state defined by
`.cursor/skills/create-issue-draft/SKILL.md`. A published revision-named
review comment can complete its review turn even while a Browser-GPT transport
envelope is still pending; conversely a terminal child/envelope without the
required GitHub comment does not satisfy create-Issue review or acceptance.

Do not add a second create-Issue completion store or workflow-specific
transport authority. Transport uncertainty follows the shared no-blind-resend
and same-invocation recovery contract in `docs/browser-gpt-turn-runbook.md`.

## Scheduler inbox reconciliation

The existing scheduler tick owns orchestration-mail reconciliation and
dispatch-terminal mail. `scripts/cursor-unsent-composer-submit.ts` owns composer
classification, pointer submission, render timing, and unread-episode mechanics;
agents do not reproduce them.

After each successful or ambiguous repository-governed `orchestration send` or
`reply`, run exactly one companion action:

```text
node --experimental-strip-types scripts/cursor-unsent-composer-submit.ts \
  --delivery --message-id <exact-message-id>
```

For blocking `ask`, run the companion action after the bounded initial wait returns
the committed message id, then resume the same ask through Orca's returned recovery
action. If the sender cannot prove one exact message and recipient, leave the
composer untouched and report the delivery for orchestrator handling. Do not create
a second question, alternate transport, or blind resend.

## Scheduler phases

Phase 1 is `S1 observation -> deterministic reconciliation -> existing S2 when
admitted -> durable orchestrator_required handoff when reasoning is required`.

Phase 2 starts review only from the existing `liveCandidates()` path for
`ready_for_review` workers with PR/head binding. Managers and pre-handoff workers are
not widened into that candidate set.

`scripts/lib/orchestrator-side-process-supervisor.ts` owns bounded scheduler-child
cadence and stall/restart mechanics. Do not replace it with another daemon, timer,
watcher, or watchdog.

The scheduler does not start, observe, or reconcile smoke. The PR owner executes a
required scenario-bearing plan itself; the managed path keeps the same execute-Issue
manager and its bounded temporary detached checkout. No replacement poller or queue
exists.

## Durable `orchestrator_required` handoff

`scripts/pr2-foundation/fleet-reconciliation-handoff.ts` owns
`fleet-reconciliation-handoff/v1` shape and persistence mechanics. It is latest-state
evidence, not a queue or lifecycle authority.

The orchestrator/operator reads the latest handoff before treating fleet silence as
healthy. A required handoff commit/read-back failure makes the scheduler tick
non-success; there is no fallback notification transport.

## Deterministic reconciliation

Reconciliation returns only `noop | continue | orchestrator_required`. `continue`
goes only through the existing S2; unresolved or ambiguous effects go to
`orchestrator_required`.

Only the merge agent updates a branch from `origin/main`, once, immediately before
merge. Workers and coordinators never merge `main` merely to clear BEHIND.

A new manual review
`npm run --silent pack-gpt-review -- --project <PROJECT_ID> [--session-id <SESSION_ID>] --pr-number <PR_NUMBER> [--reviewer <gpt|claude|codex>]`
starts only when review-independent required CI is green on the exact current head;
`orchestrator-pack/pack-review` itself is excluded from that check. A supervised caller that will
park on completion supplies its exact owned session id; an unbound caller omits the option.
Both use the [Long-review recipe](#long-review-recipe), including delivery-only resumes.
The historical `pack-gpt-review` command name does not imply GPT. Reviewer
authority is selected once per newly admitted run: validated explicit `--reviewer`
> explicit nonempty `PACK_REVIEW_BOUND_REVIEWER` > valid saved preference
> legacy `PACK_REVIEWER`. A malformed selected tier fails closed; an invalid
persistent preference cannot silently fall through to the legacy environment.
The chosen reviewer and source remain frozen through native/GPT child launch.

Run read-back and the GitHub review body separately expose the selected reviewer
and selection source versus the reviewer and execution run that actually produced
the accepted verdict. A conflict-free carry-over has no new reviewer invocation;
if the source provenance is not provable, report `unrecorded` rather than
crediting the current selection. For a known journaled-verdict delivery-only
resume, missing config root or invalid present persistent preference is a
repair-and-retry blocker even under an explicit override: do not republish, change
the old provenance, or invoke a new reviewer. Required-status contexts,
descriptions, round caps, CI, and settlement criteria remain unchanged.

For a frozen three-source review round, 3/3 settles normally. After the existing
stale/grace threshold, 2/3 may settle once as
`Sources: 2/3 (degraded after timeout)`; fewer than two usable sources stays
incomplete.

The coordinator/task dispatch may supply `--blocked-on-json <json>` only when
it authoritatively asserts that the named external dependency predicate is the
active unsatisfied blocker for that exact manager invocation. The supplied
object is a task invariant, not manager-discovered state. It is exactly one of
`{ issue: <positive integer>, condition: "issue_closed", evidence: <non-empty> }`
or `{ pr: <positive integer>, condition: "pr_merged", evidence: <non-empty> }`.
Manager code validates this input and projects it to
`external_pause(external:waiting_on_issue|external:waiting_on_pr)`; the
`pause.resume_when` predicate keeps the same selector and condition and
`pause.evidence` keeps the supplied evidence. Never manufacture that dependency
identity, predicate, evidence, or causality from `cause`, `blocker`, prose,
the managed Issue number, reverse search, guessed PR linkage, or a null action.

On `recoverable` execute the returned `nextAction.argv` once. If the next
result recommends a byte-identical argv, do not execute it again: send one
`escalation` naming the producer and continue independent plan items. On
`contract_defect` send one `escalation` naming the producer and continue
independent plan items. On `external_pause` send one `escalation` with its
`remedy` and continue independent plan items. Before ending a turn without
`worker_done`, drain the inbox. Never send `worker_done --outcome failed` for
any of these. Do not synthesize the refused effect through another tool.

For `external_pause` and `contract_defect`, use
`orca orchestration send --type escalation --thread-id <escalation-id>`.
Derive `escalation-id` deterministically from
`(issue, stage, cause, resume_when)`; the receiver treats the same thread id as
the same escalation. Keep no sender-side send record. If the escalation send
itself fails, retry it exactly once, then continue every independent plan item
and perform the required non-blocking inbox drain before ending the turn without
`worker_done`.

A live Dispatch whose most recent manager message is that escalation is a
**paused unit** while `worker-show` remains non-terminal. The coordinator
identifies it from the Run inbox plus that non-terminal `worker-show` state and
must not re-dispatch the same argv into it. On each existing coordinator wake or
restart, re-read only the typed `resume_when` condition through tracked
`scripts/gh`: `issue_closed` is satisfied only by the named Issue
`state=closed`; `pr_merged` only by the named PR `merged=true`; and
`{ coordinator: true }` means the existing coordinator owns clearing the named dependency and sending the
continuation to the same Dispatch. Legacy `{ operator: true }` is input compatibility only and is normalized
in memory to `{ coordinator: true }`; `issue_closed` and `pr_merged` are unchanged. Until a separate coordinator
sweep/wake change lands, resumption occurs only on existing coordinator wakes; that is a latency limitation,
not permission to settle the Task.

Dispatch/re-dispatch payloads contain role plus task invariants only. Procedure
comes from the current CLI `--help` and returned `nextAction`; do not re-paste
the create-Issue skill or runbooks into repeated dispatches. Browser-GPT
`TerminalEnvelope` remains a separate transport and is unchanged. This
contract adds no watcher, polling daemon, queue, lease, parking store,
acknowledgement protocol, prose parser, reverse dependency lookup, epoch,
fingerprint record, or second persistent coordinator mechanism.

## Manager report and completion authority (Issue #2618)

This is the canonical pack-owned manager report/completion rule for an existing Task/Dispatch, not an Orca provider implementation. An Orca `worker_report outcome=failed` is a **terminal provider-side report**, unlike `orca orchestration send --type escalation`, which parks a still-live Dispatch **nonterminally**. Manager `worker_done --outcome failed` is also terminal completion, not a recovery signal. `scripts/orca-runtime/task-adapter.ts::parseOrcaWorkerShowResult` and `normalizedWorkerLifecycle` only consume/normalize Orca `worker-show`; `scripts/pack-worker-report.ts` writes the separate pack WorkerReport store, not Orca `worker_report` or capability revocation.

The [#2618 architect brief](https://github.com/chetwerikoff/orchestrator-pack/issues/2618) reports an incident during [#2607](https://github.com/chetwerikoff/orchestrator-pack/issues/2607): Run `run_7a42800c6796`, Task `task_314a313d7d60`, manager terminal `term_c762140f-20ae-40c9-9e56-b19a75c8887c`, original Dispatch `ctx_7309a8fba5ed`, and `worker_report` message `msg_50a5388d2320` with `outcome=failed` at `2026-10-15T10:54:34.874Z`, followed by reported Dispatch `failed` / `capability_revoked_at` at `2026-10-15T10:54:34.875Z` and a later `consumer_fenced` response. This **reported 1 ms correlation is not an independently replayed event or established causation**. The installed-version Orca report handler, precise revocation sequence and subsequent `check`/`report`/`heartbeat` error schema remain unverified. A possible clearer provider next-call reason, such as `dispatch_failed_by_own_report`, is an **external provider/architect investigation**, not a pack deliverable or established CLI behavior.

For a manager whose original Dispatch is still live, retain the existing exclusive boundary outcome and send owners:

1. **First executable `recoverable`:** execute the validated, distinct `nextAction.argv` **exactly once**, then re-evaluate through existing reconciliation/fixer/CI flow. A no-patch GPT response with a lawful next action is recoverable, **not** mandatory escalation or terminal failure. Boundary classification never authorizes another GPT send; execute-Issue sends still require their send/no-resend/final-revalidation gates.
2. **Actionable red CI, missing patch or fixer failure:** continue through the already-authorized CI/fixer/PR workflow and its GPT gates where permitted. These symptoms alone establish neither `external_pause` nor `contract_defect`, cancellation or Task terminality.
3. **Consecutive byte-identical `nextAction.argv` or actual `contract_defect`:** do not execute the repeated argv or synthesize the effect through another tool. Escalate the producer defect with diagnostics and a coordinator-owned remedy, never either terminal-failed completion.
4. **Genuine `external_pause`:** send a nonterminal escalation with its actual remedy and a **sourced typed** `resume_when`. An external Issue/PR predicate is legal only when authoritatively supplied as the active blocker, never reconstructed from prose, cause, the managed Issue or reverse lookup. Use `{ coordinator: true }` for a coordinator-owned remedy, not an invented external dependency. **No further GPT send while paused**; await an existing coordinator wake and satisfied predicate before continuing the **same Dispatch**.

For cases 3–4, use a genuinely sourced typed `resume_when` (the supplied external predicate or `{ coordinator: true }` for an actual coordinator-owned remedy), then use the existing `orca orchestration send --type escalation --thread-id <escalation-id>` route, derive the id deterministically from `(issue, stage, cause, resume_when)`, and retry **once only if the escalation send itself fails**. Keep the Task/Dispatch owned and nonterminal, perform independent plan items, drain the bound inbox before ending without `worker_done`, and emit no liveness chatter. None of these conditions authorizes Orca `worker_report outcome=failed` or manager `worker_done --outcome failed`. A manager may originate either terminal-failed completion only after a **current direct coordinator/operator cancellation message** and under applicable existing provider/report authority, not from exhausted/unsafe/no-patch/CI recovery or repository-owned refusal. Direct cancellation retains existing terminal/fencing semantics; `worker_done` finality, provider outcomes and generation are unchanged. Already provider-terminal Tasks/Dispatches stay terminal/fenced, never reclassified recoverable.

**Immediate known-terminal containment:** once a manager **knows its own terminal Orca `worker_report outcome=failed` was accepted**, even before another lifecycle request, **or** at the **first observed** provider `consumer_fenced` / stale or revoked-identity response, stop **every Dispatch-bound mutation and manager send**, including commits and pushes. Preserve available scratch work. Only read-only diagnosis and coordinator handoff of the exact known Task, Dispatch, worker and terminal identities remain allowed. Require no speculative probe before every effect; generic Orca grounding advice to re-read a handle does not reauthorize a fenced Dispatch.

**Conditional #2015 coordinator route, never same-Task resurrection:** a **new Task on the same exact terminal/worktree** is eligible only when the old Dispatch is `failed` **and** `worker-show --dispatch <original-dispatch>` positively observes `observation.exactWorker=true`, `observation.status=live`, `terminalResource.releaseState=retained`, a valid **current assignment** for the same Issue and requested exact terminal, `hasRecordedDispatchTerminalMail(oldDispatch)`, and successful existing supervised-start admission plus terminal-worktree placement witness/read-back. An old Dispatch still `dispatched`, generic `consumer_fenced`, released/missing/mismatched/unproven worker, absent terminal mail or absent placement witness is **ineligible**. Make no old-capability effects; request an existing supported coordinator recovery/placement decision. The #2607 reported replacement Task/Dispatch is not evidence that these admission witnesses were satisfied; never promise old-Task rebind, new generation or guaranteed same-terminal recovery.

**Fixed-means is one optional post-adoption read-only observation, not PR smoke:** in an adopted scratch Run with a legitimately classified nonterminal escalation, record `ORIGINAL_TASK_ID` and `ORIGINAL_DISPATCH_ID` from the **pre-escalation binding**. **Before coordinator continuation**, run exactly:

```sh
orca orchestration dispatch-show --task "$ORIGINAL_TASK_ID" --json
```

Report the **actually returned** Dispatch ID and status versus the recorded original ID, expecting the original ID and `status=dispatched`, **not** a replacement Dispatch. Missing or mismatched identity/status is unverified or failed, never silently substituted. `dispatched` alone proves **neither** an unrevoked capability nor absence of a terminal failed `worker_report` or send permission. Assert no revocation only if a version-matched authoritative field actually exposes it; otherwise say `capability revocation: unknown / not observed`. Absence of a failed report requires separate authoritative message evidence. This command does not establish local preamble adoption or a new gate.

PR acceptance for #2618 is the scoped three-document diff plus the implicit generated-only declaration, with `smoke-test-plan` **not-applicable**. It is not a shell check, Orca reproduction, operator-local adoption or scratch Run result. After merge, the operator adopts and reads back the shared manager preamble under [target repository setup](target_repo_setup.md#operator-adoption); if that or optional runtime observations are missing, report `not observed / operationally incomplete` and the concrete remaining operator action, not machine activation.

## Core operating laws

1. Watch objective state: live Issue/Task, assignment generation, S1, S2, PR/head, CI/review/smoke and accepted reports. Worker prose is context only.
2. Completion follows the canonical heartbeat/`worker_done` rule above; end-of-turn, substep, wait, helper failure, question, escalation, timer expiry, `recoverable`, `external_pause`, and `contract_defect` never satisfy it.
3. Keep one Dispatch across recoverable substeps. Create a fresh Dispatch only for a real Task/subtask/reviewer/correction/reassignment/retry boundary.
4. Re-read authoritative state before retry. Timeout or helper loss does not prove the operation failed.
5. Helper failure is recovery first. Escalate only for missing capability/permission, ownership/spec conflict, destructive choice, or exhausted legitimate recovery.
6. External waits are non-blocking lifecycle state; do not hold the orchestrator foreground in sleep/poll loops.
7. Exact identity before effects. Never authorize effects from display name, terminal title, branch, path, PID, stale handle, or first match.
8. At most one active attempt per exact stage artifact. Retry/reassignment requires prior attempt terminal/lost/replaced evidence.
9. Downstream stages open on authoritative producer handoff, not PR existence, CI green, idle state, or another proxy.
10. Child results must reach the Task's named authoritative delivery surface; conversation-only output is non-delivery when a durable carrier is required.
11. Prompt references must be resolvable in the receiver's address space and use the correct carrier class.
12. Preserve failure diagnostics until orchestrator read-back.
13. Observer/reconciler/nudge/recovery code does not own termination of a live attempt.
14. Alarms must use designated authority, current repository/task scope and self-echo filtering.

## Production verification

### Browser-GPT modal capability

Before starting Browser-GPT work, the orchestrator must verify that the
pack-owned rate-limit modal capability is running against the configured
automation browser. Verification is a capability check: its startup/attached
page evidence must be visible, and a recent scan must be observable; a shell
PID, an old log line, or a waiting turn alone is not proof. If the capability
is absent, start the repository's documented modal-watcher entrypoint with the
same browser debugging endpoint, then re-check its startup and page-attachment
evidence before launching or retrying browser turns. Stop it only through its
documented signal path, which releases its own CDP sockets and no other tabs.

This is a browser-page overlay watcher, not an agent observer, idle detector,
terminal monitor, scheduler, retry service, or send authority. The modal is
usually an ordinary `div` without `role="dialog"`; detection therefore uses
short rendered text matching the known temporary-limit messages plus an exact
`Got it` or `OK` button. While it remains visible, the composer is unavailable,
so browser turns sit in `waiting` with `last_reply_length: 0`, which looks in
logs like profile overload; five managers were blocked this way before the
operator inspected the screen. Dismissing the overlay does not clear the
server-side limit or prove delivery: preserve Browser-GPT `send_count`
semantics (`0` may be repeated safely; `1` or more requires harvesting and
must not be resent).

For #1420, same-process component tests are supplementary. Production composition must include real separate Node processes invoking `scheduler.ts tick` against shared production-equivalent state paths and prove at least:

- child N creates trusted baseline;
- child N+1 restores the same activation lineage/generation and advances tick sequence;
- enough separate children cross a positive livelock threshold;
- exact current assignment + exact RuntimeAdapter identity admits one existing S2 continuation;
- later children do not duplicate the same episode;
- epoch change starts a fresh generation/baseline;
- stale/unresolved identity and `dispatch_unknown` remain fail-closed;
- a required handoff remains readable after the producer child exits;
- handoff commit/read-back failure makes the tick non-success.

Also run current-head repository verification, declared-runtime typecheck/lint, affected tests, scope guard, runtime-retirement scan, required CI and current-revision review/lens obligations.

## Orca grounding

At #1420 r14 implementation time, the Orca orchestration guide already defines `worker_done` as completion of the active Dispatch/Task rather than completion of one conversational turn, and the supported initial supervised startup path is `worker-start` / `dispatch --inject`. Therefore PACK does not patch Orca core or hardcode PACK role stages upstream.

For named Orca conditions, keep recovery on existing pack-side paths without
changing Orca runtime behavior:

- `nested_worker_depth_exceeded` -> use the existing pane-launch path instead of nesting another worker;
- `dispatch_capability_invalid` -> use the existing orchestration mailbox fallback/path instead of re-dispatching the revoked capability;
- `consumer_fenced` -> re-read the exact current runtime/terminal handle before any effect;
- `stable_pane_required` -> re-read the exact current runtime/terminal handle before any effect.

For `consumer_fenced` and `stable_pane_required`, exact composite identity
remains mandatory: never act on a stale, reused, or guessed handle.

Repository evidence used during implementation: Orca orchestration guide blob `d43a59d7b33e50126efb268184c1a1af38dd4f8a`. The operator must still use/read the installed version-matched guide on the target machine; this repository evidence is not a claim about the installed machine version.

## Operator adoption

Repository merge does not prove machine activation.

After landing the production implementation:

1. adopt the merged PACK revision through the existing supported operator deployment path;
2. preserve the registered side-process supervisor and `pr2-scheduler` child shape;
3. let the first mutating WorkerAssignment path migrate a recognized pre-#1441 `issue-<N>` store (exact `*.pre-task-dispatch-migration` backup, then one canonical rewrite); do not hand-convert, alias, or dual-resolve records; pass explicit `--role worker|orchestrator` on registration;
4. start new supervised manager/T1/T2/T3 work through the supervised Task launch assistant; treat only `outcome=ready`/`ready_and_assignment_bound` as started, and execute only the exact `nextAction` for handled continuations or provider recovery;
5. for one manager authoring launch without an Issue, confirm the assignment is task/Dispatch-keyed with absent Issue metadata, then attach the Issue only after publication without changing the deliverable key/id/generation;
6. verify one stale/remapped runtime identity fences without a stale-handle effect and one Orca error envelope preserves its exact non-empty `error.code` while any provider mutation recovery remains attempt-bound and safely projected by the assistant;
7. perform one controlled selected-profile adoption smoke for every executor family actually admitted on the installed machine; an OpenCode external gate is a valid fail-closed result, not permission to invent a provider/TUI form;
8. before restarting/adopting the supervisor revision, verify the scheduler no longer starts or observes post-review smoke and that one epoch-authorized `scheduler.ts tick` still processes review/CI candidates. The ordinary review-settled worker/orchestrator handoff launches independent smoke; the manager-controlled handoff remains separately supervised. Do not treat a historical pre-cutover smoke lifecycle as a new admission gate.
9. verify later bounded children retain the same trusted S1 lineage and advancing tick sequence;
10. verify one exact REST-visible author/reviewer artifact settles its manager turn even when the helper child is silent/gone, and one published sibling makes a silent concurrent slot possible-or-actual/no-resend without claiming that its payload was proven delivered;
11. verify the latest `fleet-reconciliation-handoff/v1` is readable before treating silence as healthy.

Do not claim live machine supervision before this read-back.

## Worker lifecycle

Workers, orchestrators, and managers read this section before the first side
effect. Direct user authority may override a repository stop rule, but a tier
mismatch remains reportable evidence.

### Worker pre-flight

Before implementation, re-read the live task and apply the T1/T2/T3
failure-type rubric. When reality exceeds the assigned tier, stop and escalate
upward; never silently proceed.

### Runtime identity

Runtime effects require an adapter-produced `{ runtime, id, generation }`
identity. Resolve the exact target through the registered runtime adapter.
Missing, stale, malformed, reused, or mismatched identity performs no effect.
Never reinterpret a session-like string, title, branch, path, or process ID as
authority.

### Review / CI / handoff contract

Local Codex PR review is active through the pack-owned review runner. GitHub PR
review is the authoritative verdict; the pack run store is operational state.

- the canonical prescriptive review entrypoint is `npm run --silent pack-gpt-review -- --project <PROJECT_ID> [--session-id <SESSION_ID>] --pr-number <PR_NUMBER>`; a supervised caller supplies its exact already-owned session id, while an unbound caller omits it; execute starts and resumes through the [Long-review recipe](#long-review-recipe); scheduler/internal starts remain implementation details;
- the live PR supplies the current head and its bound Issue (one closing reference, else one `Part of #N`; `scripts/pr-scope-contract.ts` owns the rule);
- session-binding cache data is advisory correlation only and cannot veto a valid
  PR-led start or substitute a different repository, head, or Issue;
- a missing exact bound Issue snapshot is captured only after the existing start
  claim is acquired, so concurrent first starts freeze one durable Issue body;
- manual Browser-GPT review uses
  `npm run --silent pack-gpt-review -- --project <PROJECT_ID> [--session-id <SESSION_ID>] --pr-number <PR_NUMBER>`;
  a supervised manager/worker supplies the exact already-owned session id before parking on completion,
  while an unbound invocation consumes the dedicated terminal's logged result through that recipe;
  a new manual review starts only when review-independent required CI is green for the exact current
  PR head, with `orchestrator-pack/pack-review` itself excluded from that precondition;
- review start/list/status use the pack runner, run store, and claim authority;
- no concrete runtime transport is a fallback review path;
- terminal review JSON on stdout must be non-empty and valid;
- one clean terminal result for the exact same PR head suppresses a redundant
  automatic/common reviewer-model invocation;
- exact authority-selected conflict-free carry-over may establish current-head
  review authority without another reviewer-model invocation;
- an at-cap cycle suppresses further automatic/common reviewer-model calls;
- reviewer invocation and current-head review authority are different facts.

Review-call suppression never carries unrelated review or CI facts across heads.
Required CI stays current-head bound; a prior-head smoke PASS on the same PR
remains sufficient, and smoke is not an at-cap or review admission gate.

#### Long-review recipe

Run every long `pack-gpt-review` start **and journaled-delivery resume** in its own
Orca command terminal, outside the caller tool's lifetime. The command has no detach
mode. Load the session's `orca-cli` guide and use its selected executable below.
Before launch, expand the caller's exact `ORCA_TERMINAL_HANDLE` into `<caller-pane>`;
never let the child expand it to its own pane. Use the selected project card's pack
root, project and worktree, and a unique log path for this invocation.

```text
orca terminal create --worktree path:<owned-worktree> --title "review-<PR_NUMBER>" --command "cd <PACK_ROOT> && OPK_PROJECT_ID=<PROJECT_ID> npm run --silent pack-gpt-review -- --project <PROJECT_ID> --pr-number <PR_NUMBER> > <review-log> 2>&1; review_exit=\$?; orca terminal send --terminal <caller-pane> --enter --text \"pack-review <PR_NUMBER> ended, exit \$review_exit, read <review-log>\"; exit \"\$review_exit\""
```

Add `--session-id <SESSION_ID>` only for an exact already-owned supervised session;
preserve the original `--reviewer` for a delivery-only resume. Shell-quote actual
paths/arguments when substituting. The exit wake names the log rather than pasting
untrusted reviewer output into a terminal. The job ends with `exit`, leaving no idle
job shell. This uses existing Orca terminal/wake transport, not a new reviewer or
delivery mechanism.

Within a minute, use short log/terminal reads to confirm `[pack-gpt-review] started`
or read the actual refusal/terminal JSON. Then park on that terminal's exit wake
(`PARKED on pack-review <PR_NUMBER>`); each observation/wait stays below the caller
tool limit. On wake, consume the full terminal JSON from the log and read back the
same run's journal/GitHub publication. An absent wake, missing response or tool
timeout is not no-Send proof: inspect the original terminal/log/run and follow the
existing recovery recipe without replacing sources. An unbound caller relies on
this exit wake, not a nonexistent `workerNotification` target.

### Issue #2161 main-update sequencing

The merge agent performs the sole branch update from `origin/main` immediately before merge, after a same-PR smoke PASS (at any report head) and after required CI is green on the current head. Workers and coordinators must not merge main to clear BEHIND during smoke or review; current-head CI and review authority remain unchanged.

#### Pack-review recovery recipe

The incumbent runner normally re-credentials posted GPT source comments, freezes
the first legally observed source count, and verifies the review and required
status before reporting completion. After a runner dies, an operating selected-
project fleet-wake pass invokes the same scoped reconcile only once the existing
dead-PID **and heartbeat-grace** stale predicate is satisfied. A healthy owner
or a dead owner before grace is not taken over; when fleet-wake is not running,
there is no automatic completion deadline. An uncredentialable locally complete
source remains unresolved rather than becoming an invented 2/3 verdict.

The command below is an **operator diagnostic/fallback**, not a routine manager
step. Scoped reconciliation covers stale-active runs, unfinished-terminal runs
without a persisted verdict, opted-in active GPT recovery, and terminal GPT runs
whose persisted verdict journal still has pending delivery. Resume the same
journal without resending sources; this is not a universal terminal retry.

```text
node --experimental-strip-types scripts/pack-review-runner.ts reconcile \
  --source-repo-root <path> --repo-slug <owner/repo> \
  --pr-number <PR_NUMBER> --immediate
```

Never start a replacement review on the same head merely because a runner/browser
child stopped.

For a post-cap **supplemental** GPT or native review in terminal `up_to_date`,
`commented`, or `changes_requested` with a persisted verdict and an unconfirmed
or failed GitHub reviewer COMMENT, **scoped reconcile does not retry the COMMENT**,
even when an explicit `runId` is supplied. `packReviewDeliveryNeedsResume` may
be true for this run, but it does not make the terminal supplemental record
eligible for scoped stale reconciliation.

To resume its existing journaled COMMENT delivery, use a fresh PR-led
`pack-gpt-review` invocation for the **same original reviewer** (`gpt`,
`claude`, or `codex`):

```text
npm run --silent pack-gpt-review -- --project <PROJECT_ID> --pr-number <PR_NUMBER> --reviewer <ORIGINAL_REVIEWER>
```

That existing route can resume the persisted COMMENT only when the live PR
head equals the originating run's `targetSha` and the journaled delivery
remains eligible. The CLI resolves the live PR head, not an older reviewed
head. Same-head delivery resume is neither automatic scoped reconciliation
nor a new review round, and an unconfirmed COMMENT is not a delivered COMMENT.
If the terminal supplemental verdict/journal belongs to H1 and the PR has
advanced to H2, inspect the H1 run/journal and actual GitHub reviewer COMMENT,
report **H1 COMMENT delivery unresolved** unless delivery is confirmed, and
never describe a new-head H2 invocation or run as recovery of H1's COMMENT.

This documents the `supplemental:terminal-comment-reconcile-skip` finding on
[PR #2611](https://github.com/chetwerikoff/orchestrator-pack/pull/2611),
[deferred as non-blocking in Issue #2607](https://github.com/chetwerikoff/orchestrator-pack/issues/2607#issuecomment-6192914156).
Recurrence frequency is unknown; no new selector or runtime recovery is
required. The distinct final-cap same-head Issue-only *required-status* retry
in [the ChatGPT task execution runbook](chatgpt-task-execution-runbook.md)
remains unchanged; it is not supplemental COMMENT delivery.

A launch counts as started only on `outcome=ready` /
`ready_and_assignment_bound`. Provider recovery runs only through the returned
`nextAction`; handled continuation never authorizes a fresh start.

## Structured external-dependency parking

The manager boundary uses the existing closed outcomes `completed`, `recoverable`,
`external_pause`, and boundary-only `contract_defect`. On `recoverable`, execute the
returned non-null `nextAction.argv` once. A byte-identical consecutive action is not
executed again; escalate it as a producer defect.

Supply `--blocked-on-json` only when the coordinator authoritatively knows the named
Issue/PR predicate is the exact active blocker. Keep the supplied
`issue_closed | pr_merged` predicate and evidence unchanged; never infer dependency
identity from prose, cause, blocker text, reverse lookup, or the managed Issue.
`{ coordinator: true }` means the existing coordinator owns the remedy and
continuation to the same Dispatch. The prior boolean input is normalized in memory
to `{ coordinator: true }`; `issue_closed` and `pr_merged` remain unchanged.

For `external_pause` or `contract_defect`, send one escalation with a deterministic
thread id derived from `(issue, stage, cause, resume_when)`. Retry a failed
escalation send exactly once. The unit stays paused and nonterminal; never
re-dispatch the same argv into a live paused Dispatch. Resume only through the
existing coordinator wake when the typed predicate is satisfied.

Inbox drain and `worker_done` obligations are owned by
`## Bound-run inbox drain and acknowledgement`; parking does not redefine them.
Browser-GPT `TerminalEnvelope` remains a separate transport and is unchanged.
Do not add a parking store, watcher, poller, reverse-dependency service, or second
persistent coordination mechanism.

## Core operating laws (concise reference)

1. Objective state is authoritative; prose and terminal appearance are context only.
2. Keep one Dispatch across recoverable substeps; create a fresh one only for a real
   task/subtask/reviewer/correction/reassignment/retry boundary.
3. Re-read authoritative state before retry; timeout or helper loss does not prove
   failure.
4. Helper failure is recovery first; escalate only for missing capability/permission,
   ownership/spec conflict, destructive choice, or exhausted legitimate recovery.
5. External waits do not hold the orchestrator foreground in sleep/poll loops.
6. Exact composite identity is mandatory before effects; first-match heuristics never
   authorize effects.
7. At most one active attempt exists per exact stage artifact; retry/reassignment
   requires prior terminal/lost/replaced evidence.
8. Downstream stages open on authoritative producer handoff, not proxy signals such as
   PR existence, CI green, or idle state.
9. Durable delivery uses the Task's named authoritative surface; conversation-only
   output is not delivery when a durable carrier is required.
10. Prompt references must resolve in the receiver's address space and use the correct
    carrier class.
11. Preserve failure diagnostics until orchestrator read-back.
12. Observer/reconciler/nudge/recovery code never owns termination of a live attempt.
13. Alarms use designated authority, current scope, and self-echo filtering.

## Production verification (concise reference)

### Browser-GPT modal capability

Before Browser-GPT turns, verify that the pack-owned rate-limit modal capability is
running against the configured automation browser. Require visible startup/attached
page evidence and a recent scan; a PID, old log line, or waiting turn is not proof.
If absent, start the documented modal-watcher entrypoint against the same browser
debugging endpoint and re-check before launch or retry.

The watcher is not an agent observer, scheduler, retry service, or send authority.
Dismissing a modal does not prove delivery or clear a server-side limit; preserve
the Browser-GPT send/no-resend contract.

Run current-head repository verification, required CI, and applicable review
obligations for the work being completed.

## Orca grounding (concise reference)

`worker_done` means completion of the active Dispatch/Task, not one conversational
turn. Use existing pack-side recovery for named Orca conditions:

- `nested_worker_depth_exceeded` -> use the existing pane-launch path instead of nesting another worker;
- `dispatch_capability_invalid` -> use the existing orchestration mailbox fallback/path instead of re-dispatching the revoked capability;
- `consumer_fenced` -> re-read the exact current runtime/terminal handle before any effect;
- `stable_pane_required` -> re-read the exact current runtime/terminal handle before any effect.

For the last two cases, never act on a stale, reused, or guessed handle. Do not patch
Orca core to encode PACK role stages.

## Operator adoption (concise reference)

Repository merge does not prove machine activation. When a change affects
operator-facing runtime/configuration/process behavior, adopt it through the
existing supported operator path and prove the intended live state through a
target-specific supported read-back before claiming activation.

The implementation PR carries the reusable operator handoff rule in
`### Operator adoption handoff`; one-time rollout history does not belong in this
runbook.

## Wake supervisor stall diagnostics and refusal reset
A scheduler tick appends JSONL phase timings to `scheduler-tick-phases.jsonl` under `OPK_SIDE_PROCESS_STATE_DIR` (or the OS-specific supervisor state directory); set `OPK_SCHEDULER_TICK_PHASE_LOG` only when an explicit diagnostic path is needed. Preserve this log when investigating a stall.

For a persisted `scheduler_child_stall_loop`, first repair the measured phase and verify one `scheduler.ts tick`. Then use `orchestrator-wake-supervisor.ts reset-stall-refusal` with the same project, state directory, repo root, epoch authority/id/nonce, target registry, and projected registry arguments as `run`. The command validates the current epoch and registry, refuses to reset a live supervisor or any other refusal reason, and updates the existing status file in place; it does not delete status or establish health. Start the supervisor only after the reset and confirm generation progress with `status`.
## Worker lifecycle (concise reference)

Workers, orchestrators, and managers read this section before the first side effect.
Direct user authority may override a repository stop rule, but a tier mismatch
remains reportable evidence.

### Worker pre-flight

Before implementation, re-read the live task and apply the T1/T2/T3 failure-type
rubric. When reality exceeds the assigned tier, stop and escalate upward; never
silently proceed.

### Runtime identity

Runtime effects require an adapter-produced `{runtime,id,generation}` identity.
Resolve the exact target through the registered runtime adapter. Missing, stale,
malformed, reused, or mismatched identity performs no effect.

### Review / CI / handoff contract

Required CI is exact-current-head evidence. Missing, pending, cancelled, failed, or
earlier-head required checks are not green. Green CI alone is not exit: complete
review and handoff obligations for the same current head.

Pack review is a PR/task-cycle obligation with logical-round caps T1=1, T2=1, T3=2.
Only an eligible canonical verdict committed by `commitPackReviewTerminal` consumes a
`consumedRoundOrdinals` slot. A required `orchestrator-pack/pack-review=error`
status from an unfinished genuine 0/3 or 1/3 source census has **no** verdict
and does not consume the T2=1 cap; it permits incumbent evidence recovery,
never a replacement round or an unobserved source resend. A legally frozen
degraded 2/3 verdict does consume its logical round, even if the late third
comment appears before the original review/status publication finishes.
A T3 clean round 1 still requires round 2. Once required rounds and findings settle,
the durable `reviewStageComplete` state prevents later commits, smoke fixes, or
CI-only changes from reopening the required stage. At the T2/T3 findings cap,
scoped reconciliation and normal PR-led start compare the live closing Issue's
behavior criteria against the active cycle's immutable reviewed snapshot. Other
body edits do not spend a round; live scope remains independently enforced.
The first eligible green strict-descendant fix head can receive one non-consuming
F..T delta batch per cycle, with the original authorized source slots. Both entries
use the existing claim and incumbent observation/recovery; do not resend uncertain
sources. Exact-head results may be reused, and proven equivalent pure-base merges
may carry a clean result. After the delta budget is spent, a later non-equivalent
head requires the existing order-C architect check, not another automatic batch.
Exception: in the active T3 GPT round-2 CHANGES_REQUESTED cycle, exactly one prior reviewer-invoked, persisted and delivered findings delta H2 permits the existing fixer to commit any green strict descendant H3 (no fixer-authorship/provenance gate), then one additional non-consuming H2..H3 verification with the original slots. Fixer submission is not clean; a clean verification settles, findings exhaust the cycle budget and lead to order C at the next non-equivalent head. Proven uninvoked failures do not spend this budget; no logical round 3.
A verified **behavior-criteria amendment** requires current-head non-success status
write/read-back, then an ordinary digest-bound continuation cycle, without rewriting
the historical snapshot or terminal. The criteria section is one nonempty `## Acceptance criteria` or
`## Fix criteria` section (counted together). A final-cap PR that now binds a different
valid Issue B is admitted the same way: B's live body and tier are read, current-head
non-success is verified, then one ordinary continuation reviews B against its own
snapshot; the settled round of the original Issue A stays historical. A further distinct
amendment is compared with the active cycle's criteria, not every historical digest;
a genuine return to previously reviewed criteria starts a new cycle.

The existing **scope-only lane** applies to the run's own Issue/PR on
the reviewed head or a proven strict-descendant fix head. It requires complete
credentialed original GPT sources and their canonical findings REVIEW, the frozen
Issue digest, unchanged behavioral criteria, and a live Issue body whose only
difference from the reviewed body is added `allowed-roots` entries. The live body is
the authority: no separate disposition comment is read or required. Every original
blocking finding must be a typed scope finding whose path the corrected scope admits
and the denylist does not block, and each added root must cover at least one such
path. Root removals, other body edits and denylist weakening are refused. On a strict
descendant the lane also binds the exact fix head and the SHA-256 of the complete PR
files (canonical stable JSON of filename/sha/status/patch/previous_filename, sorted by
filename). All changed paths must fit corrected scope, the PR/head/base must remain
bound, and required current-head CI must be green. Reconciliation rechecks this
evidence before status publication, retains original findings/source census/terminal,
and consumes no new round. It never converts findings into a fabricated clean review.
Missing credentialed sources, behavior-criteria drift or an unrelated fix remains
non-success with a concrete recovery action. Unchanged-body findings-fix descendants
and unrelated audited-reset uses remain unchanged. A cap never approves findings.

Manual start, degraded-source settlement, and interrupted-review recovery follow
`## Deterministic reconciliation`; do not duplicate those rules here.

### Main-update sequencing

The merge agent performs the sole branch update from `origin/main` once,
immediately before merge, after same-PR smoke readiness and current-head required CI
are satisfied. Workers and coordinators never merge `main` merely to clear BEHIND.

#### Pack-review recovery recipe

Use the `reconcile --immediate` recipe in `## Deterministic reconciliation`.
Required CI remains bound to the current head; one same-PR smoke PASS at any report head satisfies smoke readiness and is not a review-settlement gate.

### Required CI

Use protected-branch required checks when configured; otherwise require every pack
merge-contract check for the current head. Do not report `ready_for_review` while
required CI is non-green. Fix red CI; a pending head stays engaged until green, red,
or an evidence-backed degraded-CI handoff through
`scripts/lib/worker-degraded-ci-handoff.ts`. Never turn failure, cancellation,
timeout, ambiguity, or missing evidence into success.

### Worker report store

Report lifecycle state through:

```text
pack-worker-report --state <ready_for_review|fixing_ci|addressing_reviews|completed|blocked>
```

If the command cannot prove current repository, worker, PR, and head binding, skip
only that report write and continue the required task. Do not substitute comments
for durable report state.

### PR-created handoff

After PR creation, self-drive through current-head CI, review findings, smoke, and
handoff. Use `addressing_reviews` while fixing delivered findings, then `fixing_ci`
as needed, and return to `ready_for_review` only when required CI is green. Do not
idle with open findings or disengage without a truthful current-head handoff.

### Review-cycle cap

The tracked review-cycle authority owns `clean_early_stop` and
`at_cap_open_findings`. First clean eligible head may early-stop; open findings at
cap require architect/operator triage. Cap exhaustion never approves findings and
never authorizes another automatic/common reviewer-model call.

### Worker smoke

After review convergence and green required CI, the PR owner executes a required
scenario-bearing `smoke-test-plan` itself and publishes the existing
`pack-worker-smoke-report/v1` comment. A plain worker/firefighter uses its existing
PR checkout. The managed execute-Issue manager reads exact Issue-bound P/current H
through tracked `scripts/gh`, records its canonical manager worktree
HEAD/branch/status, fetches H, creates one unique detached temporary worktree T at H,
verifies T's HEAD, runs the plan and `worker-smoke-run publish --repo-root T`,
removes only T, and confirms the canonical manager worktree is unchanged before
consuming the publish record. This is ordinary local Git state, not a PACK worktree
lifecycle; do not use global `git worktree prune` or alter the manager's
`origin/main` refresh contract. Detail is owned by `docs/worker-smoke-testing.md`.

`publish` stamps local HEAD, has no expected-head input, and does not inspect
live-head equality or CI. Setup failure occurs before publication and claims no
PASS. Cleanup failure after a successful POST authorizes neither republish nor
manager PASS-completion consumption. The newest same-PR PASS remains reusable across
later heads without filtering by actor; required CI remains separately bound to the
current head. A proved assertion FAIL is handled by the existing fixer continuation
and an explicit subsequent smoke execution, never an automatic harness retry.

### Orchestrator-delegated integration

After implementation/review/CI/smoke readiness, delegated merge/adoption/cleanup is
owned by the [orchestrator-delegated integration runbook](orchestrator-delegated-integration.md).
Do not replace it with another role, store, queue, lock, evaluator, or outcome
ledger.

### Operator adoption handoff

When work changes operator-facing configuration, runtime selection, supervised
processes, environment variables, or tracked policy delivery, add a precise
`## Operator adoption` section to the PR body. Workers document adoption but do not
mutate the operator's machine unless the direct user orders it.

A cosmetic documentation-only change may state `No operator adoption required`.
