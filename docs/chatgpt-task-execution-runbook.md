# ChatGPT task execution runbook

This runbook owns the **multi-turn composition** for executing one existing GitHub
Issue through GPT until the repository Definition of Done is independently
verified. It does not own the mechanics of one Browser-GPT turn.

The sole portable authority for one tracked Browser-GPT turn is
[`docs/browser-gpt-turn-runbook.md`](browser-gpt-turn-runbook.md). Use that
runbook for browser/configuration preflight, fresh versus existing conversation
selection, invocation identity, launch, marker ownership, observation,
page-completion semantics, same-invocation recovery/harvest, retry/no-resend,
publication/cleanup, and tab lifecycle. Do not copy those mechanics here.

`docs/chat-executor-rules.md` remains the standalone chat Definition-of-Done
authority. `docs/orchestration-runbook.md` remains the model-neutral
supervisor/manager lifecycle authority.

## Scope and role split

This runbook is entered only from the explicit execute-existing-Issue workflow
owned by `.cursor/skills/execute-issue-with-gpt/SKILL.md`.

- **Supervisor:** owns whole-task continuity, recovery routing, and the
  post-review same-manager smoke continuation. It does not become the Issue
  implementer.
- **Manager:** owns one resumable external GPT Issue-execution session through
  candidate implementation and the reusable manager-owned PR-review convergence
  phase, ending at a settled-review handoff or an evidence-bounded recovery
  handoff.
- **GPT executor:** may implement or fix the Issue, but its status text is
  advisory; current GitHub/repository evidence decides progression and
  completion.

The execute supervisor does not need to read `create-issue-draft` to learn
Browser-GPT mechanics. The manager reads this runbook and the shared Browser-GPT
runbook before its first Browser-GPT side effect. The supervisor reads the deep
Browser-GPT runbook only when it must perform or diagnose Browser-GPT recovery.

## Preconditions

Before the first execution turn, the manager:

1. reads the live Issue and required repository policy;
2. confirms the Issue is executable under its current prerequisites and scope;
3. reads this runbook and `docs/browser-gpt-turn-runbook.md`;
4. preserves any authoritative execution-session/turn identity already supplied
   by an earlier manager or recovery handoff;
5. applies all one-turn preconditions from the shared Browser-GPT runbook.

A replacement/resumed manager is not a first-session initialization merely
because its process is new.

## First-session initialization

Open one fresh ChatGPT execution conversation only when the owning Browser-GPT
contract and current evidence establish that no prior execution session/send for
this assignment must be preserved.

The initial human-facing prompt stays deliberately small. Use the equivalent of:

```text
<ISSUE_URL> выполни задачу

At the end of each finished response report:
EXECUTION_STATUS: complete | continue
ISSUE: <exact Issue URL>
PR: <url | none>
HEAD: <sha | none>
REMAINING: <what remains | none>
```

Replace `<ISSUE_URL>` with the **exact live Issue URL**. Where a bound PR
already exists, include its live URL and current GitHub-observed 40-hex head
as a baseline; otherwise name a proven published Issue-owned remote branch
and its observed head, or state `PR: none`, `HEAD: none` and no observed
remote work. Never infer an identity from a task title. Use GitHub-visible
Issue/PR/published branch/commit URLs or paste necessary authorized
non-secret text: a machine-local path or unpushed branch alone is unreadable
by a standalone Browser GPT. Do not invent a downloadable patch, checkout
access, or a new transport.

Submit that initial Issue/execution request exactly once under the shared
Browser-GPT turn authority.

Do not inject a large policy prompt that copies repository rules already
available to the executor. The live Issue and live repository policy remain the
authoritative implementation contract.

## Resumed or replacement manager

On replacement/resume, first recover and reuse the existing authoritative
execution session/turn evidence required by the shared Browser-GPT runbook.
Never open a fresh conversation merely because the previous manager process is
gone.

A fresh execution conversation or a new initial send is legal only when the
owning Browser-GPT contract positively proves that no prior send/session must be
preserved and independently authorizes that send. The post-send exception owned by this runbook is **Product-error recovery
(GitHub-first)** below, which covers failed or unobserved owned turns as well
as the existing reserved product causes.


If a possible send occurred but the authoritative conversation/invocation/profile/CDP
identity is unavailable, enter GitHub-first recovery and use the existing supervisor
binding-recovery path before sending; do not guess or reconstruct an invocation identity.

If elapsed time for an existing submitted turn cannot be reconstructed but the
exact authoritative binding needed to identify that turn **is** available, make
a fresh live observation of the actual owned conversation before any new prompt.
Do not restart an arbitrary timer and blindly wait or send.

**Task-owned recovery candidates, before presentation.** Inspect each candidate's
existing original `flow-manager-long-running-child-handoff/v1` receipt **before
displaying, selecting or consuming** it. Compare against independently retained
exact Task, Run, attempt and invocation and expected Dispatch when supplied.
A locator checks **one supplied candidate**, never enumerates candidates.
Run+Issue, filenames or another Task's closed status are not ownership.
For indexed waits use `readInvocationReceiptLocator` with independently expected
`ownerTaskId`/`ownerDispatchId`; for both Task-bound wait modes pass
`--owner-task-id`, `--owner-dispatch-id` when expected and retained
`--invocation-id`. With explicit `--terminal-envelope` +
`--handoff-receipt`, the invocation flag checks the expected original
receipt invocation instead of selecting an index. Reject foreign, missing,
blank and legacy owner Task, and recheck owner and original/final receipt
identity before any result. Preserve ordinary unbound legacy waits; do not
add a candidate lister, receipt schema or registry. Receipts, locators and
terminal envelopes all resolve under `$XDG_STATE_HOME/orchestrator-pack/` (or
`~/.local/state/orchestrator-pack/`); a caller path contributes only its basename.

## Per-turn execution contract

At the start of every manager turn, before preparing or sending any ChatGPT
continuation, re-read the live Issue through the tracked GitHub read surface.
Compare it with the manager's last authoritative Issue read. When the live
title/body changed, the new bytes are delta scope for the **same** Issue-bound
PR/branch: include or implement that delta through the ordinary continuation
loop. The change does not require operator re-acceptance or a second implementation conversation.

Every manager -> ChatGPT execution turn is one ordinary tracked Browser-GPT turn
under `docs/browser-gpt-turn-runbook.md` plus the execution-only checkpoint in
the next section.

A new user turn requires **independent positive settlement** of the exact
previous owned invocation and all existing Browser-GPT send/no-resend,
attribution and final-revalidation gates. GitHub-first entry for an
unobserved turn is **read-only**, not settlement or Send authority. Missing
target/envelope, partial binding, expired observer/grace window and
unchanged HEAD alone preserve the incumbent, cannot count as a failure
streak or authorize another user turn/fresh chat. Use a distinct available
owned read/harvest, GitHub-first and existing supervisor identity recovery.
The sole exception to the preceding observation-specific settlement requirements
is the [named observation-uncertain exception](browser-gpt-turn-runbook.md#named-observation-uncertain-exception-2942):
consume its validated original-invocation harvest (no Send) or, when no
recoverable owned conversation exists, its existing stage-owned fresh
live-target new-chat operation without independent positive settlement of the
previous invocation. Keep ordinary live target/ref/head/scope checks, effect
adoption and competing-author exclusions; no stale-input replay, arbitrary
producer argv or blind same-chat Send. All other cases retain the generic
settlement and send/no-resend gates.
The workflow is completion-driven, not iteration-count-driven.

### Exact context in every manager-authored execution prompt

Before **every** ordinary implementation/fixer continuation, product-error
same-conversation continuation, or authorized fresh-chat fallback, re-read
the exact live Issue and reconcile GitHub. Name that **exact live Issue URL**
plus one of these observed, task-bound baselines:

- **PR exists:** actual Issue-bound PR URL and its live GitHub-observed
  **40-hex head**, as a *baseline* that may legitimately advance.
- **No PR, one proven Issue-owned published branch:** `PR: none`,
  the published branch URL and its exact observed head. A suggestive branch
  name alone is insufficient evidence of ownership.
- **No observed Issue-owned remote work:** `PR: none`, `HEAD: none`,
  and an explicit statement of that observed absence, without a guessed head.

A concrete implementation/fixer gap and the canonical finished-response
footer request accompany, not replace, the context above. Use published
GitHub URLs or safe pasted source text; a local path/unpushed branch alone
is not accessible in another execution conversation. No new send gate.

After those send and settlement gates, and after the GitHub-first read of the
current Issue-bound PR head and required CI, run the selected card's formatter
CLI before any manager-authored `execute:implementation` or `execute:fixer`
ChatGPT continuation. Use the same command as target setup
(`scripts/manager-formatter-fix.ts --project <id> --pr <n>`) and follow its
printed next step. The procedure is the same whether that owned manager was
STOPPED, assigned/PARKED, or already awake. The CLI never grants Send
authority. A formatter candidate waits for fresh required CI on the published
SHA and is not a style-only GPT turn. A proved non-lint result selects the
existing GPT fixer and keeps the original substantive error lines. An
investigation, card, tool, or CI-parity refusal is not a GPT style turn.
Tests of an invoked CLI do not prove that an already-awake manager calls it.
Until the operator reads back the external project card and manager preamble
and observes one already-awake or assigned manager using this rule, fleet-wide
routing stays operationally unverified; the next step is that read-back and
one live observation.

**Synthetic existing-PR prompt** (replace every identity with the live one):

```text
Continue Issue https://github.com/example-org/example-repo/issues/17 in the existing implementation conversation.
Issue-bound PR baseline: https://github.com/example-org/example-repo/pull/21
GitHub-observed HEAD baseline: 0123456789abcdef0123456789abcdef01234567
Finish the concrete outstanding acceptance gap; do not start a different task or PR.
At the end of every finished reply include the canonical five-field footer.
```

**Synthetic no-PR branch** context carries that same Issue URL, `PR: none`,
a proven published branch URL and its head. **Synthetic no-work** context
carries that Issue URL, `PR: none`, `HEAD: none` and
`No observed Issue-bound remote work`. Neither fabricates a branch/SHA.

Fleet-wake's bare `Доделай и сообщи статус` remains a **notification
only**; it is not a complete manager-authored prompt or permission to send.
After GitHub-first reconciliation, authoritative turn settlement, and
existing send/no-resend gates **permit** a new turn, the manager expands
that hint into the full Issue/PR/head-or-none context above. Do not edit
the fleet code or create another send/attribution authority.

The five-field footer below is the canonical **advisory executor
self-report**. Request it in each manager-authored turn and require it in
**every finished executor response**, whether `complete` or `continue`.
It does not authenticate a turn, establish send/delivery ownership, vet the
rest of the reply, or certify Definition of Done.

```text
EXECUTION_STATUS: complete | continue
ISSUE: <exact Issue URL>
PR: <url | none>
HEAD: <sha | none>
REMAINING: <what remains | none>
```

**Attribution precedes footer evaluation:** the existing
`docs/browser-gpt-turn-runbook.md` `turn-result/v1` and exact
invocation/conversation evidence authoritatively determine delivery,
attribution and settlement. Potential delivery retains no-resend
regardless of footer text. Only **then** compare `ISSUE`/`PR`/`HEAD`
model claims with the live Issue, bound PR or no-PR state, and current
GitHub-observed head or proved published branch. A missing, foreign,
ambiguous or stale claim disqualifies **only the reply's self-reported
task-progress/completion claim**: it never un-settles transport, creates
resend authority, cancels independently verified same-Issue GitHub
progress, or replaces the existing candidate/DoD checks. A legitimate
head advance verified on GitHub is still progress. Even correct-looking
footer fields do not prove turn ownership or that all other prose
belongs to the same task.

**Synthetic negative case:** an exactly attributable, landed response
for Issue 17 reports Issue 999, unrelated PR 999 or an earlier PR 21 head
in its footer; GitHub independently confirms newer Issue-bound PR 21
progress. Keep the owned turn settled, do not resend, reject that
*reported status claim*, and preserve verified progress for normal DoD.
Conversely, a correct-looking Issue 17/PR 21/head footer with unrelated
foreign-task substantive text does not make that text trustworthy.
Neither case creates a second classifier or gate.

Missing or malformed status does not prove success or failure.
`EXECUTION_STATUS: complete` never bypasses independent current-state
verification.

The five execute-Issue product errors stay on the existing `turn-result/v1`
contract. The `stream_recovery_polling_timed_out` cause is reserved for the
exact rendered banner `ChatGPT stream recovery polling timed out`. An
authoritative exact-owned result of this form:

```text
state: recovery_required
scope: conversation
cause: message_delivery_timed_out | product_network_error | message_stream_error | stream_recovery_polling_timed_out | product_error_banner
```

is terminal evidence for that Browser-GPT turn and enters **Product-error
recovery (GitHub-first)** immediately. It does not create a new TurnState, retry
contract, exit-code contract, or record version. The same GitHub-first recovery also handles failed or unobserved turns
without a product banner.

`message_stream_error` is the existing classifier's exact mapping for the
rendered literal `Error in message stream`; the same structural/ownership gates
and stable two-read confirmation apply. Like `stream_recovery_polling_timed_out`,
it is also recognized as an exact roleless `[role="alert"]` banner (with or
without its Retry label) when no assistant carrier follows the unique owned
marker; the manager then enters the same GitHub-first recovery and
same-conversation continuation, never the product `Retry` control.

`product_error_banner` is returned only for a fresh conversation bound to the
invocation whose owned messages never rendered, when a post-send `[role="alert"]`
with a text not mapped to a specific cause stays visible for two reads with no
active generation; product walls such as usage limits are classified first.
The result carries the alert heading in `product_banner_text`. Alert headings
`Network error` and `Resume stream unavailable` map to `product_network_error`
and `stream_recovery_polling_timed_out`.

## Mandatory 30-minute live-chat checkpoint

At the existing 30-minute checkpoint, use `browser-gpt-page-probe inspect` only
as observation; preserve the generating/reply-present short-circuits, and route a
failed or unobserved turn into **Product-error recovery (GitHub-first)**.

For execute-Issue recovery, the 30-minute checkpoint uses the exact durable
invocation identity already retained by the manager. Invoke the existing probe
in identity-bound form with the exact retained CDP/profile/invocation plus the
already-owned page locator:

```text
browser-gpt-page-probe inspect
  --cdp <exact retained endpoint>
  --profile <exact retained configured profile>
  --invocation-id <exact retained invocation id>
  (--url <exact owned conversation url> | --target-id <exact owned target id>)
```

The probe resolves only the matching `state-light-turn-observation/v1` record
for `{configured profile key, invocation id}`; it does not scan sibling records,
alternate profiles, or page-wide markers to recover identity. A bounded
observer/wait slice is not the lifetime of the Browser-GPT turn. Slice expiry
without authoritative settlement preserves the exact run identity, attempt
identity, invocation id, profile, CDP endpoint, and conversation binding and
permits only continued observation of that same invocation.

When the identity-bound 30-minute read says the exact owned turn is still
generating, send zero new user messages and continue bounded observation of the
same invocation. The first post-checkpoint continuation starts one
recovery-observation episode with the existing
`DEFAULT_TIMEOUT_MS = 1_800_000 ms` ceiling; later observation slices consume
the remaining budget and never reset or extend it. If the exact turn is still
unsettled/generating when that ceiling is exhausted, automatic re-observation
stops and the exact fail-closed condition is handed to the existing supervisor
boundary. 

A replacement/resumed manager does not create a new conversation merely because
it is a new process. It follows the recovery branch and shared Browser-GPT
evidence requirements. A product-error continuation is a new tracked user turn
after the prior product-error turn has authoritatively settled; it is not the
product Retry control and does not alter the prior invocation. Before a no-progress fallback, apply the existing generating/reply-present
short-circuits and final chat/GitHub checks; three consecutive failed or
unobserved turns use the streak fallback below. If required identity or settlement evidence is unavailable, use GitHub-first
reconciliation and the existing owned-turn recovery before sending.

Every Browser-GPT command in this workflow runs from the trusted pack checkout
with the worker worktree as `--cwd`
([Tooling source](flow-manager-long-running-child-runbook.md#tooling-source)).

This section owns the 30-minute live-chat checkpoint and the one additional
execution timing rule: a 10-minute minimum grace after a confirmed product-error
continuation send. Neither is a universal Browser-GPT timeout; do not add a
second monitor, watcher, daemon, polling loop, durable timer, or recovery store.
The existing fleet alarm (`scripts/fleet/fleet-wake.ts`) also reports ChatGPT
chats that show a red product-error banner with generation stopped, or that
stopped without a final reply (no Stop control, and either no finished-reply
actions or an empty last reply, on two ticks about a minute apart), asking for `Доделай и сообщи статус`:
directly to the single manager pane bound to that chat, otherwise to the
orchestrator. A PR-review chat (prompt heading `# Browser GPT pack PR review`)
is routed to the pane on the PR head branch and gets a review-completion text
instead (final verdict in the prompt format, no code changes). A chat whose
page shows `Could not load this ChatGPT conversation` with no composer cannot
take a continuation: the hint asks for GitHub-first reconciliation and a new
chat with the reconciled baseline (a PR-review chat restarts the review in a
new chat); never press `Try again`. The
binding (`scripts/chatgpt-browser-turn/chat-bindings.ts`, one file per
conversation under `$HOME/.local/state/orchestrator-fleet/chat-bindings/`,
independent of `XDG_STATE_HOME`, which opencode agents run isolated) is
written by the turn entry from the launching worktree (for pack-review chats,
the worktree that started the review runner, passed down as
`OPK_CHAT_BINDING_WORKTREE`). It also records the launching agent's Orca terminal
handle, which fleet-wake addresses first, so a turn run with `--cwd` on another
worktree still reaches its manager; without a binding, the chat's opening Issue URL is
matched to a workspace ending in `-<Issue>`. The binding is routing data only
and carries no send, retry, or completion authority. When a task moves to a
fresh chat, only its newest chat is current: earlier chats of the same owner
pane (else the same Issue or PR) raise no alarm, and fleet-wake closes their
tabs unless GPT is still generating there. The alarm is otherwise
notification-only, and the continuation still follows this section.

For every submitted execution turn:

1. start normal observation under the shared Browser-GPT turn/long-running
   contract;
2. when an authoritative completed turn result arrives before 30 minutes,
   process it normally; a failed or unobserved owned turn enters the
   GitHub-first recovery section immediately, including reserved product causes;
3. when 30 minutes elapse after submission without an authoritative completed
   turn result, perform a **fresh identity-bound observation of the actual owned
   ChatGPT conversation** with the caller-retained binding:

   ```text
   browser-gpt-page-probe inspect
     --cdp <exact retained endpoint>
     --profile <exact retained configured profile>
     --invocation-id <exact retained invocation id>
     (--url <exact owned conversation url> | --target-id <exact owned target id>)
   ```

   The probe derives the configured profile key, reads only the exact
   `state-light-turn-observation/v1` record for that invocation, applies its
   durable phase before marker projection, and never falls back to another
   record/profile or a page-wide marker choice;
4. treat expiry or loss of a bounded observer/wait slice as observation loss
   only. It does not settle the turn. Preserve the exact run identity, attempt
   identity, invocation id, profile, CDP endpoint, and conversation binding for
   continued observation;
5. do not Send, Retry, resend, or let the manager independently create,
   close, or navigate a tab or invent a replacement target. **At this active
   30-minute checkpoint**, when the exact invocation's durable observation
   contains a **non-null conversation URL** that exactly matches the normalized
   caller-retained `--url` and no matching tab is open, the **one-shot probe
   itself** may create, read, and close only its temporary diagnostic tab.
   Identity-bound URL inspection needs no explicit `--open-if-missing` flag
   (but accepts `--open-if-missing true` with the same bound proof). The same
   diagnostic is allowed on the post-terminal re-read. A missing CDP target
   alone proves neither page death nor terminal settlement; the probe remains
   read-only/diagnostic-only with `workflow_authority: none` and must never
   close an existing, foreign, or ambiguously matched tab;
6. if the identity-bound checkpoint reports the exact owned turn still
   generating with no supported cause, send zero new user messages and continue
   bounded observation/re-observation of that same invocation. The first
   post-checkpoint continuation starts one recovery-observation episode whose
   total automatic-continuation ceiling is the existing
   `DEFAULT_TIMEOUT_MS = 1_800_000 ms`; every later slice consumes the same
   remaining budget and cannot reset or extend it;
7. if that single post-checkpoint budget is exhausted while the exact turn is
   still unsettled/generating, stop automatic re-observation and use the existing supervisor
   recovery boundary while generation remains active;
8. reconcile the probe's normalized `execution_recovery_cause` with the owned
   turn: proved active generation continues observation, a proved completed reply
   enters harvest, and a failed or unobserved turn enters GitHub-first recovery.
   Do not infer completion from helper/launcher PID, shell state, or a missing envelope.

**Original invocation-created tab retirement (#2685, r03).** The
browser-gpt-page-probe inspect action remains read-only with respect to
**pre-existing/original/foreign** tabs. Its bounded temporary diagnostic
Page lifecycle is unchanged. It cannot close a frozen/unreadable original
target even when the original Send/attempt was over 20 minutes ago.

The execution owner follows two distinct *existing* wake paths, not a new
timer or manager nextAction:

- **No authoritative terminal at minute 30:** use the exact identity-bound
  inspect above; preserve generation or resume exact-owned observation,
  GitHub-first reconciliation or harvest as already specified. A
  workflow_authority:none read never proves non-delivery or settlement.
- **An early authoritative failed/unobserved terminal:** go immediately
  into existing GitHub-first reconciliation/owned recovery, except for the
  [named observation-uncertain exception](browser-gpt-turn-runbook.md#named-observation-uncertain-exception-2942):
  consume its selected original-invocation harvest or fresh live-target
  stage operation immediately, with the original launch context.
  There is **no automatic 30-minute re-inspection** for this terminal. If a later
  legitimate owner wake actually occurs, make a fresh identity-bound
  inspect and reconcile the exact original invocation before requesting
  optional physical retirement. If no such wake/read occurs, retain
  the original target with cleanup_pending_owner_wake; no automatic
  eventual-close promise.

Only after the above real owner-side read/reconciliation, where the
original Task/Run/attempt, configured profile, CDP endpoint, invocation
and positively created original target ID are still retained, the owner
may separately request the *bounded guarded* state-light helper:

    node --experimental-strip-types scripts/chatgpt-browser-turn/state-light-entry.ts retire-owned
      --profile <retained configured profile>
      --cdp <retained CDP endpoint>
      --invocation-id <exact retained invocation>
      --target-id <exact original created target ID>
      --run-identity <exact retained run>
      --attempt-identity <exact retained attempt>
      --owner-task-id <exact retained Task>

The helper authenticates the indexed receipt, terminal envelope, durable
v1 observation and original created target; only the existing guarded
Browser-GPT Page.close() may close that *same exact ID*. A new invocation
may proceed past an affirmatively never-created predecessor without any
physical close; missing target metadata never proves noncreation. For a
present original, outcome settlement precedes fresh DOM, exact route,
Stop/stream, foreign user and composer reads, repeat pinned-ID census and
independent surviving-Page checks. A positively settled idle final Page
may be nonblocking for a successor but stays open. A historical project
prefix cannot prove an unchanged local-chatgpt suffix.

An unresolved sent_unharvested or sent_unbound possible delivery, absent
alternative exact same-invocation observation route, incomplete checkpoint,
foreign draft, Stop/stream, unreadable editor, or uncertain/changed original
route **must remain pinned**. Specifically, a frozen/unreadable original
returns frozen_ownership_unproven and is **not closed**; the 20-minute
POSSIBLY_DELIVERED horizon is an observation/recovery decision boundary,
not a tab-closing permission. A known healthy sibling can be only a
read-only CDP probe anchor, never an alternative owner or close target.
A cleanup_unconfirmed/cleanup_pending_owner_wake report is not
cleanup:confirmed; preserve the retained exact owner for later
GitHub-first/effect and identity-bound inspect/harvest, with **no Send,
Retry, Stop, guessed URL or fresh-chat authority**. An exact-ID census
showing already_gone likewise does not mean this helper closed it.

**Unavailable probe is not dead-page evidence.** A
`not_found/target_not_found` probe proves missing CDP target only. Try a
*different* available exact-owned observation/harvest, existing GitHub-first
read-only reconciliation and supervisor identity recovery rather than
repeating that identical missing target. Only separately eligible exact-owned
`runTurnCore` page observation, with unique carrier/window, elapsed dispatch
deadline and **two qualifying reads**, may emit positive
`dead_turn_page_evidence`. `classifyBrowserGptPageTurnStatus(false, 0)`
is just a two-input helper truth-table, not a proof of those guards.
Neither missing target nor GitHub progress overrides positive page death.

The probe's `execution_recovery_cause` is derived from the same Browser-GPT
product-state helper used by the immediate state-light path. That classifier owns
the exact `Error in message stream` -> `message_stream_error` mapping; the manager
does not add another regex or copy of the product messages.

Interpret the checkpoint evidence only through this mapping:

- **Failed or unobserved owned turn, including a reserved product cause:** enter
  **Product-error recovery (GitHub-first)** below unless generation or a completed
  attributable reply is proved present.
- **Generation active:** send zero new user messages and continue observation of
  the same invocation inside the one post-checkpoint recovery-observation
  episode; later bounded slices consume its remaining `1_800_000 ms` budget
  rather than starting a new checkpoint or resetting that ceiling.
- **Completed attributable reply:** recover/consume the original turn through
  the existing same-invocation harvest/settlement path before any follow-up.
- **Foreign/sibling prompt or ambiguous ownership:** use the existing
  binding/observation recovery path before any send; never adopt a sibling turn.
- **Proven no-send/pre-send failure:** only the existing owning Browser-GPT
  correction/retry contract may authorize another send.

## Product-error recovery (GitHub-first)

Every failed or unobserved owned Browser-GPT turn enters this existing **read-only** recovery,
including exact product errors and `no_reply`, `dead_turn_page_evidence`,
`send_failed`, `driver_error`, `stream_timeout`, delivery or helper timeout,
browser loss, missing envelope, process death, and `target_not_found`.
A turn proved still generating or with a completed attributable reply instead
takes the existing observation or harvest short-circuit.

The manager never asks the operator to restore or authorize recovery and never
implements the Issue locally.

For any such failure, perform a fresh live GitHub reconciliation for the exact
Issue before sending any continuation:

1. resolve an existing Issue-bound PR first and record its exact current head;
2. only when no such PR exists, resolve one unambiguous Issue-bound task branch
   and its current commits/head; a coincidental branch name or recent commit is
   not enough;
3. if neither exists, record **No observed Issue-bound work**: no Issue-bound PR
   or unambiguous Issue-owned branch exists; this is an observed absence, not a
   synthetic head;
4. reuse the existing independent Definition-of-Done verification path against
   that current repository/GitHub state; do not create a second DoD classifier;
5. if PR/branch ownership is ambiguous, fail closed and resolve that ambiguity;
   do not send a continuation or open a fresh execution chat.

**Exact GitHub repository-progress observation.** Read the resolved
Issue-bound PR's live current head through the existing tracked `scripts/gh`
transport; when no PR exists use only one unambiguously verified Issue-owned
published branch head. Compare against the previously retained verified
baseline and finally re-read **that same exact PR/branch** before fallback.
Head advancement proves repository/task progress only; it defeats only
*no-repository-progress* fallback, not Browser invocation liveness or commit
authorship. An unrelated/stale/ambiguous PR or branch and PR author cannot
prove attribution. Unchanged head cannot prove death, and independently
valid exact-owned page-death evidence survives head advancement. No extra
poller or attribution cache.

If current state already establishes a candidate-complete implementation, do
**not** send `Доделай и сообщи статус` and do not open an implementation conversation.
Resolve the exact live Issue-bound PR/head and required CI state; when the
review-entry preconditions below are satisfied, enter **Manager-owned PR-review
convergence**. This manager path does not return overall `VERIFIED_COMPLETE`
before required same-manager smoke completes.

### Same-conversation continuation first

Otherwise first establish **positive settlement of the previous exact owned
Browser invocation** and pass all existing send/no-resend, identity, attribution
and final-read gates. An unavailable/unobserved turn cannot take this path:
preserve its incumbent, use a distinct owned read/harvest or supervisor
identity recovery. Only after these gates pass save the verified baseline
and send one tracked user turn in the **same exact owned conversation**:

- **Existing PR:** exact live Issue URL, verified Issue-bound PR URL and
  GitHub-observed 40-hex head baseline; name the gap or ask to complete
  that same implementation, and require the advisory footer.
- **No PR, one proven Issue-owned published branch:** exact live Issue URL,
  `PR: none`, verified published branch URL/head; name the gap or request
  continuation with the same footer.
- **No observed Issue-bound work:** exact Issue URL, `PR: none`,
  `HEAD: none`, explicit no-work observation and the same footer;
  do not synthesize a branch/head.

This is a new tracked user turn after GitHub-first reconciliation **and
independently established settlement** of the previous owned failed turn,
not a retry of that turn. Unobserved/unavailable-only evidence cannot
authorize this user turn. Never press the product `Retry` control. Reuse the
existing Browser-GPT existing-conversation send, attribution, observation, and
settlement path; add no second transport or generic resend authority.

If the continuation shows exact owned-chat progress (active generation or
an attributable completed reply), retain the incumbent conversation and
observe/harvest it. Advancement of the exact Issue-bound PR/verified branch
head, or verified first publication from a no-work baseline, is separately
**repository progress only**: suppress no-repository-progress fallback
without claiming exact Browser-turn liveness or commit authorship. A
candidate-complete repository still short-circuits to review convergence
without a new implementation Send.

### Minimum no-progress grace and fallback

After the continuation send is authoritatively confirmed, observe that exact
continuation in the same conversation for a minimum **10-minute grace window**.
An immediately unchanged GitHub read is insufficient: repository effects may
lag the turn by several minutes. During the window, any positive chat or
repository progress above suppresses this recovery episode's no-progress
fallback; continue the normal observation and consume any completed reply.

The 10-minute grace is not turn-settlement, cancellation, close, navigation, or
replacement-send authority. If the continuation is proved still generating or has an attributable completed
reply at grace expiry, observe or harvest it without opening a fresh chat.
A positively settled failed continuation enters GitHub-first recovery
and may count toward the streak. A missing/unobserved continuation enters
read-only GitHub-first recovery **without** settlement or streak increment,
then distinct exact-owned observation and supervisor recovery when blind.
Only repeated independently settled failures follow the streak section.

At or after the full grace, perform fresh final reads of the exact owned
conversation and Issue-bound GitHub head. **Independent positive turn
settlement** and the existing send/no-resend/attribution/final-read gates
are mandatory before any fallback. Expired grace, absent chat observation
and unchanged head are insufficient. The no-progress fallback additionally
requires that the exact verified repository baseline remains unchanged:

- **Existing PR:** same Issue-bound PR and same head;
- **No PR, one Issue-owned branch:** same branch and same head;
- **No observed Issue-bound work:** still no Issue-bound PR or unambiguous
  Issue-owned branch.

If the baseline advanced, Issue-bound work appeared, ownership became
ambiguous, or implementation is candidate-complete, do not send a prepared
fallback. Return to same-conversation observation/current-state evaluation or
enter review convergence when its preconditions hold.

Only after separately established settlement and **all** existing send/
no-resend/attribution/final-read gates pass, including at streak 3, may the
manager open at most one fresh execution conversation. A settled streak 3
waives grace/no-progress only, not Send or owner-identity gates:

- **Existing PR:** exact live Issue URL + same bound PR URL + unchanged
  GitHub-observed 40-hex head baseline; continue that implementation.
- **No PR, proven Issue-owned published branch:** exact live Issue URL,
  `PR: none`, verified branch URL and unchanged observed head.
- **No observed Issue-bound work:** exact live Issue URL, `PR: none`,
  `HEAD: none`, explicit observed absence; request `выполни задачу`
  for the same Issue with no synthetic branch/head.

Each authorized fresh-chat prompt also requests the canonical five-field
finished-response footer, using only reachable GitHub/safe textual inputs.

Do not create a replacement branch or PR merely because the conversation
changed. Under existing tab-lifecycle authority, close only the exact old owned
conversation after fallback is authorized and the continuation is settled;
never close foreign/sibling conversations. Closing a tab is cleanup, not proof
of repository or server-side state.

### Repeated recovery-failure streak

The per-conversation streak counts only **positively settled failed exact-owned
turns**, including independently settled transport/product errors. Missing
target/envelope, partial binding, expired observer/grace window or unchanged
head is not positive failure evidence. An attributable completed reply resets
the streak; an authorized fresh chat starts at zero.

- **Streak 1:** the original exact owned turn separately settled in failure;
  GitHub-first, then at most one gated same-chat continuation.
- **Streak 2:** a second independently settled failure; GitHub-first, then at
  most one more same-chat continuation, subject to ordinary Send gates.
- **Streak 3:** a third independently settled failure; no further sends in
  that chat. GitHub-first, then at most one fresh conversation with reconciled
  Issue-bound PR/head, branch/head or no-work baseline **only after settlement
  and all existing send/no-resend/identity/final-read gates**. Streak 3 waives
  grace/unchanged-head only, not Send authority. Close only the exact old
  owned tab under existing lifecycle authority.

All steps preserve generating/reply-present/candidate-complete short-circuits.
If the streak cannot be reconstructed after restart/replacement, **do not**
invent streak 1 or a settled failure. Retain the incumbent and use a different
exact-owned read/harvest, GitHub-first and supervisor identity recovery.

## Multi-turn completion loop

```text
submitted GPT turn
  -> failed or unobserved owned turn, including a reserved product cause
       OR an unavailable 30-minute checkpoint
       -> different exact-owned observation/harvest + GitHub-first head check
       -> preserve incumbent until independent positive settlement
       -> if blind: supervisor identity recovery, no Send
       -> only after settlement and Send gates: save exact PR/branch baseline
       -> candidate implementation already complete
            -> no implementation continuation chat
            -> manager-owned PR-review convergence
       -> otherwise send one tracked continuation in same exact owned conversation
       -> continuation independently settles in failure (streak 2)
            -> GitHub-first, at most one gated same-chat continuation
       -> third independently settled failure (streak 3)
            -> GitHub-first, at most one gated fresh chat
       -> exact owned chat progress: observe/harvest incumbent
       -> exact Issue-bound HEAD progress: rules out no-repository-progress only
       -> confirmed send: observe same continuation for at least 10 minutes
       -> unsettled at grace expiry: no fresh chat; continue existing settlement/recovery
       -> settled, no progress, full grace, unchanged baseline
            -> final current-state checks
            -> one fresh chat preserving same PR/branch, or Issue-only no-work prompt
            -> close only exact old owned conversation under tab-lifecycle authority
       -> invalidated baseline/candidate-complete: no stale fresh send; re-evaluate/review
  -> finished GPT reply
       -> continue / remaining work in same conversation
            -> re-read live Issue/GitHub, then send concrete gap or completion
                request naming exact Issue URL, observed PR/head or no-work
                baseline, and the canonical footer in that same conversation
            -> shared one-turn mechanics and 30-minute execution checkpoint
            -> repeat
       -> claims complete
            -> manager independently verifies live Issue-bound PR/head and required CI
            -> candidate state not ready: same conversation with concrete gap
            -> candidate state ready: manager-owned PR-review convergence
```

No fixed iteration cap replaces completion evidence. Existing supervisor and
Browser-GPT recovery boundaries still apply.

## Manager-owned PR-review convergence

This is the reusable manager phase for an already-existing implementation PR.
The execute-Issue manager enters it after fresh GitHub reads prove one live
Issue-bound OPEN PR, its exact current head, and current required CI green. A
later standalone PR-review skill may enter at the same boundary without
duplicating this lifecycle.

The manager starts or resumes pack review only through:

```bash
npm run --silent pack-gpt-review -- --project <PROJECT_ID> --pr-number <PR_NUMBER>
```

Select the target project card for this invocation with `--project <PROJECT_ID>`;
`OPK_PROJECT_ID` may select the card when invoking a path without a `--project`
option. The review wrapper resolves the selected card and forwards its exact
`projectId` and `primaryRoot` to the reviewer child. The card supplies the
Browser-GPT project URL; do not configure a separate project URL.

With `OPK_PROJECT_ID` selected, the equivalent invocation may omit the flag:

```bash
npm run --silent pack-gpt-review -- --pr-number <PR_NUMBER>
```

The existing pack-review runner remains the only review authority. The manager
does not create scheduler `ready_for_review`, WorkerReport/WorkerStatus,
PR/session correlation, a scheduler candidate, or a second review state. It also
does not call the low-level Browser-GPT turn helper three times itself.

For every required logical round:

- the former requirement “`PACK_GPT_BROWSER_PROJECT_URL` is present” is retired;
  the selected card supplies the project URL and `PACK_GPT_BROWSER_CHAT_URL` is absent;
- the runner launches the exact slots selected by the frozen cycle/run source
  policy in `scripts/pack-review-state.ts` as independent fresh ChatGPT project
  chats, at 30-second admission-start intervals, without waiting for predecessor
  binding or send settlement. New #2960 cycles use `source-01..02` for round
  one of every tier and every T3 round; full census is 2/2. The selector returns
  one for later T1/T2 rounds where permitted, without authorizing extra rounds.
  The ordinary logical cap remains T1/T2/T3=1/1/2; amendment continuations
  retain their actual cap of one. Historical cycles and runs retain their
  original policy: tiered 1/2/3 with only T3 eligible for after-grace 2/3,
  or pre-tiered three-slot logical runs with credentialed after-grace 2/3
  settlement where already permitted.
  Resumed rounds reuse retained admission timestamps and invocation identities.
  The implementation, fixer, and sibling reviewer chats are never reused;
- reviewer-authored runner-bound GitHub source comments plus canonical runner
  state are the progression authority. The manager observes/consumes them and
  never republishes or paraphrases them into a replacement review authority.

Only when the round's persisted payload contains blocking findings, open one
**fresh GPT fixer conversation** for that logical round.
Give the fixer the exact Issue URL, PR URL, 40-hex reviewed head and **every
blocking finding of the persisted payload individually**, using the published GitHub
COMMENT and source-slot provenance without grouping, filtering or deduplication.
Occurrences listed under "Not fixing" in the verdict comment are not forwarded to
the fixer. Advisory-only findings do not launch a fixer. The six-line worker notification
reports the count and status; it is not a per-finding fixer packet.
The fixer differs from implementation and each reviewer chat. The manager
rereads current CI and original source comments before acting; a stale copied
summary has no authority.
One fixer conversation
may continue for concrete CI/fix gaps in that same correction episode. Required
code corrections advance the PR to a Git strict descendant of the findings-reviewed
head; current required CI must be green before review progression. The guarded
final-cap Issue-only case below can settle at the unchanged reviewed head. The
fixer never merges unless the direct top-level operator separately orders merge.

Preserve the existing logical-round economics and settlement authority:

```text
T1 -> 1 logical round x 2 GPT sources (new #2960 cycles)
T2 -> 1 logical round x 2 GPT sources (new #2960 cycles)
T3 -> 2 logical rounds x 2 GPT sources each (new ordinary #2960 cycles)
Amendment continuation -> 1 logical round x frozen cycle source count
Historical tiered runs -> frozen 1/2/3 source policy
Historical pre-tiered logical runs -> frozen 3-slot source policy, unchanged logical caps
```

A findings-bearing pre-final round is fixed to a strict descendant before the
next required round. The first eligible green final-cap strict-descendant fix
can receive one non-consuming F..T batch per active criteria cycle, preserving the
original authorized source slots and accounting version. Observe or recover
the incumbent's original F..T source census and historical COMMENT even if the
live head has moved; a possibly accepted COMMENT requires its original
authenticated read-back, not another POST. Historical delivery does not publish
current-head success or dismiss newer-head blocking reviews. Once the original
delivery is resolved, a subsequent non-equivalent head needs order C, not
another automatic batch. Final-cap Issue-only resolution uses the same
scoped reconcile; do not launch a cap+1 round or manufacture an empty/process-only commit:

```text
node --experimental-strip-types scripts/pack-review-runner.ts reconcile \
  --source-repo-root <path> --repo-slug <owner/repo> \
  --pr-number <PR_NUMBER> --immediate
```

At the unchanged reviewed head, scoped reconcile may settle a blocking scope-fence
finding resolved in the linked Issue's live allowed-roots. It requires the exact
repository/PR/Issue/head, terminal run/current cycle/final logical round, the original frozen source census at its authenticated saved-version quorum
(including historically permitted old T1/T2 2/3 after grace), the frozen Issue snapshot,
and current-head required CI green (excluding the settlement-owned pack-review
status). It consumes the ordinary trusted author disposition convention owned by
[`create-issue-draft`](../.cursor/skills/create-issue-draft/SKILL.md): the exact
`Rn dispositions` run/head section must resolve every blocking finding by full
finding code/signature, name the live Issue revision and corrected root, and
explicitly state that no code or behavior change was made for that disposition.
Earlier rounds' FIXED entries and a non-blocking DEFER cannot answer a blocker.
Credentialed source `scope` and `scope-violation` findings use the same eligibility
predicate, based on the persisted typed category and canonical fingerprint,
never scope/signature lines quoted in free-form reviewer prose. Corrected paths
use the existing scope guard's normalized glob/prefix matcher: an effective live
allowed root must admit the path, and neither the live Issue denylist nor the
repository denylist may deny it. SHA-green CI does not supersede a denylist
retained in a later live Issue revision.

The runner uses **REST Issue body bytes**, not GraphQL `userContentEdits` or
mutable Issue `updated_at`, for the corrected revision. It recredentials the
original three exact-run GitHub source COMMENTs, their source receipts and the
canonical findings REVIEW ID, actor, reviewed commit and run marker. An OWNER,
MEMBER or COLLABORATOR disposition must be **created strictly after** both the original
terminal-findings source COMMENT's REST `created_at` and the canonical REVIEW's
`submitted_at` (GitHub REVIEWS expose `submitted_at`, not Issue-COMMENT
`created_at`). Compare the source and disposition REST COMMENT creation times;
a later edit to an older COMMENT does not qualify. Within the exact round/run/head
section, the author binds `Terminal REVIEW: <id>`, `Reviewed Issue digest:
<sha256:...>`, and `Corrected Issue revision: <rNN>`, then resolves every blocking
scope finding by the original code, canonical fingerprint and path. Only the
actual REST `allowed-roots`/denylist may authorize those paths. A title change,
bare FIXED, missing or pre-terminal disposition, wrong identity, concurrent
Issue-body drift or non-green CI refuses with `same_head_resolution_unproven`.
This refusal must not suggest that a same-head metadata correction inherently
requires a code commit; actual code fixes still use a strict descendant.

Eligible settlement goes through the existing state transition, preserves the
terminal findings, frozen cycle/cap and source identities, records settlement
kind `same_head_issue_resolution`, and publishes the existing required status.
A failed publication is retried by scoped reconcile without another logical
round; successful repeated reconcile remains idempotent. A transient GitHub
required-status read failure is retried up to three times with a short backoff,
never by issuing another reviewer or status POST. Persistent read failure is
unverified/non-success: recheck GitHub availability and rerun scoped exact-head
reconcile. Changed heads retain existing observation and proven strict-descendant
paths; completed same-head corrections must still match their accepted full-body
publication digest, not simply their criteria diff.

A completed `reviewStageComplete` remains completed. A later smoke
fix does not reopen pack review.

### Review observation and recovery

Normal completion comes from the foreground runner/long-running-child result plus
the authoritative GitHub source-comment census. Lost or unsettled observation
uses the existing Browser-GPT pack-review recovery order, not the execute-Issue
30-minute checkpoint and not a new review timeout:

1. reconcile the exact GitHub source comment for the frozen run/source identity;
2. read persisted state-light observation for that exact invocation;
3. when required, perform the shared runbook's read-only CDP census.

When the canonical runner returns a runner-owned `nextAction`, execute that
action promptly within the runner's own bound only after projecting the
manager-facing runner result through the shared #2078/#2081 manager result
boundary. A runner-owned `nextAction` may pass through only when its argv is
already read-only and its kind belongs to the shared closed set. A send-capable
or opaque runner action is never copied into a boundary argv: first run only
`execute-review-runner-read-only`, then return to this runbook, which alone may
reach the runner-owned send-capable action after its existing gates.
`review_target_unavailable` or another proven external wall becomes
`external_pause`; non-success with no legal read-only action and no external
evidence becomes boundary-only `contract_defect`. Neither outcome authorizes
manager `worker_done --outcome failed`.

Do not insert `sleep`, `ps` polling, or switch to a neighboring Issue as a
substitute for acting on the current pack-review result. A scrubbed foreign-owner diagnostic from another conversation creates no manager retry authority by itself.

An exact owned reviewer turn that is still generating below 15 minutes remains
active and receives no replacement. At or beyond 15 minutes it is only eligible
for the shared bounded recovery/replacement decision; elapsed time alone is
never a clean verdict or resend authority. Follow
`docs/browser-gpt-turn-runbook.md` **Pack-review same-round replacement
observation** exactly.

### Settled-review manager handoff

After required review obligations settle, the same manager Dispatch remains
nonterminal and fresh exact-state reads select the existing smoke/no-smoke
procedure through `resolveSmokeRequirement`.

For `not-applicable` or supported `legacy-exempt`, no smoke checkout and no
`publish` are required. For a required scenario-bearing plan, after required
CI is green the same manager enters `execute:smoke` and performs this bounded
local sequence:

1. read the exact Issue-bound PR P and current head H through tracked
   `scripts/gh`;
2. record the canonical manager worktree HEAD, branch, and status;
3. fetch H with ordinary Git;
4. create one unique detached temporary worktree T at H with
   `git worktree add --detach <T> <H>`, without switching, resetting, rebasing,
   or merging the canonical `origin/main` manager worktree;
5. verify T's local HEAD equals H, execute every declared scenario in T, and
   write the report file there;
6. run `worker-smoke-run publish --issue <N> --pr <P> --report-file <F> --repo-root <T>`;
7. retain the emitted canonical JSON only in process memory, remove only T with
   `git worktree remove --force <T>`, and prove the canonical manager
   worktree HEAD/branch/status are unchanged;
8. only then project that emitted JSON through
   `classifyExecuteIssueManagerRecord` under phase `smoke`.

H selects what the manager executes; it is not an expected-head witness for the
publisher. `publish` stamps local `git rev-parse HEAD`, does not compare that
value to the live PR head, and does not inspect CI. A fetch/add/HEAD-identity
failure occurs before publication and claims no PASS. If exact-T cleanup or the
canonical-worktree unchanged check fails after a successful POST, do not
republish and do not consume that record as manager smoke completion; surface
the exact local cleanup defect through the existing parent/supervisor path. The
already-posted v1 comment remains ordinary same-PR evidence under unchanged
readiness semantics.

A same-PR PASS projects completed/PASS. A proved
`scenario_assertion_failed` + `executed_scenario_failure` projects the
existing completed/FAIL fixer continuation; after the fix and required CI the
same manager executes smoke again. Supported structured external BLOCKED values
retain existing `external_pause` behavior, and malformed/unsupported evidence
remains a contract defect. Settled pack review does not reopen.

## Independent GitHub Definition-of-Done verification

The manager uses fresh reads from this same evidence set to establish review
entry and the settled-review handoff, but manager-role completion is not overall
completion. Before the **top-level workflow** returns `VERIFIED_COMPLETE`,
perform a fresh current-state check under the live Issue and
`docs/chat-executor-rules.md`. For a manager-controlled Browser-GPT
implementation, this check occurs only after a same-PR smoke PASS exists when
required and current-head CI is green. Where applicable, verify
at least:

- the intended scoped implementation is published in the PR;
- changed paths/diff match the Issue scope;
- important publication results were read back;
- required CI is green for the exact current PR head;
- the same PR has a smoke PASS at any report head when the Issue declares smoke;
- no known current material review finding remains unresolved;
- current-head review authority is acceptable;
- merge has **not** been performed unless the direct top-level operator
  separately ordered merge.

An executor self-report, prior-turn summary, old PR head, old CI, or old review
is not completion evidence.

Before the manager's settled-review handoff, a concrete implementation or fixer
gap returns to the owning implementation/fixer conversation as defined above.
After settled review, a smoke assertion failure enters the existing fixer
continuation; the corrected head returns to the same manager's `execute:smoke`
procedure. The completed pack-review stage does not reopen. A red required CI check,
missing scoped file, unresolved material review finding, missing same-PR smoke PASS,
or another live Issue acceptance gap remains non-completion evidence. If an
implementation conversation ended with one of the supported exact product-error
proofs, use the GitHub-first same-conversation continuation and settled,
identity-preserving fresh-chat fallback above.

## Recovery handoff to the supervisor

The #2078/#2081 shared manager result boundary is the only result classifier.
Do not create another blocker/result state machine, ledger, retry engine, store,
daemon, registry, or supervisor recovery subsystem.

When the manager reaches a repository-owned bookkeeping/observation condition
or another condition it cannot legally repair within its execution scope, pass
the manager-facing producer result through
`scripts/execute-issue-manager-boundary.ts`. On `recoverable`, execute only
the returned operation and then resume the owning runbook. For the named
observation-uncertain exception, pass the retained original launch argv as
`--production-argv-json` and retain its profile/CDP/invocation identity. For
a named terminal returned by launcher `wait`, pass its exact nested
`envelope` record, with the original absolute handoff-receipt path and
Run/attempt/invocation flags retained. Consume
`execute-harvest-owned-turn` as the exact original harvest argv or
`fresh-execution-invocation` (`chat: new`, `baseline: github-reconciled`) as
the existing stage's live-baseline prompt preparation and ordinary launch,
under the [shared exception](browser-gpt-turn-runbook.md#named-observation-uncertain-exception-2942).
Do not execute arbitrary producer prose or replay the original input. On
`external_pause` or `contract_defect`, use the existing
#2078 escalation/non-terminal pause mechanics. A boundary outcome never becomes
manager `worker_done --outcome failed` and never grants replacement-send
authority.

Then return through the existing Task/Dispatch/manager handoff with:

- the Issue identity;
- the concrete obstacle;
- the last verified repository/GitHub state;
- all exact conversation/invocation/profile/CDP identity that is actually
  available;
- the next legal recovery action under the owning runbook.

The supervisor attempts recovery and returns work to a manager only when
existing authoritative evidence can identify the owned session/turn without
guessing.

Manager/helper/browser/runtime failure is not by itself an operator-facing
terminal state. Normal internal recovery includes cases such as manager process
exit when the exact session/turn binding survives, helper timeout/lost result
with retained turn identity, a turn crossing the 30-minute checkpoint while the
bound conversation remains observable, temporary browser/CDP/runtime
unavailability that preserves required identity, stale manager runtime state,
partial implementation, red CI, or another concrete implementation gap.

If a possible send occurred and the exact authoritative recovery identity is
unavailable after the legal existing recovery path is exhausted, the supervisor
fails closed: no fresh execution conversation, no duplicate prompt, no invented
history. Existing coordinator-owned pause/identity recovery continues.
`OPERATOR_ACTION_REQUIRED` remains reserved for an observed credential/CAPTCHA
human action, never absent target or receipt evidence alone.

## Operator-visible outcomes

### `VERIFIED_COMPLETE`

Use only after the fresh Definition-of-Done verification passes. For the
manager-controlled Browser-GPT implementation path, this additionally requires
settled canonical pack review and, when required by the live Issue, a same-PR
smoke PASS produced through the same-manager path (with current-head required CI
green). Implementation-chat completion, reviewer-chat completion, or
`reviewStageComplete` without required smoke is not sufficient. This is the normal top-level terminal outcome.

### `OPERATOR_ACTION_REQUIRED`

Use only for the credential/CAPTCHA residual after legal recovery is exhausted. Name exactly one remaining human action in the remedy, selected from the observed wall (for example, authenticate the already-open session or complete the displayed CAPTCHA); never combine them into a broad request. The supervisor-visible name and trigger meaning stay unchanged. Its manager-side effect is the #2078 escalation with canonical `resume_when: { coordinator: true }`; legacy `{ operator: true }` pause records are normalized on read without rewriting history. The coordinator waits for authoritative evidence that the named action is complete, then resumes the same Dispatch. The parent Task and manager Dispatch remain non-terminal, and the manager does not emit `worker_done --outcome failed`.

Do not use `OPERATOR_ACTION_REQUIRED` merely because a manager/helper/browser
attempt failed, CI is red, GPT left work incomplete, or a recoverable runtime
condition occurred.

## Non-goals

This workflow does not add or redesign:

- a generic Browser-GPT skill;
- a manager work class or coding-worker supervisor role;
- Browser-GPT send-once rules, marker grammar, page-completion semantics,
  generic retry/no-resend authority, or tab lifecycle;
- `discuss-with-gpt` standalone-driver behavior;
- a daemon, scheduler, watcher, polling service, queue, lease, claim,
  acknowledgement, retry engine, blocker ledger, conversation database,
  completion database, or cross-process invocation/session registry;
- a second supervisor recovery subsystem;
- a second Definition-of-Done classifier;
- automatic merge;
- model/provider selection policy;
- per-engine copies of this workflow.

The execution checkpoint reuses the existing 30-minute workflow checkpoint and
the diagnostic `browser-gpt-page-probe inspect` observation surface. The probe's
product-cause projection is bounded, normalized, and authority-free; manager
logic must combine it with exact owned-turn/reply/generation evidence and the
GitHub-first/final-revalidation gates above.

If real implementation requires a new persistent cross-process ownership or
recovery guarantee, new generic Browser-GPT resend authority, or another
stronger subsystem guarantee, do not expand this workflow; return to the live
Issue/tier authority.
