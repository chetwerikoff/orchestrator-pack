---
name: create-issue-draft
description: Author or continue task specifications through published Issue review comments, author dispositions, substantive floors, and `spec-review:accepted`.
---

# create-issue-draft — Issue-comment review and acceptance

The live GitHub Issue is the only task specification and queue entry. This skill owns the create-Issue author, reviewer, and manager procedure. Use [the shared Browser-GPT runbook](../../../docs/browser-gpt-turn-runbook.md) for sender, observation, and recovery; the live Issue comments and accepted Issue state govern authoring and review.

The shared transport command `flow-manager-browser-gpt-long-run` emits `browser-turn-result-v1` for sender settlement; both remain transport-only and do not replace a published revision-named Issue comment as create-Issue review authority.

## Inputs and routing

### Existing-Issue manager shorthand — Issue #1938

For an existing `orchestrator-pack` Issue target, the standalone selector
`manager` / `менеджер` selects this existing `create-issue-draft` lifecycle.
Explicit task-authoring or review-continuation wording such as `continue review`
or `продолжи ревью` selects the same lifecycle. The selector launches or resumes
the existing supervised `work-class=manager` path and existing
`--manager-brief` / Task continuation mechanics; it does not create another
skill, manager class, launcher, transport, state machine, or lifecycle authority.

The manager reads the live Issue title, body, label, and comments, then continues unfinished authoring, review, and acceptance work. If the Issue already meets acceptance conditions, report its state without starting implementation.

Explicit implementation wording has precedence over the manager noun. Requests
such as `<Issue> execute`, `<Issue> выполни задачу`, `<Issue> выполни Issue`, or
`<Issue> доделай Issue` select `execute-issue-with-gpt`, including when
`manager` / `менеджер` also appears in the same direct request. The noun by
itself is not an implementation verb. Ordinary prose that mentions
`manager` / `менеджер` without an existing Issue target does not activate this
shorthand.

Binding examples:

```text
https://github.com/<owner>/<repo>/issues/1453 менеджер -> create-issue-draft
https://github.com/<owner>/<repo>/issues/1453 manager -> create-issue-draft
https://github.com/<owner>/<repo>/issues/1453 выполни -> execute-issue-with-gpt
https://github.com/<owner>/<repo>/issues/1453 manager выполни задачу -> execute-issue-with-gpt
ordinary prose mentioning manager without an Issue target -> no shorthand activation
```


- Existing Issue / `manager` / `менеджер` / `continue review`: read its current title, body, labels, and published review/disposition comments. Continue from the current revision; count comments only when publisher metadata satisfies the attribution rule below.
  During the live GitHub comment census, count a comment as reviewer output or author disposition only when its `user.login` or `author_association` metadata identifies the trusted principal already used for that workflow. Exclude comments with missing, conflicting, or other-principal metadata; body text and revision markers do not establish publisher trust.
- Brief-only task: paste the brief text into the author chat using [the tracked universal author prompt template](../../../docs/browser-gpt-turn-runbook.md#universal-author-prompt-template). Never send an operator-local file path to Browser GPT as the brief; use content or a GitHub URL. `discuss-with-gpt` brief-only starts at T2 unless the current rubric raises it.
  GPT is the author or executor, never the manager; never send GPT the flow-manager's prompt.
- Explicit `execute` / `выполни задачу` for an existing Issue routes to `execute-issue-with-gpt`, even if `manager` appears in the same request. `adversarial-draft-review` remains a separate Codex consultation, not a required source.
- GPT author owns substantive Issue edits and all finding dispositions; independent GPT reviewers / Claude lens own their own findings; manager/orchestrator schedules the reviews, checks published comments and dispositions, applies the existing acceptance label, and owns same-Task continuation. The manager never invents author resolutions, calls an unanswered finding clean, or simulates Claude.

Before review, classify the task under [the current tier rubric](../../../docs/tiering.md#task-complexity-tier-rubric). A no-tier small fix follows the rubric's below-the-ladder path.

## Roles

The existing GPT author owns Issue-body changes and substantive finding
dispositions. Independent GPT reviewers and the required T3 Claude lens own
their own review comments. The flow-manager/orchestrator owns the existing
supervised work-class=manager Task, independent review launches, comment census,
substantive floor and acceptance-label mutation. Reviewers publish their own
comments; authors publish dispositions. Transport status does not replace those
Issue records. Shared Browser-GPT transport remains separate.

## Review comments and topology

All reviewer output is published directly as top-level comments on the same Issue. **Every required reviewer comment starts on its first line with `Read revision: #<issue> rNN`**, identifying the actual Issue revision read. The author's `source-revision` marker remains informational, not a mechanical equality gate; an `rNN` marker does not prove byte identity.

| Tier | Required published reviewer comments |
| --- | --- |
| T1 | One independent GPT terminal architectural review. |
| T2 | Three GPT architectural-review comments, then one GPT terminal architectural review. |
| T3 | Three GPT architectural-review comments, then one independent Claude architectural-lens comment (last required reviewer). |

The manager launches the three GPT architectural-review sources independently and in parallel for T2/T3, each in a separate fresh Browser-GPT project chat. After the architectural round and author dispositions, T2 proceeds to its independent terminal GPT review; T3 proceeds to the independent Claude architectural-lens review of the resulting live Issue. T3 requires those four independent reviewer slots only: three GPT sources and the Claude lens. Do not launch or wait for a post-lens GPT review or substitute approval. Do not reopen a completed required review solely because of this policy change. Retain accepted Issues, valid attributed comments/dispositions and legitimately active work; an existing T3 post-lens GPT comment is neither required nor a substitute for Claude. Optional draft consultations never substitute for a required reviewer slot.

Each reviewer evaluates contradictions, feasibility, unnecessary complexity, and gaps against the live Issue and current substantive floors. Reviewers do not edit the Issue or serve as its authors. Each preserves its own findings or clean verdict in a top-level Issue comment. Do not combine, replace, or silently discard another reviewer's findings. Reviewer proposals for new gates are dispositioned as `rejected: operator direction 2026-09-30, no new gates.`

Review scope stays inside the supplied brief's stated goal. A **blocking** finding must name the specific contradiction, omission, infeasibility, or ambiguity within that goal that prevents achieving it. A proposed addition beyond that goal (gate, fixture, matrix, smoke scenario, mechanism, or acceptance criterion) is **non-blocking advice**, never a new required acceptance condition. Already-binding substantive floors and this skill's existing requirements are not out-of-goal additions.

A create-Issue review turn is **complete when the revision-named reviewer Issue comment is published**, even while the shared sender's terminal envelope is pending. If there is neither such a comment nor a reply in the chat, inspect the *unchanged* sender's invocation/retry contract and use only an already-permitted recovery/resend. Mere absence is not send authority. A reply recovered through a permitted path can be published as an Issue comment; duplicated published comments are harmless and do not create separate independent sources.

## Reviewer prompt preparation

For each review turn, the manager prepares one ordinary reviewer prompt from the
live Issue and the applicable role in the fixed per-tier pipeline above. Include
the repository and Issue URL, the reviewer role, and an instruction to read the
live Issue/comments and publish the complete verdict as a top-level Issue comment
whose first line names the revision actually read. Carry the review-scope rule
above into every reviewer prompt: blocking findings must prevent the supplied
goal, and out-of-goal additions are labeled non-blocking advice. The role and revision belong
in prompt content; they identify the review request without changing the shared
transport contract.

Run all GPT spec-review roles, including the T1/T2 terminal reviews, exclusively through the existing `flow-manager-browser-gpt-long-run` non-direct form in a fresh Browser-GPT project chat. Resolve the target project card and pass its URL with `--project-url` and `--new-chat`. Prepare the reviewer prompt from the live Issue and role above, and request one top-level comment whose first line names the revision actually read. Use the shared runbook for invocation identity, send-once, observation, and recovery; a published revision-named Issue comment completes the review. An initiation failure follows the existing observation/recovery rules and, if unresolved, the existing external-dependency handling below. It is not reviewer evidence and never authorizes a terminal/local model, runner, or other replacement transport.

The Browser-GPT adapter is for GPT reviewers only. The required T3 Claude
architectural-lens review is a separate Claude invocation. Publish its
substantive result as one top-level Issue comment whose first line names the
revision actually read.


## Author rounds, substantive floor, and acceptance

After each required review round, the GPT author publishes one Issue disposition comment resolving every finding from that round. A finding is accepted with a correction in the next Issue-body revision or rejected with a substantive reason. Out-of-brief advice may be declined in one line that names it as outside the stated goal; a verified in-goal blocking defect still needs a substantive disposition and correction. A clean round needs no Issue-body edit. Prior dispositions remain valid across continuation, and each Issue comment records the author's decision.

Keep every required existing Issue-body floor and its meaning. At the tier-specific
check described below, read the current live Issue body into
`LIVE_ISSUE_BODY` and run the existing content-only invocation:
`node --experimental-strip-types scripts/tier-gate-guard.ts --text "$LIVE_ISSUE_BODY"`.
Pass the body as `--text`; omit `--text-file` and `--draft-path`. This runs the existing worker-safety, behavior-kind/positive-outcome, contract-evidence, and substantive-discipline checks against live body text.

- **T1/T2:** Immediately before sending the terminal GPT review, run the floor on
  the live Issue body and fix known floor failures before that review. If a
  substantive floor failure becomes known only after terminal review, treat it
  as a finding of that round. The author may make one post-terminal correction,
  pass the same floor, and publish a disposition for the correction; do not
  repeat the terminal review.
- **T3:** After the Claude lens and author dispositions, run the floor on the
  current live body before acceptance. Correct any lens findings and substantive
  floor failures through author edits and document the corrections in the author
  disposition. Re-read the live body and pass the same floor after corrections.
  No additional required review or substitute approval follows the lens.

The manager/orchestrator applies the existing `spec-review:accepted` Issue label only after:
- all tier-required **published reviewer comments** exist, including Claude for T3, each naming the revision read on its first line;
- the author's Issue disposition comments answer **all findings from every required round**, including earlier architectural rounds;
- for T1/T2, the terminal review read a revision on which the existing substantive floor passed, or the only permitted subsequent author correction addressing its findings/late-discovered substantive floor failure passed that same floor; the accepted body is the terminal review's named revision or that one permitted correction;
- for T3, the current live body passes the existing substantive floor and the accepted body is the Claude-reviewed live revision if unchanged, or the live revision incorporating only the author's documented corrections for lens findings and substantive-floor failures.

An additional ordinary unreviewed revision is not accepted. Operator amendments remain accepted by definition.

Acceptance is read from the live Issue body, comments, and label. Comment counts do not prove reviewer independence; a revision marker does not prove body identity; and the current tier fence does not prove an earlier tier. If a requirement above is unmet, continue the same task without applying the label.

## Final acceptance

The sole acceptance projection is the existing `spec-review:accepted` Issue label. Apply it only after the requirements above hold, and read back the accepted Issue before completing the manager Task.

## Authoring and downstream worker floors

## Mandatory Issue-body floors

The Issue body uses this order:

1. **Prerequisite** with blocking/landed prior art;
2. **Goal** as observable outcome;
3. `behavior-kind` fence;
4. `complexity-tier` fence;
5. **Binding surface**;
6. **Files in scope**;
7. **Files out of scope**;
8. `denylist` fence;
9. `allowed-roots` fence;
10. numbered testable **Acceptance criteria**;
11. **Upgrade-safety check**;
12. `smoke-test-plan` fence;
13. **Verification** mapped to ACs;
14. `contract-evidence` fence or accepted explicit none.

### Recurrence regression fixture

When the defect log or the Issue records a recurrence after a fix (including a fix
that did not hold), the numbered Acceptance criteria name: the specific redacted
real-incident fixture or capture source (sanitized terminal envelope, terminal
capture or DOM snapshot, whichever fits), its in-scope test/fixture path, the
observed failure, and the expected corrected behavior. The normal CI test reproduces
the captured conditions, fails on the recurrence and passes with the fix. Never
require live browser replay or publish private raw material. When no usable capture
exists, the Issue says so explicitly and still names the best available regression
test, without calling it capture-backed. This adds no new capture, receipt,
validator or review/merge gate, does not apply to Issues without a recorded
recurrence, and never asks to rewrite old Issues.

For an ordinary Issue-linked PR targeting a configured guard-enabled repository,
apply the **pack-owned** [PR scope declaration authoring convention](https://github.com/chetwerikoff/orchestrator-pack/blob/main/docs/pr-scope-declaration.md)
(`chetwerikoff/orchestrator-pack`, not the reviewed target repository). Determine
applicability from the selected target's authoritative PR-base/default workflow
configuration; actual per-head CI is separate. The unique valid selected default
`docs/declarations/<N>.pr-scope.json` is implicitly in scope as a generated-only
control artifact: do not list it in Files in scope, demand a Files-out-of-scope
exception, or add an editable `allowed-roots` entry for it. List only editable
implementation paths in those fields. Generic catch-alls exclude unlisted editable
paths after including the default artifact; a one-editable-file AC permits that file
plus its generated declaration. Specific live-Issue prohibitions, intersecting
denylist entries, or limits on all changed PR paths still require Issue-owner
correction; never infer permission for a nondefault selected suffix.

For a confirmed guard-free target, use the complete live Issue as scope authority
and do not require or generate a declaration. If authoritative configuration cannot
be established, keep applicability unverified instead of inferring guard absence.

### Smoke plan by change kind

Executable `smoke-test-plan` scenarios use `- action: <text> | expected: <text>`
or `- name: <title>` with indented `action: <text>` and `expected: <text>`
lines; documentation-, policy-, prompt-, or skill-text-only Issues instead must
use `not-applicable: true` with a one-line `reason: <text>`.
Put `entrypoint`, `environment`, and other scenario context in the scenario's
`action` text, never as standalone lines inside the `smoke-test-plan` fence.

Two explicit action prefixes exist for scenarios the ordinary rows cannot express.
Start the `action` with `[post-merge]` when it can only run after merge: the PR owner
reports it as `outcome: skipped` with `skip-reason: post-merge-pending`, which does
not block PASS. Start it with `[measurement]` when it records a value rather than an
assertion: the report row is `outcome: pass` with `observed: <value> (target <target>)`
and a missed target is not a failure. Details:
[`docs/worker-smoke-testing.md`](../../../docs/worker-smoke-testing.md#explicit-action-prefixes).

When an Issue's goal includes proving that no stale terms, removed commands, or
old paths remain, write that check as a numbered acceptance criterion containing
the exact task-specific `rg` command with concrete search terms and repository
paths (no unresolved placeholders) and its expected empty result. The PR owner
runs that command before review and quotes the command and result in the PR body.
Never put a stale-content search in `smoke-test-plan`. Do not add a check, guard,
or test to enforce this authoring rule.

Action-producing tasks also include:

```positive-outcome
asserts: <observable action on realistic input>
input: realistic
```

Worker-safety fences always include:

```denylist
vendor/**
packages/core/**
```

```allowed-roots
<every allowed root>
```

External-tool outcomes use `input: external-tool-output` with capture-backed
provenance. Deferred causes require complete `parked-root-cause` with an existing
follow-up Issue. Upstream claims need contract evidence.

L4 applies only after T3 independently holds. Use exact classes from
`docs/tiering.md`; never attach T3-only L4 state below T3.

## Downstream test-task authoring floor — Issue #1195

The checked-in skill is the authoring producer for downstream Issues. Before
handoff, the author decides which fixed, normalized repository-relative output
paths belong in the downstream Issue body. This is an author-observable
instruction floor, not a deterministic Browser-GPT body generator, runtime
authorization rule, worker-admission protocol, or post-handoff repair step.

### Fixed output vocabulary

The only outputs named by this floor are:

- `scripts/vitest-ci-lanes.config.json`
- `scripts/lib/vitest-pre-topology-measurement.mjs`

These values are Issue-body content. They do not grant access to either path,
and no worker, validator, runtime component, pull-request event, or test result
may add, remove, infer, or widen them after handoff. Neighboring names,
directories, globs, and broad roots are not equivalent output values.

### Closed `adds-tests` predicate

`adds-tests` is true exactly when the requested scope or final plan, before
handoff, contains a new, renamed, or modified in-scope test artifact. A test
artifact includes a test source/spec/case, test fixture, golden file, snapshot
or snapshot-update input, generated test source, or generated test artifact.

`adds-tests` is false for delete-only work, ordinary source, documentation,
configuration, non-test fixtures, prose, test status, pull-request filenames,
runtime discovery, or merely selecting/running/re-running an unchanged
existing test for verification. Deletions are handled by the classification
condition below; they do not make `adds-tests` true.

### Independent authoring conditions

The author records observed repository facts and final-plan intent; the author
does not guess from test status.

The existing Vitest lane-discovery boundary is the recursive `.test.ts`
discovery under `plugins/` and `scripts/`, plus the separate
`tests/agents-md-*.test.ts` discovery. Unlisted discovered tests default to heavy;
entries for absent files do not affect planning. Select
`scripts/vitest-ci-lanes.config.json` only when the final plan intentionally
changes a lane override. Adding, renaming or deleting a test alone does not
select the classification output.

Select `scripts/lib/vitest-pre-topology-measurement.mjs` independently only
when the plan changes the pre-topology measurement mechanism: its logic,
unresolved-file handling, measurement-specific behavior, estimates,
thresholds, mappings, or stale measurement data/logic. Existing measurement
of a new, renamed, modified, deleted, or merely executed test is existing
mechanism use, not a measurement change.

Classification and measurement are independent decisions, so neither, either,
or both outputs may be required. If the author cannot observe whether one of
these mechanisms changes, the condition is unresolved: emit no guessed output,
do not hand off, do not amend the worker fence, and return the task to
authoring.

### Decision table

| Final-plan fact observed before handoff | `adds-tests` | Classification output | Measurement output |
| --- | --- | --- | --- |
| Existing test is only run or re-run; no artifact or mechanism change | false | neither | neither |
| New, renamed or deleted discovered test without an intentional lane override | true for new/rename; false for delete-only | neither | only if mechanism changes |
| New, renamed, deleted, or modified ancillary artifact outside discovery | according to artifact plan | neither solely for that artifact | only if mechanism changes |
| Intentional lane override changes | according to artifact plan | `scripts/vitest-ci-lanes.config.json` | only if mechanism changes |
| Existing mechanism measures a changed test without measurement changes | according to artifact plan | according to discovery facts | neither |
| Measurement logic, estimate, threshold, unresolved handling, or stale data changes | according to artifact plan | according to discovery facts | `scripts/lib/vitest-pre-topology-measurement.mjs` |
| Author cannot observe whether classification or measurement changes | unresolved | no guessed output | no guessed output |
| No new, renamed, or modified artifact and no mechanism change | false | neither | neither |

### Reconciliation before worker handoff

The author and flow-manager reconcile the final plan, `adds-tests`, both
independent conditions, and the exact downstream Issue entries before handoff.
If a required output is missing, the handoff report names each concrete
normalized path and its observed reason, for example:
`classification output missing: scripts/vitest-ci-lanes.config.json — intentional
heavy-to-light override`. Report classification and measurement omissions
separately when both are missing.

An unresolved observation returns the task to authoring with no guessed output,
worker handoff, worker amendment, or runtime authorization. Do not introduce a
required diagnostic grammar, sorting rule, synthetic flag, validator widening,
or runtime trigger. The downstream Issue body is the sole worker authority
after reconciliation.

The producer wording comes before any validator that checks it. A focused
validator may be added or updated in the same change, but it must validate this
static floor rather than invent a helper or deterministic generation protocol.

## Mechanical commands

Use the shared runbook for all GPT spec-review turns. Run the content-only substantive floor on the live Issue body before the terminal GPT review for T1/T2, and after the Claude lens and author dispositions before acceptance for T3; re-check after permitted corrections as described above. Publish author dispositions as ordinary Issue comments.

## Manager continuity and operator-owned adoption

The same manager Task/Dispatch remains active until the required comments, dispositions, substantive floor and acceptance label are read back. Recovery of a shared Browser-GPT send follows only its own runbook; never blindly resend after possible delivery, manufacture a clean verdict, or treat a transport/manager error as a substantive resolution. The [named observation-uncertain exception](../../../docs/browser-gpt-turn-runbook.md#named-observation-uncertain-exception-2942) selects an original harvest or the existing target-bound stage's fresh live-Issue prompt, with the same authorized author/reviewer role and slot. Keep the competing write-capable author protections below; adopt existing body/comment effects and do not repeat publication. External pauses remain nonterminal under [the shared chat boundary](../../../docs/chat-executor-rules.md#structured-external-dependency-parking). The existing coordinator owns any paused-unit remedy.

### Possibly-sent author/disposition turns at owner-controlled handoff

Within this create-Issue owner's author/disposition handoff, if the exact incumbent Run/Task/Dispatch/invocation is known, its original owner is nonterminal, and an author turn may have been delivered but is unsettled, keep that owner and invocation. Follow the existing no-blind-resend, same-invocation observation/recovery/harvest and coordinator escalation when needed; re-read the live Issue title, body, and comments before disposition, acceptance or downstream handoff. A supersede marker, launcher acceptance, closed terminal/pane or manager chat, or non-success `cancel` neither settles the author nor authorizes a competing write-capable author or an assumed-frozen prior Issue revision. A published independent reviewer comment can settle its *review turn*, not the author turn.

If the original owner is already terminal, missing or unresolvable, do not resurrect its Task or claim remote Stop. Read current Issue title/body/comments and route unresolved possible-send uncertainty through the existing coordinator/operator decision path; owner absence alone does not authorize a replacement write-capable author. Preserve already-authoritative direct cancellation and acceptance decisions, and continue ordinary author disposition, independent review, acceptance and downstream work when an actually settled author result and authoritative live state justify them. A delayed body/disposition comment that *has landed* must be reconciled even after a marker, local cancel or terminal owner; a live read cannot detect an *unlanded* GitHub connector request.

`superseded-turn: <Turn id>` is only a best-effort prewrite notice for a future turn whose own prompt already instructs it to check; it cannot rewrite a previously dispatched prompt or revoke an issued GitHub connector write. Current-main `scripts/chatgpt-browser-turn/state-light-cancellation.ts` returns `cancellation_owned_tab_and_generation_unproven` without confirmed Stop and has no production supersede/reassignment caller; `scripts/flow-manager-browser-gpt-long-run.ts` returns at detached launcher/receipt handoff, not author completion. A conversation URL, historical prompt marker, receipt, PID or disappearing Stop control does not prove the original tab and active assistant generation. Local task/process cancellation cannot cancel a GitHub connector mutation already issued.

This is a procedural correction within the create-Issue owner, not enforcement on an independently launched `execute-issue-with-gpt` manager, which may not see an unlanded author write; operator-local manager-preamble adoption is also unverified here. Keep T2/T3's three independent architectural reviewer slots parallel and the existing disposition/acceptance flow intact. Manager `worker_done --outcome succeeded` still requires whole-Task acceptance, while `worker_done --outcome failed` requires direct coordinator/operator cancellation; neither launcher handoff nor Task termination establishes remote Stop. Any need for executable enforcement or cross-workflow fencing must return to the Issue author for scope/tier reassessment, not be claimed as implemented by these words.

Update operator-local prompt carriers as operator-owned adoption; claim completion only after read-back.
