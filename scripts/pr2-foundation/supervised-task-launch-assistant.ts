#!/usr/bin/env -S node --experimental-strip-types

import '../toolchain/native-entrypoint-preflight.ts';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { runProcess } from '../kernel/subprocess.ts';
import { SUPPORTED_NODE_MAJOR } from '../toolchain/node-runtime-contract.mjs';
import { evaluateCommandRuntimePreflight } from '../lib/command-runtime-bootstrap.mjs';
import { resolveTargetContext } from '../lib/target-context.ts';
import { selectRuntimeAdapter } from '../runtime/registry.ts';
import type { RuntimeAdapter, RuntimeWorker, RuntimeWorkerIdentity, RuntimeResult, RuntimeCallOptions } from '../runtime/contracts.ts';
import { overlayExecutorProfileEnv } from '../executor-profile-store.ts';
import {
  currentWorkerAssignmentByDeliverable, listCurrentWorkerAssignmentRecords, parseDelegatedIntegrationMarker, resolveWorkerAssignmentStorePath,
  retireCurrentWorkerAssignment, acquireWorkerLaunchIntent, updateWorkerLaunchIntent,
  workerLaunchIntentStillCurrent, completeWorkerLaunchIntent, discardPristineWorkerLaunchIntent, publishCurrentWorkerAssignment,
  readWorkerAssignmentStore,
  type WorkerLaunchIntent, type WorkerLaunchKey,
  sameDelegatedIntegrationMarker, type DelegatedIntegrationMarker, type WorkerAssignment, type WorkerAssignmentRecord,
} from '../lib/worker-assignment-store.ts';
import {
  buildExecutorCommand,
  buildProviderInvocation,
  CLAUDE_TASK_ROUTE_CAPABILITIES,
  claudeHelpEdgeCapabilities,
  CURSOR_TASK_ROUTE_CAPABILITIES,
  evaluateExecutorRouteAdmission,
  EXECUTOR_FAMILY_DESCRIPTORS,
  executorCatalogContains,
  buildOpenCodeAgentOverlay,
  pinnedProbeCommand,
  openCodeAgentConfigFromInfo,
  openCodeAgentSemantics,
  openCodeFleetBrowserDenyRulesAreTerminal,
  openCodeLaunchHasFleetBrowserDenies,
  validOpenCodeResumeSession,
  withOpenCodeFleetBrowserDenies,
  openCodeConfigPaths,
  openCodeEdgeCapabilities,
  openCodeVariantCatalog,
  profileNamesForTask,
  resolveSemanticExecutorProfile,
  withMergeExecutorProfileDefaults,
  type ExecutorFamily,
  type ExecutorRoute,
  type SemanticExecutorProfile,
} from '../executor-profile-policy.ts';
import { installManagerPushGuard, restoreManagerPushGuardForClaude } from './manager-push-guard.ts';
import { runSupervisedWorkerStart, readTerminalGoneDispatch, ownedPredecessorRoute, type SupervisedWorkerStartResult, type WorkerStartMode } from './supervised-worker-start.ts';
import { observeCurrentWorkerAssignmentLifecycle, type TerminalGoneAssignmentEvidence, type RuntimeAssignmentLifecycleObservation } from '../lib/worker-assignment-runtime.ts';
import { collectProcessEvidence } from '../worktree-lifecycle/operations.ts';
import { cancelledLaunchHistoryUnowned, readDeadUnownedWorkerLaunchIntent, readWorkerAssignmentStore as readLaunchAssignmentStore,
  type SettledCancelledLaunchTask } from '../lib/worker-assignment-store.ts';
import { parseGitWorktreePorcelain } from '../worktree-lifecycle/core.ts';

export const LAUNCH_ASSISTANT_SCHEMA = 'supervised-task-launch-assistant/v1' as const;
export const LAUNCH_STARTUP_OBSERVATION_WINDOW_MS = 30_000;
export const LAUNCH_WORK_CLASSES = ['manager', 't1', 't2', 't3', 'merge'] as const;
export const CANONICAL_MERGE_LAUNCH_COMMAND = 'node --experimental-strip-types scripts/pr2-foundation/supervised-task-launch-assistant.ts --project "$PROJECT_ID" --work-class merge --task "$TASK_ID" --worktree "path:$PRIMARY_ROOT"';
const CANONICAL_DELEGATED_MERGE_LAUNCH_COMMAND = 'node --experimental-strip-types scripts/pr2-foundation/supervised-task-launch-assistant.ts --project "$PROJECT_ID" --work-class merge --task "$TASK_ID" --issue-number "$ISSUE_NUMBER" --delegated-integration "$DELEGATED_INTEGRATION_JSON"';
export type LaunchWorkClass = (typeof LAUNCH_WORK_CLASSES)[number];
export type LaunchStage = 'command_preflight' | 'repository_preflight' | 'executor_profile'
  | 'manager_run' | 'manager_task' | 'dispatch_admission_early' | 'worktree_prepare'
  | 'terminal_prepare' | 'dispatch_admission_final' | 'supervised_start';
export type LaunchActor = 'operator' | 'orchestrator' | 'manager' | 'provider';

export interface StageTiming {
  readonly stage: LaunchStage;
  readonly startedAtMs: number;
  readonly finishedAtMs: number;
  readonly elapsedMs: number;
  readonly outcome: 'passed' | 'continued';
}

export interface LaunchResources {
  readonly repository: string;
  readonly issueNumber?: number;
  readonly runId?: string;
  readonly taskId?: string;
  readonly worktreeId?: string;
  readonly worktreeSelector?: string;
  readonly worktreePath?: string;
  readonly terminal?: RuntimeWorkerIdentity;
  readonly providerAgentTerminalId?: string;
  readonly dispatchId?: string;
}

export interface NextAction {
  readonly kind: 'repair_preflight' | 'repair_executor_profile' | 'reconcile_manager_run'
    | 'reconcile_manager_task' | 'reconcile_dispatch' | 'reconcile_worktree_setup' | 'remediate_terminal'
    | 'retry_supervised_start' | 'reconcile_supervised_start' | 'start_new_task';
  readonly requestId?: string;
  readonly command?: string;
  readonly note?: string;
}

export interface ExecutorSelectionTuple {
  readonly agent: string;
  readonly model: string;
  readonly effort: string;
}

/** Launcher/native-spawn input only; never a remotely observed provider-internal model. */
export interface ExecutorSelection {
  readonly provenance: 'per-launch' | 'stored-profile';
  readonly requested?: ExecutorSelectionTuple;
  readonly admitted?: ExecutorSelectionTuple;
}

export interface ContinueResult {
  readonly schema: typeof LAUNCH_ASSISTANT_SCHEMA;
  readonly outcome: 'continue';
  readonly workClass: LaunchWorkClass;
  readonly stage: LaunchStage;
  readonly observedCause: string;
  readonly resources: LaunchResources;
  readonly responsibleActor: LaunchActor;
  readonly evidence: Readonly<Record<string, unknown>>;
  readonly nextAction: NextAction;
  readonly executorSelection?: ExecutorSelection;
  readonly startedAtMs: number;
  readonly finishedAtMs: number;
  readonly elapsedMs: number;
  readonly firstAbsentOrFailedCheckpoint: LaunchStage;
  readonly timings: readonly StageTiming[];
}

export interface ReadyResult {
  readonly schema: typeof LAUNCH_ASSISTANT_SCHEMA;
  readonly outcome: 'ready';
  readonly workClass: LaunchWorkClass;
  readonly resources: LaunchResources & {
    readonly taskId: string;
    readonly worktreeId: string;
    readonly worktreeSelector: string;
    readonly worktreePath: string;
    readonly terminal?: RuntimeWorkerIdentity;
    readonly providerAgentTerminalId?: string;
    readonly dispatchId: string;
  };
  readonly supervisedStart: {
    readonly ok: true;
    readonly reason: 'ready_and_assignment_bound';
    readonly assignmentBound: true;
  };
  readonly executorSelection?: ExecutorSelection;
  readonly startedAtMs: number;
  readonly finishedAtMs: number;
  readonly elapsedMs: number;
  readonly timings: readonly StageTiming[];
}

export type LaunchResult = ContinueResult | ReadyResult;
export type EdgeResult<T> =
  | { readonly status: 'ok'; readonly value: T; readonly evidence?: Readonly<Record<string, unknown>> }
  | { readonly status: 'continue'; readonly cause: string; readonly actor: LaunchActor;
      readonly evidence?: Readonly<Record<string, unknown>>; readonly nextAction: NextAction };

type IssueAssignmentObservation = WorkerAssignment | null | Extract<EdgeResult<never>, { status: 'continue' }>;

export function observeSelectedIssueAssignment(
  file: string, issueNumber: number, projectId: string, repository: string,
): IssueAssignmentObservation {
  const rows = listCurrentWorkerAssignmentRecords(file);
  const matches = rows?.filter((row): row is WorkerAssignment => row.issueNumber === issueNumber) ?? [];
  if (!rows || rows.some((row) => row.projectId !== projectId || row.repository.toLowerCase() !== repository.toLowerCase())) {
    return { status: 'continue', cause: 'assignment_store_untrusted', actor: 'orchestrator',
      evidence: { issueNumber, storePath: file }, nextAction: { kind: 'reconcile_dispatch',
        note: 'the selected assignment-store census is unreadable, malformed or belongs to another project/repository; the owning orchestrator must reconcile the exact Issue/store read-only before any launch; do not treat unknown as absence' } };
  }
  if (matches.length > 1) {
    const claims = matches.map((row) => ({ taskId: row.taskId, dispatchId: row.bindingKey, assignmentId: row.assignmentId }));
    return { status: 'continue', cause: 'issue_assignment_ambiguous', actor: 'orchestrator',
      evidence: { issueNumber, claims }, nextAction: { kind: 'reconcile_dispatch',
        note: `the owning orchestrator must reconcile Issue ${issueNumber} and all conflicting rows read-only: ${JSON.stringify(claims)}; no Task/terminal/Dispatch creation or automatic store repair` } };
  }
  return matches[0] ?? null;
}

export interface ExecutorProfile {
  readonly family: ExecutorFamily;
  readonly route: ExecutorRoute;
  readonly launchCommand: string;
  /** Closed native Claude selection; verified again from the bound pane's footer. */
  readonly model?: string;
  readonly effort?: string;
  readonly agentName?: string;
  readonly inlineConfigJson?: string;
  /** Required profile-pinned absolute OpenCode binary, shared by all probes and spawn. */
  readonly executable?: string;
  readonly providerArgs?: readonly string[];
  /** Exact task-surface agent/model/effort tuple the resolver admitted. */
  readonly selection?: ExecutorSelectionTuple;
  readonly names: readonly [string, string, string];
}

export interface PreparedWorktree {
  readonly id?: string;
  readonly selector: string;
  readonly path?: string;
  readonly repositorySelector?: string;
  readonly setupWitness: 'same_invocation_complete' | 'proven_reuse' | 'provider_top_level';
  /** Clean same-invocation manager placement tip (fetched selected default or verified PR head); never captured on reuse. */
  readonly placementSeedOid?: string;
  /** Same-invocation census, before the unit terminal starts; never populated on reuse. */
  readonly creationTerminals?: readonly CreationTerminal[];
}

export interface CreationTerminal {
  readonly handle: string;
  readonly incarnationId: string;
}

export interface WorktreePreparationRequest {
  readonly repository: string;
  readonly issueNumber?: number;
  readonly taskId: string;
  readonly worktreeSelector?: string;
  readonly worktreeName?: string;
  readonly baseBranch?: string;
  readonly defaultBranch?: string;
  readonly providerTopLevel?: boolean;
  readonly managerRefresh?: boolean;
  /** Existing primary checkout only; merge never creates or refreshes a worktree. */
  readonly primaryReuseRoot?: string;
  /** Only populated after native Run/Task membership was proven for an existing manager. */
  readonly managerTaskRunId?: string;
  /** Exact Issue-owned predecessor for an existing worker's worktree (not a guess from path). */
  readonly reuseAssignment?: WorkerAssignment;
  /** Explicit author start: first placement on an existing clean, unowned worktree. */
  readonly authorFirstPlacement?: boolean;
  /** Explicit author start: the verified unique open Issue-closing PR to continue. */
  readonly authorPr?: FreshPrHead;
  readonly launchIntent?: WorkerLaunchIntent;
  /** Only a previously setup-complete path recorded under this exact claim. */
  readonly recoverPreparedWorktree?: boolean;
  readonly recoverWorktreeMutation?: boolean;
  /** Persist the owned mutation immediately before native create, not during read-only admission. */
  readonly beforeWorktreeCreate?: () => Promise<EdgeResult<true>>;
  /** Read-only vacancy/settled-occupant admission before a fresh manager Task is allocated. */
  readonly inspectNamedOccupantOnly?: boolean;
}

export type DispatchObservation = { readonly kind: 'absent' }
  | { readonly kind: 'present'; readonly dispatchId?: string; readonly status?: string };

/** A terminal Dispatch is reusable only for its exact current Issue/Task assignment. */
function sameTaskTerminalDispatch(
  observed: DispatchObservation,
  assignment: WorkerAssignmentRecord | null,
  taskId: string,
  adapterId: string,
): boolean {
  return observed.kind === 'present'
    && Boolean(assignment
      && observed.dispatchId === assignment.bindingKey
      && assignment.taskId === taskId
      && assignment.kind === 'local'
      && assignment.provider === adapterId
      && ['failed', 'abandoned', 'cancelled', 'done', 'completed'].includes(observed.status ?? ''));
}

const FIRST_START_COMMAND = 'node --experimental-strip-types scripts/pr2-foundation/supervised-task-launch-assistant.ts';

function mergeSameTaskCommand(input: LaunchInput, taskId: string, repository: string): string {
  return `${FIRST_START_COMMAND} --project ${quote(input.projectId!)} --repository ${quote(repository)} --work-class merge --task ${quote(taskId)} --worktree ${quote(`path:${input.primaryRoot}`)}`;
}

/**
 * A present Dispatch with no current assignment for this Task is never resumed by
 * a same-Task successor. The lawful next step is a coordinator-authorized new
 * Task through the existing first-start route.
 */
function freshDispatchNotAbsent(
  input: LaunchInput,
  taskId: string,
  observed: Extract<DispatchObservation, { kind: 'present' }>,
  current: WorkerAssignmentRecord | null,
  reconcileNote: string,
): Omit<Extract<EdgeResult<never>, { status: 'continue' }>, 'status'> {
  const evidence = {
    dispatchState: 'present',
    ...(observed.status ? { dispatchStatus: observed.status } : {}),
    taskId,
    ...(input.runId?.trim() ? { runId: input.runId.trim() } : {}),
  };
  if (input.workClass === 'merge' || current?.taskId === taskId) {
    return {
      cause: 'fresh_dispatch_not_absent', actor: 'orchestrator', evidence,
      nextAction: { kind: 'reconcile_dispatch', note: reconcileNote },
    };
  }
  return {
    cause: 'fresh_dispatch_not_absent', actor: 'orchestrator',
    evidence: { ...evidence, assignment: 'absent' },
    nextAction: {
      kind: 'start_new_task',
      note: `no current assignment owns Task ${taskId}; inspect the exact Dispatch read-only and preserve the old checkout, including dirty bytes. The coordinator must supply the selected project, ${input.workClass === 'manager' ? 'original Run, fresh manager brief' : 'separately authorized new --task (without manager-only --run/--manager-brief)'} and ${input.issueNumber && input.projectId
        ? `canonical numbered --worktree-name ${numberedLaunchIdentity(input.projectId, input.repository, input.issueNumber, input.workClass).worktreeName}`
        : 'unique worktree name'}. If one open same-repository Issue-closing PR has a verified default base and fetched head, use a fresh named worktree on origin/<verified PR branch>; otherwise separately authorize a clean default-branch first start. No executable retry is resolved here.`,
    },
  };
}

export type ManagerBriefTemplateName = 'manager-preamble.md' | 'ff-prompt-universal.md';

export interface LaunchInput {
  readonly repository: string;
  readonly projectId?: string;
  readonly workClass: LaunchWorkClass;
  readonly primaryRoot?: string;
  /** Absolute pack checkout that owns the merge skill, from the selected project card. */
  readonly packRoot?: string;
  /** One-command merge Task creation; existing --task launches do not use this field. */
  readonly prNumber?: number;
  readonly mergeInstruction?: string;
  readonly mergeWaiverLine?: string;
  readonly issueNumber?: number;
  readonly delegatedIntegration?: DelegatedIntegrationMarker;
  readonly runId?: string;
  readonly taskId?: string;
  readonly managerBrief?: string;
  readonly worktreeSelector?: string;
  readonly worktreeName?: string;
  /** Exact native terminal to reuse for a new manager Task, without spawning. */
  readonly existingTerminal?: string;
  readonly baseBranch?: string;
  readonly defaultBranch?: string;
  readonly env?: Readonly<NodeJS.ProcessEnv>;
  /** One-shot t1|t2|t3 executor, applied after the stored-profile overlay; never persisted. */
  readonly executor?: ExecutorSelectionTuple;
  readonly cwd?: string;
  readonly startMode?: WorkerStartMode;
  /**
   * One-shot caller selection of an author start (t1|t2|t3 with --issue-number and
   * --task). Never inferred from Task/branch/Issue text; never persisted.
   */
  readonly launchPurpose?: LaunchPurpose;
}

export type LaunchPurpose = 'author';

export interface RestoreWorktreeIdentity {
  readonly id: string;
  readonly path: string;
}

export interface ManagerPushGuardRequest {
  readonly repository: string;
  readonly worktreePath: string;
  readonly defaultBranch: string;
  readonly placementSeedOid?: string;
}

export interface MergePrSnapshot {
  readonly number: number;
  readonly state: 'open';
  readonly baseRef: string;
  readonly baseRepository: string;
  readonly headSha: string;
}

export interface LaunchDependencies {
  readonly commandPreflight: () => Promise<EdgeResult<true>> | EdgeResult<true>;
  readonly repositoryPreflight: (repository: string) => Promise<EdgeResult<true>>;
  readonly resolveProfile: (
    workClass: LaunchWorkClass,
    env: Readonly<NodeJS.ProcessEnv>,
    startMode?: WorkerStartMode,
  ) => Promise<EdgeResult<ExecutorProfile>> | EdgeResult<ExecutorProfile>;
  readonly observeManagerRun: (runId: string) => Promise<EdgeResult<{ readonly runId: string; readonly coordinatorHandle?: string }>>;
  /** Read the exact open PR/base/head via tracked GitHub REST before any Task create. */
  readonly readMergePr?: (repository: string, prNumber: number) => Promise<EdgeResult<MergePrSnapshot>>;
  readonly proveManagerTaskMembership: (runId: string, taskId: string) => Promise<EdgeResult<{ readonly taskId: string }>>;
  readonly readManagerBriefTemplate: (name: ManagerBriefTemplateName) => Promise<EdgeResult<string>> | EdgeResult<string>;
  readonly readIssueTitle: (repository: string, issueNumber: number) => Promise<EdgeResult<string>>;
  readonly createManagerTask: (runId: string, brief: string, options?: ManagerTaskCreateOptions) => Promise<EdgeResult<{ readonly taskId: string; readonly status: string }>>;
  /** The production numbered-launch boundary supplies this exact Run census. */
  readonly observeKeyedTasks?: (runId: string, taskTitle: string) => Promise<EdgeResult<readonly KeyedLaunchTask[]>>;
  /** Existing selected-base/PR-head observation, before Task creation and again before spawn. */
  readonly observeFreshManagerBase?: () => Promise<EdgeResult<FreshPrHead | null>>;
  /** Explicit author start: live unique open Issue-closing PR (null when none), before any effect. */
  readonly observeAuthorPr?: () => Promise<EdgeResult<FreshPrHead | null>>;
  /** Explicit author first placement: no live project assignment/Dispatch (any Issue) owns the selected worktree. */
  readonly observeWorktreeOwners?: (selected: RestoreWorktreeIdentity) => Promise<EdgeResult<true>>;
  readonly observeDispatch: (taskId: string) => Promise<EdgeResult<DispatchObservation>>;
  readonly replayOwnedStart?: (intent: WorkerLaunchIntent) => Promise<EdgeResult<string>>;
  readonly observeRecoveredLaunch?: (intent: WorkerLaunchIntent, dispatchId: string, runId?: string, selector?: string) =>
    Promise<EdgeResult<{ readonly worker: RuntimeWorker; readonly worktree: RestoreWorktreeIdentity }>>;
  readonly readCurrentAssignment: (issueNumber: number) => IssueAssignmentObservation;
  /** Assignment store behind readCurrentAssignment; lets a fresh launch retire a settled same-Issue holder. */
  readonly assignmentStoreFile?: string;
  /** Existing issue-less assignment, selected only by the exact Task/Dispatch deliverable. */
  readonly readUnnumberedAssignment?: (taskId: string, dispatchId: string) => WorkerAssignmentRecord | null;
  /** Read-only Orca worktree-show; never infer identity from --worktree text alone. */
  readonly resolveRestoreWorktree?: (selector: string) => Promise<EdgeResult<RestoreWorktreeIdentity>>;
  /** Complete native terminal list, scoped to this worktree, and Linux CWD/descendant census. */
  readonly observeRestoreQuiescence?: (path: string, admittedPlacement?: AdmittedRetryPlacement) => Promise<EdgeResult<true>>;
  /** Read-only native Dispatch census for an admitted, still-unbound retry pane. */
  readonly observeRetryPlacementUnbound?: (path: string, terminalId: string, taskId: string) => Promise<EdgeResult<true>>;
  /** Native exact-Dispatch/worker-absent witness, not an assignment/store guess. */
  readonly proveTerminalGone?: (assignment: WorkerAssignmentRecord) => Promise<TerminalGoneAssignmentEvidence | null>;
  readonly prepareOwnedExactRetry?: (assignment: WorkerAssignmentRecord, intent: WorkerLaunchIntent, runId: string | undefined, selector: string | undefined, stillCurrent: () => boolean, protectPredecessor: (path: string) => Promise<EdgeResult<true>>) => Promise<EdgeResult<RestoreWorktreeIdentity & { readonly route: WorkerStartMode }>>;
  readonly inspectNamedWorktree?: (input: WorktreePreparationRequest) => Promise<EdgeResult<PreparedWorktree>>;
  readonly prepareWorktree: (input: WorktreePreparationRequest) => Promise<EdgeResult<PreparedWorktree>>;
  readonly captureLaunchShells?: (worktree: PreparedWorktree) => Promise<readonly CreationTerminal[]>;
  readonly cleanupLaunchShells?: (worktree: PreparedWorktree, unitTerminalId: string) => Promise<void>;
  /** Native show/list read-back of a newly created terminal on its selected worktree. */
  readonly readTerminalAttachment: (worktree: PreparedWorktree, terminal: RuntimeWorkerIdentity) => Promise<TerminalAttachment>;
  /** Non-Claude manager push guard; a resolved Claude-family manager is the local route. */
  readonly installManagerPushGuard?: (input: ManagerPushGuardRequest) => Promise<EdgeResult<true>> | EdgeResult<true>;
  /** Restore recorded B5 hooks only on an existing Claude-family manager worktree. */
  readonly restoreClaudeManagerGuard?: (worktreePath: string) => Promise<EdgeResult<true>> | EdgeResult<true>;
  readonly finalizeProfile?: (profile: ExecutorProfile, worktreePath: string, resumeSession?: string, dataRoot?: string, launchIds?: OpenCodeLaunchIds) => Promise<EdgeResult<ExecutorProfile>>;
  readonly adapter: RuntimeAdapter;
  readonly runSupervisedStart: typeof runSupervisedWorkerStart;
  readonly now: () => number;
  /** Monotonic admission clock; owner-local override permits deterministic deadline tests. */
  readonly monotonicNow?: () => number;
  /** Non-spinning retry spacing; owner-local override for synthetic tests. */
  readonly delay?: (ms: number) => Promise<void>;
}

const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string => typeof value === 'string' ? value.trim() : '';
const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
const sameIdentity = (a: RuntimeWorkerIdentity, b: RuntimeWorkerIdentity): boolean =>
  a.runtime === b.runtime && a.id === b.id && a.generation === b.generation;

function nativeRuntimeError(
  failure: { readonly reason: string },
): { readonly code: string; readonly message: string } | null {
  const candidate = (failure as typeof failure & { readonly nativeError?: unknown }).nativeError;
  if (!record(candidate)) return null;
  const code = text(candidate.code);
  const message = text(candidate.message);
  return code || message ? { code, message } : null;
}

const MANAGER_BRIEFS_DIRECTORY = join(homedir(), '.local', 'state', 'create-issue-draft', 'briefs');
const FIREFIGHTER_BRIEF_MARKER = /\bfirefighter\b/iu;

function markdownHeadingText(markdown: string): string {
  for (const line of markdown.split(/\r?\n/u)) {
    const match = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/u);
    if (match?.[1]) return match[1].trim();
  }
  return '';
}

function normalizedHeadingLine(line: string): string {
  const match = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/u);
  return (match?.[1] ?? line).trim();
}

function startsWithHeadingText(value: string, heading: string): boolean {
  const firstLine = value.trimStart().split(/\r?\n/u, 1)[0] ?? '';
  return normalizedHeadingLine(firstLine) === heading;
}

function containsMarkdownHeadingText(value: string, heading: string): boolean {
  return value.split(/\r?\n/u).some((line) => {
    const match = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/u);
    return match?.[1]?.trim() === heading;
  });
}

function stripTemplateSeparator(value: string): string {
  return value.replace(/^(?:\r?\n){1,2}/u, '');
}

function normalizedTemplateStructure(value: string): string {
  return value
    .replace(/\r\n/gu, '\n')
    .split('\n')
    .map((line) => line.trimEnd().replace(/[ \t]+/gu, ' '))
    .join('\n');
}

function leadingLinePrefix(value: string, lineCount: number): { readonly prefix: string; readonly tail: string } | null {
  let offset = 0;
  for (let line = 1; line < lineCount; line += 1) {
    const lineBreak = value.slice(offset).match(/\r?\n/u);
    if (!lineBreak || lineBreak.index === undefined) return null;
    offset += lineBreak.index + lineBreak[0].length;
  }
  const nextLineBreak = value.slice(offset).match(/\r?\n/u);
  const end = nextLineBreak?.index === undefined ? value.length : offset + nextLineBreak.index;
  return { prefix: value.slice(0, end), tail: value.slice(end) };
}

function recognizedManagerPrefix(
  brief: string,
  canonical: string,
): { readonly exact: boolean; readonly tail: string } | null {
  if (brief.startsWith(canonical)) {
    return { exact: true, tail: stripTemplateSeparator(brief.slice(canonical.length)) };
  }

  const canonicalCore = canonical.replace(/(?:\r?\n)+$/u, '');
  const canonicalLineCount = canonicalCore.split(/\r?\n/u).length;
  const candidate = leadingLinePrefix(brief, canonicalLineCount);
  if (!candidate) return null;
  if (normalizedTemplateStructure(candidate.prefix) !== normalizedTemplateStructure(canonicalCore)) return null;
  return { exact: false, tail: stripTemplateSeparator(candidate.tail) };
}

function noncanonicalManagerTail(brief: string, canonical: string): string {
  const canonicalCore = canonical.replace(/(?:\r?\n)+$/u, '');
  const candidate = leadingLinePrefix(brief, canonicalCore.split(/\r?\n/u).length);
  return candidate ? stripTemplateSeparator(candidate.tail) : '';
}

function prependFullTemplate(template: string, body: string): string {
  if (!body) return template;
  if (template.endsWith('\n\n')) return `${template}${body}`;
  if (template.endsWith('\n')) return `${template}\n${body}`;
  return `${template}\n\n${body}`;
}

function invalidTemplateHeading(name: ManagerBriefTemplateName): EdgeResult<string> {
  return {
    status: 'continue',
    cause: 'manager_brief_template_heading_missing',
    actor: 'operator',
    evidence: { template: name },
    nextAction: {
      kind: 'reconcile_manager_task',
      note: `restore a Markdown heading in the canonical ${name} before creating a manager Task`,
    },
  };
}

function noncanonicalManagerPreamble(): EdgeResult<string> {
  return {
    status: 'continue',
    cause: 'manager_brief_preamble_noncanonical',
    actor: 'manager',
    evidence: { template: 'manager-preamble.md' },
    nextAction: {
      kind: 'reconcile_manager_task',
      note: 'provide the exact current canonical manager preamble when a firefighter brief cannot be safely composed from noncanonical preamble bytes',
    },
  };
}

export function readManagerBriefTemplateFromDisk(
  name: ManagerBriefTemplateName,
  directory: string = MANAGER_BRIEFS_DIRECTORY,
): EdgeResult<string> {
  const templatePath = join(directory, name);
  try {
    const value = readFileSync(templatePath, 'utf8');
    return value ? { status: 'ok', value } : {
      status: 'continue',
      cause: 'manager_brief_template_unavailable',
      actor: 'operator',
      evidence: { template: name, path: templatePath, errorCode: 'empty' },
      nextAction: {
        kind: 'reconcile_manager_task',
        note: `restore a readable non-empty canonical ${name} before creating a manager Task`,
      },
    };
  } catch (error) {
    const errorCode = record(error) && typeof error.code === 'string' ? error.code : 'read_failed';
    return {
      status: 'continue',
      cause: 'manager_brief_template_unavailable',
      actor: 'operator',
      evidence: { template: name, path: templatePath, errorCode },
      nextAction: {
        kind: 'reconcile_manager_task',
        note: `restore a readable canonical ${name} before creating a manager Task`,
      },
    };
  }
}

async function prepareFreshManagerBrief(
  input: { readonly repository: string; readonly issueNumber?: number; readonly brief: string },
  deps: Pick<LaunchDependencies, 'readManagerBriefTemplate' | 'readIssueTitle'>,
): Promise<EdgeResult<string>> {
  const managerTemplate = await deps.readManagerBriefTemplate('manager-preamble.md');
  if (managerTemplate.status !== 'ok') return managerTemplate;
  const managerHeading = markdownHeadingText(managerTemplate.value);
  if (!managerHeading) return invalidTemplateHeading('manager-preamble.md');

  const managerHeadingPresent = startsWithHeadingText(input.brief, managerHeading);
  const managerPrefix = managerHeadingPresent
    ? recognizedManagerPrefix(input.brief, managerTemplate.value)
    : null;
  const exactManagerPrefix = managerPrefix?.exact === true;
  const managerTail = managerPrefix?.tail ?? input.brief;

  let issueTitle = '';
  if (input.issueNumber) {
    const issueTitleEdge = await deps.readIssueTitle(input.repository, input.issueNumber);
    if (issueTitleEdge.status !== 'ok') return issueTitleEdge;
    issueTitle = issueTitleEdge.value;
  }
  const issueNamesFirefighter = FIREFIGHTER_BRIEF_MARKER.test(issueTitle);

  if (managerHeadingPresent && !managerPrefix) {
    const deltaNamesFirefighter = FIREFIGHTER_BRIEF_MARKER.test(
      noncanonicalManagerTail(input.brief, managerTemplate.value),
    );
    if (issueNamesFirefighter || deltaNamesFirefighter) return noncanonicalManagerPreamble();
    return { status: 'ok', value: input.brief };
  }

  const deltaNamesFirefighter = FIREFIGHTER_BRIEF_MARKER.test(managerTail);
  if (managerPrefix && !managerPrefix.exact) {
    if (issueNamesFirefighter || deltaNamesFirefighter) return noncanonicalManagerPreamble();
    return { status: 'ok', value: input.brief };
  }

  if (!issueNamesFirefighter && !deltaNamesFirefighter) {
    return {
      status: 'ok',
      value: exactManagerPrefix ? input.brief : prependFullTemplate(managerTemplate.value, input.brief),
    };
  }

  const firefighterTemplate = await deps.readManagerBriefTemplate('ff-prompt-universal.md');
  if (firefighterTemplate.status !== 'ok') return firefighterTemplate;
  const firefighterHeading = markdownHeadingText(firefighterTemplate.value);
  if (!firefighterHeading) return invalidTemplateHeading('ff-prompt-universal.md');

  if (containsMarkdownHeadingText(managerTail, firefighterHeading)) {
    return {
      status: 'ok',
      value: exactManagerPrefix ? input.brief : prependFullTemplate(managerTemplate.value, input.brief),
    };
  }

  const body = prependFullTemplate(firefighterTemplate.value, managerTail);
  return { status: 'ok', value: prependFullTemplate(managerTemplate.value, body) };
}

function supportedStartMode(value: WorkerStartMode | undefined): value is ExecutorRoute | undefined {
  return value === undefined || value === 'provider_new_top_level' || value === 'exact_terminal_worktree';
}

const EXECUTOR_OVERRIDE_CLASSES: readonly LaunchWorkClass[] = ['t1', 't2', 't3'];
const EXECUTOR_OVERRIDE_KEYS = ['agent', 'model', 'effort'] as const;

export function parseExecutorOverride(raw: string): ExecutorSelectionTuple {
  let decoded: unknown;
  try { decoded = JSON.parse(raw); }
  catch { throw new Error('--executor must be valid JSON'); }
  if (!record(decoded)) throw new Error('--executor must be a JSON object');
  const keys = Object.keys(decoded);
  if (keys.length !== EXECUTOR_OVERRIDE_KEYS.length || !EXECUTOR_OVERRIDE_KEYS.every((key) => keys.includes(key))) {
    throw new Error('--executor requires exactly the members agent, model and effort');
  }
  const [agent, model, effort] = EXECUTOR_OVERRIDE_KEYS.map((key) => decoded[key]);
  if (![agent, model, effort].every((value) => typeof value === 'string' && value.trim())) {
    throw new Error('--executor agent, model and effort must be non-empty strings');
  }
  return { agent: text(agent), model: text(model), effort: text(effort) };
}

/** Replaces exactly the selected worker class profile variables; empty without an override. */
export function executorOverrideEnv(workClass: LaunchWorkClass, executor?: ExecutorSelectionTuple): Record<string, string> {
  if (!executor) return {};
  if (!EXECUTOR_OVERRIDE_CLASSES.includes(workClass)) throw new Error('--executor applies only to --work-class t1|t2|t3');
  const [agent, model, effort] = profileNamesForTask(workClass);
  return { [agent]: executor.agent, [model]: executor.model, [effort]: executor.effort };
}

function profileResolutionEdge(
  workClass: LaunchWorkClass,
  env: Readonly<NodeJS.ProcessEnv>,
): EdgeResult<SemanticExecutorProfile> {
  const names = profileNamesForTask(workClass);
  const resolved = resolveSemanticExecutorProfile({
    surface: 'task', names, env: workClass === 'merge' ? withMergeExecutorProfileDefaults(env) : env,
  });
  if (resolved.ok) return { status: 'ok', value: resolved.profile };
  const variableKey = resolved.code === 'executor_profile_missing' ? 'missingVariables'
    : resolved.code === 'executor_profile_malformed' ? 'malformedVariables'
      : resolved.code === 'executor_route_unavailable' ? 'modelVariable'
        : resolved.code === 'executor_effort_channel_unavailable' ? 'effortVariable' : 'agentVariable';
  const evidence = resolved.code === 'executor_profile_missing' || resolved.code === 'executor_profile_malformed'
    ? { [variableKey]: resolved.variables }
    : { [variableKey]: resolved.variables[0] };
  const note = resolved.code === 'executor_profile_missing'
    ? `export the required stable profile variables: ${resolved.variables.join(',')}`
    : resolved.code === 'executor_profile_malformed'
      ? `repair malformed stable profile variables: ${resolved.variables.join(',')}`
      : resolved.code === 'executor_route_unavailable'
        ? `select one of the closed Claude Code model IDs through ${resolved.variables[0]}`
        : resolved.code === 'executor_effort_channel_unavailable'
          ? `select a supported Claude Code effort level through ${resolved.variables[0]}`
          : `select a supported executor family through ${resolved.variables[0]}`;
  return {
    status: 'continue', cause: resolved.code, actor: 'operator', evidence,
    nextAction: { kind: 'repair_executor_profile', note },
  };
}

function admittedProfile(
  semantic: SemanticExecutorProfile,
  route: ExecutorRoute,
): EdgeResult<ExecutorProfile> {
  const invocation = buildExecutorCommand(semantic);
  const provider = buildProviderInvocation(semantic);
  if (route === 'provider_new_top_level' && !provider) return {
    status: 'continue', cause: 'executor_route_unavailable', actor: 'operator',
    evidence: { executorFamily: semantic.family, route },
    nextAction: { kind: 'repair_executor_profile', note: 'select an executor route whose model and effort channels are proven' },
  };
  return {
    status: 'ok',
    value: {
      family: semantic.family,
      route,
      launchCommand: invocation.command,
      ...(semantic.family === 'claude' ? { model: semantic.model, effort: semantic.effort } : {}),
      ...(invocation.agentName ? { agentName: invocation.agentName } : {}),
      ...(invocation.inlineConfigJson ? { inlineConfigJson: invocation.inlineConfigJson } : {}),
      ...(semantic.family === 'opencode' && semantic.opencodeExecutable ? { executable: semantic.opencodeExecutable } : {}),
      ...(provider ? { providerArgs: provider.argv } : {}),
      selection: { agent: EXECUTOR_FAMILY_DESCRIPTORS[semantic.family].taskAgentToken, model: semantic.model, effort: semantic.effort },
      names: semantic.names,
    },
    evidence: { executorFamily: semantic.family, route, profileVariables: semantic.names },
  };
}

export function resolveExecutorProfile(
  workClass: LaunchWorkClass,
  env: Readonly<NodeJS.ProcessEnv> = process.env,
  startMode?: WorkerStartMode,
): EdgeResult<ExecutorProfile> {
  const semanticEdge = profileResolutionEdge(workClass, env);
  if (semanticEdge.status !== 'ok') return semanticEdge;
  if (!supportedStartMode(startMode)) return {
    status: 'continue', cause: 'executor_route_mismatch', actor: 'orchestrator', evidence: { executorFamily: semanticEdge.value.family },
    nextAction: { kind: 'repair_executor_profile', note: 'select a supported worker-start composition route' },
  };
  const capabilities = semanticEdge.value.family === 'cursor'
    ? CURSOR_TASK_ROUTE_CAPABILITIES
    : semanticEdge.value.family === 'claude'
      ? CLAUDE_TASK_ROUTE_CAPABILITIES : openCodeEdgeCapabilities([]);
  const verdict = evaluateExecutorRouteAdmission({
    profile: semanticEdge.value,
    ...(startMode ? { startMode } : {}),
    edgeCapabilities: capabilities,
  });
  if (!verdict.ok) return {
    status: 'continue', cause: verdict.refusal, actor: 'operator',
    evidence: { executorFamily: semanticEdge.value.family, profileVariables: semanticEdge.value.names },
    nextAction: { kind: 'repair_executor_profile', note: 'select an executor route whose model and effort channels are proven' },
  };
  return admittedProfile(semanticEdge.value, verdict.route);
}

function openCodeLaunchRefusal(workClass: LaunchWorkClass, delegatedIntegration = false): {
  readonly cause: string;
  readonly actor: LaunchActor;
  readonly evidence: Readonly<Record<string, unknown>>;
  readonly nextAction: NextAction;
} {
  const mergeCommand = delegatedIntegration ? CANONICAL_DELEGATED_MERGE_LAUNCH_COMMAND : CANONICAL_MERGE_LAUNCH_COMMAND;
  return {
    cause: 'opencode_launch_overlay_required', actor: 'orchestrator',
    evidence: { executorFamily: 'opencode', requiredEnvironment: 'OPENCODE_CONFIG_CONTENT' },
    nextAction: workClass === 'merge' ? {
      kind: 'repair_executor_profile',
      command: mergeCommand,
      note: `Use the pack's canonical merge launch command: ${mergeCommand}`,
    } : {
      kind: 'repair_executor_profile',
      note: `Restore the OPENCODE_CONFIG_CONTENT browser-deny overlay and rerun scripts/pr2-foundation/supervised-task-launch-assistant.ts with --work-class ${workClass}, retaining the original --run/--task and worktree arguments; do not switch to --work-class merge`,
    },
  };
}


/** Only the exact numbered implementation assignment may enter a delegated merge handoff. */
function matchesMergePredecessor(
  assignment: WorkerAssignment | null,
  input: LaunchInput,
  taskId: string,
  marker: DelegatedIntegrationMarker,
): assignment is WorkerAssignment {
  return Boolean(assignment
    && assignment.issueNumber === input.issueNumber
    && assignment.repository === input.repository.trim().toLowerCase()
    && assignment.taskId === taskId
    && assignment.kind === 'local' && assignment.provider === 'orca' && assignment.role === 'worker'
    && !assignment.delegatedIntegration
    && assignment.assignmentId === marker.predecessorAssignmentId
    && assignment.generation === marker.predecessorGeneration
    && assignment.bindingKey);
}

function mergeContextRequired(): Extract<EdgeResult<never>, { readonly status: 'continue' }> {
  return {
    status: 'continue', cause: 'merge_delegated_integration_required', actor: 'orchestrator',
    evidence: { requiredArguments: ['--issue-number', '--delegated-integration'] },
    nextAction: { kind: 'reconcile_manager_task', command: CANONICAL_DELEGATED_MERGE_LAUNCH_COMMAND,
      note: 'Supply the current Issue and exact existing PR/head/predecessor marker for the implementation assignment' },
  };
}

function mergePredecessorMismatch(): Extract<EdgeResult<never>, { readonly status: 'continue' }> {
  return {
    status: 'continue', cause: 'merge_delegated_predecessor_mismatch', actor: 'orchestrator',
    evidence: {},
    nextAction: { kind: 'reconcile_manager_task',
      note: 'Reconcile the exact current numbered implementation assignment and its PR/head/predecessor marker before launching merge' },
  };
}

function initialResources(input: LaunchInput): LaunchResources {
  return {
    repository: input.repository.trim().toLowerCase(),
    ...(input.issueNumber ? { issueNumber: input.issueNumber } : {}),
    ...(input.runId ? { runId: input.runId.trim() } : {}),
    ...(input.taskId ? { taskId: input.taskId.trim() } : {}),
  };
}

function continued(
  input: LaunchInput,
  stage: LaunchStage,
  edge: { cause: string; actor: LaunchActor; evidence?: Readonly<Record<string, unknown>>; nextAction: NextAction },
  resources: LaunchResources,
  startedAtMs: number,
  timings: StageTiming[],
  now: () => number,
): ContinueResult {
  const lastTiming = timings.at(-1);
  if (lastTiming?.stage === stage) {
    if (lastTiming.outcome !== 'continued') {
      timings[timings.length - 1] = { ...lastTiming, outcome: 'continued' };
    }
  } else {
    const failedAtMs = now();
    timings.push({
      stage,
      startedAtMs: failedAtMs,
      finishedAtMs: failedAtMs,
      elapsedMs: 0,
      outcome: 'continued',
    });
  }
  const finishedAtMs = now();
  // After --pr has created a Task, every refusal must retain the same Task
  // continuation. Keep a stage-specific retry/start command when one exists;
  // uncertain Dispatch/start outcomes must still be reconciled before a retry.
  const sameTaskCommand = input.workClass === 'merge' && input.prNumber !== undefined
    && edge.evidence?.errorCode !== 'task_not_startable'
    && !input.taskId && resources.taskId && input.projectId && input.primaryRoot
    ? mergeSameTaskCommand(input, resources.taskId, resources.repository) : null;
  const nextAction: NextAction = sameTaskCommand ? {
    ...edge.nextAction,
    ...(edge.nextAction.command ? {} : { command: sameTaskCommand }),
    note: [
      edge.nextAction.note,
      `After resolving ${stage}${stage.startsWith('dispatch_admission') || stage === 'supervised_start'
        ? ' and reconciling the exact Dispatch/start outcome' : ''}, continue the existing Task with ${sameTaskCommand}; never rerun --pr, which creates another Task.`,
    ].filter(Boolean).join(' '),
  } : edge.nextAction;
  return {
    schema: LAUNCH_ASSISTANT_SCHEMA,
    outcome: 'continue',
    workClass: input.workClass,
    stage,
    observedCause: edge.cause,
    resources,
    responsibleActor: edge.actor,
    evidence: edge.evidence ?? {},
    nextAction,
    startedAtMs,
    finishedAtMs,
    elapsedMs: Math.max(0, finishedAtMs - startedAtMs),
    firstAbsentOrFailedCheckpoint: stage,
    timings,
  };
}

async function checkpoint<T>(
  stage: LaunchStage,
  timings: StageTiming[],
  now: () => number,
  edge: () => Promise<EdgeResult<T>> | EdgeResult<T>,
): Promise<EdgeResult<T>> {
  const startedAtMs = now();
  const result = await edge();
  const finishedAtMs = now();
  timings.push({
    stage,
    startedAtMs,
    finishedAtMs,
    elapsedMs: Math.max(0, finishedAtMs - startedAtMs),
    outcome: result.status === 'ok' ? 'passed' : 'continued',
  });
  return result;
}

function retryProviderArgs(profile: ExecutorProfile): string[] {
  return (profile.providerArgs ?? []).map((arg) => arg.startsWith('--') ? arg : quote(arg));
}

const CLAUDE_ADMISSION_DEADLINE_MS = 60_000;
const CLAUDE_OBSERVATION_ATTEMPTS = 121;
const CLAUDE_OBSERVATION_GAP_MS = 500;

function canonicalClaudeCommand(profile: ExecutorProfile): string | null {
  if (profile.family !== 'claude' || !profile.model || !profile.effort) return null;
  // A closed direct grammar, not a shell-token substring or a wrapper forwarding guess.
  if (!((profile.model === 'claude-sonnet-5-5' && profile.effort === 'high')
    || (profile.model === 'claude-opus-5-5' && profile.effort === 'medium'))) return null;
  // #2884: the flag is part of the closed grammar; a pane without it is not a match.
  return `claude --permission-mode bypassPermissions --model ${quote(profile.model)} --effort ${quote(profile.effort)}`;
}

function normalizedOrcaClaudeCommand(command: string): string | null {
  const root = resolve(homedir(), '.config', 'orca', 'claude-agent-view');
  let invalidPlugin = false;
  let orcaInjected = false;
  const withoutPlugin = command.replace(
    /(^| )--plugin-dir (?:'([^']+)'|"([^"]+)"|([^\s'"]+))(?= |$)/gu,
    (match, _separator: string, single: string | undefined, double: string | undefined, bare: string | undefined) => {
      const pluginPath = single ?? double ?? bare ?? '';
      const withinRoot = relative(root, resolve(pluginPath)).replaceAll('\\', '/');
      if (!/^[0-9a-f]+\/orca-agent-view(?:\/[A-Za-z0-9_.-]+)*\/?$/iu.test(withinRoot)) {
        invalidPlugin = true;
        return match;
      }
      orcaInjected = true;
      return '';
    },
  );
  if (invalidPlugin) return null;
  if (!orcaInjected) return command;
  // Orca's native argv display can omit shell quotes around the exact model/effort values.
  return withoutPlugin.replace(
    /(^| )claude --permission-mode bypassPermissions --model (claude-(?:sonnet|opus)-5-5) --effort (high|medium)$/u,
    (_match, prefix: string, model: string, effort: string) =>
      `${prefix}claude --permission-mode bypassPermissions --model ${quote(model)} --effort ${quote(effort)}`,
  );
}

function matchingDirectClaudeCommand(
  profile: ExecutorProfile, command: string | undefined, projectId?: string,
): boolean {
  const direct = canonicalClaudeCommand(profile);
  if (!direct || !command) return false;
  const prefix = projectId ? `OPK_PROJECT_ID=${quote(projectId)} ` : '';
  const launchCommand = normalizedOrcaClaudeCommand(profile.launchCommand);
  const observedCommand = normalizedOrcaClaudeCommand(command);
  if (launchCommand !== direct && (!prefix || launchCommand !== prefix + direct)) return false;
  return observedCommand === direct || Boolean(prefix && observedCommand === prefix + direct);
}

/**
 * The native adapter-trimmed command is the only exposed launch-argument evidence.
 * Screen footer corroborates same-generation readiness, never substitutes for a
 * missing direct native command or proves actual process argv/model/effort.
 */
export async function claudePaneProfileObserved(
  profile: ExecutorProfile,
  worker: RuntimeWorker,
  adapter: RuntimeAdapter,
  options: {
    readonly deadlineMs?: number;
    readonly monotonicNow?: () => number;
    readonly expectedCommand?: string;
    readonly projectId?: string;
  } = {},
): Promise<boolean> {
  const now = options.monotonicNow ?? (() => performance.now());
  const budget = (): number | undefined => options.deadlineMs === undefined
    ? undefined : Math.max(0, Math.floor(Math.min(2_000, options.deadlineMs - now())));
  const firstBudget = budget();
  if (firstBudget !== undefined && firstBudget < 1) return false;
  const observed = adapter.observeComposerFamily?.(worker.identity,
    firstBudget === undefined ? undefined : { timeoutMs: firstBudget });
  if (!observed || observed.status !== 'known' || observed.family !== 'non-opencode'
    || !matchingDirectClaudeCommand(profile, observed.command, options.projectId)
    || (options.expectedCommand !== undefined
      && normalizedOrcaClaudeCommand(observed.command) !== normalizedOrcaClaudeCommand(options.expectedCommand))
    || (options.deadlineMs !== undefined && now() >= options.deadlineMs)) return false;
  if (!adapter.readBoundedOutputAsync) return false;
  const readBudget = budget();
  if (readBudget !== undefined && readBudget < 1) return false;
  let screen: Awaited<ReturnType<NonNullable<RuntimeAdapter['readBoundedOutputAsync']>>>;
  try {
    screen = await adapter.readBoundedOutputAsync({ worker: worker.identity, screen: true, limit: 120 },
      readBudget === undefined ? undefined : { timeoutMs: readBudget });
  } catch {
    return false;
  }
  if ((options.deadlineMs !== undefined && now() >= options.deadlineMs)
    || screen.status !== 'ok' || screen.value.source !== 'screen'
    || screen.value.terminalState !== 'running'
    || !sameIdentity(screen.value.worker, worker.identity)) return false;
  const lines = screen.value.lines.flatMap((line) => line.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/gu, '').split(/\r?\n/u));
  const logoPrefix = String.raw`\s*(?:[\u2580-\u259F]+\s+)*`;
  const splashRow = new RegExp(`^${logoPrefix}(?:✻\\s*)?(?:Welcome to\\s+)?Claude Code\\b`, 'iu');
  if (!lines.some((line) => splashRow.test(line))) return false;
  const footer = lines.slice(-20);
  const family = profile.model === 'claude-opus-5-5' ? 'Opus' : 'Sonnet';
  const statusRow = new RegExp(`^${logoPrefix}(?:Claude\\s+)?(?:Opus|Sonnet)(?:[- .]?5[- .]?5)\\b`, 'iu');
  const matches = footer.flatMap((line, index) => statusRow.test(line) ? [index] : []);
  if (matches.length !== 1) return false;
  const modelIndex = matches[0]!;
  // Detectable editor, fenced, quote or transcript frames cannot act as status.
  if (footer.slice(0, modelIndex + 1).some((line) =>
    /^\s*(?:```|~~~|>\s|(?:Transcript|Editor|Quoted)\s*:)/iu.test(line))) return false;
  const modelLine = new RegExp(`^${logoPrefix}(?:Claude\\s+)?${family}(?:[- .]?5[- .]?5)\\b`, 'iu');
  const row = footer[modelIndex]!;
  if (!modelLine.test(row)) return false;
  const effortLine = new RegExp(`^\\s*(?:effort\\s*(?:[:=]\\s*|\\s+)${profile.effort}|${profile.effort}\\s+effort)\\s*$`, 'iu');
  const suffix = row.replace(modelLine, '').replace(/^\s*[·|•]\s*/u, '').trim();
  // A status footer admits only one compatible effort row anywhere, or a
  // matching inline model/effort row without any separate effort status.
  // With no effort status at all, the already-matched native --model/--effort
  // command plus this unique model row (optionally with a plan label) suffices.
  const effortStatusRow = /^\s*(?:effort\s*(?:[:=]\s*|\s+)\S.*|\S+\s+effort)\s*$/iu;
  const effortRows = footer.filter((line) => effortStatusRow.test(line));
  const withEffortLine = new RegExp(`^with\\s+${profile.effort}\\s+effort(?:\\s*·\\s*Claude Max)?$`, 'iu');
  const inlineEffort = suffix.toLowerCase() === profile.effort?.toLowerCase()
    || effortLine.test(suffix) || withEffortLine.test(suffix);
  const planOnly = /^Claude\s+(?:Max|Pro)$/iu.test(suffix);
  // A bare effort word or any other unrecognized effort-like row is ambiguous
  // evidence: refuse on every admission path rather than ignore it.
  const ambiguousEffort = footer.some((line, index) => index !== modelIndex && !effortStatusRow.test(line)
    && (/\beffort\b/iu.test(line) || /^\s*(?:low|medium|high|xhigh|max)\s*$/iu.test(line)));
  if (ambiguousEffort) return false;
  if (effortRows.length === 0 && (!suffix || planOnly)) return true;
  return suffix ? inlineEffort && effortRows.length === 0
    : effortRows.length === 1 && effortLine.test(effortRows[0]!);
}

type AdmittedRetryPlacement = { readonly terminalId: string; readonly terminalGeneration: string };

function admittedRetryPlacement(
  intent: WorkerLaunchIntent | undefined,
  assignment: WorkerAssignmentRecord,
  selected: RestoreWorktreeIdentity,
  stillCurrent: () => boolean,
): AdmittedRetryPlacement | undefined {
  const placement = intent?.startPlacement;
  if (!intent || !placement || intent.pendingMutation !== undefined || intent.request !== undefined
    || !stillCurrent() || intent.taskId !== assignment.taskId
    || intent.projectId !== assignment.projectId || intent.repository !== assignment.repository
    || intent.issueNumber !== assignment.issueNumber || intent.role !== assignment.role
    || assignment.kind !== 'local' || assignment.provider !== 'orca'
    || placement.retryOf !== assignment.bindingKey || placement.retryAssignmentId !== assignment.assignmentId
    || placement.retryAssignmentGeneration !== assignment.generation
    || placement.worktreeSelector !== `id:${selected.id}`
    || !intent.worktreePath || resolve(intent.worktreePath) !== resolve(selected.path)
    || !placement.terminalId.trim() || !placement.terminalGeneration.trim()) return undefined;
  return { terminalId: placement.terminalId, terminalGeneration: placement.terminalGeneration };
}

/** Prove a selected PID's pane ownership from its exact environment or a stable foreground-parent witness. */
function admittedPaneOwnsProcess(
  row: unknown,
  terminalId: string,
  procRoot: string,
  readProcFile: (path: string, encoding: 'utf8') => string,
): boolean {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
  const { pid, ppid, starttime } = row as { pid?: unknown; ppid?: unknown; starttime?: unknown };
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 1
    || typeof ppid !== 'number' || !Number.isSafeInteger(ppid) || ppid < 0
    || typeof starttime !== 'string' || !/^\d+$/u.test(starttime)) return false;

  const readIdentity = (current: number) => {
    const stat = readProcFile(join(procRoot, String(current), 'stat'), 'utf8');
    const end = stat.lastIndexOf(')');
    if (!stat.startsWith(current + ' (') || end < 0 || stat[end + 1] !== ' ') {
      throw new Error('invalid process stat');
    }
    const fields = stat.slice(end + 2).trim().split(/\s+/u);
    const integer = (index: number) => {
      const field = fields[index];
      if (!field || !/^-?\d+$/u.test(field) || !Number.isSafeInteger(Number(field))) {
        throw new Error('invalid process identity');
      }
      return Number(field);
    };
    const parent = integer(1);
    const started = fields[19];
    if (parent < 0 || parent === current || !started || !/^\d+$/u.test(started)) {
      throw new Error('invalid process identity');
    }
    return { parent, started, pgrp: integer(2), session: integer(3), tty: integer(4), tpgid: integer(5) };
  };
  const sameIdentity = (left: ReturnType<typeof readIdentity>, right: ReturnType<typeof readIdentity>) =>
    left.parent === right.parent && left.started === right.started && left.pgrp === right.pgrp
    && left.session === right.session && left.tty === right.tty && left.tpgid === right.tpgid;
  const readHandle = (current: number): 'exact' | 'conflict' | 'absent' | 'denied' => {
    try {
      const handles = readProcFile(join(procRoot, String(current), 'environ'), 'utf8').split('\0')
        .filter((entry) => entry.startsWith('ORCA_TERMINAL_HANDLE='));
      if (!handles.length) return 'absent';
      return handles.every((entry) => entry === 'ORCA_TERMINAL_HANDLE=' + terminalId) ? 'exact' : 'conflict';
    } catch (error) {
      // Permission denial is not ownership or disproof; other failures remain refusals.
      if ((error as NodeJS.ErrnoException).code === 'EACCES') return 'denied';
      throw error;
    }
  };

  try {
    const child = readIdentity(pid);
    if (child.started !== starttime || child.parent !== ppid) return false;
    const handle = readHandle(pid);
    if (handle === 'conflict') return false;
    if (handle === 'exact') return sameIdentity(child, readIdentity(pid));

    // No usable direct handle: only the foreground group leader of the exact
    // handle-bearing direct parent may be admitted. A more distant ancestor,
    // shared worktree, or permission denial alone cannot establish pane ownership.
    if (child.parent <= 1 || child.tty === 0 || child.session <= 0
      || child.pgrp !== pid || child.pgrp !== child.tpgid) return false;
    const parent = readIdentity(child.parent);
    if (parent.tty !== child.tty || parent.session !== child.session
      || parent.tpgid !== child.tpgid || BigInt(parent.started) > BigInt(child.started)) return false;
    if (readHandle(child.parent) !== 'exact') return false;

    // Recheck both endpoints after reading the parent environment. PID reuse,
    // reparenting, and a changed foreground/session/tty witness all fail closed.
    return sameIdentity(parent, readIdentity(child.parent)) && sameIdentity(child, readIdentity(pid));
  } catch {
    // A vanished or malformed kernel identity is not proof of ownership.
    return false;
  }
}

/** Reobserve selected-worktree terminals and Linux /proc processes, ignoring other fleets. */
export async function observeQuiescentRestoreCensus(
  adapter: RuntimeAdapter,
  worktreePath: string,
  processCensus: (path: string) => readonly unknown[] = collectProcessEvidence,
  platform: string = process.platform,
  admittedPlacement?: AdmittedRetryPlacement,
  procRoot = '/proc',
  readProcFile: (path: string, encoding: 'utf8') => string = readFileSync,
): Promise<EdgeResult<true>> {
  const refusal = (cause: string, evidence: Readonly<Record<string, unknown>> = {}): EdgeResult<true> => ({
    status: 'continue', cause, actor: 'operator', evidence,
    nextAction: { kind: 'reconcile_worktree_setup',
      note: 'inspect the exact orca terminal list, orchestration dispatch-show/worker-show and Linux /proc CWD/descendants; stop/abandon only the supported bound identity, quiesce execution and retry serially' },
  });
  if (platform !== 'linux' || !isAbsolute(worktreePath) || !adapter.listWorkersAsync) {
    return refusal('worktree_restore_census_unsupported');
  }
  let selected: string;
  try { selected = realpathSync(worktreePath); }
  catch { return refusal('worktree_restore_path_unavailable'); }
  const listed = await adapter.listWorkersAsync({ workspace: selected });
  if (listed.status !== 'ok') return refusal('worktree_restore_terminals_incomplete', { reason: listed.reason });
  let admittedSeen = false;
  for (const item of listed.value) {
    if (!isAbsolute(item.workspacePath)) continue;
    let canonical: string;
    try { canonical = realpathSync(item.workspacePath); }
    catch { continue; }
    if (canonical !== selected) continue;
    if (item.identity.runtime !== adapter.id || !item.identity.id.trim() || !item.identity.generation.trim()) {
      return refusal('worktree_restore_terminal_identity_invalid');
    }
    if (!admittedSeen && item.identity.id === admittedPlacement?.terminalId
      && item.identity.generation === admittedPlacement.terminalGeneration) {
      admittedSeen = true;
      continue;
    }
    return refusal('worktree_restore_target_terminal_retained',
      { terminalId: item.identity.id, terminalGeneration: item.identity.generation });
  }
  let processes: readonly unknown[];
  try { processes = processCensus(selected); }
  catch (error) { return refusal('worktree_restore_process_census_unavailable',
    { diagnostic: error instanceof Error ? error.message : String(error) }); }
  if (!Array.isArray(processes)) return refusal('worktree_restore_process_census_unavailable');
  const foreign = admittedSeen && admittedPlacement
    ? processes.filter((row) => !admittedPaneOwnsProcess(row, admittedPlacement.terminalId, procRoot, readProcFile))
    : processes;
  if (foreign.length !== 0) return refusal('worktree_restore_target_process_retained', { processCount: foreign.length });
  return { status: 'ok', value: true };
}

function validateMergeTaskOptions(input: Pick<LaunchInput, 'workClass' | 'prNumber' | 'mergeInstruction' | 'mergeWaiverLine'>): void {
  if (input.mergeInstruction === undefined && input.mergeWaiverLine === undefined) return;
  if (input.workClass !== 'merge') throw new Error('--merge-instruction and --merge-waiver-line are merge-only');
  if (input.prNumber === undefined) throw new Error('--merge-instruction and --merge-waiver-line require --pr N to create a merge Task spec');
  if (input.mergeInstruction !== undefined
    && input.mergeInstruction !== `смерж ${input.prNumber}`
    && input.mergeInstruction !== `мерж ${input.prNumber} без ревью`) {
    throw new Error(`--merge-instruction must be exactly «смерж ${input.prNumber}» or «мерж ${input.prNumber} без ревью»`);
  }
  if (input.mergeWaiverLine !== undefined && (!input.mergeWaiverLine.trim()
    || input.mergeWaiverLine.length > 140 || /[\r\n\u2028\u2029]/u.test(input.mergeWaiverLine))) {
    throw new Error('--merge-waiver-line must be one non-empty line of at most 140 characters');
  }
}

export function buildMergeTaskSpec(input: LaunchInput, pr: MergePrSnapshot, orchHandle: string): string {
  validateMergeTaskOptions(input);
  if (!input.projectId || !input.primaryRoot || !input.packRoot || !isAbsolute(input.packRoot)
    || !Number.isSafeInteger(input.prNumber) || input.prNumber !== pr.number
    || !/^[a-f0-9]{40}$/iu.test(pr.headSha) || !orchHandle.trim()) {
    throw new Error('merge Task spec requires verified project, absolute skill root, PR, head and coordinator terminal');
  }
  const skill = join(input.packRoot, '.cursor', 'skills', 'merge-with-local-adoption', 'SKILL.md');
  const scripts = join(input.packRoot, 'scripts');
  return [
    `Read and execute ${skill} for PR ${pr.number}: «${input.mergeInstruction ?? `смерж ${pr.number}`}», orchestrator-issued Task mode`,
    ...(input.mergeWaiverLine !== undefined ? [input.mergeWaiverLine] : []),
    `Project: OPK_PROJECT_ID=${input.projectId}; --project ${input.projectId}; primary checkout ${input.primaryRoot}; put ${scripts} first on PATH; repository ${input.repository}.`,
    `REST-verified OPEN PR #${pr.number}: base ${pr.baseRepository}:${pr.baseRef}; exact head ${pr.headSha}.`,
    'Merge only this head; on drift, report to the coordinator. Recheck the exact PR head immediately before merge.',
    'Use orchestrator-issued Task mode, never delegated-integration mode or an absent delegated marker.',
    'No Chrome: do not open, start or use Chrome/CDP or another browser in this merge task.',
    'No bsk: do not invoke bsk or browser-skill.',
    'GNU timeout accepts seconds, not milliseconds; express every timeout in seconds.',
    'ADOPTION_STARTED_AT_UTC: record the real UTC time when adoption begins; do not invent it.',
    `Project ORCH_HANDLE=${orchHandle}. On completion run orca terminal send --terminal ${quote(orchHandle)} --enter --text ${quote(`merge-${pr.number} done: <state>, primary at <sha>`)} with actual state and adopted SHA; on refusal/failure send the concrete blocker to this same ORCH_HANDLE.`,
    'The merge skill owns CI, review, smoke, readiness, adoption and final read-back; do not duplicate its gates in the launcher.',
    '',
  ].join('\n');
}

export async function runSupervisedTaskLaunchAssistant(
  input: LaunchInput,
  deps: LaunchDependencies,
): Promise<LaunchResult> {
  const selection: { resolved: boolean; admitted?: ExecutorSelectionTuple } = { resolved: false };
  const result = await runLaunch(input, deps, selection);
  if (!selection.resolved || !EXECUTOR_OVERRIDE_CLASSES.includes(input.workClass)) return result;
  return { ...result, executorSelection: {
    provenance: input.executor ? 'per-launch' : 'stored-profile',
    ...(input.executor ? { requested: input.executor } : {}),
    ...(selection.admitted ? { admitted: selection.admitted } : {}),
  } };
}

export function numberedLaunchIdentity(projectId: string, repository: string, issueNumber: number,
  workClass: Exclude<LaunchWorkClass, 'merge'>): WorkerLaunchKey & { readonly taskTitle: string } {
  const role = workClass === 'manager' ? 'orchestrator' : 'worker';
  return { projectId, repository: repository.trim().toLowerCase(), issueNumber, role,
    taskTitle: `opk:${projectId}#${issueNumber}:${role}`,
    worktreeName: `opk-${projectId}-${issueNumber}-${role}` };
}

async function runLaunch(
  input: LaunchInput,
  deps: LaunchDependencies,
  selection: { resolved: boolean; admitted?: ExecutorSelectionTuple },
): Promise<LaunchResult> {
  const startedAtMs = deps.now();
  const timings: StageTiming[] = [];
  let resources = initialResources(input);
  const projectId = input.projectId?.trim();
  const inheritedProject = (input.env ?? process.env).OPK_PROJECT_ID?.trim();
  if (!projectId || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(projectId)
    || (inheritedProject && inheritedProject !== projectId)) {
    return continued(input, 'command_preflight', {
      cause: !projectId ? 'project_selection_required' : inheritedProject && inheritedProject !== projectId
        ? 'project_selector_mismatch' : 'project_selection_invalid',
      actor: 'orchestrator', evidence: {},
      nextAction: { kind: 'reconcile_dispatch', note: 'select the exact project card and matching OPK_PROJECT_ID before any native launch' },
    }, resources, startedAtMs, timings, deps.now);
  }
  const identity = input.workClass !== 'merge' && input.issueNumber && deps.observeKeyedTasks
    ? numberedLaunchIdentity(projectId, resources.repository, input.issueNumber, input.workClass) : undefined;
  const claimFile = identity ? deps.assignmentStoreFile : undefined;
  if (identity && (!claimFile || (input.worktreeName !== undefined && input.worktreeName !== identity.worktreeName)
    || (input.worktreeSelector && input.worktreeName))) {
    return continued(input, 'worktree_prepare', {
      cause: !claimFile ? 'assignment_store_untrusted' : 'launch_worktree_name_mismatch', actor: 'orchestrator',
      evidence: { requiredName: identity.worktreeName },
      nextAction: { kind: 'reconcile_worktree_setup', note: `Restore the selected store and use --worktree-name ${identity.worktreeName} (or omit it); an explicit proven --worktree is a separate route.` },
    }, resources, startedAtMs, timings, deps.now);
  }
  if (identity && !input.worktreeSelector) input = { ...input, worktreeName: identity.worktreeName };
  const delegatedIntegration = input.workClass === 'merge'
    ? parseDelegatedIntegrationMarker(input.delegatedIntegration)
    : null;
  if (input.workClass === 'merge' && input.delegatedIntegration !== undefined
    && (!delegatedIntegration || !Number.isSafeInteger(input.issueNumber) || Number(input.issueNumber) <= 0)) {
    return continued(input, 'executor_profile', mergeContextRequired(), resources, startedAtMs, timings, deps.now);
  }
  if (input.workClass !== 'merge' && input.delegatedIntegration !== undefined) {
    return continued(input, 'executor_profile', {
      cause: 'delegated_integration_merge_only', actor: 'orchestrator', evidence: {},
      nextAction: { kind: 'repair_executor_profile',
        note: `Remove --delegated-integration and rerun the existing --work-class ${input.workClass} launch` },
    }, resources, startedAtMs, timings, deps.now);
  }
  if (input.executor !== undefined && !EXECUTOR_OVERRIDE_CLASSES.includes(input.workClass)) {
    return continued(input, 'executor_profile', {
      cause: 'executor_override_work_class_invalid', actor: 'operator', evidence: {},
      nextAction: { kind: 'repair_executor_profile',
        note: `Remove --executor and rerun the --work-class ${input.workClass} launch; a per-launch executor applies only to t1|t2|t3` },
    }, resources, startedAtMs, timings, deps.now);
  }
  // The caller's explicit selection is the only author-start authority here.
  const author = input.launchPurpose !== undefined;
  if (author && (input.launchPurpose !== 'author'
    || !EXECUTOR_OVERRIDE_CLASSES.includes(input.workClass)
    || !Number.isSafeInteger(input.issueNumber) || Number(input.issueNumber) <= 0
    || !text(input.taskId) || input.existingTerminal !== undefined || input.managerBrief !== undefined
    || input.runId !== undefined || input.prNumber !== undefined
    || Boolean(input.worktreeSelector) === Boolean(input.worktreeName))) {
    return continued(input, 'executor_profile', {
      cause: 'launch_purpose_invalid', actor: 'orchestrator', evidence: {},
      nextAction: { kind: 'repair_executor_profile',
        note: '--launch-purpose author requires --work-class t1|t2|t3, --issue-number, an existing --task and exactly one --worktree or --worktree-name; omit it for every other launch' },
    }, resources, startedAtMs, timings, deps.now);
  }

  // The reuse route is an explicit native placement, never a title/path/Issue
  // inference. The existing supervised-start producer remains the only writer.
  if (input.existingTerminal !== undefined && (
    !text(input.existingTerminal) || input.existingTerminal !== text(input.existingTerminal)
    || input.workClass !== 'manager' || !input.issueNumber
    || !Number.isSafeInteger(input.issueNumber) || input.issueNumber <= 0
    || !text(input.runId) || !text(input.taskId)
    || !text(input.worktreeSelector) || Boolean(input.worktreeName)
    || input.startMode === 'provider_new_top_level'
  )) {
    return continued(input, 'executor_profile', {
      cause: 'existing_terminal_route_invalid', actor: 'orchestrator', evidence: {},
      nextAction: { kind: 'repair_executor_profile',
        note: 'existing-terminal reuse requires manager, exact --run/--task, --issue-number and --worktree' },
    }, resources, startedAtMs, timings, deps.now);
  }

  const command = await checkpoint('command_preflight', timings, deps.now, deps.commandPreflight);
  if (command.status !== 'ok') return continued(input, 'command_preflight', command, resources, startedAtMs, timings, deps.now);

  const repository = await checkpoint('repository_preflight', timings, deps.now, () => deps.repositoryPreflight(resources.repository));
  if (repository.status !== 'ok') return continued(input, 'repository_preflight', repository, resources, startedAtMs, timings, deps.now);

  // The existing-worktree CLI requires a pre-created terminal/placement witness.
  // A provider-created fresh worktree cannot supply its clean Git status before
  // the atomic provider worker-start; use the already supported split setup
  // and exact-terminal route instead of accepting post-dispatch cleanliness.
  if (input.worktreeSelector && input.startMode === 'provider_new_top_level') {
    return continued(input, 'executor_profile', {
      cause: 'executor_route_mismatch', actor: 'orchestrator', evidence: {},
      nextAction: { kind: 'repair_executor_profile',
        note: 'an existing --worktree requires exact_terminal_worktree' },
    }, resources, startedAtMs, timings, deps.now);
  }
  if (input.worktreeName && input.startMode === 'provider_new_top_level') {
    return continued(input, 'executor_profile', {
      cause: 'fresh_provider_clean_witness_unavailable', actor: 'orchestrator', evidence: {},
      nextAction: { kind: 'repair_executor_profile',
        note: 'use the existing split setup/clean-observation route: omit --start-mode or select exact_terminal_worktree' },
    }, resources, startedAtMs, timings, deps.now);
  }
  const selectedMode = input.worktreeSelector || input.worktreeName
    ? 'exact_terminal_worktree' : input.startMode;
  const profileEdge = await checkpoint('executor_profile', timings, deps.now, () =>
    deps.resolveProfile(input.workClass, input.env ?? process.env, selectedMode));
  selection.resolved = true;
  if (profileEdge.status !== 'ok') return continued(input, 'executor_profile', profileEdge, resources, startedAtMs, timings, deps.now);
  let profile = profileEdge.value;
  if (profile.selection) selection.admitted = profile.selection;
  if (profile.route !== 'exact_terminal_worktree'
    && (input.worktreeSelector || input.worktreeName)) {
    return continued(input, 'executor_profile', {
      cause: 'fresh_provider_clean_witness_unavailable', actor: 'orchestrator', evidence: {},
      nextAction: { kind: 'repair_executor_profile',
        note: 'require the split clean worktree setup and exact terminal before any new Dispatch' },
    }, resources, startedAtMs, timings, deps.now);
  }
  if (input.workClass === 'merge'
    && (profile.family !== 'opencode' || profile.route !== 'exact_terminal_worktree'
      || !input.primaryRoot || input.worktreeSelector !== `path:${input.primaryRoot}`)) {
    return continued(input, 'executor_profile', openCodeLaunchRefusal(input.workClass, Boolean(delegatedIntegration)), resources, startedAtMs, timings, deps.now);
  }
  if (profile.family === 'opencode' && !openCodeLaunchHasFleetBrowserDenies({ command: profile.launchCommand, agentName: profile.agentName, inlineConfigJson: profile.inlineConfigJson, ...(profile.executable ? { executable: profile.executable } : {}) })) {
    return continued(input, 'executor_profile', openCodeLaunchRefusal(input.workClass, Boolean(delegatedIntegration)), resources, startedAtMs, timings, deps.now);
  }

  let taskId = input.taskId?.trim() ?? '';
  let launchIntent: WorkerLaunchIntent | undefined;
  let recoveredIntent = false;
  let retiredCancellation: SettledCancelledLaunchTask | undefined;
  let excludedHistory: readonly SettledCancelledLaunchTask[] = [];
  const intentRefusal = (cause: string): Extract<EdgeResult<never>, { status: 'continue' }> => ({
    status: 'continue', cause, actor: 'orchestrator', evidence: { taskId, worktreeName: identity?.worktreeName },
    nextAction: { kind: 'reconcile_dispatch', note: 'Reconcile the same selected Issue/role, Task and observed workspace through the existing assignment store and native reads; retry only this identity, never allocate a replacement.' },
  });
  const retryBindingRefusal = (
    assignment: WorkerAssignmentRecord, predicate: string, lifecycleStatus?: string,
  ): Extract<EdgeResult<never>, { status: 'continue' }> => ({
    status: 'continue', cause: 'launch_retry_binding_unverified', actor: 'orchestrator',
    evidence: { taskId: assignment.taskId, dispatchId: assignment.bindingKey,
      assignmentId: assignment.assignmentId, assignmentGeneration: assignment.generation,
      predicate, ...(lifecycleStatus ? { lifecycleStatus } : {}) },
    nextAction: { kind: 'reconcile_dispatch',
      command: `orca orchestration worker-show --dispatch ${quote(assignment.bindingKey)} --full --json`,
      note: 'Read the committed Dispatch and current assignment generation without effects; do not create, send, stop or replace the recorded placement. An exact active observation is required for ready.' },
  });
  const rememberIntent = async (observation: Parameters<typeof updateWorkerLaunchIntent>[2]): Promise<EdgeResult<true>> => {
    if (!launchIntent || !claimFile) return { status: 'ok', value: true };
    const updated = await updateWorkerLaunchIntent(claimFile, launchIntent, observation, excludedHistory);
    if (!updated.ok) return intentRefusal(updated.reason);
    launchIntent = updated.intent;
    return { status: 'ok', value: true };
  };
  const claimCurrent = () => !launchIntent || Boolean(claimFile && workerLaunchIntentStillCurrent(claimFile, launchIntent));
  const rememberStartFailure = async (result: SupervisedWorkerStartResult): Promise<EdgeResult<true>> => {
    if (!launchIntent || !claimCurrent()) return { status: 'ok', value: true };
    if (result.recovery?.requestId) return rememberIntent({ request: { mutation: 'worker-start', id: result.recovery.requestId } });
    if (!result.ok && result.nativeStartOutcome && !result.receipt && !result.recovery && !result.residual
      && !result.residualResources && !launchIntent.request && launchIntent.pendingMutation === 'worker-start') {
      // Retain exact workspace, terminal and predecessor correlation for the next admission.
      return rememberIntent({ pendingMutation: undefined });
    }
    return { status: 'ok', value: true };
  };
  if (identity && claimFile) {
    // Only an explicit fresh numbered manager brief may retire a dead orphan.
    // Observe before takeover, then compare the entire original claim under
    // the store lock. Ordinary exact Task and owned AC4 routes stay unchanged.
    let settled: { expected: WorkerLaunchIntent; proof: SettledCancelledLaunchTask } | undefined;
    if (input.workClass === 'manager' && !taskId && text(input.managerBrief) && text(input.runId)
      && !input.worktreeSelector && !input.existingTerminal) {
      const expected = readDeadUnownedWorkerLaunchIntent(claimFile, identity, text(input.runId));
      if (expected) {
        const census = await deps.observeKeyedTasks!(text(input.runId), identity.taskTitle);
        if (census.status !== 'ok') return continued(input, 'manager_task', census, resources, startedAtMs, timings, deps.now);
        const old = census.value.find(row => row.taskId === expected.taskId);
        if (old?.cancelled) {
          const store = readLaunchAssignmentStore(claimFile);
          const proof = old.cancelledExit;
          if (!store || !proof || census.value.some(row => !row.cancelledExit
            || !cancelledLaunchHistoryUnowned(store, row.cancelledExit, row.taskId === expected.taskId ? expected : undefined))) {
            return continued(input, 'manager_task', intentRefusal('launch_cancelled_orphan_unproven'), resources, startedAtMs, timings, deps.now);
          }
          settled = { expected, proof };
        }
      }
    }
    const claimed = await acquireWorkerLaunchIntent(claimFile, identity, settled);
    if (!claimed.ok) return continued(input, 'dispatch_admission_early', intentRefusal(claimed.reason), resources, startedAtMs, timings, deps.now);
    launchIntent = claimed.intent;
    recoveredIntent = claimed.recovered;
    retiredCancellation = settled?.proof;
    const holder = deps.readCurrentAssignment(identity.issueNumber);
    if (holder && 'status' in holder) {
      if (!recoveredIntent) await discardPristineWorkerLaunchIntent(claimFile, launchIntent);
      return continued(input, 'dispatch_admission_early', holder, resources, startedAtMs, timings, deps.now);
    }
    const authoritative = observeSelectedIssueAssignment(claimFile, identity.issueNumber, identity.projectId, identity.repository);
    if (authoritative && 'status' in authoritative) {
      if (!recoveredIntent) await discardPristineWorkerLaunchIntent(claimFile, launchIntent);
      return continued(input, 'dispatch_admission_early', authoritative, resources, startedAtMs, timings, deps.now);
    }
    if (holder?.assignmentId !== authoritative?.assignmentId || holder?.generation !== authoritative?.generation
      || holder?.taskId !== authoritative?.taskId || holder?.bindingKey !== authoritative?.bindingKey) {
      if (!recoveredIntent) await discardPristineWorkerLaunchIntent(claimFile, launchIntent);
      return continued(input, 'dispatch_admission_early', {
        ...intentRefusal('fresh_manager_issue_assignment_present'),
        evidence: { taskId: authoritative?.taskId ?? holder?.taskId, dispatchId: authoritative?.bindingKey ?? holder?.bindingKey },
      }, resources, startedAtMs, timings, deps.now);
    }
    if (holder && (holder.role !== identity.role || (taskId && holder.taskId !== taskId))) {
      const observed = observeCurrentWorkerAssignmentLifecycle({ file: claimFile, expected: holder, adapter: deps.adapter });
      if (observed.status !== 'terminal' && observed.status !== 'gone') {
        if (!recoveredIntent) await discardPristineWorkerLaunchIntent(claimFile, launchIntent);
        return continued(input, 'dispatch_admission_early', {
          ...intentRefusal('fresh_manager_issue_assignment_present'),
          evidence: { taskId: holder.taskId, dispatchId: holder.bindingKey },
        }, resources, startedAtMs, timings, deps.now);
      }
      // The existing fresh-manager admission owns lawful settled retirement.
      // An explicit other-role holder must not reach allocating worktree setup.
      if (holder.role !== identity.role && !(input.workClass === 'manager' && !taskId)) {
        if (!recoveredIntent) await discardPristineWorkerLaunchIntent(claimFile, launchIntent);
        return continued(input, 'dispatch_admission_early', intentRefusal('launch_intent_conflict'), resources, startedAtMs, timings, deps.now);
      }
    }
    if (launchIntent.taskId && taskId && launchIntent.taskId !== taskId) {
      return continued(input, 'manager_task', intentRefusal('launch_identity_changed'), resources, startedAtMs, timings, deps.now);
    }
  }
  let freshManagerBase: FreshPrHead | null | undefined;
  const holderRefusal = (current: WorkerAssignmentRecord): Extract<EdgeResult<never>, { status: 'continue' }> => ({
    status: 'continue', cause: 'fresh_manager_issue_assignment_present', actor: 'orchestrator',
    evidence: { taskId: current.taskId, dispatchId: current.bindingKey },
    nextAction: { kind: 'reconcile_dispatch',
      note: 'inspect the exact current Issue holder through dispatch-show / worker-show; do not create another manager Task, worktree or terminal while that assignment remains current. Preserve its checkout; use only the separately proven same-worktree restoration route or wait for lawful retirement before a separately authorized fresh start' },
  });
  /**
   * Read the Issue holder; a holder whose Dispatch is settled (terminal) or gone is retired by
   * exact-record CAS and the Issue is read again. Any other observation or a lost CAS leaves the
   * holder, so the caller refuses on whatever record is current.
   */
  const readIssueHolder = async (): Promise<IssueAssignmentObservation> => {
    const current = input.issueNumber ? deps.readCurrentAssignment(input.issueNumber) : null;
    if (!current || 'status' in current || !deps.assignmentStoreFile) return current;
    // A cancellation-filtered fresh admission must not retire a competing
    // Issue holder as a side effect of settling unowned history.
    if (excludedHistory.length) return current;
    const observed = observeCurrentWorkerAssignmentLifecycle({
      file: deps.assignmentStoreFile, expected: current, adapter: deps.adapter,
    });
    if (observed.status === 'assignment_stale') {
      // A lost read is not permission to retire or adopt its successor.
      return deps.readCurrentAssignment(input.issueNumber!) ?? holderRefusal(current);
    }
    if (observed.status !== 'terminal' && observed.status !== 'gone') return current;
    await retireCurrentWorkerAssignment({ file: deps.assignmentStoreFile, expected: current });
    return deps.readCurrentAssignment(input.issueNumber!);
  };
  const observeFreshManagerAdmission = async (): Promise<EdgeResult<FreshPrHead | null>> => {
    const current = await readIssueHolder();
    if (current && 'status' in current) return current;
    if (current) return holderRefusal(current);
    if (!deps.observeFreshManagerBase) return {
      status: 'continue', cause: 'fresh_manager_base_unobserved', actor: 'operator',
      nextAction: { kind: 'reconcile_worktree_setup', note: 'restore the selected-default / exact PR-head observation before creating a fresh manager Task' },
    };
    const base = await deps.observeFreshManagerBase();
    if (base.status !== 'ok') return base;
    const after = input.issueNumber ? deps.readCurrentAssignment(input.issueNumber) : null;
    if (after && 'status' in after) return after;
    return after ? holderRefusal(after) : base;
  };
  const revalidateCancelledHistory = async (expectedTaskId?: string): Promise<EdgeResult<true>> => {
    if (!excludedHistory.length) return { status: 'ok', value: true };
    if (!identity || !claimFile || !input.runId || !claimCurrent()) return intentRefusal('assignment_stale');
    const census = await deps.observeKeyedTasks!(input.runId.trim(), identity.taskTitle);
    if (census.status !== 'ok') return census;
    const store = readLaunchAssignmentStore(claimFile);
    if (!store || !claimCurrent() || excludedHistory.some(proof => !cancelledLaunchHistoryUnowned(store, proof)
      || !census.value.some(row => row.cancelledExit?.taskId === proof.taskId && row.cancelledExit.dispatchId === proof.dispatchId))) {
      return intentRefusal('launch_cancelled_orphan_unproven');
    }
    const remaining = census.value.filter(row => !excludedHistory.some(proof => proof.taskId === row.taskId));
    if (expectedTaskId ? remaining.length !== 1 || remaining[0]?.taskId !== expectedTaskId || remaining[0]?.cancelled
      : remaining.length !== 0) return intentRefusal('launch_task_ambiguous');
    return { status: 'ok', value: true };
  };
  if (input.workClass === 'manager') {
    const runId = input.runId?.trim() ?? '';
    if (!runId) return continued(input, 'manager_run', {
      cause: 'manager_run_required', actor: 'manager', evidence: { requiredArgument: '--run' },
      nextAction: { kind: 'reconcile_manager_run', note: 'reinvoke with the exact currently bound --run id' },
    }, resources, startedAtMs, timings, deps.now);
    resources = { ...resources, runId };

    const runEdge = await checkpoint('manager_run', timings, deps.now, () => deps.observeManagerRun(runId));
    if (runEdge.status !== 'ok') return continued(input, 'manager_run', runEdge, resources, startedAtMs, timings, deps.now);
    if (runEdge.value.runId !== runId) return continued(input, 'manager_run', {
      cause: 'manager_run_mismatch', actor: 'manager', evidence: { observedRunId: runEdge.value.runId },
      nextAction: { kind: 'reconcile_manager_run', note: 'bind the caller to the exact requested Run' },
    }, resources, startedAtMs, timings, deps.now);

    if (launchIntent?.runId && launchIntent.runId !== runId) {
      return continued(input, 'manager_run', intentRefusal('launch_identity_changed'), resources, startedAtMs, timings, deps.now);
    }
    const brief = input.managerBrief ?? '';
    if ((taskId && brief) || (!taskId && !brief)) return continued(input, 'manager_task', {
      cause: 'manager_task_input_invalid', actor: 'manager', evidence: { requiresExactlyOneOf: ['--task', '--manager-brief'] },
      nextAction: { kind: 'reconcile_manager_task', note: 'provide exactly one existing Task or caller-serialized brief' },
    }, resources, startedAtMs, timings, deps.now);
    const existingManagerTask = Boolean(taskId);
    const freshManagerBrief = Boolean(brief);
    if ((existingManagerTask && !input.worktreeSelector) || (freshManagerBrief && !input.worktreeName)) return continued(input, 'manager_task', {
      cause: 'manager_worktree_input_invalid', actor: 'manager', evidence: { existingTaskRequires: '--worktree', managerBriefRequires: '--worktree-name' },
      nextAction: { kind: 'reconcile_manager_task', note: 'existing manager Tasks require --worktree; fresh manager briefs require --worktree-name' },
    }, resources, startedAtMs, timings, deps.now);

    if (taskId) {
      const member = await checkpoint('manager_task', timings, deps.now, () => deps.proveManagerTaskMembership(runId, taskId));
      if (member.status !== 'ok') return continued(input, 'manager_task', member, resources, startedAtMs, timings, deps.now);
      if (member.value.taskId !== taskId) return continued(input, 'manager_task', {
        cause: 'manager_task_membership_mismatch', actor: 'manager', evidence: {},
        nextAction: { kind: 'reconcile_manager_task', note: 'prove exact Task membership in the exact requested Run' },
      }, resources, startedAtMs, timings, deps.now);
    } else {
      const preparedBrief = await prepareFreshManagerBrief({
        repository: resources.repository,
        ...(input.issueNumber ? { issueNumber: input.issueNumber } : {}),
        brief,
      }, deps);
      if (preparedBrief.status !== 'ok') {
        return continued(input, 'manager_task', preparedBrief, resources, startedAtMs, timings, deps.now);
      }
      let recoveredTask: KeyedLaunchTask | undefined;
      if (identity && launchIntent) {
        if (!claimCurrent()) return continued(input, 'manager_task', intentRefusal('assignment_stale'), resources, startedAtMs, timings, deps.now);
        const retry = launchIntent.request?.mutation === 'task-create' ? launchIntent.request.id : undefined;
        if (retry) {
          const replayed = await deps.createManagerTask(runId, preparedBrief.value, { taskTitle: identity.taskTitle, retryRequest: retry });
          if (replayed.status !== 'ok') return continued(input, 'manager_task', replayed, resources, startedAtMs, timings, deps.now);
          const saved = await rememberIntent({ taskId: replayed.value.taskId, request: undefined, pendingMutation: undefined });
          if (saved.status !== 'ok') return continued(input, 'manager_task', saved, resources, startedAtMs, timings, deps.now);
        }
        const census = await deps.observeKeyedTasks!(runId, identity.taskTitle);
        if (census.status !== 'ok') return continued(input, 'manager_task', census, resources, startedAtMs, timings, deps.now);
        // Keep failed-but-retryable Tasks and owned AC4 cancellation windows.
        // Exclude only positively settled history that has no assignment or
        // intent anywhere in this store. Repeat this on every invocation,
        // including a crash after retirement or after native Task creation.
        const store = readLaunchAssignmentStore(claimFile!);
        if (!store || !claimCurrent()) return continued(input, 'manager_task', intentRefusal('assignment_stale'), resources, startedAtMs, timings, deps.now);
        const candidates: KeyedLaunchTask[] = [];
        const excluded: SettledCancelledLaunchTask[] = [];
        for (const row of census.value) {
          if (!row.cancelled) { candidates.push(row); continue; }
          const owners = Object.values(store.assignments).filter(assignment => assignment.taskId === row.taskId
            || assignment.bindingKey === row.cancelledExit?.dispatchId);
          if (owners.length) {
            // Only the exact selected Issue's current Task can enter the
            // existing owned recovery path. A foreign/ambiguous owner is
            // neither historical cancellation nor authority to adopt a Task.
            if (owners.length !== 1 || owners[0]!.taskId !== row.taskId
              || owners[0]!.issueNumber !== identity.issueNumber || owners[0]!.projectId !== identity.projectId
              || owners[0]!.repository !== identity.repository || owners[0]!.role !== identity.role) {
              return continued(input, 'manager_task', intentRefusal('launch_cancelled_orphan_unproven'), resources, startedAtMs, timings, deps.now);
            }
            candidates.push(row);
            continue;
          }
          if (!row.cancelledExit || !cancelledLaunchHistoryUnowned(store, row.cancelledExit)) {
            return continued(input, 'manager_task', intentRefusal('launch_cancelled_orphan_unproven'), resources, startedAtMs, timings, deps.now);
          }
          excluded.push(row.cancelledExit);
        }
        if (retiredCancellation && !excluded.some(row => row.taskId === retiredCancellation!.taskId
          && row.dispatchId === retiredCancellation!.dispatchId)) {
          return continued(input, 'manager_task', intentRefusal('launch_cancelled_orphan_unproven'), resources, startedAtMs, timings, deps.now);
        }
        excludedHistory = excluded;
        if (excluded.length && Object.values(store.assignments).some(row => row.issueNumber === identity.issueNumber
          && !candidates.some(candidate => candidate.taskId === row.taskId && row.role === identity.role))) {
          return continued(input, 'manager_task', intentRefusal('launch_cancelled_orphan_unproven'), resources, startedAtMs, timings, deps.now);
        }
        if (candidates.length > 1) return continued(input, 'manager_task', {
          ...intentRefusal('launch_task_ambiguous'),
          evidence: { taskIds: candidates.map((task) => task.taskId) },
          nextAction: { kind: 'reconcile_manager_task', note: 'The coordinator must stop the extra matching Tasks, then rerun the same key; allocate nothing.' },
        }, resources, startedAtMs, timings, deps.now);
        recoveredTask = candidates[0];
        if (launchIntent.taskId && recoveredTask?.taskId !== launchIntent.taskId) {
          return continued(input, 'manager_task', intentRefusal('launch_identity_changed'), resources, startedAtMs, timings, deps.now);
        }
        if (!recoveredTask && launchIntent.pendingMutation) {
          if (!recoveredIntent || launchIntent.pendingMutation !== 'task-create' || launchIntent.request
            || launchIntent.taskId || launchIntent.runId !== runId) {
            return continued(input, 'manager_task', intentRefusal('launch_mutation_unresolved'), resources, startedAtMs, timings, deps.now);
          }
          // The dead owner's exact Run/key census is complete and empty; no request is replayable.
          const cleared = await rememberIntent({ pendingMutation: undefined });
          if (cleared.status !== 'ok') return continued(input, 'manager_task', cleared, resources, startedAtMs, timings, deps.now);
        }
      }
      // Do not consume the first holder observation on the ordinary fresh path:
      // readIssueHolder must attempt retirement against that exact record, not
      // a newer record obtained by silently discarding the initial observation.
      const incumbent = recoveredTask && input.issueNumber ? deps.readCurrentAssignment(input.issueNumber) : null;
      if (incumbent && 'status' in incumbent) return continued(input, 'manager_task', incumbent, resources, startedAtMs, timings, deps.now);
      if (recoveredTask && incumbent && claimFile && identity) {
        const current = observeSelectedIssueAssignment(claimFile, identity.issueNumber, identity.projectId, identity.repository);
        if (current && 'status' in current) return continued(input, 'manager_task', current, resources, startedAtMs, timings, deps.now);
        if (!current || current.assignmentId !== incumbent.assignmentId || current.generation !== incumbent.generation
          || current.taskId !== incumbent.taskId || current.bindingKey !== incumbent.bindingKey) {
          return continued(input, 'manager_task', holderRefusal(current ?? incumbent), resources, startedAtMs, timings, deps.now);
        }
      }
      if (!(recoveredTask && incumbent && incumbent.taskId === recoveredTask.taskId && incumbent.role === identity?.role)) {
        const admission = await observeFreshManagerAdmission();
        if (admission.status !== 'ok') return continued(input, 'manager_task', admission, resources, startedAtMs, timings, deps.now);
        freshManagerBase = admission.value;
      }
      if (!recoveredTask) {
        if (identity && launchIntent && deps.inspectNamedWorktree) {
          const inspected = await deps.inspectNamedWorktree({
            repository: identity.repository, issueNumber: identity.issueNumber, taskId: '',
            worktreeName: identity.worktreeName, baseBranch: input.baseBranch, defaultBranch: input.defaultBranch,
            managerRefresh: true, launchIntent, inspectNamedOccupantOnly: true,
          });
          if (inspected.status !== 'ok') {
            if (claimFile && !recoveredIntent) await discardPristineWorkerLaunchIntent(claimFile, launchIntent);
            return continued(input, 'worktree_prepare', inspected, resources, startedAtMs, timings, deps.now);
          }
          if (!claimCurrent()) return continued(input, 'manager_task', intentRefusal('assignment_stale'), resources, startedAtMs, timings, deps.now);
        }
        const history = await revalidateCancelledHistory();
        if (history.status !== 'ok') return continued(input, 'manager_task', history, resources, startedAtMs, timings, deps.now);
        const pending = await rememberIntent({ pendingMutation: 'task-create', runId });
        if (pending.status !== 'ok') return continued(input, 'manager_task', pending, resources, startedAtMs, timings, deps.now);
      }
      const created = recoveredTask ? { status: 'ok' as const, value: recoveredTask }
        : await checkpoint('manager_task', timings, deps.now, () => deps.createManagerTask(runId, preparedBrief.value,
          identity ? { taskTitle: identity.taskTitle } : undefined));
      if (created.status !== 'ok') {
        if (launchIntent && created.nextAction.requestId) {
          const saved = await rememberIntent({ request: { mutation: 'task-create', id: created.nextAction.requestId } });
          if (saved.status !== 'ok') return continued(input, 'manager_task', saved, resources, startedAtMs, timings, deps.now);
        }
        return continued(input, 'manager_task', created, resources, startedAtMs, timings, deps.now);
      }
      taskId = created.value.taskId.trim();
      if (!taskId || !created.value.status.trim()) return continued(input, 'manager_task', {
        cause: 'manager_task_create_receipt_invalid', actor: 'provider', evidence: {},
        nextAction: { kind: 'reconcile_manager_task', note: 'reconcile this task-create mutation; do not create a second brief Task' },
      }, resources, startedAtMs, timings, deps.now);
      if (launchIntent) {
        const saved = await rememberIntent({ taskId, ...(launchIntent.pendingMutation === 'task-create'
          ? { request: undefined, pendingMutation: undefined } : {}) });
        if (saved.status !== 'ok') return continued(input, 'manager_task', saved, resources, startedAtMs, timings, deps.now);
      }
      resources = { ...resources, taskId };
    }
  } else if (input.workClass === 'merge' && input.prNumber !== undefined && !taskId) {
    // A new Task is created only after the selected coordinator Run and live PR
    // are verified. No merge readiness gate is duplicated here.
    if (!deps.readMergePr || !input.projectId || !input.primaryRoot || !input.packRoot
      || !isAbsolute(input.packRoot) || !Number.isSafeInteger(input.prNumber) || input.prNumber <= 0) {
      return continued(input, 'manager_run', {
        cause: 'merge_pr_launch_context_unavailable', actor: 'orchestrator', evidence: {},
        nextAction: { kind: 'reconcile_manager_run',
          note: 'Restore the selected project card, current coordinator Run and exact --pr argument, then rerun the same command' },
      }, resources, startedAtMs, timings, deps.now);
    }
    const currentRun = await checkpoint('manager_run', timings, deps.now, () => deps.observeManagerRun(''));
    if (currentRun.status !== 'ok') return continued(input, 'manager_run', currentRun, resources, startedAtMs, timings, deps.now);
    const runId = text(currentRun.value.runId);
    const orchHandle = text(currentRun.value.coordinatorHandle);
    if (!runId || !orchHandle) return continued(input, 'manager_run', {
      cause: 'merge_coordinator_run_unproven', actor: 'orchestrator', evidence: {},
      nextAction: { kind: 'reconcile_manager_run',
        note: 'Select the project coordinator terminal and its current Orca Run, then rerun the same --pr command' },
    }, resources, startedAtMs, timings, deps.now);
    resources = { ...resources, runId };
    const verified = await checkpoint('manager_task', timings, deps.now,
      () => deps.readMergePr!(resources.repository, input.prNumber!));
    if (verified.status !== 'ok') return continued(input, 'manager_task', verified, resources, startedAtMs, timings, deps.now);
    const pr = verified.value;
    if (pr.number !== input.prNumber || pr.state !== 'open'
      || pr.baseRepository.toLowerCase() !== resources.repository || pr.baseRef !== input.defaultBranch
      || !/^[a-f0-9]{40}$/iu.test(pr.headSha)) return continued(input, 'manager_task', {
      cause: 'merge_pr_binding_mismatch', actor: 'orchestrator',
      evidence: { prNumber: input.prNumber, expectedBase: input.defaultBranch ?? 'unknown' },
      nextAction: { kind: 'reconcile_manager_task',
        note: 'Recheck the OPEN PR repository, selected default base ref and exact head over REST; correct the target and rerun the same command' },
    }, resources, startedAtMs, timings, deps.now);
    const spec = buildMergeTaskSpec(input, pr, orchHandle);
    const created = await checkpoint('manager_task', timings, deps.now, () => deps.createManagerTask(runId, spec));
    if (created.status !== 'ok') return continued(input, 'manager_task', created, resources, startedAtMs, timings, deps.now);
    taskId = text(created.value.taskId);
    if (!taskId || !text(created.value.status)) return continued(input, 'manager_task', {
      cause: 'merge_task_create_receipt_invalid', actor: 'provider', evidence: {},
      nextAction: { kind: 'reconcile_manager_task',
        note: 'Reconcile the outcome of the one Task-create mutation in the current Run; do not repeat --pr until resolved' },
    }, resources, startedAtMs, timings, deps.now);
    resources = { ...resources, taskId };
  } else if (!taskId) {
    return continued(input, 'manager_task', {
      cause: 'worker_task_required', actor: 'orchestrator', evidence: { requiredArgument: '--task' },
      nextAction: { kind: 'reconcile_manager_task', note: 'reinvoke with the exact existing Orca Task id' },
    }, resources, startedAtMs, timings, deps.now);
  }
  resources = { ...resources, taskId };
  if (launchIntent) {
    const saved = await rememberIntent({ taskId });
    if (saved.status !== 'ok') return continued(input, 'manager_task', saved, resources, startedAtMs, timings, deps.now);
  }
  const issueLessMergeTask = input.workClass === 'merge' && !input.issueNumber
    && input.prNumber === undefined && Boolean(input.projectId);
  const assignmentForDispatch = (observed: DispatchObservation): WorkerAssignmentRecord | IssueAssignmentObservation => {
    if (input.issueNumber) return deps.readCurrentAssignment(input.issueNumber);
    if (!issueLessMergeTask || observed.kind !== 'present' || !observed.dispatchId) return null;
    const candidate = deps.readUnnumberedAssignment?.(taskId, observed.dispatchId);
    return candidate && candidate.issueNumber === undefined
      && candidate.projectId === input.projectId && candidate.repository === resources.repository
      && candidate.taskId === taskId && candidate.bindingKey === observed.dispatchId
      && candidate.role === 'worker' && candidate.kind === 'local'
      && candidate.provider === deps.adapter.id ? candidate : null;
  };
  const predecessor = delegatedIntegration ? deps.readCurrentAssignment(input.issueNumber!) : null;
  if (predecessor && 'status' in predecessor) return continued(input, 'dispatch_admission_early', predecessor, resources, startedAtMs, timings, deps.now);
  if (delegatedIntegration && !matchesMergePredecessor(predecessor, input, taskId, delegatedIntegration)) {
    return continued(input, 'dispatch_admission_early', mergePredecessorMismatch(), resources, startedAtMs, timings, deps.now);
  }

  let replayedDispatchId: string | undefined;
  if (launchIntent?.request?.mutation === 'worker-start') {
    if (!claimCurrent() || !deps.replayOwnedStart) return continued(input, 'dispatch_admission_early',
      intentRefusal('launch_start_replay_unavailable'), resources, startedAtMs, timings, deps.now);
    const replay = await deps.replayOwnedStart(launchIntent);
    if (replay.status !== 'ok') return continued(input, 'dispatch_admission_early', replay, resources, startedAtMs, timings, deps.now);
    replayedDispatchId = replay.value;
  }
  let early = await checkpoint('dispatch_admission_early', timings, deps.now, () => deps.observeDispatch(taskId));
  if (early.status !== 'ok') return continued(input, 'dispatch_admission_early', early, resources, startedAtMs, timings, deps.now);
  if (replayedDispatchId && (early.value.kind !== 'present' || early.value.dispatchId !== replayedDispatchId)) {
    return continued(input, 'dispatch_admission_early', intentRefusal('launch_identity_changed'), resources, startedAtMs, timings, deps.now);
  }
  const earlyCurrent = assignmentForDispatch(early.value);
  if (earlyCurrent && 'status' in earlyCurrent) return continued(input, 'dispatch_admission_early', earlyCurrent, resources, startedAtMs, timings, deps.now);
  if (launchIntent && claimFile && identity && earlyCurrent && early.value.kind === 'present'
    && earlyCurrent.projectId === identity.projectId && earlyCurrent.repository === identity.repository
    && earlyCurrent.role === identity.role && earlyCurrent.taskId === taskId
    && earlyCurrent.bindingKey === early.value.dispatchId && earlyCurrent.kind === 'local'
    && earlyCurrent.provider === deps.adapter.id) {
    const observed = observeCurrentWorkerAssignmentLifecycle({ file: claimFile, expected: earlyCurrent, adapter: deps.adapter });
    const nonterminal = !TERMINAL_DISPATCH_STATES.includes(text(early.value.status).toLowerCase());
    if (nonterminal && profile.route === 'exact_terminal_worktree'
      && (observed.status === 'live_unready' || observed.status === 'target_unresolved')) {
      return continued(input, 'supervised_start', retryBindingRefusal(earlyCurrent, 'assignment_lifecycle_active', observed.status),
        { ...resources, dispatchId: earlyCurrent.bindingKey }, startedAtMs, timings, deps.now);
    }
    if (observed.status === 'active' && nonterminal) {
      const path = observed.worker.workspacePath;
      const selected = isAbsolute(path) && deps.resolveRestoreWorktree
        ? await deps.resolveRestoreWorktree(input.worktreeSelector ?? `path:${path}`) : null;
      if (selected?.status !== 'ok' || resolve(selected.value.path) !== resolve(path)
        || (launchIntent.worktreePath && resolve(launchIntent.worktreePath) !== resolve(path))) {
        return continued(input, 'dispatch_admission_early', intentRefusal('launch_identity_changed'), resources, startedAtMs, timings, deps.now);
      }
      const placement = launchIntent.startPlacement;
      if (placement && (placement.terminalId !== observed.worker.identity.id
        || placement.terminalGeneration !== observed.worker.identity.generation
        || placement.worktreeSelector !== `id:${selected.value.id}`)) {
        return continued(input, 'supervised_start', retryBindingRefusal(earlyCurrent, 'committed_placement_identity'),
          { ...resources, dispatchId: earlyCurrent.bindingKey }, startedAtMs, timings, deps.now);
      }
      if (!await completeWorkerLaunchIntent(claimFile, launchIntent, earlyCurrent)) {
        return continued(input, 'dispatch_admission_early', intentRefusal('assignment_stale'), resources, startedAtMs, timings, deps.now);
      }
      const finishedAtMs = deps.now();
      return { schema: LAUNCH_ASSISTANT_SCHEMA, outcome: 'ready', workClass: input.workClass,
        resources: { ...resources, taskId, worktreeId: selected.value.id, worktreePath: selected.value.path,
          worktreeSelector: `id:${selected.value.id}`, terminal: observed.worker.identity, dispatchId: earlyCurrent.bindingKey },
        supervisedStart: { ok: true, reason: 'ready_and_assignment_bound', assignmentBound: true },
        startedAtMs, finishedAtMs, elapsedMs: Math.max(0, finishedAtMs - startedAtMs), timings };
    }
  }
  // No assignment was published, but native worker-start may already have
  // committed. Only the current Task/Dispatch and complete native workspace
  // census, under this owned claim, can authorize a first publication.
  const retryPlacement = launchIntent?.startPlacement;
  const retryDispatch = retryPlacement?.retryOf ?? launchIntent?.providerRetry?.dispatchId;
  const retryAssignmentId = retryPlacement?.retryAssignmentId ?? launchIntent?.providerRetry?.assignmentId;
  const retryGeneration = retryPlacement?.retryAssignmentGeneration ?? launchIntent?.providerRetry?.generation;
  const recoverRetry = Boolean(earlyCurrent && retryDispatch && launchIntent?.pendingMutation === 'worker-start'
    && earlyCurrent.bindingKey === retryDispatch && earlyCurrent.assignmentId === retryAssignmentId
    && earlyCurrent.generation === retryGeneration && earlyCurrent.taskId === taskId
    && earlyCurrent.projectId === identity?.projectId && earlyCurrent.repository === identity?.repository
    && earlyCurrent.role === identity?.role && earlyCurrent.kind === 'local' && earlyCurrent.provider === deps.adapter.id
    && early.value.kind === 'present' && early.value.dispatchId !== retryDispatch);
  if (launchIntent && claimFile && identity && (!earlyCurrent || recoverRetry) && early.value.kind === 'present'
    && early.value.dispatchId && deps.observeRecoveredLaunch
    && (launchIntent.pendingMutation === 'worker-start' || recoveredIntent
      || (input.workClass === 'manager' && Boolean(input.managerBrief)))) {
    if (replayedDispatchId && replayedDispatchId !== early.value.dispatchId) return continued(input, 'dispatch_admission_early',
      intentRefusal('launch_identity_changed'), resources, startedAtMs, timings, deps.now);
    const recovered = await deps.observeRecoveredLaunch(launchIntent, early.value.dispatchId, input.runId, input.worktreeSelector);
    if (recovered.status !== 'ok') return continued(input, 'dispatch_admission_early', recovered, resources, startedAtMs, timings, deps.now);
    const { worker, worktree } = recovered.value;
    if (worker.identity.runtime !== deps.adapter.id || resolve(worker.workspacePath) !== resolve(worktree.path)
      || (launchIntent.worktreePath && resolve(launchIntent.worktreePath) !== resolve(worktree.path))) {
      return continued(input, 'dispatch_admission_early', intentRefusal('launch_identity_changed'), resources, startedAtMs, timings, deps.now);
    }
    const saved = await rememberIntent({ worktreePath: worktree.path });
    if (saved.status !== 'ok' || !launchIntent || !claimCurrent()) return continued(input, 'dispatch_admission_early',
      saved.status !== 'ok' ? saved : intentRefusal('assignment_stale'), resources, startedAtMs, timings, deps.now);
    const published = await publishCurrentWorkerAssignment({
      file: claimFile, projectId: identity.projectId, repository: identity.repository, issueNumber: identity.issueNumber,
      role: identity.role, taskId, bindingKey: early.value.dispatchId, kind: 'local', provider: deps.adapter.id,
      launchIntent,
      ...(recoverRetry && earlyCurrent ? { expectedCurrent: { assignmentId: earlyCurrent.assignmentId, generation: earlyCurrent.generation } } : {}),
    });
    if (!published.ok) return continued(input, 'supervised_start', intentRefusal(published.reason), resources, startedAtMs, timings, deps.now);
    const current = observeCurrentWorkerAssignmentLifecycle({ file: claimFile, expected: published.assignment, adapter: deps.adapter });
    if (current.status !== 'active' || !sameIdentity(current.worker.identity, worker.identity)
      || resolve(current.worker.workspacePath) !== resolve(worktree.path)) {
      const predicate = current.status !== 'active' ? 'assignment_lifecycle_active'
        : !sameIdentity(current.worker.identity, worker.identity) ? 'assignment_terminal_identity' : 'assignment_worktree_path';
      return continued(input, 'supervised_start', recoverRetry
        ? retryBindingRefusal(published.assignment, predicate, current.status)
        : intentRefusal('launch_recovered_binding_unverified'),
      { ...resources, dispatchId: published.assignment.bindingKey }, startedAtMs, timings, deps.now);
    }
    const finishedAtMs = deps.now();
    return { schema: LAUNCH_ASSISTANT_SCHEMA, outcome: 'ready', workClass: input.workClass,
      resources: { ...resources, taskId, worktreeId: worktree.id, worktreePath: worktree.path,
        worktreeSelector: `id:${worktree.id}`, terminal: worker.identity, dispatchId: early.value.dispatchId },
      supervisedStart: { ok: true, reason: 'ready_and_assignment_bound', assignmentBound: true },
      startedAtMs, finishedAtMs, elapsedMs: Math.max(0, finishedAtMs - startedAtMs), timings };
  }
  if (replayedDispatchId) return continued(input, 'dispatch_admission_early',
    intentRefusal('launch_replayed_dispatch_unverified'), resources, startedAtMs, timings, deps.now);
  if (freshManagerBase !== undefined && earlyCurrent) return continued(input, 'dispatch_admission_early',
    holderRefusal(earlyCurrent), resources, startedAtMs, timings, deps.now);
  let ownedRetryOf: string | undefined;
  if (launchIntent && claimFile && identity && earlyCurrent && early.value.kind === 'present'
    && earlyCurrent.projectId === identity.projectId && earlyCurrent.repository === identity.repository
    && earlyCurrent.role === identity.role && earlyCurrent.taskId === taskId
    && earlyCurrent.bindingKey === early.value.dispatchId && earlyCurrent.kind === 'local'
    && earlyCurrent.provider === deps.adapter.id && !input.existingTerminal) {
    if (!deps.prepareOwnedExactRetry || launchIntent.pendingMutation === 'worker-start') {
      return continued(input, 'dispatch_admission_early', intentRefusal('launch_retry_route_unproven'), resources, startedAtMs, timings, deps.now);
    }
    const stillCurrent = () => {
      const current = observeSelectedIssueAssignment(claimFile, identity.issueNumber, identity.projectId, identity.repository);
      return claimCurrent() && current !== null && !('status' in current)
        && current.assignmentId === earlyCurrent.assignmentId && current.generation === earlyCurrent.generation
        && current.taskId === earlyCurrent.taskId && current.bindingKey === earlyCurrent.bindingKey;
    };
    const retry = await deps.prepareOwnedExactRetry(earlyCurrent, launchIntent, input.runId, input.worktreeSelector, stillCurrent,
      path => rememberIntent({ worktreePath: path, recoveryPredecessor: {
        bindingKey: earlyCurrent.bindingKey, assignmentId: earlyCurrent.assignmentId, generation: earlyCurrent.generation,
      } }));
    if (retry.status !== 'ok') return continued(input, 'dispatch_admission_early', retry, resources, startedAtMs, timings, deps.now);
    const saved = await rememberIntent({ worktreePath: retry.value.path });
    if (saved.status !== 'ok' || !stillCurrent()) return continued(input, 'dispatch_admission_early',
      saved.status !== 'ok' ? saved : intentRefusal('assignment_stale'), resources, startedAtMs, timings, deps.now);
    if (retry.value.route === 'provider_new_top_level') {
      const prior = { dispatchId: earlyCurrent.bindingKey, assignmentId: earlyCurrent.assignmentId,
        generation: earlyCurrent.generation, worktreeId: retry.value.id };
      const pending = await rememberIntent({ pendingMutation: 'worker-start', providerRetry: prior });
      if (pending.status !== 'ok' || !launchIntent || !stillCurrent()) return continued(input, 'supervised_start',
        pending.status !== 'ok' ? pending : intentRefusal('assignment_stale'), resources, startedAtMs, timings, deps.now);
      const result = await deps.runSupervisedStart({ repository: identity.repository, projectId: identity.projectId,
        issueNumber: identity.issueNumber, role: identity.role, mode: 'provider_new_top_level',
        launchIntent, retryPredecessor: { dispatchId: prior.dispatchId, worktreeId: prior.worktreeId },
        env: input.env ? { ...input.env } : undefined, cwd: input.cwd, adapter: deps.adapter,
        orcaArgs: ['--task', taskId, '--retry-of', prior.dispatchId] });
      if (!result.ok) {
        const recorded = await rememberStartFailure(result);
        if (recorded.status !== 'ok') return continued(input, 'supervised_start', recorded, resources, startedAtMs, timings, deps.now);
        return continued(input, 'supervised_start', { ...intentRefusal(result.reason),
          evidence: { taskId, dispatchId: prior.dispatchId, errorCode: result.errorCode, errorMessage: result.errorMessage },
          nextAction: { kind: 'reconcile_dispatch', note: 'Reconcile the exact native provider retry of this Task and workspace; no replacement Task, worktree or terminal is authorized.' } },
          resources, startedAtMs, timings, deps.now);
      }
      const dispatchId = text(result.receipt?.dispatchId);
      const bound = result.assignment;
      if (!bound || !dispatchId || dispatchId === prior.dispatchId || bound.taskId !== taskId || bound.bindingKey !== dispatchId
        || bound.issueNumber !== identity.issueNumber || bound.projectId !== identity.projectId
        || bound.repository !== identity.repository || bound.role !== identity.role || !deps.observeRecoveredLaunch) {
        return continued(input, 'supervised_start', intentRefusal('launch_retry_binding_unverified'), resources, startedAtMs, timings, deps.now);
      }
      const observed = await deps.observeRecoveredLaunch(launchIntent, dispatchId, input.runId, `id:${retry.value.id}`);
      const current = observeCurrentWorkerAssignmentLifecycle({ file: claimFile, expected: bound, adapter: deps.adapter });
      if (observed.status !== 'ok' || observed.value.worktree.id !== retry.value.id
        || observed.value.worktree.path !== retry.value.path || current.status !== 'active'
        || !sameIdentity(current.worker.identity, observed.value.worker.identity) || current.worker.workspacePath !== retry.value.path) {
        return continued(input, 'supervised_start', intentRefusal('launch_retry_binding_unverified'), resources, startedAtMs, timings, deps.now);
      }
      const finishedAtMs = deps.now();
      return { schema: LAUNCH_ASSISTANT_SCHEMA, outcome: 'ready', workClass: input.workClass,
        resources: { ...resources, taskId, dispatchId, worktreeId: retry.value.id, worktreePath: retry.value.path,
          worktreeSelector: `id:${retry.value.id}`, terminal: current.worker.identity },
        supervisedStart: { ok: true, reason: 'ready_and_assignment_bound', assignmentBound: true },
        startedAtMs, finishedAtMs, elapsedMs: Math.max(0, finishedAtMs - startedAtMs), timings };
    }
    if (profile.route !== 'exact_terminal_worktree') return continued(input, 'dispatch_admission_early',
      intentRefusal('launch_retry_route_unproven'), resources, startedAtMs, timings, deps.now);
    input = { ...input, worktreeSelector: `id:${retry.value.id}`, worktreeName: undefined };
    ownedRetryOf = earlyCurrent.bindingKey;
    early = await deps.observeDispatch(taskId);
    if (early.status !== 'ok') return continued(input, 'dispatch_admission_early', early, resources, startedAtMs, timings, deps.now);
    if (early.value.kind !== 'present' || early.value.dispatchId !== ownedRetryOf
      || !['failed', 'abandoned', 'cancelled'].includes(early.value.status ?? '')) {
      return continued(input, 'dispatch_admission_early', intentRefusal('launch_retry_predecessor_changed'), resources, startedAtMs, timings, deps.now);
    }
  }
  const earlyCandidate = sameTaskTerminalDispatch(early.value, earlyCurrent, taskId, deps.adapter.id)
    && earlyCurrent?.role === (input.workClass === 'manager' ? 'orchestrator' : 'worker')
    && (!issueLessMergeTask || (early.value.kind === 'present'
      && ['failed', 'abandoned', 'cancelled'].includes(early.value.status ?? '')));
  const earlyGone = earlyCandidate && earlyCurrent && deps.proveTerminalGone
    ? await deps.proveTerminalGone(earlyCurrent) : null;
  const earlyTerminal = early.value.kind === 'present' && Boolean(earlyGone && earlyCurrent
    && earlyGone.workerAbsent && earlyGone.taskId === taskId
    && earlyGone.dispatchId === earlyCurrent.bindingKey
    && earlyGone.dispatchState === early.value.status);
  if (early.value.kind === 'present'
    && !earlyTerminal
    && (!delegatedIntegration || early.value.dispatchId !== predecessor?.bindingKey)) {
    return continued(input, 'dispatch_admission_early', freshDispatchNotAbsent(
      input, taskId, early.value, earlyCurrent,
      'reconcile the existing Dispatch; create no new worktree terminal/start',
    ), { ...resources, ...(early.value.dispatchId ? { dispatchId: early.value.dispatchId } : {}) }, startedAtMs, timings, deps.now);
  }

  // Explicit author start: read the live Issue-closing PR inventory before any
  // worktree, branch, terminal or supervised-start effect. One verified open PR
  // is a continuation target, never a seed for a different new branch.
  let authorPr: FreshPrHead | null = null;
  if (author) {
    if (!deps.observeAuthorPr) return continued(input, 'dispatch_admission_early', {
      cause: 'author_pr_unobserved', actor: 'operator', evidence: {},
      nextAction: { kind: 'reconcile_worktree_setup',
        note: 'restore the tracked GitHub open-PR observation for this Issue before any author start' },
    }, resources, startedAtMs, timings, deps.now);
    const observed = await checkpoint('dispatch_admission_early', timings, deps.now, deps.observeAuthorPr);
    if (observed.status !== 'ok') return continued(input, 'dispatch_admission_early', observed, resources, startedAtMs, timings, deps.now);
    authorPr = observed.value;
    if (authorPr && input.worktreeName) return continued(input, 'dispatch_admission_early', {
      cause: 'author_pr_continuation_required', actor: 'orchestrator',
      evidence: { prNumber: authorPr.prNumber, branch: authorPr.branch, head: authorPr.head },
      nextAction: { kind: 'reconcile_worktree_setup',
        note: `Issue ${input.issueNumber} already has open PR #${authorPr.prNumber} on ${authorPr.branch} at ${authorPr.head}. Continue it only with --worktree selecting the existing clean worktree checked out on that branch at that head, after reconciling its current owner. A fresh --worktree-name, including one seeded from origin/${authorPr.branch}, creates another branch and is not a continuation; start no competing author and open no second PR` },
    }, resources, startedAtMs, timings, deps.now);
  }
  // A first author placement on an existing (e.g. manager) checkout is not a
  // restoration: no prior worker assignment, no Issue holder, clean and quiescent.
  const authorFirstPlacement = author && Boolean(input.worktreeSelector) && !earlyCurrent;
  let authorPlacement: RestoreWorktreeIdentity | null = null;
  if (authorFirstPlacement) {
    if (!deps.resolveRestoreWorktree || !deps.observeRestoreQuiescence || !deps.observeWorktreeOwners) return continued(input, 'dispatch_admission_early', {
      cause: 'author_first_placement_unobserved', actor: 'operator', evidence: {},
      nextAction: { kind: 'reconcile_worktree_setup',
        note: 'restore the selected-worktree identity and native terminal/process census before an author first placement' },
    }, resources, startedAtMs, timings, deps.now);
    const selected = await deps.resolveRestoreWorktree(input.worktreeSelector!);
    if (selected.status !== 'ok') return continued(input, 'dispatch_admission_early', selected, resources, startedAtMs, timings, deps.now);
    const census = await deps.observeRestoreQuiescence(selected.value.path);
    if (census.status !== 'ok') return continued(input, 'dispatch_admission_early', census, resources, startedAtMs, timings, deps.now);
    const owners = await deps.observeWorktreeOwners(selected.value);
    if (owners.status !== 'ok') return continued(input, 'dispatch_admission_early', owners, resources, startedAtMs, timings, deps.now);
    authorPlacement = selected.value;
  }

  // AC5 is only a serialized, quiescent reuse of a currently Issue-bound
  // predecessor. An --existing-terminal handoff is a different operation:
  // its retained terminal is never misrepresented as a zero-terminal census.
  const restoration = input.workClass !== 'merge' && Boolean(input.worktreeSelector && !input.existingTerminal && earlyCurrent);
  let restoreBefore: { readonly selected: RestoreWorktreeIdentity } | null = null;
  if (restoration && earlyCurrent) {
    const refuse = (cause: string, extra: Readonly<Record<string, unknown>> = {}): Omit<Extract<EdgeResult<true>, { status: 'continue' }>, 'status'> => ({
      cause, actor: 'operator', evidence: extra,
      nextAction: { kind: 'reconcile_dispatch',
        note: 'verify the exact Issue/old and new Task/Run/assignment, native dispatch-show/worker-show, all-workspace orca terminal list and Linux /proc; quiesce and retry one operator-serialized --worktree launch' },
    });
    if (earlyCurrent.issueNumber !== input.issueNumber || earlyCurrent.repository !== resources.repository
      || earlyCurrent.provider !== deps.adapter.id || earlyCurrent.kind !== 'local'
      || earlyCurrent.role !== (input.workClass === 'manager' ? 'orchestrator' : 'worker')
      || !deps.proveTerminalGone || !deps.resolveRestoreWorktree || !deps.observeRestoreQuiescence) {
      return continued(input, 'dispatch_admission_early', refuse('worktree_restore_ownership_unproven'),
        resources, startedAtMs, timings, deps.now);
    }
    if (input.workClass === 'manager' && earlyCurrent.taskId !== taskId) {
      const oldMember = await deps.proveManagerTaskMembership(input.runId!, earlyCurrent.taskId);
      if (oldMember.status !== 'ok' || oldMember.value.taskId !== earlyCurrent.taskId) {
        return continued(input, 'dispatch_admission_early', refuse('worktree_restore_old_run_membership_unproven'),
          resources, startedAtMs, timings, deps.now);
      }
    }
    const oldDispatch = earlyCurrent.taskId === taskId ? early : await deps.observeDispatch(earlyCurrent.taskId);
    const gone = earlyCurrent.taskId === taskId ? earlyGone : await deps.proveTerminalGone(earlyCurrent);
    const selected = await deps.resolveRestoreWorktree(input.worktreeSelector!);
    // AC5 permits only a failed, abandoned or revoked (native cancelled) predecessor.
    // General terminal-gone observations also include completed Dispatches, but
    // those must never re-enter dirty-worktree restoration and replay work.
    if (oldDispatch.status !== 'ok' || oldDispatch.value.kind !== 'present'
      || !['failed', 'abandoned', 'cancelled'].includes(oldDispatch.value.status ?? '')
      || oldDispatch.value.dispatchId !== earlyCurrent.bindingKey || !gone
      || gone.taskId !== earlyCurrent.taskId || gone.dispatchId !== earlyCurrent.bindingKey
      || gone.dispatchState !== oldDispatch.value.status || !gone.workerAbsent
      || selected.status !== 'ok' || !gone.worktreeId || gone.worktreeId !== selected.value.id) {
      return continued(input, 'dispatch_admission_early', refuse('worktree_restore_old_dispatch_unproven'),
        resources, startedAtMs, timings, deps.now);
    }
    if (!ownedRetryOf && earlyCurrent.taskId === taskId && oldDispatch.value.status === 'failed') {
      return continued(input, 'dispatch_admission_early', {
        cause: 'worktree_restore_task_not_startable', actor: 'orchestrator',
        evidence: { taskId, dispatchId: earlyCurrent.bindingKey },
        nextAction: { kind: 'reconcile_dispatch',
          note: `Create a new Task in the same Run${input.runId ? ` ${input.runId}` : ''} for the same Issue ${input.issueNumber}; rerun the same launch with --task <new Task> and unchanged --worktree ${quote(input.worktreeSelector!)}. Preserve this checkout; the failed Task cannot start` },
      }, resources, startedAtMs, timings, deps.now);
    }
    const census = await deps.observeRestoreQuiescence(selected.value.path,
      ownedRetryOf ? admittedRetryPlacement(launchIntent, earlyCurrent, selected.value, claimCurrent) : undefined);
    if (census.status !== 'ok') return continued(input, 'dispatch_admission_early', census,
      resources, startedAtMs, timings, deps.now);
    restoreBefore = { selected: selected.value };
  }

  const monotonicNow = deps.monotonicNow ?? (() => performance.now());
  const delay = deps.delay ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let existingClaudeDeadline: number | undefined;
  let freshClaudeDeadline: number | undefined;
  const admissionDeadline = (): number | undefined => existingClaudeDeadline ?? freshClaudeDeadline;
  const nativeBudget = (cap: number): number => {
    const deadline = admissionDeadline();
    return deadline === undefined ? Math.floor(cap)
      : Math.max(0, Math.floor(Math.min(cap, deadline - monotonicNow())));
  };
  const expired = (): boolean => admissionDeadline() !== undefined && nativeBudget(60_000) < 1;
  // A missing read-only command observation may be transient. Never replace
  // the selected terminal or retry a known contradictory command/generation.
  const observeBoundComposer = async (terminalIdentity: RuntimeWorkerIdentity) => {
    const observe = () => deps.adapter.observeComposerFamily?.(terminalIdentity,
      profile.family === 'claude' ? { timeoutMs: nativeBudget(2_000) } : undefined);
    const first = observe();
    if (!identity || !claimCurrent() || first?.status === 'known' || expired()) return first;
    if (profile.family === 'claude' && nativeBudget(60_000) <= CLAUDE_OBSERVATION_GAP_MS) return first;
    await delay(CLAUDE_OBSERVATION_GAP_MS);
    if (expired() || !claimCurrent()) return first;
    return observe();
  };
  const deadlineEdge = (): Extract<EdgeResult<never>, { status: 'continue' }> => ({
    status: 'continue', cause: 'terminal_observation_deadline', actor: 'orchestrator',
    nextAction: { kind: 'remediate_terminal',
      note: 'The single bound Claude admission window expired; inspect the exact native Task/terminal/Dispatch and retry only the supported same-Task route. Never create a replacement terminal or start late.' },
  });
  const providerMode = profile.route === 'provider_new_top_level';
  let reusedIdentity: RuntimeWorkerIdentity | undefined;
  let reusedCommand: string | undefined;
  let reusedOpenCodeIds: OpenCodeLaunchIds | undefined;
  const recoverWorktreeMutation = Boolean(recoveredIntent && launchIntent?.pendingMutation === 'worktree-create');
  const recoverPreparedWorktree = Boolean(launchIntent && recoveredIntent && launchIntent.worktreePath
    && !launchIntent.pendingMutation && !launchIntent.request);
  if (launchIntent && recoveredIntent && launchIntent.pendingMutation === 'worker-start') {
    return continued(input, 'worktree_prepare', {
      ...intentRefusal('launch_placement_unresolved'),
      evidence: { taskId, worktreePath: launchIntent.worktreePath, request: launchIntent.request },
    }, resources, startedAtMs, timings, deps.now);
  }
  const prepareRequest: WorktreePreparationRequest = {
    repository: resources.repository,
    ...(input.issueNumber ? { issueNumber: input.issueNumber } : {}),
    taskId,
    ...(input.worktreeSelector ? { worktreeSelector: input.worktreeSelector } : {}),
    ...(input.worktreeName ? { worktreeName: input.worktreeName } : {}),
    ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
    ...(input.defaultBranch ? { defaultBranch: input.defaultBranch } : {}),
    ...(providerMode ? { providerTopLevel: true } : {}),
    ...(input.workClass === 'manager' ? { managerRefresh: true } : {}),
    ...(input.workClass === 'merge' ? { primaryReuseRoot: input.primaryRoot } : {}),
    ...(input.workClass === 'manager' && input.runId?.trim() ? { managerTaskRunId: input.runId.trim() } : {}),
    ...(input.workClass !== 'merge' && input.worktreeSelector && earlyCurrent && earlyCurrent.issueNumber !== undefined
      ? { reuseAssignment: earlyCurrent } : {}),
    ...(authorFirstPlacement ? { authorFirstPlacement: true } : {}),
    ...(authorPr ? { authorPr } : {}),
    ...(launchIntent ? { launchIntent } : {}),
    ...(recoverPreparedWorktree ? { recoverPreparedWorktree } : {}),
    ...(recoverWorktreeMutation ? { recoverWorktreeMutation: true } : {}),
    ...(launchIntent ? { beforeWorktreeCreate: () => rememberIntent({ pendingMutation: 'worktree-create' }) } : {}),
  };
  const prepareStep = async (): Promise<EdgeResult<PreparedWorktree>> => {
    if (input.existingTerminal) {
      if (profile.family === 'claude') existingClaudeDeadline = monotonicNow() + CLAUDE_ADMISSION_DEADLINE_MS;
      if (expired()) return Promise.resolve(deadlineEdge());
      const firstTimeout = profile.family === 'claude' ? nativeBudget(2_000) : undefined;
      const observed = deps.adapter.findWorkerById(input.existingTerminal,
        firstTimeout === undefined ? undefined : { timeoutMs: firstTimeout });
      if (expired()) return Promise.resolve(deadlineEdge());
      if (observed.status !== 'ok' || !observed.value
        || observed.value.identity.runtime !== deps.adapter.id
        || observed.value.identity.id !== input.existingTerminal
        || !text(observed.value.identity.generation)
        || !isAbsolute(observed.value.workspacePath)) {
        return Promise.resolve({ status: 'continue' as const,
          cause: 'existing_terminal_identity_unverified', actor: 'orchestrator' as const,
          nextAction: { kind: 'remediate_terminal' as const,
            note: 'prove the exact native terminal/worktree; never select by title or stale pane text' } });
      }
      reusedIdentity = observed.value.identity;
      if (expired()) return Promise.resolve(deadlineEdge());
      const selection = await observeBoundComposer(observed.value.identity);
      if (expired()) return Promise.resolve(deadlineEdge());
      const unprefixedSonnet = profile.family === 'claude'
        && profile.model === 'claude-sonnet-5-5' && profile.effort === 'high'
        && selection?.status === 'known'
        && selection.command !== undefined
        && normalizedOrcaClaudeCommand(selection.command) === canonicalClaudeCommand(profile);
      if (!selection || selection.status !== 'known'
        || (profile.family === 'claude'
          ? (!matchingDirectClaudeCommand(profile, selection.command, projectId)
            || (!unprefixedSonnet && !selection.command?.startsWith(`OPK_PROJECT_ID=${quote(projectId)} `)))
          : !selection.command?.startsWith(`OPK_PROJECT_ID=${quote(projectId)} `))) {
        return Promise.resolve({ status: 'continue' as const,
          cause: 'existing_terminal_project_unverified', actor: 'orchestrator' as const,
          nextAction: { kind: 'remediate_terminal' as const,
            note: 'inspect the exact native command; an existing process cannot acquire a new project selection through terminal reuse' } });
      }
      reusedCommand = selection.command;
      if (profile.family === 'opencode') {
        // Recover only the producer's two nonce forms. Everything else must be
        // reproduced byte-for-byte from the selected profile and current baseline.
        reusedOpenCodeIds = recoverOpenCodeLaunchIds(reusedCommand);
        if (!reusedOpenCodeIds) {
          return Promise.resolve({ status: 'continue' as const,
            cause: 'existing_terminal_generation_changed', actor: 'orchestrator' as const,
            nextAction: { kind: 'remediate_terminal' as const,
              note: 'inspect the exact native command: require one distinct original OpenCode state ID and agent ID before reproducing its launch' } });
        }
      }
      // Read-only worktree reuse. Supervised start re-proves the native
      // terminal/worktree placement and publishes only after a ready receipt.
      return Promise.resolve({ status: 'ok' as const,
        value: { selector: input.worktreeSelector!, path: observed.value.workspacePath,
          setupWitness: 'proven_reuse' as const } });
    }
    if (!claimCurrent()) return Promise.resolve(intentRefusal('assignment_stale'));
    return deps.prepareWorktree(prepareRequest);
  };
  const prepared = await checkpoint('worktree_prepare', timings, deps.now, async (): Promise<EdgeResult<PreparedWorktree>> => {
    const placed = await prepareStep();
    if (launchIntent) {
      // A refused pre-existing occupant is not an observed effect of our create.
      const observedPath = placed.status === 'ok' ? placed.value.path
        : launchIntent.pendingMutation === 'worktree-create' ? text(placed.evidence?.worktreePath) : '';
      const requestId = placed.status === 'continue' ? text(placed.evidence?.requestId) : '';
      if (observedPath && isAbsolute(observedPath)) {
        const saved = await rememberIntent({ worktreePath: observedPath,
          ...(placed.status === 'ok' ? { pendingMutation: undefined, request: undefined } : {}) });
        if (saved.status !== 'ok') return saved;
      }
      if (requestId) {
        const saved = await rememberIntent({ request: { mutation: 'worktree-create', id: requestId } });
        if (saved.status !== 'ok') return saved;
      }
    }
    if (placed.status !== 'ok' || input.workClass !== 'manager') return placed;
    // A prior non-Claude manager's guard must remain in force until every
    // final Dispatch/assignment/quiescence admission succeeds. Retire it only
    // immediately before a newly admitted Claude-family start.
    if (profile.family === 'claude') return placed;
    if (!deps.installManagerPushGuard) return {
      status: 'continue', cause: 'manager_push_guard_unobserved', actor: 'operator', evidence: {},
      nextAction: { kind: 'reconcile_worktree_setup',
        note: 'restore the guarded non-Claude manager route before starting a manager' },
    };
    // The selected project's default only: a PR-head base branch must never stand in for it.
    const defaultBranch = text(input.defaultBranch);
    const guard = placed.value.path && defaultBranch
      ? await deps.installManagerPushGuard({
        repository: resources.repository, worktreePath: placed.value.path, defaultBranch,
        ...(placed.value.placementSeedOid ? { placementSeedOid: placed.value.placementSeedOid } : {}),
      })
      : null;
    if (guard?.status === 'ok') return placed;
    return guard ?? {
      status: 'continue', cause: 'manager_push_guard_unobserved', actor: 'operator',
      evidence: { worktreePath: placed.value.path ?? 'missing', defaultBranch: defaultBranch || 'missing' },
      nextAction: { kind: 'reconcile_worktree_setup',
        note: 'the manager worktree path and selected default branch must be observed before the push guard can be installed; make no protection claim for this worktree until the guard is observed' },
    };
  });
  if (prepared.status !== 'ok') return continued(input, 'worktree_prepare', prepared, resources, startedAtMs, timings, deps.now);
  const authorPlacementRefusal = (cause: string): Extract<EdgeResult<never>, { status: 'continue' }> => ({
    status: 'continue', cause, actor: 'operator',
    evidence: authorPr ? { prNumber: authorPr.prNumber, branch: authorPr.branch, head: authorPr.head } : {},
    nextAction: { kind: 'reconcile_worktree_setup',
      note: 'reinspect the exact selected worktree identity, clean status, branch/HEAD, Issue holder, Dispatch and native terminal/process census without worker-start; retire any live owner through its own lawful route, then retry the same --launch-purpose author command' },
  });
  if (authorPlacement && (prepared.value.setupWitness !== 'proven_reuse'
    || prepared.value.id !== authorPlacement.id || !prepared.value.path
    || resolve(prepared.value.path) !== resolve(authorPlacement.path))) {
    return continued(input, 'worktree_prepare', authorPlacementRefusal('author_first_placement_identity_changed'),
      resources, startedAtMs, timings, deps.now);
  }
  if (input.workClass === 'merge' && (!prepared.value.path || resolve(prepared.value.path) !== resolve(input.primaryRoot!))) {
    return continued(input, 'worktree_prepare', {
      cause: 'merge_primary_checkout_mismatch', actor: 'orchestrator', evidence: {},
      nextAction: { kind: 'reconcile_worktree_setup', command: CANONICAL_MERGE_LAUNCH_COMMAND,
        note: 'Use the canonical merge launch with the selected project primary checkout; never create a merge worktree' },
    }, resources, startedAtMs, timings, deps.now);
  }
  resources = {
    ...resources,
    ...(prepared.value.id ? { worktreeId: prepared.value.id } : {}),
    worktreeSelector: prepared.value.selector,
    ...(prepared.value.path ? { worktreePath: prepared.value.path } : {}),
  };

  const retryTree = ownedRetryOf && prepared.value.id && prepared.value.path
    ? { id: prepared.value.id, path: prepared.value.path } : undefined;
  const pinnedRetry = retryTree && earlyCurrent
    ? admittedRetryPlacement(launchIntent, earlyCurrent, retryTree, claimCurrent) : undefined;
  // Re-read the durable intent and predecessor, not just its process/nonce.
  // An absent pin is first placement only if the adapter also proves there is
  // no prior replacement owner; a malformed or conflicting pin never creates.
  const retryPinCurrent = (): boolean => {
    if (!ownedRetryOf) return true;
    if (!retryTree || !claimFile || !launchIntent || !earlyCurrent || !claimCurrent()) return false;
    const store = readWorkerAssignmentStore(claimFile);
    const saved = store?.launchIntents?.[String(launchIntent.issueNumber)];
    const current = observeSelectedIssueAssignment(claimFile, launchIntent.issueNumber, launchIntent.projectId, launchIntent.repository);
    if (!saved || !current || 'status' in current
      || current.assignmentId !== earlyCurrent.assignmentId || current.generation !== earlyCurrent.generation
      || current.taskId !== taskId || current.bindingKey !== ownedRetryOf
      || saved.taskId !== taskId || saved.runId !== launchIntent.runId
      || (saved.runId && input.runId && saved.runId !== input.runId)
      || saved.pendingMutation !== undefined || saved.request !== undefined
      || saved.worktreePath !== retryTree.path || !claimCurrent()) return false;
    if (Object.values(store?.launchIntents ?? {}).some(other =>
      other.issueNumber !== saved.issueNumber && (other.taskId === taskId
        || (other.worktreePath && resolve(other.worktreePath) === resolve(retryTree.path))
        || (pinnedRetry && other.startPlacement?.terminalId === pinnedRetry.terminalId)))) return false;
    const actual = admittedRetryPlacement(saved, current, retryTree, claimCurrent);
    return pinnedRetry
      ? actual?.terminalId === pinnedRetry.terminalId && actual.terminalGeneration === pinnedRetry.terminalGeneration
      : saved.startPlacement === undefined && launchIntent.startPlacement === undefined;
  };
  const verifyRetryUnbound = async (): Promise<EdgeResult<true>> => {
    if (!retryPinCurrent()) return intentRefusal('launch_retry_placement_unproven');
    if (!pinnedRetry || !retryTree) return { status: 'ok', value: true };
    if (!deps.observeRetryPlacementUnbound) return intentRefusal('launch_retry_placement_unbound_unobserved');
    const unbound = await deps.observeRetryPlacementUnbound(retryTree.path, pinnedRetry.terminalId, taskId);
    if (unbound.status !== 'ok') return unbound;
    return retryPinCurrent() ? { status: 'ok', value: true } : intentRefusal('launch_retry_placement_changed');
  };
  // Recover nonce-bearing commands only from the exact durably admitted pane.
  // The ordinary final admission and pinned adapter still recheck ownership,
  // competing bindings, inventory, tree, incarnation and full command equality.
  if (ownedRetryOf && launchIntent?.startPlacement && profile.family === 'opencode') {
    const admission = await verifyRetryUnbound();
    if (admission.status !== 'ok') return continued(input, 'dispatch_admission_final', admission, resources, startedAtMs, timings, deps.now);
    const refuse = () => continued(input, 'dispatch_admission_final',
      intentRefusal('launch_retry_placement_identity_or_executor_unproven'), resources, startedAtMs, timings, deps.now);
    if (!pinnedRetry || !retryTree) return refuse();
    const exact: RuntimeWorkerIdentity = { runtime: deps.adapter.id,
      id: pinnedRetry.terminalId, generation: pinnedRetry.terminalGeneration };
    const observed = deps.adapter.findWorkerById(exact.id);
    if (observed.status !== 'ok' || !observed.value
      || !sameIdentity(observed.value.identity, exact) || observed.value.workspacePath !== retryTree.path) return refuse();
    const selection = deps.adapter.observeComposerFamily?.(exact);
    if (selection?.status !== 'known' || selection.family !== 'opencode'
      || !selection.command?.startsWith(`OPK_PROJECT_ID=${quote(projectId)} `)
      || !retryPinCurrent()) return refuse();
    reusedCommand = selection.command;
    reusedOpenCodeIds = recoverOpenCodeLaunchIds(reusedCommand);
    if (!reusedOpenCodeIds) return refuse();
  }

  if (profile.family === 'opencode') {
    if (!prepared.value.path) return continued(input, 'worktree_prepare', contextualRefusalDetails(profile, 'executor_effort_channel_unavailable'), resources, startedAtMs, timings, deps.now);
    if (!deps.finalizeProfile) {
      return continued(input, 'worktree_prepare', contextualRefusalDetails(profile, 'executor_effort_channel_unavailable'), resources, startedAtMs, timings, deps.now);
    }
    const finalized = await checkpoint('worktree_prepare', timings, deps.now, () => deps.finalizeProfile!(profile, prepared.value.path!, undefined, undefined, reusedOpenCodeIds));
    if (finalized.status !== 'ok') return continued(input, 'worktree_prepare', finalized, resources, startedAtMs, timings, deps.now);
    resources = { ...resources };
    profile = finalized.value;
  }
  const projectPrefix = `OPK_PROJECT_ID=${quote(projectId)} `;
  profile = { ...profile, launchCommand: projectPrefix + profile.launchCommand };
  if (input.existingTerminal || (pinnedRetry && profile.family === 'opencode')) {
    const normalizedReusedCommand = profile.family === 'claude' && reusedCommand
      ? normalizedOrcaClaudeCommand(reusedCommand) : reusedCommand;
    const unprefixedSonnet = profile.family === 'claude' && profile.model === 'claude-sonnet-5-5'
      && profile.effort === 'high' && normalizedReusedCommand === canonicalClaudeCommand(profile);
    if (!reusedCommand || (profile.launchCommand !== normalizedReusedCommand && !unprefixedSonnet)) return continued(input, 'dispatch_admission_final', {
      cause: input.existingTerminal ? 'existing_terminal_generation_changed' : 'launch_retry_placement_identity_or_executor_unproven',
      actor: 'orchestrator', evidence: {},
      nextAction: { kind: 'remediate_terminal',
        note: 'the original native command does not reproduce the selected profile and current baseline; inspect read-only rather than replacing its process environment' },
    }, resources, startedAtMs, timings, deps.now);
    profile = { ...profile, launchCommand: reusedCommand };
  }
  // The post-probe command is the actual spawn command; never trust the pre-probe
  // profile if a finalized OpenCode command silently dropped its deny overlay.
  if (profile.family === 'opencode' && (!profile.launchCommand.startsWith(projectPrefix) || !openCodeLaunchHasFleetBrowserDenies({ command: profile.launchCommand.slice(projectPrefix.length), agentName: profile.agentName, inlineConfigJson: profile.inlineConfigJson, ...(profile.executable ? { executable: profile.executable } : {}) }))) {
    return continued(input, 'terminal_prepare', openCodeLaunchRefusal(input.workClass, Boolean(delegatedIntegration)), resources, startedAtMs, timings, deps.now);
  }

  // The final Dispatch observation precedes the terminal spawn: a Dispatch that
  // appears after the early read must not leave a successor worktree terminal.
  const finalPredecessor = delegatedIntegration ? deps.readCurrentAssignment(input.issueNumber!) : null;
  if (finalPredecessor && 'status' in finalPredecessor) return continued(input, 'dispatch_admission_final', finalPredecessor, resources, startedAtMs, timings, deps.now);
  if (delegatedIntegration && (!matchesMergePredecessor(finalPredecessor, input, taskId, delegatedIntegration)
    || finalPredecessor?.bindingKey !== predecessor?.bindingKey)) {
    return continued(input, 'dispatch_admission_final', mergePredecessorMismatch(), resources, startedAtMs, timings, deps.now);
  }
  const final = await checkpoint('dispatch_admission_final', timings, deps.now, () => deps.observeDispatch(taskId));
  if (expired()) return continued(input, 'dispatch_admission_final', deadlineEdge(), resources, startedAtMs, timings, deps.now);
  if (final.status !== 'ok') return continued(input, 'dispatch_admission_final', final, resources, startedAtMs, timings, deps.now);
  const finalCurrent = assignmentForDispatch(final.value);
  if (finalCurrent && 'status' in finalCurrent) return continued(input, 'dispatch_admission_final', finalCurrent, resources, startedAtMs, timings, deps.now);
  const finalGone = issueLessMergeTask && earlyTerminal && finalCurrent && deps.proveTerminalGone
    ? await deps.proveTerminalGone(finalCurrent) : null;
  const finalTerminal = earlyTerminal
    && sameTaskTerminalDispatch(final.value, finalCurrent, taskId, deps.adapter.id)
    && earlyCurrent?.assignmentId === finalCurrent?.assignmentId
    && earlyCurrent?.generation === finalCurrent?.generation
    && (!issueLessMergeTask || Boolean(final.value.kind === 'present' && finalGone && finalCurrent
      && finalGone.workerAbsent && finalGone.taskId === taskId
      && finalGone.dispatchId === finalCurrent.bindingKey
      && finalGone.dispatchState === final.value.status
      && final.value.status === (early.value.kind === 'present' ? early.value.status : undefined)
      && finalGone.worktreeId === earlyGone?.worktreeId
      && finalGone.worktreeId === prepared.value.id));
  if (final.value.kind === 'present'
    && !finalTerminal
    && (!delegatedIntegration || final.value.dispatchId !== finalPredecessor?.bindingKey)) {
    return continued(input, 'dispatch_admission_final', freshDispatchNotAbsent(
      input, taskId, final.value, finalCurrent,
      'reconcile the competing Dispatch; do not call worker-start on this terminal',
    ), { ...resources, ...(final.value.dispatchId ? { dispatchId: final.value.dispatchId } : {}) }, startedAtMs, timings, deps.now);
  }
  if (restoreBefore && earlyCurrent) {
    const current = input.issueNumber ? deps.readCurrentAssignment(input.issueNumber) : null;
    if (current && 'status' in current) return continued(input, 'dispatch_admission_final', current, resources, startedAtMs, timings, deps.now);
    const old = earlyCurrent.taskId === taskId ? final : await deps.observeDispatch(earlyCurrent.taskId);
    const gone = await deps.proveTerminalGone!(earlyCurrent);
    const selected = await deps.resolveRestoreWorktree!(input.worktreeSelector!);
    const unchangedAssignment = current?.assignmentId === earlyCurrent.assignmentId
      && current.generation === earlyCurrent.generation
      && current.taskId === earlyCurrent.taskId && current.bindingKey === earlyCurrent.bindingKey;
    if (!unchangedAssignment || old.status !== 'ok' || old.value.kind !== 'present'
      || !['failed', 'abandoned', 'cancelled'].includes(old.value.status ?? '')
      || old.value.dispatchId !== earlyCurrent.bindingKey || !gone
      || gone.taskId !== earlyCurrent.taskId || gone.dispatchId !== earlyCurrent.bindingKey
      || gone.dispatchState !== old.value.status || !gone.workerAbsent
      || selected.status !== 'ok' || selected.value.id !== restoreBefore.selected.id
      || resolve(selected.value.path) !== resolve(restoreBefore.selected.path)
      || prepared.value.setupWitness !== 'proven_reuse'
      || prepared.value.id !== restoreBefore.selected.id || !prepared.value.path
      || resolve(prepared.value.path) !== resolve(restoreBefore.selected.path)) {
      return continued(input, 'dispatch_admission_final', {
        cause: 'worktree_restore_final_identity_changed', actor: 'operator', evidence: {},
        nextAction: { kind: 'reconcile_dispatch', note: 'reinspect old/new Task, exact Dispatch and selected worktree without worker-start; retry only after serialized quiescence' },
      }, resources, startedAtMs, timings, deps.now);
    }
    const finalCensus = await deps.observeRestoreQuiescence!(selected.value.path,
      ownedRetryOf ? admittedRetryPlacement(launchIntent, earlyCurrent, selected.value, claimCurrent) : undefined);
    if (finalCensus.status !== 'ok') return continued(input, 'dispatch_admission_final', finalCensus,
      resources, startedAtMs, timings, deps.now);
  }
  if (author) {
    // Reread the PR inventory immediately before the terminal/supervised start.
    const reread = await deps.observeAuthorPr!();
    if (reread.status !== 'ok') return continued(input, 'dispatch_admission_final', reread, resources, startedAtMs, timings, deps.now);
    if (reread.value?.prNumber !== authorPr?.prNumber || reread.value?.branch !== authorPr?.branch
      || reread.value?.head !== authorPr?.head) {
      return continued(input, 'dispatch_admission_final', {
        cause: 'author_pr_head_changed', actor: 'orchestrator',
        evidence: reread.value ? { prNumber: reread.value.prNumber, branch: reread.value.branch, head: reread.value.head } : {},
        nextAction: { kind: 'reconcile_worktree_setup',
          note: 'the Issue-closing open PR set or head changed during admission; reconcile it with its current owner, preserve this worktree and start no author on the stale placement' },
      }, resources, startedAtMs, timings, deps.now);
    }
  }
  if (authorPlacement) {
    const current = deps.readCurrentAssignment(input.issueNumber!);
    if (current && 'status' in current) return continued(input, 'dispatch_admission_final', current, resources, startedAtMs, timings, deps.now);
    if (current) return continued(input, 'dispatch_admission_final', {
      ...authorPlacementRefusal('author_first_placement_holder_present'),
      evidence: { taskId: current.taskId, dispatchId: current.bindingKey },
    }, resources, startedAtMs, timings, deps.now);
    const selected = await deps.resolveRestoreWorktree!(input.worktreeSelector!);
    // The first-placement route is read-only; repeating it rechecks clean status and branch/HEAD.
    const again = await deps.prepareWorktree(prepareRequest);
    if (selected.status !== 'ok' || selected.value.id !== authorPlacement.id
      || resolve(selected.value.path) !== resolve(authorPlacement.path)
      || again.status !== 'ok' || again.value.id !== authorPlacement.id || !again.value.path
      || resolve(again.value.path) !== resolve(authorPlacement.path)
      || again.evidence?.branch !== prepared.evidence?.branch || again.evidence?.head !== prepared.evidence?.head) {
      return continued(input, 'dispatch_admission_final', authorPlacementRefusal('author_first_placement_changed'),
        resources, startedAtMs, timings, deps.now);
    }
    const census = await deps.observeRestoreQuiescence!(authorPlacement.path);
    if (census.status !== 'ok') return continued(input, 'dispatch_admission_final', census, resources, startedAtMs, timings, deps.now);
    const owners = await deps.observeWorktreeOwners!(authorPlacement);
    if (owners.status !== 'ok') return continued(input, 'dispatch_admission_final', owners, resources, startedAtMs, timings, deps.now);
  }
  // Early admission rested on an owned terminal predecessor. If the final read no
  // longer shows that same exact proof (including an absent Dispatch after the
  // assignment was retired), no same-Task successor spawns or starts.
  if (earlyTerminal && !finalTerminal) {
    return continued(input, 'dispatch_admission_final', freshDispatchNotAbsent(
      input, taskId, { kind: 'present', ...(early.value.kind === 'present' && early.value.dispatchId ? { dispatchId: early.value.dispatchId } : {}),
        ...(early.value.kind === 'present' && early.value.status ? { status: early.value.status } : {}) },
      finalCurrent, 'the predecessor proof changed before start; reconcile it, do not call worker-start on this Task',
    ), resources, startedAtMs, timings, deps.now);
  }

  if (input.workClass === 'manager' && profile.family === 'claude'
    && prepared.value.setupWitness === 'proven_reuse') {
    if (!prepared.value.path || !deps.restoreClaudeManagerGuard) return continued(input, 'dispatch_admission_final', {
      cause: 'manager_local_hooks_unobserved', actor: 'operator', evidence: {},
      nextAction: { kind: 'reconcile_worktree_setup',
        note: 'inspect this worktree core.hooksPath and B5 originalHooksPath; restore inherited hooks only after final admission, then retry' },
    }, resources, startedAtMs, timings, deps.now);
    const restored = await deps.restoreClaudeManagerGuard(prepared.value.path);
    if (restored.status !== 'ok') return continued(input, 'dispatch_admission_final', restored,
      resources, startedAtMs, timings, deps.now);
  }

  if (freshManagerBase !== undefined) {
    // Finish the native history census before observing the final PR head.
    const history = await revalidateCancelledHistory(taskId);
    if (history.status !== 'ok') return continued(input, 'dispatch_admission_final', history, resources, startedAtMs, timings, deps.now);
    const admission = await observeFreshManagerAdmission();
    if (admission.status !== 'ok') return continued(input, 'dispatch_admission_final', admission, resources, startedAtMs, timings, deps.now);
    if (admission.value?.prNumber !== freshManagerBase?.prNumber
      || admission.value?.branch !== freshManagerBase?.branch || admission.value?.head !== freshManagerBase?.head) {
      return continued(input, 'dispatch_admission_final', {
        cause: 'fresh_pr_head_changed', actor: 'orchestrator', evidence: {},
        nextAction: { kind: 'reconcile_worktree_setup', note: 'reconcile the changed exact Issue-closing PR/head; preserve the created Task/worktree and do not spawn a terminal on the stale placement' },
      }, resources, startedAtMs, timings, deps.now);
    }
  }

  if (!claimCurrent()) return continued(input, 'dispatch_admission_final', intentRefusal('assignment_stale'), resources, startedAtMs, timings, deps.now);
  const pinAdmission = await verifyRetryUnbound();
  if (pinAdmission.status !== 'ok') return continued(input, 'dispatch_admission_final', pinAdmission, resources, startedAtMs, timings, deps.now);
  let creationTerminals: readonly CreationTerminal[] = [];
  if (!providerMode && !input.existingTerminal && prepared.value.setupWitness === 'same_invocation_complete'
    && deps.captureLaunchShells) {
    creationTerminals = await deps.captureLaunchShells(prepared.value);
  }
  let terminal: RuntimeWorker | undefined;
  const spawnRequest = {
    title: `opk-${input.workClass === 'merge' ? 't2-merge' : input.workClass}-${taskId}`,
    command: profile.launchCommand,
    workspace: prepared.value.path,
    ...(earlyTerminal && earlyCurrent && earlyGone?.worktreeId === prepared.value.id
      ? { terminalGoneRecovery: { assignment: earlyCurrent, worktreeId: prepared.value.id } }
      : {}),
    ...(ownedRetryOf && retryTree ? {
      retryPlacement: pinnedRetry ? { ...pinnedRetry, worktreeId: retryTree.id } : null,
      retryPredecessorTerminalId: earlyGone?.priorTerminalId,
    } : {}),
  };
  let nativeClaudeCommand: string | undefined;
  if (providerMode) {
    const terminalStartedAt = deps.now();
    const terminalFinishedAt = deps.now();
    timings.push({ stage: 'terminal_prepare', startedAtMs: terminalStartedAt, finishedAtMs: terminalFinishedAt,
      elapsedMs: Math.max(0, terminalFinishedAt - terminalStartedAt), outcome: 'passed' });
  } else {
    if (!prepared.value.path) return continued(input, 'terminal_prepare', {
      cause: 'terminal_workspace_missing', actor: 'orchestrator', evidence: {},
      nextAction: { kind: 'remediate_terminal', note: 'reconcile the exact prepared worktree path before creating a terminal' },
    }, resources, startedAtMs, timings, deps.now);
    const terminalStartedAt = deps.now();
    let terminalCause = '';
    let liveness: ReturnType<RuntimeAdapter['liveness']> | null = null;
    const freshClaude = profile.family === 'claude' && !input.existingTerminal;
    if (freshClaude) freshClaudeDeadline = monotonicNow() + CLAUDE_ADMISSION_DEADLINE_MS;
    const spawnBudget = profile.family === 'claude'
      ? nativeBudget(input.existingTerminal ? 2_000 : CLAUDE_ADMISSION_DEADLINE_MS) : undefined;
    if (expired() || (spawnBudget !== undefined && spawnBudget < 1)) terminalCause = 'terminal_observation_deadline';
    // The registered Orca task adapter may return a recovered old-title terminal
    // with provenance=internal. This is not proof of this-invocation creation.
    const spawn = terminalCause
      ? null
      : input.existingTerminal
        ? deps.adapter.findWorkerById(input.existingTerminal,
          spawnBudget === undefined ? undefined : { timeoutMs: spawnBudget })
        : deps.adapter.spawnWorker(spawnRequest, spawnBudget === undefined ? undefined : { timeoutMs: spawnBudget });
    if (expired()) terminalCause = 'terminal_observation_deadline';
    const spawnNativeError = spawn && spawn.status !== 'ok' ? nativeRuntimeError(spawn) : null;
    if (!terminalCause && spawn?.status !== 'ok') terminalCause = `terminal_spawn_${spawn?.status ?? 'unavailable'}`;
    else if (!terminalCause && spawn?.status === 'ok' && (!spawn.value || !text(spawn.value.identity.runtime)
      || !text(spawn.value.identity.id) || !text(spawn.value.identity.generation))) terminalCause = 'terminal_identity_invalid';
    else if (!terminalCause && spawn?.status === 'ok' && spawn.value) {
      resources = { ...resources, terminal: spawn.value.identity };
      if (input.existingTerminal && (!reusedIdentity
        || !sameIdentity(spawn.value.identity, reusedIdentity))) terminalCause = 'terminal_generation_mismatch';
      else if (pinnedRetry && (spawn.value.identity.id !== pinnedRetry.terminalId
        || spawn.value.identity.generation !== pinnedRetry.terminalGeneration)) terminalCause = 'launch_retry_placement_changed';
      else if (!input.existingTerminal && spawn.value.provenance !== 'internal') terminalCause = 'terminal_provenance_external';
      else if (spawn.value.workspacePath !== prepared.value.path) terminalCause = 'terminal_workspace_mismatch';
      else if (spawn.value.identity.runtime !== deps.adapter.id) terminalCause = 'terminal_runtime_mismatch';
      else terminal = spawn.value;
    }
    if (!terminalCause && terminal && profile.family === 'claude') {
      const showBudget = nativeBudget(2_000);
      if (showBudget < 1) terminalCause = 'terminal_observation_deadline';
      else {
        const native = await observeBoundComposer(terminal.identity);
        if (expired()) terminalCause = 'terminal_observation_deadline';
        else if (!native || native.status !== 'known' || native.family !== 'non-opencode'
          || !matchingDirectClaudeCommand(profile, native.command, projectId)
          || (input.existingTerminal && native.command !== reusedCommand)) {
          terminalCause = 'executor_effort_channel_unavailable';
        } else nativeClaudeCommand = native.command;
      }
    }
    if (!terminalCause && terminal) {
      const budget = profile.family === 'claude' ? nativeBudget(CLAUDE_ADMISSION_DEADLINE_MS) : undefined;
      if (budget !== undefined && budget < 1) terminalCause = 'terminal_observation_deadline';
      else {
        liveness = deps.adapter.liveness({
          worker: terminal.identity,
          observationWindowMs: budget === undefined
            ? LAUNCH_STARTUP_OBSERVATION_WINDOW_MS : Math.floor(Math.min(30_000, budget)),
        }, budget === undefined ? undefined : { timeoutMs: budget });
        if (expired()) terminalCause = 'terminal_observation_deadline';
        else if (!sameIdentity(liveness.worker, terminal.identity)) terminalCause = 'terminal_generation_mismatch';
        else if (liveness.status !== 'idle') terminalCause = `terminal_liveness_${liveness.status}`;
      }
      if (!terminalCause && profile.family === 'claude') {
        let profileObserved = false;
        for (let attempt = 0; attempt < CLAUDE_OBSERVATION_ATTEMPTS && !expired(); attempt += 1) {
          if (await claudePaneProfileObserved(profile, terminal, deps.adapter, {
            deadlineMs: admissionDeadline(), monotonicNow, expectedCommand: nativeClaudeCommand, projectId,
          })) {
            profileObserved = !expired();
            break;
          }
          if (expired() || attempt + 1 >= CLAUDE_OBSERVATION_ATTEMPTS
            || nativeBudget(CLAUDE_ADMISSION_DEADLINE_MS) <= CLAUDE_OBSERVATION_GAP_MS) break;
          await delay(CLAUDE_OBSERVATION_GAP_MS);
          if (expired()) break;
        }
        if (!profileObserved) terminalCause = expired()
          ? 'terminal_observation_deadline' : 'executor_effort_channel_unavailable';
      }
    }
    const terminalFinishedAt = deps.now();
    timings.push({ stage: 'terminal_prepare', startedAtMs: terminalStartedAt, finishedAtMs: terminalFinishedAt,
      elapsedMs: Math.max(0, terminalFinishedAt - terminalStartedAt), outcome: terminalCause ? 'continued' : 'passed' });
    if (terminalCause || !terminal) return continued(input, 'terminal_prepare', {
      cause: terminalCause || 'terminal_unavailable',
      actor: terminalCause === 'executor_effort_channel_unavailable' ? 'operator' : 'orchestrator',
      evidence: {
        liveness: liveness?.status ?? 'not_observed',
        ...(profile.family === 'claude' ? { executorFamily: 'claude', route: profile.route } : {}),
        ...(profile.family === 'claude' && terminalCause === 'terminal_observation_deadline'
          && spawn?.status === 'ok' && spawn.value ? {
            unverifiedSpawnReturn: {
              runtime: spawn.value.identity.runtime,
              id: spawn.value.identity.id,
              generation: spawn.value.identity.generation,
            },
          } : {}),
        ...(spawn && spawn.status !== 'ok' ? {
          spawnReason: spawn.reason,
          spawnError: spawnNativeError?.message || spawnNativeError?.code || spawn.reason,
          ...(spawnNativeError?.code ? { spawnErrorCode: spawnNativeError.code } : {}),
        } : {}),
      },
      nextAction: terminalCause === 'executor_effort_channel_unavailable'
        ? { kind: 'repair_executor_profile',
          note: 'read the exact Claude Code pane footer and native command; restore the selected model/effort on this Task-owned terminal before supervised start, or select another admitted profile' }
        : terminalCause === 'terminal_liveness_busy'
          ? { kind: 'remediate_terminal',
            ...(input.prNumber ? { command: mergeSameTaskCommand(input, taskId, resources.repository) } : {}),
            note: input.prNumber
              ? 'Rerun the returned --task launch command for this same Task and terminal; do not close the terminal or rerun --pr, which would create a new Task'
              : 'Rerun the same command with unchanged arguments: #2107 reuses this exact Task-owned terminal. Do not close the terminal' }
          : spawn?.status !== 'ok' && spawn?.reason === 'launch_task_terminal_identity_unproven'
            ? { kind: 'remediate_terminal',
              note: input.prNumber
                ? 'Native terminal show could not prove the old owner gone or retitled. Reconcile native terminal show, then retry the existing --task route; never repeat --pr or send to an unproven terminal'
                : input.workClass === 'merge'
                  ? 'Native terminal show could not prove the old owner gone or retitled. Rerun the same command; alternatively launch a fresh merge Task with --project P --repository R --work-class merge --pr N. Never send to the unproven terminal'
                : 'Native terminal show did not prove the old owner gone or retitled. Rerun the same command after restoring terminal show; never send to the unproven terminal' }
            : { kind: 'remediate_terminal',
              note: 'reuse only the exact owned terminal identity after a bounded startup refusal; never reuse a foreign, replaced, or mismatched target' },
    }, resources, startedAtMs, timings, deps.now);
  }

  if ((input.existingTerminal || (pinnedRetry && profile.family === 'opencode')) && terminal) {
    if (expired()) return continued(input, 'dispatch_admission_final', deadlineEdge(), resources, startedAtMs, timings, deps.now);
    const lookupBudget = profile.family === 'claude' ? nativeBudget(2_000) : undefined;
    const current = deps.adapter.findWorkerById(terminal.identity.id,
      lookupBudget === undefined ? undefined : { timeoutMs: lookupBudget });
    if (expired()) return continued(input, 'dispatch_admission_final', deadlineEdge(), resources, startedAtMs, timings, deps.now);
    const commandObservation = await observeBoundComposer(terminal.identity);
    if (expired()) return continued(input, 'dispatch_admission_final', deadlineEdge(), resources, startedAtMs, timings, deps.now);
    if (current.status !== 'ok' || !current.value
      || !sameIdentity(current.value.identity, terminal.identity)
      || current.value.workspacePath !== terminal.workspacePath
      || commandObservation?.status !== 'known' || commandObservation.command !== profile.launchCommand) {
      return continued(input, 'dispatch_admission_final', {
        cause: input.existingTerminal ? 'existing_terminal_generation_changed' : 'launch_retry_placement_identity_or_executor_unproven',
        actor: 'orchestrator', evidence: {},
        nextAction: { kind: 'remediate_terminal',
          note: 'do not launch onto a replaced, changed-command or unresolvable terminal' },
      }, resources, startedAtMs, timings, deps.now);
    }
  }

  if (profile.family === 'claude' && terminal && !input.existingTerminal) {
    if (expired()) return continued(input, 'dispatch_admission_final', deadlineEdge(), resources, startedAtMs, timings, deps.now);
    const observed = await observeBoundComposer(terminal.identity);
    if (expired()) return continued(input, 'dispatch_admission_final', deadlineEdge(), resources, startedAtMs, timings, deps.now);
    if (!observed || observed.status !== 'known' || observed.family !== 'non-opencode'
      || observed.command !== nativeClaudeCommand) return continued(input, 'dispatch_admission_final', {
        cause: 'terminal_native_command_changed', actor: 'orchestrator',
        nextAction: { kind: 'remediate_terminal',
          note: 'Reobserve the original Task-owned direct Claude command and exact generation before retry; do not start an ambiguous recovered process' },
      }, resources, startedAtMs, timings, deps.now);
  }
  // A live PTY, title, activation or navigation is not attachment: an orphaned
  // background handle is invisible to the operator, so it never gets a Dispatch.
  if (!providerMode && !input.existingTerminal && terminal) {
    const attachment = await deps.readTerminalAttachment(prepared.value, terminal.identity);
    if (attachment.status !== 'attached') return continued(input, 'dispatch_admission_final', {
      cause: 'terminal_attachment_unverified', actor: 'orchestrator',
      evidence: { taskId, terminalId: terminal.identity.id, terminalGeneration: terminal.identity.generation,
        worktreeSelector: prepared.value.selector, attachment: attachment.reason },
      nextAction: { kind: 'remediate_terminal',
        ...(input.prNumber ? { command: mergeSameTaskCommand(input, taskId, resources.repository) } : {}),
        note: `No Dispatch was started. Preserve Task ${taskId}, worktree ${prepared.value.selector} and terminal ${terminal.identity.id}; do not close it or create another terminal or worktree. `
          + `Reveal the worktree in the Orca app until orca terminal show --terminal ${quote(terminal.identity.id)} --json reports orphaned=false and the worktree terminal list shows it once, then `
          + (input.prNumber
            ? 'rerun the returned --task launch command for this same Task and terminal; never rerun --pr. '
            : 'rerun the same command with unchanged arguments: #2107 reuses this exact Task-owned terminal. ')
          + 'If Orca cannot attach it, report that Orca limitation to the operator' },
    }, resources, startedAtMs, timings, deps.now);
  }
  if (pinnedRetry && retryTree && terminal) {
    // The initial census was not a lease. Revalidate the exact pane and its
    // lack of a competing binding after liveness/attachment, immediately
    // before recording start. The pinned adapter branch has no create path.
    if (!deps.observeRestoreQuiescence) return continued(input, 'dispatch_admission_final',
      intentRefusal('launch_retry_placement_unbound_unobserved'), resources, startedAtMs, timings, deps.now);
    const census = await deps.observeRestoreQuiescence(retryTree.path, pinnedRetry);
    if (census.status !== 'ok') return continued(input, 'dispatch_admission_final', census, resources, startedAtMs, timings, deps.now);
    const unbound = await verifyRetryUnbound();
    if (unbound.status !== 'ok') return continued(input, 'dispatch_admission_final', unbound, resources, startedAtMs, timings, deps.now);
    const predecessorNow = await deps.observeDispatch(taskId);
    if (predecessorNow.status !== 'ok' || predecessorNow.value.kind !== 'present'
      || predecessorNow.value.dispatchId !== ownedRetryOf
      || !['failed', 'abandoned', 'cancelled'].includes(predecessorNow.value.status ?? '')) {
      return continued(input, 'dispatch_admission_final', intentRefusal('launch_retry_predecessor_changed'),
        resources, startedAtMs, timings, deps.now);
    }
    const budget = profile.family === 'claude' ? nativeBudget(2_000) : undefined;
    if (budget !== undefined && budget < 1) return continued(input, 'dispatch_admission_final', deadlineEdge(),
      resources, startedAtMs, timings, deps.now);
    const exact = deps.adapter.spawnWorker(spawnRequest, budget === undefined ? undefined : { timeoutMs: budget });
    if (exact.status !== 'ok' || !sameIdentity(exact.value.identity, terminal.identity)
      || exact.value.workspacePath !== retryTree.path || exact.value.provenance !== 'internal' || !retryPinCurrent()) {
      return continued(input, 'dispatch_admission_final', intentRefusal('launch_retry_placement_changed'),
        resources, startedAtMs, timings, deps.now);
    }
  }
  // Covers late non-native final guards, hook restoration and every native read:
  // no post-deadline authorization to invoke supervised start.
  if (expired()) return continued(input, 'dispatch_admission_final', deadlineEdge(), resources, startedAtMs, timings, deps.now);
  const pendingStart = await rememberIntent({ pendingMutation: 'worker-start',
    ...(terminal && !pinnedRetry ? { startPlacement: { terminalId: terminal.identity.id, terminalGeneration: terminal.identity.generation,
      worktreeSelector: prepared.value.selector, ...(ownedRetryOf && earlyCurrent ? { retryOf: ownedRetryOf,
        retryAssignmentId: earlyCurrent.assignmentId, retryAssignmentGeneration: earlyCurrent.generation } : {}) } } : {}) });
  if (pendingStart.status !== 'ok' || !claimCurrent()) return continued(input, 'supervised_start',
    pendingStart.status !== 'ok' ? pendingStart : intentRefusal('assignment_stale'), resources, startedAtMs, timings, deps.now);
  const startAt = deps.now();
  const supervised = await deps.runSupervisedStart({
    repository: resources.repository,
    ...(input.projectId ? { projectId: input.projectId } : {}),
    ...(input.issueNumber ? { issueNumber: input.issueNumber } : {}),
    ...(delegatedIntegration ? { delegatedIntegration } : {}),
    ...(launchIntent ? { launchIntent } : {}),
    ...(input.env ? { env: { ...input.env } } : {}),
    cwd: input.cwd,
    ...(providerMode ? {} : { adapter: deps.adapter }),
    mode: profile.route,
    ...(ownedRetryOf && prepared.value.id ? { retryPredecessor: { dispatchId: ownedRetryOf, worktreeId: prepared.value.id } } : {}),
    role: input.workClass === 'manager' ? 'orchestrator' : 'worker',
    orcaArgs: providerMode
      ? input.worktreeSelector
        ? ['--task', taskId, '--worktree', prepared.value.selector, ...(profile.providerArgs ?? []), '--setup', 'run', '--json']
        : ['--task', taskId, '--worktree', 'new-top-level', '--repo', prepared.value.repositorySelector ?? '',
          '--name', input.worktreeName ?? '', ...(input.baseBranch ? ['--base-branch', input.baseBranch] : []),
          ...(profile.providerArgs ?? []), '--setup', 'run', '--json']
      : ownedRetryOf ? ['--task', taskId, '--retry-of', ownedRetryOf, '--terminal', terminal!.identity.id]
        : ['--task', taskId, '--terminal', terminal!.identity.id, '--worktree', prepared.value.selector],
  });
  const startDone = deps.now();
  timings.push({
    stage: 'supervised_start',
    startedAtMs: startAt,
    finishedAtMs: startDone,
    elapsedMs: Math.max(0, startDone - startAt),
    outcome: supervised.ok ? 'passed' : 'continued',
  });

  const validExistingAssignment = !input.existingTerminal || !supervised.ok
    || supervised.reason !== 'ready_and_assignment_bound' || Boolean(
      supervised.assignment?.issueNumber === input.issueNumber
      && supervised.assignment?.repository === resources.repository
      && supervised.assignment?.taskId === taskId
      && supervised.assignment?.role === 'orchestrator'
      && supervised.assignment?.bindingKey === supervised.receipt?.dispatchId
    );
  const validDelegatedAssignment = !delegatedIntegration || !supervised.ok
    || supervised.reason !== 'ready_and_assignment_bound' || Boolean(
    supervised.assignment?.issueNumber === input.issueNumber
    && supervised.assignment?.repository === resources.repository
    && supervised.assignment?.taskId === taskId
    && supervised.assignment?.role === 'worker'
    && sameDelegatedIntegrationMarker(supervised.assignment?.delegatedIntegration, delegatedIntegration)
  );
  if (!supervised.ok || supervised.reason !== 'ready_and_assignment_bound' || !supervised.assignment
    || !validDelegatedAssignment || !validExistingAssignment) {
    const startReason = !validExistingAssignment ? 'existing_terminal_issue_assignment_unverified'
      : !validDelegatedAssignment ? 'merge_delegated_assignment_unverified' : supervised.reason;
    const requestId = supervised.recovery?.requestId;
    const savedFailure = await rememberStartFailure(supervised);
    if (savedFailure.status !== 'ok') return continued(input, 'supervised_start', savedFailure, resources, startedAtMs, timings, deps.now);
    const receiptDispatchId = text(supervised.receipt?.dispatchId);
    const safeDispatchId = receiptDispatchId || supervised.recovery?.dispatchId;
    if (launchIntent && supervised.reason === 'assignment_store_busy' && safeDispatchId
      && supervised.receipt?.taskId === taskId) {
      return continued(input, 'supervised_start', {
        ...intentRefusal('assignment_store_busy'),
        evidence: { taskId, dispatchId: safeDispatchId, residual: supervised.residual },
        nextAction: { kind: 'reconcile_dispatch',
          note: 'The native start may already be live. Preserve this exact Task/Dispatch/terminal and its intent; reconcile the current assignment read-back after store contention clears. Do not stop or start another unit on a busy-store result.' },
      }, { ...resources, dispatchId: safeDispatchId }, startedAtMs, timings, deps.now);
    }
    if ((supervised.reason === 'assignment_stale' || supervised.reason === 'assignment_store_busy')
      && safeDispatchId && supervised.receipt?.taskId === taskId) {
      const ownTerminalId = resources.terminal?.id || resources.providerAgentTerminalId
        || (record(supervised.receipt.terminal) ? text(supervised.receipt.terminal.handle) : '') || 'unavailable';
      return continued(input, 'supervised_start', {
        cause: supervised.reason, actor: 'orchestrator',
        evidence: { taskId, dispatchId: safeDispatchId, terminalId: ownTerminalId, residual: supervised.residual },
        nextAction: { kind: 'reconcile_dispatch',
          command: `orca orchestration worker-stop --dispatch ${quote(safeDispatchId)} --json`,
          note: `this losing launch owns Task ${taskId}, terminal ${ownTerminalId}, Dispatch ${safeDispatchId}; the owning orchestrator stops only this own Dispatch and reads it back with worker-show. Preserve the winning Issue assignment and all other Tasks/terminals; do not replay or automatically clean up` },
      }, { ...resources, dispatchId: safeDispatchId }, startedAtMs, timings, deps.now);
    }
    const retry = requestId ? [
      'node --experimental-strip-types scripts/lib/Invoke-TypeScriptCli.ts --script scripts/pr2-foundation/supervised-worker-start.ts --',
      ...(input.issueNumber ? ['--issue-number', String(input.issueNumber)] : []),
      ...(delegatedIntegration ? ['--delegated-integration', quote(JSON.stringify(delegatedIntegration))] : []),
      ...(input.projectId ? ['--project', quote(input.projectId)] : []), '--repository', quote(resources.repository), '--role', input.workClass === 'manager' ? 'orchestrator' : 'worker',
      ...(providerMode ? ['--mode', 'provider_new_top_level'] : []), '--', '--task', quote(taskId),
      ...(providerMode
        ? (input.worktreeSelector
          ? ['--worktree', quote(prepared.value.selector), ...retryProviderArgs(profile), '--setup', 'run']
          : ['--worktree', 'new-top-level', '--repo', quote(prepared.value.repositorySelector ?? ''), '--name', quote(input.worktreeName ?? ''),
            ...(input.baseBranch ? ['--base-branch', quote(input.baseBranch)] : []), ...retryProviderArgs(profile), '--setup', 'run'])
        : ['--terminal', quote(terminal!.identity.id), '--worktree', quote(prepared.value.selector)]),
      '--retry-request', quote(requestId),
    ].join(' ') : undefined;
    const touched = [
      ...(!providerMode && !input.existingTerminal && terminal ? [`terminal ${terminal.identity.id}`] : []),
      ...(prepared.value.setupWitness === 'same_invocation_complete'
        ? [`worktree ${prepared.value.selector}${prepared.value.path ? ` (${prepared.value.path})` : ''}`] : []),
    ];
    const handoffNote = supervised.nextAction?.note && touched.length
      ? `This losing launch attempt created ${touched.join(' and ')}; any cleanup of this attempt applies only to those, after the coordinator confirms their current ownership and liveness through the existing native terminal and worktree reads. ${supervised.nextAction.note}`
      : supervised.nextAction?.note;
    return continued(input, 'supervised_start', {
      cause: startReason,
      actor: 'provider',
      evidence: {
        ...(supervised.errorCode ? { errorCode: supervised.errorCode } : {}),
        ...(ownedRetryOf ? { retryOf: ownedRetryOf, errorMessage: supervised.errorMessage } : {}),
        taskId,
        ...(terminal ? { terminalId: terminal.identity.id, terminalGeneration: terminal.identity.generation } : {}),
        ...(supervised.reason === 'target_unresolved' ? {
          admissionDiagnostic: supervised.errorMessage?.trim() || 'assignment_native_witness_missing',
          ...(supervised.admissionEvidence ? { holder: supervised.admissionEvidence } : {}),
        } : {}),
        ...(requestId ? { requestId } : {}),
        ...(safeDispatchId ? { dispatchId: safeDispatchId } : {}),
      },
      nextAction: ownedRetryOf ? { kind: 'reconcile_dispatch',
        note: 'Reconcile the exact same Task and predecessor/retry Dispatch. Preserve its workspace and admitted replacement terminal; never allocate a fallback Task/worktree/terminal.'
      } : launchIntent && supervised.nativeStartOutcome ? {
        kind: 'reconcile_dispatch', note: 'Restore admission for the exact same Task and placement, then rerun this launch. Preserve its workspace and terminal; no replacement identity is authorized.'
      } : supervised.errorCode === 'task_not_startable' ? {
        kind: 'reconcile_dispatch',
        ...(!input.existingTerminal && terminal ? {
          command: `orca terminal close --terminal ${quote(terminal.identity.id)} --json`,
        } : {}),
        note: [
          !input.existingTerminal && terminal
            ? `This attempt created Task-owned terminal ${terminal.identity.id}; close only it with orca terminal close --terminal ${quote(terminal.identity.id)} --json before restoring this worktree.`
            : 'Inspect the exact native Task/Dispatch and its terminal; preserve any pre-existing terminal and reconcile its ownership before restoration.',
          `Create a new startable Task in the same Run${input.runId ? ` ${input.runId}` : ''} for the same Issue${input.issueNumber ? ` ${input.issueNumber}` : ''}; rerun the launch with --task <new Task>${input.worktreeSelector ? ` and unchanged --worktree ${quote(input.worktreeSelector)}` : ''}. Preserve the checkout; do not retry the non-startable Task.`,
        ].join(' '),
      } : requestId ? {
        kind: 'retry_supervised_start', requestId, command: retry,
      } : {
        kind: 'reconcile_dispatch',
        note: handoffNote ?? 'inspect the exact Task/Dispatch with dispatch-show and worker-show and the selected assignment store read-only; establish the missing native witness before any repair. A completed or retired predecessor requires a separately authorized new Task and fresh named worktree, optionally at a verified unique Issue-closing PR head; preserve the old checkout. An external terminal cannot be stopped by worker-release; never repeat a failed start blindly',
      },
    }, {
      ...resources,
      ...(safeDispatchId ? { dispatchId: safeDispatchId } : {}),
    }, startedAtMs, timings, deps.now);
  }

  const dispatchId = text(supervised.receipt?.dispatchId);
  if (ownedRetryOf && claimFile && terminal) {
    const current = observeCurrentWorkerAssignmentLifecycle({ file: claimFile, expected: supervised.assignment, adapter: deps.adapter });
    const predicate = !dispatchId ? 'receipt_dispatch_present'
      : dispatchId === ownedRetryOf ? 'receipt_dispatch_successor'
      : supervised.assignment.bindingKey !== dispatchId ? 'assignment_dispatch_binding'
      : current.status !== 'active' ? 'assignment_lifecycle_active'
      : !sameIdentity(current.worker.identity, terminal.identity) ? 'assignment_terminal_identity'
      : current.worker.workspacePath !== prepared.value.path ? 'assignment_worktree_path' : null;
    if (predicate) {
      return continued(input, 'supervised_start', retryBindingRefusal(supervised.assignment, predicate, current.status),
        { ...resources, dispatchId: supervised.assignment.bindingKey }, startedAtMs, timings, deps.now);
    }
  }
  if (!dispatchId) return continued(input, 'supervised_start', {
    cause: 'supervised_start_dispatch_identity_missing', actor: 'provider', evidence: {},
    nextAction: { kind: 'reconcile_supervised_start', note: 'reconcile the provider receipt; setup/terminal liveness alone is never ready' },
  }, resources, startedAtMs, timings, deps.now);

  if (input.existingTerminal) {
    const worktreeEffect = supervised.receipt?.effects?.find((effect) => record(effect)
      && text(effect.kind) === 'worktree' && text(effect.action) === 'reused');
    const worktreeId = record(worktreeEffect) ? text(worktreeEffect.id) : '';
    if (!worktreeId) return continued(input, 'supervised_start', {
      cause: 'existing_terminal_worktree_receipt_missing', actor: 'provider', evidence: {},
      nextAction: { kind: 'reconcile_supervised_start',
        note: 'reconcile the bound Dispatch; no fresh Task/terminal from a missing placement receipt' },
    }, resources, startedAtMs, timings, deps.now);
    resources = { ...resources, worktreeId };
  }
  if (providerMode) {
    const receipt = supervised.receipt;
    const worktree = receipt && record(receipt.worktree) ? receipt.worktree : null;
    const providerTerminal = receipt && record(receipt.terminal) ? receipt.terminal
      : receipt && record((receipt as Record<string, unknown>).agentTerminal) ? (receipt as Record<string, unknown>).agentTerminal as Record<string, unknown> : null;
    const effects = receipt && Array.isArray(receipt.effects) ? receipt.effects : [];
    const worktreeEffect = effects.find((effect) => record(effect) && text(effect.kind) === 'worktree'
      && (text(effect.action) === 'created' || text(effect.action) === 'created_top_level'));
    const terminalEffect = effects.find((effect) => record(effect) && text(effect.kind) === 'terminal' && text(effect.role) === 'agent'
      && (text(effect.action) === 'created' || text(effect.action) === 'created_agent_terminal'
        || text(effect.action) === 'reused_agent_terminal'));
    const worktreeId = text(worktree?.id) || (record(worktreeEffect) ? text(worktreeEffect.id) : '');
    const worktreePath = text(worktree?.path) || worktreeId.split('::').slice(1).join('::').trim();
    const terminalId = text(providerTerminal?.handle) || text(providerTerminal?.id) || (record(terminalEffect) ? text(terminalEffect.id) : '');
    if (!worktreeId || !worktreePath || !terminalId) return continued(input, 'supervised_start', {
      cause: 'supervised_start_provider_placement_missing', actor: 'provider', evidence: {},
      nextAction: { kind: 'reconcile_supervised_start', note: 'reconcile provider-owned worktree and terminal identity from the ready receipt' },
    }, resources, startedAtMs, timings, deps.now);
    const runtime = text(providerTerminal?.runtime);
    const generation = text(providerTerminal?.generation);
    resources = { ...resources, worktreeId, worktreePath, providerAgentTerminalId: terminalId,
      ...(runtime && generation ? { terminal: { runtime, id: terminalId, generation } } : {}) };
  }
  resources = { ...resources, dispatchId };
  if (creationTerminals.length && deps.cleanupLaunchShells) {
    try { await deps.cleanupLaunchShells({ ...prepared.value, creationTerminals }, resources.terminal?.id ?? resources.providerAgentTerminalId ?? ''); }
    catch (error) { console.warn('[launch-shell-cleanup]', error instanceof Error ? error.message : String(error)); }
  }
  if (!providerMode && !input.existingTerminal && terminal) {
    const attachment = await deps.readTerminalAttachment(prepared.value, terminal.identity);
    // After native start and assignment publication, visibility is diagnostic for
    // numbered non-merge launches. Only exact active current-Dispatch evidence
    // can supersede a missing attachment; contradictory identity or explicit
    // terminal failure remains a refusal.
    const assignment = supervised.assignment;
    const visibilityOnly = attachment.status === 'unverified' && [
      'terminal_show_missing', 'terminal_show_orphaned', 'terminal_show_orphaned_unknown',
      'terminal_list_unavailable', 'terminal_list_missing', 'terminal_list_orphaned',
      'terminal_readback_unavailable',
    ].includes(attachment.reason);
    const observed = visibilityOnly && input.workClass !== 'merge' && input.issueNumber
      && deps.assignmentStoreFile && assignment.issueNumber === input.issueNumber
      && assignment.projectId === projectId && assignment.repository === resources.repository
      && assignment.taskId === taskId && assignment.bindingKey === dispatchId
      && assignment.role === (input.workClass === 'manager' ? 'orchestrator' : 'worker')
      && assignment.kind === 'local' && assignment.provider === deps.adapter.id
      ? observeCurrentWorkerAssignmentLifecycle({
        file: deps.assignmentStoreFile, expected: assignment, adapter: deps.adapter,
      }) : null;
    const exactActive = observed?.status === 'active'
      && sameIdentity(observed.worker.identity, terminal.identity)
      && observed.worker.workspacePath === prepared.value.path;
    if (attachment.status !== 'attached' && !exactActive) return continued(input, 'supervised_start', {
      cause: 'terminal_attachment_lost_after_start', actor: 'orchestrator',
      evidence: { taskId, dispatchId, terminalId: terminal.identity.id, terminalGeneration: terminal.identity.generation,
        attachment: attachment.reason },
      nextAction: { kind: 'reconcile_dispatch',
        note: `Dispatch ${dispatchId} already started on terminal ${terminal.identity.id}, but it is not ready: the terminal lost its visible attachment after launch-shell cleanup. Do not respawn, restart or close it; read the Dispatch back with orca orchestration worker-show --dispatch ${quote(dispatchId)} --json and reveal the worktree until terminal show reports orphaned=false` },
    }, resources, startedAtMs, timings, deps.now);
  }
  const readyResources: ReadyResult['resources'] = {
    ...resources,
    taskId,
    worktreeId: resources.worktreeId!,
    worktreeSelector: resources.worktreeSelector!,
    worktreePath: resources.worktreePath!,
    dispatchId,
  };
  const finishedAtMs = deps.now();
  return {
    schema: LAUNCH_ASSISTANT_SCHEMA,
    outcome: 'ready',
    workClass: input.workClass,
    resources: readyResources,
    supervisedStart: { ok: true, reason: 'ready_and_assignment_bound', assignmentBound: true },
    startedAtMs,
    finishedAtMs,
    elapsedMs: Math.max(0, finishedAtMs - startedAtMs),
    timings,
  };
}

interface ChildResult { readonly ok: boolean; readonly stdout: string; readonly stderr?: string }
type ChildExecutor = (args: readonly string[], timeoutMs?: number, env?: Readonly<NodeJS.ProcessEnv>, cwd?: string) => Promise<ChildResult>;
type OpenCodeNoWriteProof = (worktreePath: string) => Promise<boolean> | boolean;

export async function captureLaunchShells(worktree: PreparedWorktree, execute: ChildExecutor): Promise<readonly CreationTerminal[]> {
  if (worktree.setupWitness !== 'same_invocation_complete') return [];
  try {
    const listed = resultRecord(envelope(await execute(['orca', 'terminal', 'list', '--worktree', worktree.selector, '--json'])));
    if (listed?.truncated === false && Array.isArray(listed.terminals)) {
      return listed.terminals.filter((item) => record(item)
        && text(item.worktreeId) === worktree.id && text(item.worktreePath) === worktree.path
        && text(item.handle) && text(item.incarnationId))
        .map((item) => ({ handle: text(item.handle), incarnationId: text(item.incarnationId) }));
    }
  } catch { /* A census failure must not change the launch outcome. */ }
  console.warn('[launch-shell-cleanup] creation terminal census unavailable');
  return [];
}

/** Read only the terminal-handle variable; never expose process environments. */
export function launchShellIsIdle(handle: string, procRoot = '/proc'): boolean {
  try {
    const shells = readdirSync(procRoot).filter((pid) => {
      if (!/^\d+$/u.test(pid)) return false;
      try {
        return ['bash', 'zsh', 'fish', 'sh', 'dash'].includes(readFileSync(join(procRoot, pid, 'comm'), 'utf8').trim())
          && readFileSync(join(procRoot, pid, 'environ'), 'utf8').split('\0')
            .includes(`ORCA_TERMINAL_HANDLE=${handle}`);
      } catch { return false; }
    });
    if (shells.length !== 1) return false;
    const pid = shells[0]!;
    return readFileSync(join(procRoot, pid, 'task', pid, 'children'), 'utf8').trim() === '';
  } catch { return false; }
}

export async function cleanupLaunchShells(
  worktree: PreparedWorktree, unitTerminalId: string, execute: ChildExecutor,
  isIdle: (handle: string) => boolean = launchShellIsIdle,
): Promise<void> {
  if (worktree.setupWitness !== 'same_invocation_complete') return;
  for (const terminal of worktree.creationTerminals ?? []) {
    if (terminal.handle === unitTerminalId) continue;
    try {
      const shown = resultRecord(envelope(await execute(['orca', 'terminal', 'show', '--terminal', terminal.handle, '--json'])));
      const live = shown && record(shown.terminal) ? shown.terminal : null;
      if (text(live?.handle) !== terminal.handle || text(live?.incarnationId) !== terminal.incarnationId
        || text(live?.worktreeId) !== worktree.id || text(live?.worktreePath) !== worktree.path
        || live?.orphaned !== false || live?.agentIdentity) continue;
      if (!isIdle(terminal.handle)) {
        console.warn(`[launch-shell-cleanup] kept busy or unproven: ${terminal.handle}`);
        continue;
      }
      const read = resultRecord(envelope(await execute([
        'orca', 'terminal', 'read', '--terminal', terminal.handle, '--limit', '200', '--json',
      ])));
      const output = read && record(read.terminal) ? read.terminal : null;
      if (text(output?.handle) !== terminal.handle || !Array.isArray(output?.tail)
        || !output.tail.every((line) => typeof line === 'string')) {
        console.warn(`[launch-shell-cleanup] tail unavailable; retained: ${terminal.handle}`);
        continue;
      }
      console.warn(`[launch-shell-cleanup] ${terminal.handle} tail: ${JSON.stringify(output.tail)}`);
      if (!isIdle(terminal.handle)) {
        console.warn(`[launch-shell-cleanup] kept busy or unproven: ${terminal.handle}`);
        continue;
      }
      const closed = await execute(['orca', 'terminal', 'close', '--terminal', terminal.handle, '--json']);
      if (!closed.ok || !envelope(closed)?.ok) console.warn(`[launch-shell-cleanup] close failed: ${terminal.handle}`);
    } catch { console.warn(`[launch-shell-cleanup] close failed: ${terminal.handle}`); }
  }
}

export type TerminalAttachment =
  | { readonly status: 'attached'; readonly tabId?: string; readonly leafId?: string }
  | { readonly status: 'unverified'; readonly reason: string };

/**
 * The exact terminal-create handle, generation and selected worktree must be
 * shown and listed exactly once, and terminal show must report orphaned=false
 * and neither an explicit `status: exited` nor `connected: false`.
 * The list contract does not promise `orphaned`; it is checked only when present.
 */
export async function readTerminalAttachment(
  worktree: PreparedWorktree, terminal: RuntimeWorkerIdentity, execute: ChildExecutor,
): Promise<TerminalAttachment> {
  if (!worktree.id || !worktree.path) return { status: 'unverified', reason: 'worktree_identity_missing' };
  const exact = (row: Record<string, unknown>) => text(row.handle) === terminal.id
    && (text(row.incarnationId) || text(row.ptyId)) === terminal.generation
    && text(row.worktreeId) === worktree.id && text(row.worktreePath) === worktree.path;
  try {
    const shown = resultRecord(envelope(await execute(['orca', 'terminal', 'show', '--terminal', terminal.id, '--json'])));
    const live = shown && record(shown.terminal) ? shown.terminal : null;
    if (!live) return { status: 'unverified', reason: 'terminal_show_missing' };
    if (!exact(live)) return { status: 'unverified', reason: 'terminal_show_identity_mismatch' };
    if (live.orphaned !== false) {
      return { status: 'unverified', reason: live.orphaned === true ? 'terminal_show_orphaned' : 'terminal_show_orphaned_unknown' };
    }
    if (text(live.status).toLowerCase() === 'exited') return { status: 'unverified', reason: 'terminal_show_exited' };
    if (live.connected === false) return { status: 'unverified', reason: 'terminal_show_disconnected' };
    const listed = resultRecord(envelope(await execute(['orca', 'terminal', 'list', '--worktree', worktree.selector, '--json'])));
    if (listed?.truncated !== false || !Array.isArray(listed.terminals)) return { status: 'unverified', reason: 'terminal_list_unavailable' };
    const rows = listed.terminals.filter((row): row is Record<string, unknown> => record(row) && text(row.handle) === terminal.id);
    if (rows.length !== 1) return { status: 'unverified', reason: rows.length ? 'terminal_list_ambiguous' : 'terminal_list_missing' };
    if (!exact(rows[0]!)) return { status: 'unverified', reason: 'terminal_list_identity_mismatch' };
    if (Object.hasOwn(rows[0]!, 'orphaned') && rows[0]!.orphaned !== false) return { status: 'unverified', reason: 'terminal_list_orphaned' };
    return {
      status: 'attached',
      ...(text(live.tabId) ? { tabId: text(live.tabId) } : {}),
      ...(text(live.leafId) ? { leafId: text(live.leafId) } : {}),
    };
  } catch { return { status: 'unverified', reason: 'terminal_readback_unavailable' }; }
}

async function child(
  args: readonly string[],
  cwd: string,
  env: Readonly<NodeJS.ProcessEnv>,
  timeoutMs = 15_000,
  extraEnv?: Readonly<NodeJS.ProcessEnv>,
  childCwd = cwd,
): Promise<ChildResult> {
  const result = await runProcess({
    command: args[0]!, args: args.slice(1), cwd: childCwd, env: extraEnv ? { ...env, ...extraEnv } : env, inheritParentEnv: true,
    allowEmptyStdout: true, timeoutMs,
  });
  return { ok: result.ok, stdout: result.stdout, stderr: result.stderr || result.error || '' };
}

function routeRefusalEdge(
  profile: SemanticExecutorProfile,
  cause: string,
): EdgeResult<ExecutorProfile> {
  return {
    status: 'continue', cause, actor: 'operator',
    evidence: { executorFamily: profile.family, profileVariables: profile.names },
    nextAction: { kind: 'repair_executor_profile', note: 'select an executor route whose model and effort channels are proven' },
  };
}


function hashFile(path: string): string {
  try { return createHash('sha256').update(readFileSync(path)).digest('hex'); } catch { return 'absent'; }
}

function configState(cwd: string, env: Readonly<NodeJS.ProcessEnv> = process.env): string {
  const configHome = env.XDG_CONFIG_HOME?.trim() || join(homedir(), '.config');
  const roots = openCodeConfigPaths(cwd, configHome, env);
  const rows: string[] = [];
  const visit = (path: string): void => {
    if (!existsSync(path)) { rows.push(`${path}:absent`); return; }
    const stat = statSync(path);
    if (stat.isDirectory()) { rows.push(`${path}:directory`); for (const child of readdirSync(path).sort()) visit(join(path, child)); }
    else rows.push(`${path}:${stat.size}:${hashFile(path)}`);
  };
  for (const root of roots) visit(root);
  return rows.join('\n');
}

function proveOpenCodeNoWrite(worktreePath: string): boolean {
  const before = configState(worktreePath);
  return before === configState(worktreePath);
}

function explicitDefaultAgent(output: string): string {
  try { const parsed: unknown = JSON.parse(output); return record(parsed) && typeof parsed.default_agent === 'string' ? parsed.default_agent.trim() : ''; } catch { return ''; }
}

function resolvedAgent(output: string): Record<string, unknown> | null {
  try { const parsed: unknown = JSON.parse(output); return record(parsed) ? parsed : null; } catch { return null; }
}

function contextualRefusalDetails(profile: ExecutorProfile, cause: 'executor_effort_channel_unavailable' | 'executor_route_unavailable') {
  return { cause, actor: 'operator' as const, evidence: { executorFamily: profile.family, route: profile.route }, nextAction: { kind: 'repair_executor_profile' as const, note: 'prove the exact prepared-worktree OpenCode agent-config effort channel' } };
}

function contextualRefusal(profile: ExecutorProfile, cause: 'executor_effort_channel_unavailable' | 'executor_route_unavailable'): EdgeResult<ExecutorProfile> {
  return { status: 'continue', ...contextualRefusalDetails(profile, cause) };
}

export interface OpenCodeLaunchIds {
  readonly stateId: string;
  readonly agentId: string;
}

function recoverOpenCodeLaunchIds(command: string): OpenCodeLaunchIds | undefined {
  const stateIds = new Set([...command.matchAll(/(?:^| )XDG_STATE_HOME='[^']*\/opk-opencode-state-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})'(?= |$)/gu)].map((match) => match[1]!));
  const agentIds = new Set([...command.matchAll(/(?:^|["'])pack-opk-([0-9a-f]{32})(?=["']|$)/gu)].map((match) => match[1]!));
  return stateIds.size === 1 && agentIds.size === 1
    ? { stateId: [...stateIds][0]!, agentId: [...agentIds][0]! } : undefined;
}

export async function finalizeOpenCodeExecutorProfile(
  profile: ExecutorProfile,
  worktreePath: string,
  execute: ChildExecutor,
  proveNoWrite?: OpenCodeNoWriteProof,
  resumeSession?: string,
  dataRoot?: string,
  launchIds?: OpenCodeLaunchIds,
  retryObservation = false,
): Promise<EdgeResult<ExecutorProfile>> {
  if (profile.family !== 'opencode' || profile.route === 'provider_new_top_level') return { status: 'ok', value: profile };
  if (!worktreePath.trim()) return contextualRefusal(profile, 'executor_route_unavailable');
  // Config/Agent probes are not assumed read-only. Production supplies no
  // proof until an installed-version exact-context mode is established.
  if (!proveNoWrite || !(await proveNoWrite(worktreePath))) return contextualRefusal(profile, 'executor_effort_channel_unavailable');
  const before = configState(worktreePath);
  const executable = profile.executable ?? 'opencode';
  const stateRoot = join(tmpdir(), `opk-opencode-state-${launchIds?.stateId ?? randomUUID()}`);
  const isolatedEnv = { XDG_STATE_HOME: stateRoot };
  // Retry only an exact read of the already selected executable, worktree and
  // overlay. Never retry past observed config mutation or missing no-write proof.
  const contextualProbe = async (
    args: readonly string[], probeEnv: Readonly<NodeJS.ProcessEnv>,
    usable: (result: ChildResult) => boolean = (result) => result.ok,
  ): Promise<ChildResult> => {
    const first = await execute(args, 15_000, probeEnv, worktreePath);
    if (retryObservation && before === configState(worktreePath) && !usable(first)) {
      return execute(args, 15_000, probeEnv, worktreePath);
    }
    return first;
  };
  const config = await contextualProbe([executable, 'debug', 'config'], isolatedEnv,
    (result) => result.ok && Boolean(explicitDefaultAgent(result.stdout)));
  if (!config.ok || before !== configState(worktreePath)) return contextualRefusal(profile, 'executor_effort_channel_unavailable');
  const baselineName = explicitDefaultAgent(config.stdout);
  if (!baselineName) return contextualRefusal(profile, 'executor_effort_channel_unavailable');
  const baseline = await contextualProbe([executable, 'debug', 'agent', baselineName], isolatedEnv,
    (result) => result.ok && Boolean(resolvedAgent(result.stdout)));
  if (!baseline.ok || before !== configState(worktreePath)) return contextualRefusal(profile, 'executor_effort_channel_unavailable');
  const baselineValue = resolvedAgent(baseline.stdout);
  if (!baselineValue) return contextualRefusal(profile, 'executor_effort_channel_unavailable');
  const modelMatch = profile.launchCommand.match(/"model":"([^"]+)"/u);
  const effortMatch = profile.launchCommand.match(/"variant":"([^"]+)"/u);
  if (!modelMatch?.[1] || !effortMatch?.[1]) return contextualRefusal(profile, 'executor_effort_channel_unavailable');
  const agentName = `pack-opk-${(launchIds?.agentId ?? randomUUID()).replaceAll('-', '')}`;
  const overlay = buildOpenCodeAgentOverlay({ ...(profile.executable ? { executable: profile.executable } : {}), agentName, baseline: baselineValue, model: modelMatch[1], effort: effortMatch[1], stateRoot,
    ...(dataRoot !== undefined ? { dataRoot } : {}), ...(resumeSession ? { resumeSession } : {}) });
  // OpenCode 1.18.35 appends its runtime tool-output allow after the overlay rules.
  // Leave every other permission's ordered semantics unchanged.
  // Match only the OpenCode runtime tool-output allow from this user's home;
  // append the exact observed tuple, not a normalized or wildcard substitute.
  const runtimeToolOutputPatterns = new Set([
    '~/.local/share/opencode/tool-output/*',
    join(homedir(), '.local', 'share', 'opencode', 'tool-output', '*'),
  ]);
  // The same runtime-owned allow is moved last when XDG_DATA_HOME is selected.
  // Admit only that exact data-home tool-output path, not a parent wildcard.
  if (dataRoot && isAbsolute(dataRoot)) {
    runtimeToolOutputPatterns.add(join(dataRoot, 'opencode', 'tool-output', '*'));
  }
  const matchingRuntimeRules = Array.isArray(baselineValue.permission)
    ? baselineValue.permission.filter((rule) => record(rule)
      && rule.permission === 'external_directory' && rule.action === 'allow'
      && typeof rule.pattern === 'string' && runtimeToolOutputPatterns.has(rule.pattern))
    : [];
  // OpenCode may emit the identical tool-output allow twice in the raw
  // baseline. Its last-wins config projection retains the first rule position.
  const runtimeRule = matchingRuntimeRules.length > 0
    && matchingRuntimeRules.every((rule) => rule.pattern === matchingRuntimeRules[0]?.pattern)
    ? matchingRuntimeRules.at(-1) : null;
  const baselinePermission = openCodeAgentConfigFromInfo(baselineValue).permission;
  const inheritedPermission = record(baselinePermission) ? baselinePermission : {};
  const externalDirectory = inheritedPermission.external_directory;
  const toolOutputPattern = record(runtimeRule) && typeof runtimeRule.pattern === 'string'
    && record(externalDirectory) && externalDirectory[runtimeRule.pattern] === 'allow'
    ? runtimeRule.pattern : undefined;
  const withoutToolOutputAllow = toolOutputPattern && record(externalDirectory)
    ? {
      ...inheritedPermission,
      external_directory: Object.fromEntries(Object.entries(externalDirectory).filter(([pattern]) => pattern !== toolOutputPattern)),
    }
    : inheritedPermission;
  const narrowedPermission = withOpenCodeFleetBrowserDenies(withoutToolOutputAllow);
  const expected = {
    ...baselineValue,
    permission: toolOutputPattern && runtimeRule
      ? [
        ...Object.entries(narrowedPermission).flatMap(([permission, value]) => (
          typeof value === 'string' ? [{ permission, pattern: '*', action: value }]
            : record(value) ? Object.entries(value).map(([pattern, action]) => ({ permission, pattern, action })) : []
        )),
        runtimeRule,
      ]
      : narrowedPermission,
  };
  const overlayEnv = { ...isolatedEnv, OPENCODE_CONFIG_CONTENT: overlay.inlineConfigJson! };
  const resolvedUsable = (result: ChildResult): boolean => {
    const value = resolvedAgent(result.stdout);
    const model = value && record(value.model) ? value.model : null;
    return Boolean(result.ok && value && model
      && model.modelID === modelMatch[1]!.split('/').at(-1) && value.variant === effortMatch[1]
      && openCodeFleetBrowserDenyRulesAreTerminal(value.permission)
      && openCodeAgentSemantics(value) === openCodeAgentSemantics(expected));
  };
  const resolved = await contextualProbe([executable, 'debug', 'agent', agentName], overlayEnv, resolvedUsable);
  if (before !== configState(worktreePath) || !resolvedUsable(resolved)) return contextualRefusal(profile, 'executor_effort_channel_unavailable');
  for (const childAgent of ['general', 'explore']) {
    const childUsable = (result: ChildResult): boolean => {
      const value = resolvedAgent(result.stdout);
      return Boolean(result.ok && value && openCodeFleetBrowserDenyRulesAreTerminal(value.permission));
    };
    const child = await contextualProbe([executable, 'debug', 'agent', childAgent], overlayEnv, childUsable);
    if (before !== configState(worktreePath) || !childUsable(child)) return contextualRefusal(profile, 'executor_effort_channel_unavailable');
  }
  const paths = await contextualProbe([executable, 'debug', 'paths'], isolatedEnv,
    (result) => result.ok && result.stdout.includes(stateRoot));
  if (!paths.ok || !paths.stdout.includes(stateRoot)
    || (retryObservation && before !== configState(worktreePath))) return contextualRefusal(profile, 'executor_effort_channel_unavailable');
  return { status: 'ok', value: { ...profile, launchCommand: overlay.command, agentName: overlay.agentName, inlineConfigJson: overlay.inlineConfigJson }, evidence: { executorFamily: 'opencode', route: profile.route, exactContext: true } };
}

export async function resolveLiveExecutorProfile(
  workClass: LaunchWorkClass,
  inheritedEnv: Readonly<NodeJS.ProcessEnv>,
  startMode: WorkerStartMode | undefined,
  execute: ChildExecutor,
  retryObservation = false,
): Promise<EdgeResult<ExecutorProfile>> {
  const selectedEnv = workClass === 'merge' ? withMergeExecutorProfileDefaults(inheritedEnv) : inheritedEnv;
  const semanticEdge = profileResolutionEdge(workClass, selectedEnv);
  if (semanticEdge.status !== 'ok') return semanticEdge;
  const profile = semanticEdge.value;
  if (!supportedStartMode(startMode)) return routeRefusalEdge(profile, 'executor_route_mismatch');

  const descriptor = EXECUTOR_FAMILY_DESCRIPTORS[profile.family];
  // At most one re-observation per selected read-only probe; never retry
  // structural profile refusals, inherited environment admission, or mutations.
  const admission = (edgeCapabilities: typeof CURSOR_TASK_ROUTE_CAPABILITIES) =>
    evaluateExecutorRouteAdmission({ profile, ...(startMode ? { startMode } : {}), edgeCapabilities });
  const retryableVerdict = (verdict: ReturnType<typeof evaluateExecutorRouteAdmission>) =>
    !verdict.ok && (verdict.refusal === 'executor_effort_channel_unavailable'
      || verdict.refusal === 'executor_route_unavailable');
  let capabilities = CURSOR_TASK_ROUTE_CAPABILITIES;
  if (profile.family === 'claude') {
    // There is no Claude model catalog. The model IDs and effort levels are
    // closed by the policy, and the installed CLI must expose both channels.
    const argv = pinnedProbeCommand(profile, descriptor.capabilityProbeCommands[0]!);
    let nativeHelp = await execute(argv);
    if (retryObservation && (!nativeHelp.ok || retryableVerdict(admission(
      claudeHelpEdgeCapabilities(`${nativeHelp.stdout}\n${nativeHelp.stderr ?? ''}`))))) {
      nativeHelp = await execute(argv);
    }
    if (!nativeHelp.ok) return routeRefusalEdge(profile, 'executor_route_unavailable');
    capabilities = claudeHelpEdgeCapabilities(`${nativeHelp.stdout}\n${nativeHelp.stderr ?? ''}`);
  } else if (profile.family !== 'opencode') {
    const listed = await execute(pinnedProbeCommand(profile, descriptor.catalogCommand));
    if (!listed.ok) return {
      status: 'continue', cause: 'executor_profile_applicability_unproven', actor: 'operator',
      evidence: { executorFamily: profile.family, profileVariables: profile.names },
      nextAction: { kind: 'repair_executor_profile', note: 'make the selected executor model catalog observable and select an available model' },
    };
    if (!executorCatalogContains(profile, listed.stdout)) return {
      status: 'continue', cause: 'executor_profile_model_unavailable', actor: 'operator',
      evidence: { executorFamily: profile.family, profileVariables: profile.names },
      nextAction: { kind: 'repair_executor_profile', note: 'select a model present in the selected executor model catalog' },
    };
  }
  if (profile.family === 'opencode') {
    const refuse = (cause: string): EdgeResult<ExecutorProfile> => ({
      status: 'continue', cause, actor: 'operator',
      evidence: { executorFamily: profile.family, profileVariables: profile.names },
      nextAction: { kind: 'repair_executor_profile',
        note: 'Rerun the same launch command once; if it repeats, select a model and effort listed by the profile-pinned opencode models --verbose, or repair that executable if the catalog command fails' },
    });
    const catalogArgv = pinnedProbeCommand(profile, descriptor.capabilityProbeCommands[1]!);
    let listed = await execute(catalogArgv);
    let catalog: Readonly<Record<string, readonly string[]>> = listed.ok ? openCodeVariantCatalog(listed.stdout) : {};
    // Preserve the existing one-read retry for a transient provider omission.
    // Numbered launches also reobserve failed reads or omitted effort once.
    if ((listed.ok && Object.keys(catalog).length > 0 && !Object.hasOwn(catalog, profile.model))
      || (retryObservation && (!listed.ok || (Object.hasOwn(catalog, profile.model)
        && !catalog[profile.model]!.includes(profile.effort))))) {
      listed = await execute(catalogArgv);
      catalog = listed.ok ? openCodeVariantCatalog(listed.stdout) : {};
    }
    if (!listed.ok) return refuse('executor_profile_applicability_unproven');
    if (Object.keys(catalog).length === 0) return refuse('executor_profile_catalog_malformed');
    if (!Object.hasOwn(catalog, profile.model)) return refuse('executor_profile_model_unavailable');
    if (!catalog[profile.model]!.includes(profile.effort)) return refuse('executor_effort_channel_unavailable');
    const helpArgv = pinnedProbeCommand(profile, descriptor.capabilityProbeCommands[0]!);
    let help = await execute(helpArgv);
    if (retryObservation && (!help.ok || retryableVerdict(admission(
      openCodeEdgeCapabilities([`${help.stdout}\n${help.stderr ?? ''}`, listed.stdout], profile))))) {
      help = await execute(helpArgv);
    }
    if (!help.ok) return refuse('executor_route_unavailable');
    capabilities = openCodeEdgeCapabilities([`${help.stdout}\n${help.stderr ?? ''}`, listed.stdout], profile);
  }

  const verdict = evaluateExecutorRouteAdmission({
    profile,
    ...(startMode ? { startMode } : {}),
    edgeCapabilities: capabilities,
  });
  if (!verdict.ok) return routeRefusalEdge(profile, verdict.refusal);

  const inherited = await execute([
    process.execPath,
    '--input-type=module',
    '-e',
    'const n=process.argv.slice(1);process.exit(n.every((k)=>typeof process.env[k]==="string"&&process.env[k].trim())?0:1)',
    ...profile.names,
  ], undefined, workClass === 'merge' ? selectedEnv : undefined);
  if (!inherited.ok) return {
    status: 'continue', cause: 'executor_profile_child_inheritance_unproven', actor: 'operator',
    evidence: { executorFamily: profile.family, profileVariables: profile.names },
    nextAction: { kind: 'repair_executor_profile', note: 'export the selected stable profile variables into the launching process' },
  };
  return admittedProfile(profile, verdict.route);
}

function envelope(execution: ChildResult): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(execution.stdout);
    return record(value) ? value : null;
  } catch {
    return null;
  }
}

function errorData(value: Record<string, unknown> | null): Record<string, unknown> | null {
  const error = value && record(value.error) ? value.error : null;
  return error && record(error.data) ? error.data : null;
}

function mutationRequestIdField(
  data: Record<string, unknown>,
  name: 'orchestrationRequestId' | 'requestId',
): { readonly present: boolean; readonly value: string } | null {
  if (!Object.hasOwn(data, name)) return { present: false, value: '' };
  const value = typeof data[name] === 'string' ? data[name].trim() : '';
  return value ? { present: true, value } : null;
}

function mutationRequestId(value: Record<string, unknown> | null): string {
  const data = errorData(value);
  if (!data) return '';
  const orchestrationRequestId = mutationRequestIdField(data, 'orchestrationRequestId');
  const requestId = mutationRequestIdField(data, 'requestId');
  if (!orchestrationRequestId || !requestId) return '';
  if (orchestrationRequestId.present && requestId.present
    && orchestrationRequestId.value !== requestId.value) return '';
  return orchestrationRequestId.value || requestId.value;
}

export interface ManagerTaskCreateOptions {
  readonly taskTitle: string;
  readonly retryRequest?: string;
}

export interface KeyedLaunchTask {
  readonly taskId: string;
  readonly status: string;
  readonly cancelled?: true;
  readonly cancelledExit?: SettledCancelledLaunchTask;
}

// Orca full task-list rows carry the Task title as task_title (title is the
// display name there); older shapes expose it as title.
function launchTaskKey(row: Record<string, unknown>): string | null {
  const key = row.task_title ?? row.title;
  return typeof key === 'string' ? key : null;
}

export async function observeKeyedLaunchTasksWithOrca(
  runId: string, taskTitle: string, execute: ChildExecutor,
): Promise<EdgeResult<readonly KeyedLaunchTask[]>> {
  const response = await execute(['orca', 'orchestration', 'task-list', '--run', runId, '--full', '--json']);
  const result = response.ok ? resultRecord(envelope(response)) : null;
  const exposedRun = result && record(result.run) ? text(result.run.id) : text(result?.runId);
  const rows = result?.tasks;
  if (!result || (exposedRun && exposedRun !== runId) || (result.truncated !== undefined && result.truncated !== false)
    || (result.page !== undefined && (!record(result.page) || result.page.hasMore !== false))
    || !Array.isArray(rows) || (result.totalCount !== undefined && result.totalCount !== rows.length)
    || rows.some((row) => !record(row) || !text(row.id) || !text(row.status) || launchTaskKey(row) === null
      || (row.run_id !== undefined && row.run_id !== runId) || (row.runId !== undefined && row.runId !== runId))
    || new Set(rows.map((row) => text(row.id))).size !== rows.length) {
    return { status: 'continue', cause: 'launch_task_census_unavailable', actor: 'provider',
      nextAction: { kind: 'reconcile_manager_task', note: 'Obtain a complete native Task list for the exact selected Run before allocating any Task.' } };
  }
  const keyed: KeyedLaunchTask[] = [];
  for (const row of rows.filter((row) => launchTaskKey(row) === taskTitle
    && !['done', 'completed', 'succeeded', 'cancelled', 'abandoned'].includes(text(row.status).toLowerCase()))) {
    const task = { taskId: text(row.id), status: text(row.status) };
    if (row.status !== 'failed' || row.result !== 'cancelled') { keyed.push(task); continue; }
    // The producer's result is an exact string, not a substring, normalized
    // spelling or a generic failed status. Full row identity and completion
    // are required before the native terminal-exit join can authorize exclusion.
    const proof = row.id === task.taskId && row.run_id === runId && row.task_title === taskTitle && text(row.completed_at)
      ? await observeCancelledLaunchExit(runId, task.taskId, execute) : null;
    keyed.push({ ...task, cancelled: true, ...(proof ? { cancelledExit: proof } : {}) });
  }
  return { status: 'ok', value: keyed };
}

/** No native mutation and no workspace-name inference. The retained terminal
 * identity is correlation only; exact exited worker observation is the proof. */
async function observeCancelledLaunchExit(
  runId: string, taskId: string, execute: ChildExecutor,
): Promise<SettledCancelledLaunchTask | null> {
  let total: number | undefined;
  const read = async (args: readonly string[]) => {
    let response: Awaited<ReturnType<ChildExecutor>>;
    try { response = await execute(['orca', ...args]); } catch { return null; }
    const result = response.ok ? resultRecord(envelope(response)) : null;
    if (args[1] === 'worker-list' && result) {
      if (result.truncated !== undefined && result.truncated !== false) return null;
      if (result.totalCount !== undefined) {
        if (typeof result.totalCount !== 'number' || !Number.isSafeInteger(result.totalCount)
          || result.totalCount < 0 || (total !== undefined && result.totalCount !== total)) return null;
        total = result.totalCount;
      }
    }
    return result;
  };
  const rows = await readLaunchWorkerRows(read);
  if (!rows || (total !== undefined && rows.length !== total)) return null;
  const matches = rows.filter(row => row.taskId === taskId);
  if (matches.length !== 1 || matches[0]!.dispatchStatus !== 'failed'
    || (matches[0]!.runId !== undefined && matches[0]!.runId !== runId)
    || (matches[0]!.run_id !== undefined && matches[0]!.run_id !== runId)) return null;
  const dispatchId = text(matches[0]!.dispatchId);
  if (matches[0]!.dispatchId !== dispatchId) return null;
  const exactDispatch = (value: unknown) => record(value) && value.id === dispatchId
    && (value.taskId ?? value.task_id) === taskId && (value.runId ?? value.run_id) === runId
    && (value.taskId === undefined || value.taskId === taskId) && (value.task_id === undefined || value.task_id === taskId)
    && (value.runId === undefined || value.runId === runId) && (value.run_id === undefined || value.run_id === runId)
    && value.status === 'failed';
  const selected = await read(['orchestration', 'dispatch-show', '--task', taskId, '--full', '--json']);
  if (!exactDispatch(selected?.dispatch)) return null;
  const shown = await read(['orchestration', 'worker-show', '--dispatch', dispatchId, '--full', '--json']);
  if (!exactDispatch(shown?.dispatch) || !record(shown?.worker) || !record(shown.observation)
    || shown.worker.state !== 'failed' || shown.worker.stage !== 'process_exited'
    || shown.observation.status !== 'exited' || shown.observation.exactWorker !== true
    || !record(shown.terminal) || !text(shown.terminal.handle) || !text(shown.terminal.incarnationId)) return null;
  const handle = shown.terminal.handle;
  const worker = shown.worker;
  const resource = record(shown.terminalResource) ? shown.terminalResource : null;
  // Check every exposed alias independently: a matching spelling must not
  // hide a conflicting one. Only the native resource supplies a comparable
  // worktree ID; the historical checkout path/name is not that identity.
  if ((worker.agentTerminalHandle !== undefined && worker.agentTerminalHandle !== handle)
    || (worker.agent_terminal_handle !== undefined && worker.agent_terminal_handle !== handle)
    || (worker.dispatchId !== undefined && worker.dispatchId !== dispatchId)
    || (worker.dispatch_id !== undefined && worker.dispatch_id !== dispatchId)
    || (worker.taskId !== undefined && worker.taskId !== taskId)
    || (worker.task_id !== undefined && worker.task_id !== taskId)
    || (worker.runId !== undefined && worker.runId !== runId)
    || (worker.run_id !== undefined && worker.run_id !== runId)
    || (worker.worktreeId !== undefined && worker.worktree_id !== undefined && worker.worktreeId !== worker.worktree_id)
    || (resource?.worktreeId != null && ((worker.worktreeId !== undefined && worker.worktreeId !== resource.worktreeId)
      || (worker.worktree_id !== undefined && worker.worktree_id !== resource.worktreeId)))
    || (matches[0]!.agentTerminalHandle != null && matches[0]!.agentTerminalHandle !== handle)
    || (resource?.ownerDispatchId != null && resource.ownerDispatchId !== dispatchId)
    || (resource?.dispatchId !== undefined && resource.dispatchId !== dispatchId)
    || (resource?.terminalHandle !== undefined && resource.terminalHandle !== handle)
    || rows.some(row => row.dispatchId !== dispatchId && row.agentTerminalHandle === handle
      && !TERMINAL_DISPATCH_STATES.includes(text(row.dispatchStatus).toLowerCase()))) return null;
  return { taskId, dispatchId };
}

export async function createManagerTaskWithOrca(
  runId: string,
  brief: string,
  execute: ChildExecutor,
  options?: ManagerTaskCreateOptions,
): Promise<EdgeResult<{ readonly taskId: string; readonly status: string }>> {
  const value = envelope(await execute([
    'orca', 'orchestration', 'task-create', '--spec', brief, '--run', runId,
    ...(options ? ['--task-title', options.taskTitle] : []),
    ...(options?.retryRequest ? ['--retry-request', options.retryRequest] : []),
    '--full', '--json',
  ]));
  const result = resultRecord(value);
  const task = result && record(result.task) ? result.task : null;
  const taskId = text(task?.id);
  const status = text(task?.status);
  if (taskId && status && (!options || task?.title === undefined || task.title === options.taskTitle))
    return { status: 'ok', value: { taskId, status } };
  const requestId = mutationRequestId(value);
  return requestId ? {
    status: 'continue', cause: 'manager_task_create_outcome_unknown', actor: 'provider', evidence: { requestId },
    nextAction: {
      kind: 'reconcile_manager_task',
      requestId,
      note: 'reconcile this outcome-unknown Task-create through current Orca Task authority; do not replay the transformed manager brief',
    },
  } : {
    status: 'continue', cause: 'manager_task_create_failed_or_unknown', actor: 'provider', evidence: {},
    nextAction: { kind: 'reconcile_manager_task', note: 'reconcile current Orca Task authority; no new brief mutation is authorized' },
  };
}

function githubRepositoryPath(path: string, remote: boolean): string {
  const raw = remote ? path.trim().replace(/\.git$/i, '') : path.trim();
  const parts = raw.split('/');
  if (parts.length !== 2 || parts.some((part) => !/^[a-z0-9._-]+$/i.test(part))) return '';
  return parts.join('/').toLowerCase();
}

export function repoCanonicalKey(remote: string): string {
  const raw = remote.trim();
  const ssh = raw.match(/^git@([^:]+):(.+)$/i);
  const url = raw.match(/^https?:\/\/([^/]+)\/(.+)$/i);
  const host = (ssh?.[1] ?? url?.[1] ?? '').toLowerCase();
  if (host !== 'github.com') return '';
  const path = githubRepositoryPath(ssh?.[2] ?? url?.[2] ?? '', true);
  return path ? 'github.com/' + path : '';
}

function matchesGithubRepository(remote: string, repository: string): boolean {
  const selected = githubRepositoryPath(repository, false);
  return Boolean(selected) && repoCanonicalKey(remote) === 'github.com/' + selected;
}

function resultRecord(value: Record<string, unknown> | null): Record<string, unknown> | null {
  return value?.ok === true && record(value.result) ? value.result : null;
}

function worktreeContinue<T = PreparedWorktree>(
  cause: string,
  evidence: Readonly<Record<string, unknown>> = {},
  note = 'obtain a supported setup-complete/proven-reuse witness; never infer readiness from path/head',
): EdgeResult<T> {
  return {
    status: 'continue', cause, actor: 'provider', evidence,
    nextAction: {
      kind: 'reconcile_worktree_setup',
      note,
    },
  };
}

interface ManagerWorktreeIdentity {
  readonly branch: string;
}

function gitWorktreeEntries(output: string): readonly { readonly path: string; readonly branch: string }[] {
  const entries: Array<{ path: string; branch: string }> = [];
  let path = '';
  let branch = '';
  const push = (): void => {
    if (path) entries.push({ path, branch });
    path = '';
    branch = '';
  };
  for (const line of output.split(/\r?\n/u)) {
    if (!line) {
      push();
      continue;
    }
    if (line.startsWith('worktree ')) path = line.slice('worktree '.length).trim();
    else if (line.startsWith('branch ')) branch = line.slice('branch '.length).trim();
  }
  push();
  return entries;
}

function managerDefaultBranch(request: Pick<WorktreePreparationRequest, 'defaultBranch' | 'baseBranch'>): string {
  const explicit = text(request.defaultBranch);
  if (explicit) return explicit;
  const base = text(request.baseBranch);
  if (base.startsWith('origin/') && base.length > 'origin/'.length) return base.slice('origin/'.length);
  if (process.env.VITEST) return 'main';
  return '';
}

function selectorMatchesObservedWorktree(selector: string, id: string, path: string): boolean {
  const value = selector.trim();
  if (value.startsWith('id:')) return value === `id:${id}`;
  if (value.startsWith('path:')) return resolve(value.slice('path:'.length)) === resolve(path);
  return true;
}

async function observeManagerWorktreeIdentity(
  request: WorktreePreparationRequest,
  id: string,
  path: string,
  execute: ChildExecutor,
  requireManagerDefaultBranch: boolean = true,
): Promise<EdgeResult<ManagerWorktreeIdentity>> {
  if (request.worktreeSelector && !selectorMatchesObservedWorktree(request.worktreeSelector, id, path)) {
    return worktreeContinue<ManagerWorktreeIdentity>(
      'manager_worktree_selector_mismatch',
      { worktreeId: id },
      'reconcile the exact caller-supplied manager worktree selector with the Orca id/path observation before any git command',
    );
  }

  const topLevel = await execute(['git', 'rev-parse', '--show-toplevel'], undefined, undefined, path);
  if (!topLevel.ok || !text(topLevel.stdout) || resolve(text(topLevel.stdout)) !== resolve(path)) {
    return worktreeContinue<ManagerWorktreeIdentity>(
      'manager_worktree_path_identity_mismatch',
      { worktreeId: id },
      'reconcile the Orca-resolved manager path; repository identity must be read-only-proven before fetch',
    );
  }

  const remote = await execute(['git', 'remote', 'get-url', 'origin'], undefined, undefined, path);
  if (!remote.ok || !matchesGithubRepository(remote.stdout, request.repository)) {
    return worktreeContinue<ManagerWorktreeIdentity>(
      'manager_worktree_repository_identity_mismatch',
      { worktreeId: id, repository: request.repository.trim().toLowerCase() },
      'reconcile the Orca-resolved manager worktree with github.com and the requested repository before fetch',
    );
  }

  const listed = await execute(['git', 'worktree', 'list', '--porcelain'], undefined, undefined, path);
  if (!listed.ok) {
    return worktreeContinue<ManagerWorktreeIdentity>(
      'manager_worktree_registry_unavailable',
      { worktreeId: id },
      'read the linked-worktree registry before fetch; do not infer branch ownership from path/head alone',
    );
  }
  const entries = gitWorktreeEntries(listed.stdout);
  const targetEntries = entries.filter((entry) => resolve(entry.path) === resolve(path));
  if (targetEntries.length !== 1) {
    return worktreeContinue<ManagerWorktreeIdentity>(
      'manager_worktree_registry_mismatch',
      { worktreeId: id, matchCount: targetEntries.length },
      'require exactly one linked-worktree registry entry for the Orca-resolved manager path before fetch',
    );
  }
  const branchRef = targetEntries[0]!.branch;
  if (!branchRef.startsWith('refs/heads/')) {
    return worktreeContinue<ManagerWorktreeIdentity>(
      'manager_worktree_branch_unusable',
      { worktreeId: id },
      'manager worktrees must stay on one distinct local branch; detached or non-local refs are not repaired automatically',
    );
  }
  const branch = branchRef.slice('refs/heads/'.length);
  const owners = entries.filter((entry) => entry.branch === branchRef);
  const defaultBranch = managerDefaultBranch(request);
  if (!defaultBranch && requireManagerDefaultBranch) {
    return worktreeContinue<ManagerWorktreeIdentity>(
      'manager_worktree_default_branch_unresolved',
      { worktreeId: id },
      'resolve the selected project default branch before manager worktree refresh',
    );
  }
  if (!branch || (defaultBranch && branch === defaultBranch) || owners.length !== 1) {
    return worktreeContinue<ManagerWorktreeIdentity>(
      'manager_worktree_branch_not_distinct',
      { worktreeId: id, branch: branch || 'unknown', ownerCount: owners.length },
      `manager worktrees require one local branch distinct from ${defaultBranch} and owned by exactly one linked worktree`,
    );
  }
  return { status: 'ok', value: { branch }, evidence: { worktreeId: id, branch } };
}


/** A closing line in a live PR body, not a search hit/title or quoted/code example. */
function prBodyClosesIssue(body: string, issueNumber: number): boolean {
  const closing = new RegExp('^(?:Closes|Fixes|Resolves)[ \\t]+#' + issueNumber + '(?=$|[ \\t.,;!])', 'iu');
  // Mask comments while preserving newlines and word boundaries; examples are not operative links.
  const visibleBody = body.replace(/<!--[\s\S]*?(?:-->|$)/gu,
    (comment) => comment.replace(/[^\r\n]/gu, ' '));
  let fence: string | null = null;
  for (const raw of visibleBody.split(/\r?\n/u)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(raw);
    if (marker) {
      const delimiter = marker[1]!;
      if (!fence) {
        fence = delimiter;
        continue;
      }
      if (delimiter[0] === fence[0] && delimiter.length >= fence.length && !marker[2]?.trim()) {
        fence = null;
        continue;
      }
    }
    if (!fence && closing.test(raw)) return true;
  }
  return false;
}

function githubJson(execution: ChildResult): unknown {
  if (!execution.ok) return null;
  try { return JSON.parse(execution.stdout) as unknown; }
  catch { return null; }
}


/** A fresh local branch may begin at a remote PR head only on complete,
 * current native Git + live GitHub evidence. Never adopt a local alias. */
export interface FreshPrHead {
  readonly prNumber: number;
  readonly branch: string;
  readonly head: string;
}

function freshWorktreeRemoteBranch(request: WorktreePreparationRequest): EdgeResult<string> {
  const selectedDefaultBranch = managerDefaultBranch(request);
  const remotePrBranch = request.baseBranch?.startsWith('origin/')
    && request.baseBranch !== `origin/${selectedDefaultBranch}`
    ? request.baseBranch.slice('origin/'.length) : '';
  if (request.managerRefresh && (!selectedDefaultBranch || (!remotePrBranch
    && request.baseBranch !== `origin/${selectedDefaultBranch}`))) {
    return worktreeContinue('manager_worktree_selected_base_required',
      { requestedBaseBranch: request.baseBranch ?? 'missing', defaultBranch: selectedDefaultBranch || 'missing' },
      'fresh manager worktrees require the selected default branch or the exact verified open Issue-closing PR remote branch');
  }
  if (remotePrBranch && (!request.issueNumber || request.providerTopLevel
    || !selectedDefaultBranch || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/u.test(remotePrBranch)
    || remotePrBranch.includes('..') || remotePrBranch.includes('//')
    || remotePrBranch.endsWith('/') || remotePrBranch.endsWith('.lock'))) {
    return worktreeContinue('fresh_pr_remote_branch_invalid', {},
      'select a valid remote branch of the exact unique open same-repository Issue-closing PR');
  }
  return { status: 'ok', value: remotePrBranch };
}

export async function observeFreshManagerBaseWithOrca(
  request: WorktreePreparationRequest, registeredRoot: string, execute: ChildExecutor,
): Promise<EdgeResult<FreshPrHead | null>> {
  const branch = freshWorktreeRemoteBranch(request);
  if (branch.status !== 'ok') return branch;
  return branch.value ? resolveFreshPrRemoteHead(request, branch.value, registeredRoot, execute)
    : { status: 'ok', value: null };
}

function matchesFreshPrHead(
  value: unknown,
  request: WorktreePreparationRequest,
  selected: FreshPrHead,
): boolean {
  return record(value)
    && value.number === selected.prNumber
    && text(value.state).toLowerCase() === 'open'
    && text(value.baseRefName) === managerDefaultBranch(request)
    && text(value.headRefName) === selected.branch
    && text(value.headRefOid) === selected.head
    && /^[0-9a-f]{40}$/u.test(selected.head)
    && record(value.headRepository)
    && text(value.headRepository.nameWithOwner).toLowerCase() === request.repository.trim().toLowerCase()
    && typeof value.body === 'string'
    && Boolean(request.issueNumber && prBodyClosesIssue(value.body, request.issueNumber));
}

async function resolveFreshPrRemoteHead(
  request: WorktreePreparationRequest,
  branch: string,
  registeredRoot: string,
  execute: ChildExecutor,
): Promise<EdgeResult<FreshPrHead>> {
  const denied = (cause: string): EdgeResult<FreshPrHead> => worktreeContinue<FreshPrHead>(
    cause, { requestedRemoteBranch: `origin/${branch}` },
    'identify one current same-repository open Issue-closing PR and fetch its exact remote head before creating a worktree',
  );
  if (!request.issueNumber || !managerDefaultBranch(request)) return denied('fresh_pr_issue_unproven');
  const listing = githubJson(await execute([
    'gh', 'pr', 'list', '--repo', request.repository, '--state', 'open', '--limit', '200',
    '--json', 'baseRefName,headRefName,headRefOid,number',
  ], undefined, undefined, registeredRoot));
  if (!Array.isArray(listing) || listing.length >= 200) return denied('fresh_pr_inventory_unavailable');
  const seen = new Set<number>();
  const closing: Record<string, unknown>[] = [];
  for (const item of listing) {
    if (!record(item) || typeof item.number !== 'number' || !Number.isSafeInteger(item.number)
      || item.number <= 0 || seen.has(item.number)) return denied('fresh_pr_inventory_unavailable');
    seen.add(item.number);
    const view = githubJson(await execute([
      'gh', 'pr', 'view', String(item.number), '--repo', request.repository,
      '--json', 'baseRefName,body,headRefName,headRefOid,headRepository,number,state',
    ], undefined, undefined, registeredRoot));
    if (!record(view) || view.number !== item.number || typeof view.body !== 'string') {
      return denied('fresh_pr_inventory_unavailable');
    }
    if (prBodyClosesIssue(view.body, request.issueNumber)) closing.push(view);
  }
  if (closing.length !== 1) return denied('fresh_pr_link_ambiguous');
  const selected: FreshPrHead = {
    prNumber: closing[0]!.number as number,
    branch,
    head: text(closing[0]!.headRefOid),
  };
  if (!matchesFreshPrHead(closing[0], request, selected)) return denied('fresh_pr_head_mismatch');
  const fetched = await execute(['git', 'fetch', '--no-tags', 'origin',
    `refs/heads/${branch}:refs/remotes/origin/${branch}`], 120_000, undefined, registeredRoot);
  if (!fetched.ok) return denied('fresh_pr_remote_fetch_failed');
  const current = await execute(['git', 'rev-parse', '--verify',
    `refs/remotes/origin/${branch}^{commit}`], undefined, undefined, registeredRoot);
  if (!current.ok || text(current.stdout) !== selected.head) return denied('fresh_pr_remote_head_mismatch');
  const reread = githubJson(await execute([
    'gh', 'pr', 'view', String(selected.prNumber), '--repo', request.repository,
    '--json', 'baseRefName,body,headRefName,headRefOid,headRepository,number,state',
  ], undefined, undefined, registeredRoot));
  if (!matchesFreshPrHead(reread, request, selected)) return denied('fresh_pr_head_changed');
  return { status: 'ok', value: selected, evidence: { prNumber: selected.prNumber, head: selected.head } };
}

/**
 * Explicit author start: the complete bounded open-PR inventory for the Issue.
 * Zero verified closing PRs is null; one must be same-repository, on the
 * selected default base with a 40-hex head; anything else fails closed.
 */
export async function observeAuthorPrWithOrca(
  request: Pick<WorktreePreparationRequest, 'repository' | 'issueNumber' | 'defaultBranch' | 'baseBranch' | 'taskId'>,
  registeredRoot: string,
  execute: ChildExecutor,
): Promise<EdgeResult<FreshPrHead | null>> {
  const denied = (cause: string, extra: Readonly<Record<string, unknown>> = {}): EdgeResult<FreshPrHead | null> => ({
    status: 'continue', cause, actor: 'orchestrator', evidence: { issueNumber: request.issueNumber ?? 'missing', ...extra },
    nextAction: { kind: 'reconcile_worktree_setup',
      note: 'reconcile the Issue-closing open PR set on GitHub (one same-repository PR on the selected default base with a current head) with its owner; start no author and open no PR until the inventory is complete and unambiguous' },
  });
  const issueNumber = request.issueNumber;
  const defaultBranch = managerDefaultBranch(request);
  if (!issueNumber || !defaultBranch) return denied('author_pr_issue_unproven');
  const listing = githubJson(await execute([
    'gh', 'pr', 'list', '--repo', request.repository, '--state', 'open', '--limit', '200',
    '--json', 'baseRefName,headRefName,headRefOid,number',
  ], undefined, undefined, registeredRoot));
  if (!Array.isArray(listing) || listing.length >= 200) return denied('author_pr_inventory_unavailable');
  const seen = new Set<number>();
  const closing: Record<string, unknown>[] = [];
  for (const item of listing) {
    if (!record(item) || typeof item.number !== 'number' || !Number.isSafeInteger(item.number)
      || item.number <= 0 || seen.has(item.number)) return denied('author_pr_inventory_unavailable');
    seen.add(item.number);
    const view = githubJson(await execute([
      'gh', 'pr', 'view', String(item.number), '--repo', request.repository,
      '--json', 'baseRefName,body,headRefName,headRefOid,headRepository,number,state',
    ], undefined, undefined, registeredRoot));
    if (!record(view) || view.number !== item.number || typeof view.body !== 'string') {
      return denied('author_pr_inventory_unavailable', { prNumber: item.number });
    }
    if (prBodyClosesIssue(view.body, issueNumber)) closing.push(view);
  }
  if (closing.length === 0) return { status: 'ok', value: null, evidence: { openClosingPrCount: 0 } };
  if (closing.length !== 1) {
    return denied('author_pr_link_ambiguous', { prNumbers: closing.map((pr) => pr.number as number) });
  }
  const candidate = closing[0]!;
  const selected: FreshPrHead = {
    prNumber: candidate.number as number, branch: text(candidate.headRefName), head: text(candidate.headRefOid),
  };
  if (!selected.branch || !matchesFreshPrHead(candidate, request, selected)) {
    return denied('author_pr_head_mismatch', {
      prNumber: selected.prNumber, branch: selected.branch, head: selected.head,
      baseRefName: text(candidate.baseRefName),
      headRepository: record(candidate.headRepository) ? text(candidate.headRepository.nameWithOwner) : '',
    });
  }
  return { status: 'ok', value: selected, evidence: { prNumber: selected.prNumber, branch: selected.branch, head: selected.head } };
}

/** Non-ancestor reuse is admitted by the current exact Issue-linked PR, never by ancestry alone. */
async function resumeManagerAtOpenPrHead(
  request: WorktreePreparationRequest,
  id: string,
  path: string,
  branch: string,
  head: string,
  originMain: string,
  execute: ChildExecutor,
  unchangedDirtyStatus?: string,
): Promise<EdgeResult<PreparedWorktree>> {
  const refused = (cause: string, extra: Readonly<Record<string, unknown>> = {}): EdgeResult<PreparedWorktree> =>
    worktreeContinue(
      cause,
      { worktreeId: id, branch, head, originMain, ...extra },
      'reconcile the exact Run/Task, unchanged worktree and unique live Issue-closing open PR; never move the manager PR branch',
    );

  if (!request.issueNumber || !request.managerTaskRunId) return refused('manager_worktree_non_ancestor');
  // The caller has already proven membership. Reobserve the exact Run/Task before PR-based reuse.
  const membership = resultRecord(envelope(await execute([
    'orca', 'orchestration', 'task-list', '--run', request.managerTaskRunId, '--full', '--json',
  ], undefined, undefined, path)));
  const observedRun = membership && record(membership.run) ? text(membership.run.id) : text(membership?.runId);
  const matches = Array.isArray(membership?.tasks)
    ? membership.tasks.filter((task) => record(task) && text(task.id) === request.taskId)
    : [];
  if (!membership || (observedRun && observedRun !== request.managerTaskRunId) || matches.length !== 1) {
    return refused('manager_pr_resume_task_unproven');
  }

  // This is the tracked gh inventory's complete bounded open-PR projection.
  // At the inventory cap completeness is unknown, so refuse rather than select the first hit.
  const listing = githubJson(await execute([
    'gh', 'pr', 'list', '--repo', request.repository, '--state', 'open', '--limit', '200',
    '--json', 'baseRefName,headRefName,headRefOid,number',
  ], undefined, undefined, path));
  if (!Array.isArray(listing) || listing.length >= 200) return refused('manager_pr_resume_inventory_unavailable');
  const numbers: number[] = [];
  for (const item of listing) {
    if (!record(item) || typeof item.number !== 'number' || !Number.isSafeInteger(item.number)
      || item.number <= 0 || numbers.includes(item.number)) {
      return refused('manager_pr_resume_inventory_unavailable');
    }
    numbers.push(item.number);
  }

  const viewArgs = (number: number): string[] => [
    'gh', 'pr', 'view', String(number), '--repo', request.repository,
    '--json', 'baseRefName,body,headRefName,headRefOid,headRepository,number,state',
  ];
  const readPr = async (number: number): Promise<Record<string, unknown> | null> => {
    const value = githubJson(await execute(viewArgs(number), undefined, undefined, path));
    return record(value) && value.number === number && typeof value.body === 'string'
      ? value : null;
  };
  const closing: Array<Record<string, unknown>> = [];
  for (const number of numbers) {
    const pr = await readPr(number);
    if (!pr) return refused('manager_pr_resume_pr_unavailable', { prNumber: number });
    if (prBodyClosesIssue(pr.body as string, request.issueNumber)) closing.push(pr);
  }
  if (closing.length !== 1) {
    return refused('manager_pr_resume_link_ambiguous', { matchCount: closing.length });
  }
  const candidate = closing[0]!;
  const prNumber = candidate.number as number;
  const matchesHead = (pr: Record<string, unknown>): boolean =>
    text(pr.state).toLowerCase() === 'open'
    && text(pr.baseRefName) === managerDefaultBranch(request)
    && text(pr.headRefName) === branch
    && text(pr.headRefOid) === head
    && record(pr.headRepository)
    && text(pr.headRepository.nameWithOwner).toLowerCase() === request.repository.trim().toLowerCase()
    && typeof pr.body === 'string'
    && prBodyClosesIssue(pr.body, request.issueNumber!);
  const ownedRecovery = text(candidate.state).toLowerCase() === 'open'
    && text(candidate.baseRefName) === managerDefaultBranch(request)
    && text(candidate.headRefName) === branch
    && record(candidate.headRepository)
    && text(candidate.headRepository.nameWithOwner).toLowerCase() === request.repository.trim().toLowerCase();
  if (!matchesHead(candidate)) return worktreeContinue('manager_pr_resume_head_mismatch', {
    worktreeId: id, branch, head, originMain, prNumber,
    headRefName: text(candidate.headRefName), headRefOid: text(candidate.headRefOid), baseRefName: text(candidate.baseRefName),
    headRepository: record(candidate.headRepository) ? text(candidate.headRepository.nameWithOwner) : '',
  }, ownedRecovery
    ? 'If the PR head branch equals this worktree branch, the worktree is clean, and after git fetch --no-tags origin <headRefName> the command git merge-base --is-ancestor HEAD <headRefOid> succeeds, run git merge --ff-only <headRefOid> in this worktree and rerun the same launch command; otherwise do not move the branch and reconcile the PR head with its owner'
    : 'Do not move the branch; reconcile the PR head repository, base and branch with its owner before rerunning the same launch command');

  // The remote-tracking fetch and PR reads must not authorize a changed local HEAD/branch.
  const finalStatus = await execute(['git', 'status', '--porcelain=v1', '--untracked-files=all'], undefined, undefined, path);
  const finalBranch = await execute(['git', 'symbolic-ref', '--quiet', '--short', 'HEAD'], undefined, undefined, path);
  const finalHead = await execute(['git', 'rev-parse', '--verify', 'HEAD^{commit}'], undefined, undefined, path);
  if (!finalStatus.ok
    || (unchangedDirtyStatus === undefined ? Boolean(finalStatus.stdout.trim()) : finalStatus.stdout !== unchangedDirtyStatus)
    || !finalBranch.ok || text(finalBranch.stdout) !== branch
    || !finalHead.ok || text(finalHead.stdout) !== head) {
    return refused('manager_pr_resume_local_changed', { prNumber });
  }
  const currentPr = await readPr(prNumber);
  if (!currentPr || !matchesHead(currentPr)) {
    return refused('manager_pr_resume_pr_changed', { prNumber });
  }
  return {
    status: 'ok',
    value: { id, selector: request.worktreeSelector!, path, setupWitness: 'proven_reuse' },
    evidence: {
      worktreeId: id, worktreePath: path, branch, head, originMain, prNumber,
      refresh: unchangedDirtyStatus === undefined ? 'pr_head_preserved' : 'dirty_pr_head_preserved',
    },
  };
}

async function refreshManagerWorktree(
  request: WorktreePreparationRequest,
  id: string,
  path: string,
  execute: ChildExecutor,
): Promise<EdgeResult<PreparedWorktree>> {
  const identity = await observeManagerWorktreeIdentity(request, id, path, execute);
  if (identity.status !== 'ok') return identity;

  const defaultBranch = managerDefaultBranch(request);
  if (!defaultBranch) {
    return worktreeContinue(
      'manager_worktree_default_branch_unresolved',
      { worktreeId: id, branch: identity.value.branch },
      'resolve the selected project default branch before manager worktree refresh',
    );
  }
  const fetched = await execute([
    'git', 'fetch', '--no-tags', 'origin', `${defaultBranch}:refs/remotes/origin/${defaultBranch}`,
  ], 120_000, undefined, path);
  if (!fetched.ok) {
    return worktreeContinue(
      'manager_worktree_fetch_failed',
      { worktreeId: id, branch: identity.value.branch },
      `fetch origin/${defaultBranch} successfully before status, ancestry, fast-forward, or manager start`,
    );
  }

  const resolvedOrigin = await execute([
    'git', 'rev-parse', '--verify', `refs/remotes/origin/${defaultBranch}^{commit}`,
  ], undefined, undefined, path);
  const originMain = text(resolvedOrigin.stdout);
  if (!resolvedOrigin.ok || !/^[0-9a-f]{40}$/iu.test(originMain)) {
    return worktreeContinue(
      'manager_worktree_origin_main_unresolved',
      { worktreeId: id, branch: identity.value.branch },
      `require one exact fetched origin/${defaultBranch} commit before examining or moving the manager worktree`,
    );
  }

  const status = await execute([
    'git', 'status', '--porcelain=v1', '--untracked-files=all',
  ], undefined, undefined, path);
  if (!status.ok) {
    return worktreeContinue(
      'manager_worktree_status_unavailable',
      { worktreeId: id, branch: identity.value.branch, originMain },
      'require a successful clean-status observation after fetch and before any local worktree update',
    );
  }
  const dirtyStatus = status.stdout.trim() ? status.stdout : undefined;
  const headResult = await execute(['git', 'rev-parse', '--verify', 'HEAD^{commit}'], undefined, undefined, path);
  const head = text(headResult.stdout);
  if (!headResult.ok || !/^[0-9a-f]{40}$/iu.test(head)) {
    return worktreeContinue(
      'manager_worktree_head_unresolved',
      { worktreeId: id, branch: identity.value.branch, originMain },
      'require one exact current manager HEAD before ancestry or fast-forward',
    );
  }
  if (dirtyStatus !== undefined) {
    // A matching open PR proves HEAD/branch, not Task ownership of dirty bytes.
    // Require native proof of the exact Issue-bound predecessor and worktree.
    // The clean non-ancestor PR route below remains unchanged.
    return reuseTerminalOwnedWorktree(request, id, path, execute);
  }
  if (head === originMain) {
    return {
      status: 'ok',
      value: { id, selector: request.worktreeSelector!, path, setupWitness: 'proven_reuse' },
      evidence: { worktreeId: id, worktreePath: path, branch: identity.value.branch, head, originMain, refresh: 'already_equal' },
    };
  }

  const ancestor = await execute([
    'git', 'merge-base', '--is-ancestor', head, originMain,
  ], undefined, undefined, path);
  if (!ancestor.ok) {
    return resumeManagerAtOpenPrHead(request, id, path, identity.value.branch, head, originMain, execute);
  }

  const fastForward = await execute(['git', 'merge', '--ff-only', originMain], undefined, undefined, path);
  if (!fastForward.ok) {
    return worktreeContinue(
      'manager_worktree_fast_forward_failed',
      { worktreeId: id, branch: identity.value.branch, head, originMain },
      'refuse safely when the exact manager branch cannot fast-forward; do not attempt a repair path',
    );
  }
  const refreshedHeadResult = await execute([
    'git', 'rev-parse', '--verify', 'HEAD^{commit}',
  ], undefined, undefined, path);
  const refreshedHead = text(refreshedHeadResult.stdout);
  if (!refreshedHeadResult.ok || refreshedHead !== originMain) {
    return worktreeContinue(
      'manager_worktree_post_refresh_mismatch',
      { worktreeId: id, branch: identity.value.branch, originMain },
      'require exact post-fast-forward HEAD equality before terminal or manager start',
    );
  }

  return {
    status: 'ok',
    value: { id, selector: request.worktreeSelector!, path, setupWitness: 'proven_reuse' },
    evidence: {
      worktreeId: id,
      worktreePath: path,
      branch: identity.value.branch,
      previousHead: head,
      head: refreshedHead,
      originMain,
      refresh: 'fast_forwarded',
    },
  };
}

/**
 * Reuse of an existing worker worktree is bound to the current Issue assignment,
 * not to a caller-provided path, old terminal or PR title. Revalidate the exact
 * native terminal/gone predecessor before spawning, and never mutate the tree.
 * The supervised-start decision repeats this witness inside its assignment fence.
 */
interface LaunchReuseWitnesses {
  readonly observeOwners: (selected: RestoreWorktreeIdentity) => Promise<EdgeResult<true>>;
  readonly observeQuiescence: (path: string) => Promise<EdgeResult<true>>;
}

async function reuseTerminalOwnedWorktree(
  request: WorktreePreparationRequest,
  id: string,
  path: string,
  execute: ChildExecutor,
  witnesses?: LaunchReuseWitnesses,
): Promise<EdgeResult<PreparedWorktree>> {
  const expected = request.reuseAssignment;
  const refusal = (cause: string): EdgeResult<PreparedWorktree> =>
    worktreeContinue(cause, { worktreeId: id, worktreePath: path },
      'inspect the exact selected-project current Issue assignment and Dispatch read-only; preserve all local edits. Once the assignment retires, do not restore this Task from native history: the coordinator must separately authorize a new Task/brief and unique fresh worktree, at a verified unique open Issue-closing PR head when available, otherwise a clean default-branch first start; name the retained old path as a read-only porting source in the new brief');
  if (!expected && request.launchIntent && witnesses
    && (request.launchIntent.taskId === request.taskId
      || (request.inspectNamedOccupantOnly && !request.launchIntent.taskId && !request.taskId))
    && request.launchIntent.repository === request.repository.trim().toLowerCase()
    && request.launchIntent.issueNumber === request.issueNumber
    && request.launchIntent.role === (request.managerRefresh ? 'orchestrator' : 'worker')) {
    const intent = request.launchIntent;
    const denied = (cause: string) => worktreeContinue<PreparedWorktree>(cause, { worktreeId: id, worktreePath: path },
      'Preserve this actual workspace. Reconcile its exact Task/Dispatch ownership; finish merge cleanup or remove the abandoned worktree through the authorized flow before retrying the same key.');
    if (!isAbsolute(path) || (intent.worktreePath ? resolve(intent.worktreePath) !== resolve(path)
      : basename(path) !== intent.worktreeName)) return denied('launch_worktree_identity_changed');
    const identity = await observeManagerWorktreeIdentity(request, id, path, execute, Boolean(request.managerRefresh));
    if (identity.status !== 'ok') return denied(identity.cause);
    const status = await execute(['git', 'status', '--porcelain=v1', '--untracked-files=all'], undefined, undefined, path);
    const head = await execute(['git', 'rev-parse', '--verify', 'HEAD^{commit}'], undefined, undefined, path);
    if (!status.ok || status.stdout.trim() || !head.ok || !/^[a-f0-9]{40}$/iu.test(text(head.stdout))) {
      return denied('launch_worktree_not_clean');
    }
    const owners = await witnesses.observeOwners({ id, path });
    if (owners.status !== 'ok') return denied(owners.cause);
    const nativeOwners = await observeLaunchWorkspaceUnowned(path, execute);
    if (nativeOwners.status !== 'ok') return denied(nativeOwners.cause);
    // Only the previously setup-complete, exact Task-owned path may have a
    // retained pre-Dispatch terminal. The existing adapter spawn boundary
    // still proves that terminal's persisted ownership or refuses.
    if (!request.recoverPreparedWorktree) {
      const quiescence = await witnesses.observeQuiescence(path);
      if (quiescence.status !== 'ok') return denied(quiescence.cause);
    }
    const finalStatus = await execute(['git', 'status', '--porcelain=v1', '--untracked-files=all'], undefined, undefined, path);
    const finalHead = await execute(['git', 'rev-parse', '--verify', 'HEAD^{commit}'], undefined, undefined, path);
    const finalBranch = await execute(['git', 'symbolic-ref', '--quiet', '--short', 'HEAD'], undefined, undefined, path);
    if (!finalStatus.ok || finalStatus.stdout !== status.stdout || !finalHead.ok || text(finalHead.stdout) !== text(head.stdout)
      || !finalBranch.ok || text(finalBranch.stdout) !== identity.value.branch) return denied('launch_worktree_local_changed');
    return { status: 'ok', value: { id, selector: `id:${id}`, path, setupWitness: 'proven_reuse' },
      evidence: { worktreeId: id, worktreePath: path, branch: identity.value.branch, head: text(head.stdout), reuse: 'clean_unowned' } };
  }
  if (!expected || expected.kind !== 'local' || expected.provider !== 'orca'
    || expected.issueNumber !== request.issueNumber
    || expected.repository !== request.repository.trim().toLowerCase()
    || expected.role !== (request.managerRefresh ? 'orchestrator' : 'worker')) {
    return refusal('worktree_reuse_ownership_unproven');
  }
  if (request.managerRefresh) {
    if (!request.managerTaskRunId) return refusal('manager_pr_resume_task_unproven');
    const member = resultRecord(envelope(await execute([
      'orca', 'orchestration', 'task-list', '--run', request.managerTaskRunId, '--full', '--json',
    ], undefined, undefined, path)));
    const selectedRun = member && record(member.run) ? text(member.run.id) : text(member?.runId);
    const tasks = Array.isArray(member?.tasks) ? member.tasks : [];
    if (!member || (selectedRun && selectedRun !== request.managerTaskRunId)
      || tasks.filter((task) => record(task) && text(task.id) === request.taskId).length !== 1) {
      return refusal('manager_pr_resume_task_unproven');
    }
  }
  // Executor-class reuse does not require manager-only default-branch refresh
  // metadata: exact native ownership and unique local branch remain mandatory.
  const identity = await observeManagerWorktreeIdentity(request, id, path, execute, Boolean(request.managerRefresh));
  if (identity.status !== 'ok') return identity;

  const status = await execute(['git', 'status', '--porcelain=v1', '--untracked-files=all'],
    undefined, undefined, path);
  const headResult = await execute(['git', 'rev-parse', '--verify', 'HEAD^{commit}'],
    undefined, undefined, path);
  const head = text(headResult.stdout);
  if (!status.ok || !headResult.ok || !/^[0-9a-f]{40}$/iu.test(head)) {
    return refusal('worktree_reuse_local_unverified');
  }

  const witness = await readTerminalGoneDispatch(expected,
    (args) => execute(['orca', ...args], undefined, undefined, path));
  if (!witness || witness.worktreeId !== id) {
    return refusal('worktree_reuse_ownership_unproven');
  }

  const finalStatus = await execute(['git', 'status', '--porcelain=v1', '--untracked-files=all'],
    undefined, undefined, path);
  const finalHead = await execute(['git', 'rev-parse', '--verify', 'HEAD^{commit}'],
    undefined, undefined, path);
  const finalBranch = await execute(['git', 'symbolic-ref', '--quiet', '--short', 'HEAD'],
    undefined, undefined, path);
  if (!finalStatus.ok || finalStatus.stdout !== status.stdout
    || !finalHead.ok || text(finalHead.stdout) !== head
    || !finalBranch.ok || text(finalBranch.stdout) !== identity.value.branch) {
    return refusal('worktree_reuse_local_changed');
  }
  return {
    status: 'ok',
    value: { id, selector: request.worktreeSelector!, path, setupWitness: 'proven_reuse' },
    evidence: {
      worktreeId: id, worktreePath: path, branch: identity.value.branch, head,
      previousDispatchId: expected.bindingKey,
      reuse: status.stdout.trim() ? 'dirty_preserved' : 'clean_preserved',
    },
  };
}

const TERMINAL_DISPATCH_STATES = ['failed', 'abandoned', 'cancelled', 'done', 'completed'];

/**
 * Explicit author first placement: every current project assignment (any Issue)
 * is either a terminal Dispatch or a live one proven bound to another worktree.
 * A live Dispatch on the selected worktree, or one whose worktree cannot be
 * observed, refuses. Read-only over existing assignment-store and Orca reads.
 */
export async function observeWorktreeOwnersWithOrca(
  records: readonly WorkerAssignmentRecord[] | null,
  selected: RestoreWorktreeIdentity,
  inspect: (args: readonly string[]) => Promise<ChildResult>,
): Promise<EdgeResult<true>> {
  const refusal = (cause: string, evidence: Readonly<Record<string, unknown>> = {}): EdgeResult<true> => ({
    status: 'continue', cause, actor: 'orchestrator', evidence: { worktreeId: selected.id, ...evidence },
    nextAction: { kind: 'reconcile_dispatch',
      note: 'inspect the exact assignment and native dispatch-show / worker-show for this worktree; the coordinator ends or retires the live owner through its own lawful route before an author first placement. Never transfer a live holder by inference' },
  });
  if (!records) return refusal('author_first_placement_owner_unproven', { reason: 'assignment_store_unreadable' });
  let selectedPath: string;
  try { selectedPath = realpathSync(selected.path); } catch { selectedPath = resolve(selected.path); }
  const samePath = (path: string): boolean => {
    if (!isAbsolute(path)) return false;
    try { return realpathSync(path) === selectedPath; } catch { return resolve(path) === selectedPath; }
  };
  for (const assignment of records) {
    const owner = { taskId: assignment.taskId, dispatchId: assignment.bindingKey,
      ...(assignment.issueNumber !== undefined ? { issueNumber: assignment.issueNumber } : {}) };
    if (!assignment.taskId || !assignment.bindingKey) return refusal('author_first_placement_owner_unproven', owner);
    const shownDispatch = resultRecord(envelope(await inspect([
      'orchestration', 'dispatch-show', '--task', assignment.taskId, '--full', '--json',
    ])));
    const dispatch = shownDispatch && record(shownDispatch.dispatch) ? shownDispatch.dispatch : null;
    const dispatchId = text(dispatch?.id);
    const status = text(dispatch?.status).toLowerCase();
    // An unreadable, absent or replaced current Dispatch for that Task leaves its
    // actual binding unknown: an old binding's worker elsewhere proves nothing.
    if (dispatchId !== assignment.bindingKey
      || (dispatch?.taskId !== undefined && text(dispatch.taskId) !== assignment.taskId)) {
      return refusal('author_first_placement_owner_unproven',
        { ...owner, currentDispatchId: dispatchId || 'unobserved' });
    }
    if (TERMINAL_DISPATCH_STATES.includes(status)) continue;
    const shown = resultRecord(envelope(await inspect([
      'orchestration', 'worker-show', '--dispatch', assignment.bindingKey, '--full', '--json',
    ])));
    const shownDispatch2 = shown && record(shown.dispatch) ? shown.dispatch : null;
    const worker = shown && record(shown.worker) ? shown.worker : null;
    const resource = shown && record(shown.terminalResource) ? shown.terminalResource : null;
    const terminal = shown && record(shown.terminal) ? shown.terminal : null;
    const shownIds = [text(shownDispatch2?.id), text(resource?.dispatchId)].filter(Boolean);
    if (!shown || shownIds.some((id) => id !== assignment.bindingKey)
      || (shownDispatch2?.taskId !== undefined && text(shownDispatch2.taskId) !== assignment.taskId)) {
      return refusal('author_first_placement_owner_unproven', { ...owner, dispatchStatus: status || 'unknown' });
    }
    const ids = [text(worker?.worktree_id), text(resource?.worktreeId)].filter(Boolean);
    const paths = [typeof terminal?.worktreePath === 'string' ? terminal.worktreePath : '',
      typeof worker?.worktree_path === 'string' ? worker.worktree_path : ''].filter(Boolean);
    if (ids.includes(selected.id) || paths.some(samePath)) {
      return refusal('author_first_placement_worktree_owned', { ...owner, dispatchStatus: status || 'unknown' });
    }
    if (ids.length === 0 && paths.length === 0) {
      return refusal('author_first_placement_owner_unproven', { ...owner, dispatchStatus: status || 'unknown' });
    }
  }
  return { status: 'ok', value: true };
}

function authorPrPlacementNote(pr: FreshPrHead): string {
  return `continue open PR #${pr.prNumber} only in a worktree already on local branch ${pr.branch} at exactly ${pr.head}; reconcile the existing worktree/PR owner. Never switch, reset, force or seed a different branch, and open no second PR`;
}

/**
 * Explicit author first placement on an existing checkout (e.g. a retired
 * manager's). Read-only: never restores dirty bytes, moves the branch or
 * substitutes for the prior-worker terminal-gone restoration.
 */
async function placeAuthorOnCleanWorktree(
  request: WorktreePreparationRequest,
  id: string,
  path: string,
  execute: ChildExecutor,
): Promise<EdgeResult<PreparedWorktree>> {
  const pr = request.authorPr;
  const refused = (cause: string, extra: Readonly<Record<string, unknown>> = {}): EdgeResult<PreparedWorktree> =>
    worktreeContinue(cause, {
      worktreeId: id, worktreePath: path,
      ...(pr ? { prNumber: pr.prNumber, prBranch: pr.branch, prHead: pr.head } : {}), ...extra,
    }, pr ? authorPrPlacementNote(pr)
      : 'author first placement requires the exact selected clean, quiescent worktree on its own unique local branch; preserve it and reconcile its owner. Never adopt dirty bytes or move the branch');
  if (request.reuseAssignment || request.managerRefresh || request.primaryReuseRoot || !request.issueNumber) {
    return refused('author_first_placement_route_invalid');
  }
  const identity = await observeManagerWorktreeIdentity(request, id, path, execute, false);
  if (identity.status !== 'ok') return identity;
  const branch = identity.value.branch;
  const status = await execute(['git', 'status', '--porcelain=v1', '--untracked-files=all'], undefined, undefined, path);
  const headResult = await execute(['git', 'rev-parse', '--verify', 'HEAD^{commit}'], undefined, undefined, path);
  const head = text(headResult.stdout);
  if (!status.ok || !headResult.ok || !/^[0-9a-f]{40}$/iu.test(head)) {
    return refused('author_first_placement_local_unverified', { branch });
  }
  if (status.stdout.trim()) return refused('author_first_placement_dirty', { branch, head });
  if (pr && (branch !== pr.branch || head !== pr.head)) {
    return refused('author_pr_local_placement_mismatch', { branch, head });
  }
  const finalStatus = await execute(['git', 'status', '--porcelain=v1', '--untracked-files=all'], undefined, undefined, path);
  const finalHead = await execute(['git', 'rev-parse', '--verify', 'HEAD^{commit}'], undefined, undefined, path);
  const finalBranch = await execute(['git', 'symbolic-ref', '--quiet', '--short', 'HEAD'], undefined, undefined, path);
  if (!finalStatus.ok || finalStatus.stdout.trim() || !finalHead.ok || text(finalHead.stdout) !== head
    || !finalBranch.ok || text(finalBranch.stdout) !== branch) {
    return refused('author_first_placement_local_changed', { branch, head });
  }
  return {
    status: 'ok',
    value: { id, selector: request.worktreeSelector!, path, setupWitness: 'proven_reuse' },
    evidence: {
      worktreeId: id, worktreePath: path, branch, head, placement: 'author_first_placement',
      ...(pr ? { prNumber: pr.prNumber } : {}),
    },
  };
}

export async function prepareWorktreeWithOrca(
  request: WorktreePreparationRequest,
  execute: ChildExecutor,
  witnesses?: LaunchReuseWitnesses,
): Promise<EdgeResult<PreparedWorktree>> {
  if (request.inspectNamedOccupantOnly && (!request.launchIntent || request.launchIntent.taskId || request.taskId
    || request.worktreeSelector || request.worktreeName !== request.launchIntent.worktreeName
    || request.launchIntent.pendingMutation || request.launchIntent.request)) {
    return worktreeContinue('launch_worktree_preflight_invalid');
  }
  if (Boolean(request.worktreeSelector) === Boolean(request.worktreeName)) return {
    status: 'continue', cause: 'worktree_input_invalid', actor: 'orchestrator', evidence: {},
    nextAction: { kind: 'reconcile_worktree_setup', note: 'provide exactly one --worktree or --worktree-name' },
  };

  if (request.primaryReuseRoot) {
    if (!isAbsolute(request.primaryReuseRoot) || request.managerRefresh || request.providerTopLevel
      || request.worktreeSelector !== `path:${request.primaryReuseRoot}` || request.worktreeName) {
      return worktreeContinue('merge_primary_checkout_selector_invalid', {},
        'Use the canonical merge launch on the selected primary checkout, never a new worktree');
    }
    const shown = resultRecord(envelope(await execute([
      'orca', 'worktree', 'show', '--worktree', request.worktreeSelector, '--json',
    ])));
    const worktree = shown && record(shown.worktree) ? shown.worktree : null;
    const id = text(worktree?.id);
    const path = text(worktree?.path);
    if (!id || !isAbsolute(path) || resolve(path) !== resolve(request.primaryReuseRoot)) {
      return worktreeContinue('merge_primary_checkout_unproven', {},
        'Reconcile the selected primary checkout with the Orca worktree identity before launching the merge agent');
    }
    return {
      status: 'ok',
      value: { id, selector: `id:${id}`, path, setupWitness: 'proven_reuse' },
      evidence: { worktreeId: id, worktreePath: path },
    };
  }

  if (request.recoverPreparedWorktree && request.launchIntent?.worktreePath && !request.reuseAssignment) {
    const observedPath = request.launchIntent.worktreePath;
    const selector = request.worktreeSelector ?? `path:${observedPath}`;
    const shown = resultRecord(envelope(await execute([
      'orca', 'worktree', 'show', '--worktree', selector, '--json',
    ])));
    const tree = shown && record(shown.worktree) ? shown.worktree : null;
    const id = text(tree?.id);
    const path = text(tree?.path);
    if (!id || !isAbsolute(path) || resolve(path) !== resolve(observedPath)) return worktreeContinue('launch_worktree_identity_changed',
      { worktreePath: observedPath }, 'Reconcile the recorded native workspace; never allocate a replacement.');
    return reuseTerminalOwnedWorktree({ ...request, worktreeSelector: selector }, id, path, execute, witnesses);
  }

  if (request.worktreeSelector) {
    const shown = resultRecord(envelope(await execute([
      'orca', 'worktree', 'show', '--worktree', request.worktreeSelector, '--json',
    ])));
    const worktree = shown && record(shown.worktree) ? shown.worktree : null;
    const id = text(worktree?.id);
    const path = text(worktree?.path);
    if (!id || !path) return worktreeContinue('worktree_prepare_failed_or_unknown');
    if (request.authorFirstPlacement) return placeAuthorOnCleanWorktree(request, id, path, execute);
    if (!request.managerRefresh || request.reuseAssignment) {
      // An explicitly bound, quiescent manager restoration must preserve dirty
      // HEAD/tracked/untracked bytes, not enter the clean-only refresh path.
      const reused = await reuseTerminalOwnedWorktree(request, id, path, execute);
      const pr = request.authorPr;
      if (pr && reused.status === 'ok'
        && (reused.evidence?.branch !== pr.branch || reused.evidence?.head !== pr.head)) {
        return worktreeContinue('author_pr_local_placement_mismatch', {
          worktreeId: id, branch: text(reused.evidence?.branch), head: text(reused.evidence?.head),
          prNumber: pr.prNumber, prBranch: pr.branch, prHead: pr.head,
        }, authorPrPlacementNote(pr));
      }
      return reused;
    }
    return refreshManagerWorktree(request, id, path, execute);
  }

  const selectedDefaultBranch = managerDefaultBranch(request);
  const branch = freshWorktreeRemoteBranch(request);
  if (branch.status !== 'ok') return branch;
  const remotePrBranch = branch.value;

  const repository = request.repository.trim().toLowerCase();
  const listed = resultRecord(envelope(await execute([
    'orca', 'repo', 'list', '--json',
  ])));
  const repos = listed?.repos;
  const repositoryResolutionNote = 'reconcile the exact registered Orca repository for the validated GitHub owner/repo before creating a fresh worktree';
  if (!Array.isArray(repos) || repos.some((repo) => !record(repo))) {
    return worktreeContinue('worktree_repository_resolution_malformed', { repository }, repositoryResolutionNote);
  }
  if (!githubRepositoryPath(request.repository, false)) {
    return worktreeContinue('worktree_repository_resolution_malformed', { repository }, repositoryResolutionNote);
  }
  const matches: Array<{ readonly id: string; readonly path: string }> = [];
  for (const repo of repos) {
    const entry = repo as Record<string, unknown>;
    const id = text(entry.id);
    const registeredPath = typeof entry.path === 'string' ? entry.path : '';
    if (!/^[a-z0-9][a-z0-9._-]*$/iu.test(id) || !registeredPath.trim() || !isAbsolute(registeredPath)) continue;
    if (entry.kind !== undefined && entry.kind !== null && entry.kind !== 'git') continue;
    if (entry.executionHostId !== undefined && entry.executionHostId !== null && entry.executionHostId !== 'local') continue;
    if (entry.connectionId !== undefined && entry.connectionId !== null && entry.connectionId !== '') continue;

    try {
      const root = await execute(['git', 'rev-parse', '--show-toplevel'], undefined, undefined, registeredPath);
      if (!root.ok || !isAbsolute(text(root.stdout)) || resolve(text(root.stdout)) !== resolve(registeredPath)) continue;
      const origin = await execute(['git', 'remote', 'get-url', 'origin'], undefined, undefined, registeredPath);
      if (origin.ok && matchesGithubRepository(origin.stdout, request.repository)) matches.push({ id, path: registeredPath });
    } catch {
      // A failed local inspection cannot authorize this registered candidate.
    }
  }
  if (matches.length === 0) {
    return worktreeContinue('worktree_repository_resolution_absent', { repository, matchCount: 0 }, repositoryResolutionNote);
  }
  if (matches.length !== 1) {
    return worktreeContinue('worktree_repository_resolution_ambiguous', { repository, matchCount: matches.length }, repositoryResolutionNote);
  }
  const repositoryId = matches[0]!.id;
  const repositoryRoot = matches[0]!.path;
  // Native prune is repository-wide, not target-specific. On normal fresh
  // starts it must not silently delete another temporarily unavailable
  // worktree's Git-admin record (including its local guard configuration).
  const registry = await execute(['git', 'worktree', 'list', '--porcelain'], undefined, undefined, repositoryRoot);
  const registryRepair = 'inspect git worktree list --porcelain and the exact missing checkout/mount; lock retained worktrees and run a reviewed native git worktree prune only for disposable entries, then retry without cleaning dirty bytes';
  if (!registry.ok) return worktreeContinue('worktree_registry_inspect_failed',
    { selectedRepository: repository, registeredRoot: repositoryRoot }, registryRepair);
  let registrations: ReturnType<typeof parseGitWorktreePorcelain>;
  try { registrations = parseGitWorktreePorcelain(registry.stdout); }
  catch { return worktreeContinue('worktree_registry_inspect_malformed',
    { selectedRepository: repository, registeredRoot: repositoryRoot }, registryRepair); }
  if (!registrations.some((entry) => resolve(entry.path) === resolve(repositoryRoot) && !entry.prunable)) {
    return worktreeContinue('worktree_registry_root_unproven',
      { selectedRepository: repository, registeredRoot: repositoryRoot }, registryRepair);
  }
  const replayWorktreeRequest = request.launchIntent?.request?.mutation === 'worktree-create'
    ? request.launchIntent.request.id : undefined;
  if (request.launchIntent && request.worktreeName) {
    const derived = request.worktreeName;
    const occupied = registrations.filter((entry) => {
      const name = basename(entry.path);
      return name === derived || (name.startsWith(derived + '-') && /^\d+$/u.test(name.slice(derived.length + 1)));
    });
    const denied = () => worktreeContinue('launch_worktree_occupied',
      { worktreePaths: occupied.map((entry) => entry.path) },
      'Reconcile the exact existing worktree and native Task ownership. Finish merge cleanup or remove an abandoned workspace through the authorized flow; never allocate a suffixed replacement.');
    if (occupied.length) {
      if (occupied.length !== 1 || basename(occupied[0]!.path) !== derived || occupied[0]!.prunable) return denied();
      if (request.launchIntent.worktreePath && resolve(request.launchIntent.worktreePath) !== resolve(occupied[0]!.path)) return denied();
      if (!replayWorktreeRequest) {
        if (!witnesses) return denied();
        const actualPath = occupied[0]!.path;
        const selector = `path:${actualPath}`;
        const shown = resultRecord(envelope(await execute(['orca', 'worktree', 'show', '--worktree', selector, '--json'])));
        const tree = shown && record(shown.worktree) ? shown.worktree : null;
        const id = text(tree?.id);
        const path = text(tree?.path);
        if (!id || !isAbsolute(path) || resolve(path) !== resolve(actualPath)) return denied();
        const selected = await reuseTerminalOwnedWorktree({ ...request, worktreeSelector: selector }, id, path, execute, witnesses);
        if (selected.status !== 'ok') return selected;
        // The PR-branch route still requires the exact fetched PR head.
        if (remotePrBranch && !request.inspectNamedOccupantOnly) {
          const pr = await resolveFreshPrRemoteHead(request, remotePrBranch, repositoryRoot, execute);
          if (pr.status !== 'ok') return pr;
          if (selected.evidence?.branch !== pr.value.branch || selected.evidence?.head !== pr.value.head) return denied();
        }
        return selected;
      }
    } else if (!replayWorktreeRequest && (request.launchIntent.worktreePath || request.recoverWorktreeMutation)) {
      return worktreeContinue('launch_worktree_identity_changed', { worktreePath: request.launchIntent.worktreePath },
        'The observed worktree is missing from the registry; reconcile the same native placement before allocating.');
    }
  }
  // This result is only consumed as read-only admission, never as a prepared workspace.
  if (request.inspectNamedOccupantOnly) return { status: 'ok', value: {
    selector: 'new-top-level', repositorySelector: `id:${repositoryId}`, setupWitness: 'provider_top_level',
  } };
  const stale = registrations.filter((entry) => entry.prunable);
  const selectedStale = request.worktreeName
    ? stale.filter((entry) => basename(entry.path) === request.worktreeName)
    : [];
  if (selectedStale.length > 0) {
    const candidate = selectedStale.length === 1 ? selectedStale[0] : null;
    // Native prune is repository-wide. Skip unrelated prunable registrations;
    // only the exact selected name may trigger prune, and only when it is the
    // sole prunable entry and Git's dry-run proves that isolated effect.
    const matching = candidate && stale.length === 1
      && resolve(candidate.path) !== resolve(repositoryRoot)
      && existsSync(dirname(candidate.path)) && !existsSync(candidate.path);
    if (!matching) return worktreeContinue('worktree_registry_prune_ambiguous',
      { selectedRepository: repository, prunableCount: stale.length }, registryRepair);
    const preview = await execute(['git', 'worktree', 'prune', '--dry-run', '--verbose', '--expire=now'],
      undefined, undefined, repositoryRoot);
    const lines = [preview.stdout, preview.stderr].join('\n').split(/\r?\n/u)
      .map((line) => line.trim()).filter(Boolean);
    // Git prints the admin registration name, not the missing path. If its
    // exact planned effect cannot be tied to the operator-selected name,
    // leave every registration untouched for native manual inspection.
    if (!preview.ok || lines.length !== 1
      || !lines[0]!.startsWith(`Removing worktrees/${request.worktreeName}:`)) {
      return worktreeContinue('worktree_registry_prune_ambiguous',
        { selectedRepository: repository, prunableCount: stale.length }, registryRepair);
    }
    const pruned = await execute(['git', 'worktree', 'prune', '--expire=now'],
      undefined, undefined, repositoryRoot);
    if (!pruned.ok) return worktreeContinue('worktree_registry_prune_failed',
      { selectedRepository: repository, registeredRoot: repositoryRoot }, registryRepair);
  }
  // The ordinary fresh path still uses origin/<default>. The exceptional PR
  // path must positively identify the only Issue-closing PR and fetched SHA
  // before invoking the native worktree-create mutation.
  const prBase = remotePrBranch
    ? await resolveFreshPrRemoteHead(request, remotePrBranch, repositoryRoot, execute)
    : null;
  if (prBase && prBase.status !== 'ok') return prBase;
  if (request.providerTopLevel) {
    return {
      status: 'ok',
      value: { selector: 'new-top-level', repositorySelector: `id:${repositoryId}`, setupWitness: 'provider_top_level' },
      evidence: { repository, repositorySelector: `id:${repositoryId}` },
    };
  }

  if (request.beforeWorktreeCreate) {
    const pending = await request.beforeWorktreeCreate();
    if (pending.status !== 'ok') return pending;
  }
  const creationEnvelope = envelope(await execute([
    'orca', 'worktree', 'create', '--repo', `id:${repositoryId}`, '--name', request.worktreeName!,
    ...(request.baseBranch ? ['--base-branch', request.baseBranch] : []),
    ...(request.issueNumber ? ['--issue', String(request.issueNumber)] : ['--no-parent']),
    '--setup', 'run', ...(replayWorktreeRequest ? ['--retry-request', replayWorktreeRequest] : []), '--json',
  ], 120_000));
  const created = resultRecord(creationEnvelope);
  const worktree = created && record(created.worktree) ? created.worktree : null;
  const id = text(worktree?.id);
  const path = text(worktree?.path);
  if (!id || !path) {
    const requestId = mutationRequestId(creationEnvelope);
    return worktreeContinue('worktree_prepare_failed_or_unknown', requestId ? { requestId } : {});
  }

  const baseEvidence = { worktreeId: id, worktreePath: path };
  if (request.launchIntent) {
    const shown = resultRecord(envelope(await execute(['orca', 'worktree', 'show', '--worktree', `id:${id}`, '--json'])));
    const observed = shown && record(shown.worktree) ? shown.worktree : null;
    if (!isAbsolute(path) || text(observed?.id) !== id || text(observed?.path) !== path
      || basename(path) !== request.launchIntent.worktreeName
      || (request.launchIntent.worktreePath && resolve(request.launchIntent.worktreePath) !== resolve(path))) {
      return worktreeContinue('launch_worktree_readback_unverified', { worktreeId: id, candidateWorktreePath: path },
        'Reconcile the exact native worktree creation receipt and observed path; never allocate another name.');
    }
    if (replayWorktreeRequest) {
      const unowned = await observeLaunchWorkspaceUnowned(path, execute);
      if (unowned.status !== 'ok') return worktreeContinue(unowned.cause, baseEvidence,
        'Reconcile the exact native Dispatch ownership of the replayed workspace before terminal admission.');
    }
  }
  const freshReady = async (
    setupEvidence: Readonly<Record<string, unknown>>,
  ): Promise<EdgeResult<PreparedWorktree>> => {
    if (prBase?.status === 'ok') {
      const identity = await observeManagerWorktreeIdentity(request, id, path, execute);
      if (identity.status !== 'ok') return identity;
      const localHead = await execute(['git', 'rev-parse', '--verify', 'HEAD^{commit}'], undefined, undefined, path);
      const remoteHead = await execute(['git', 'rev-parse', '--verify',
        `refs/remotes/origin/${prBase.value.branch}^{commit}`], undefined, undefined, repositoryRoot);
      const finalPr = githubJson(await execute([
        'gh', 'pr', 'view', String(prBase.value.prNumber), '--repo', request.repository,
        '--json', 'baseRefName,body,headRefName,headRefOid,headRepository,number,state',
      ], undefined, undefined, repositoryRoot));
      if (!localHead.ok || text(localHead.stdout) !== prBase.value.head
        || !remoteHead.ok || text(remoteHead.stdout) !== prBase.value.head
        || !matchesFreshPrHead(finalPr, request, prBase.value)) {
        return worktreeContinue('fresh_pr_head_changed_or_unproven',
          { ...baseEvidence, prNumber: prBase.value.prNumber },
          'do not start on an arbitrary local alias or stale PR head; preserve the created worktree unchanged');
      }
    }
    if (request.managerRefresh) {
      const identity = await observeManagerWorktreeIdentity(request, id, path, execute);
      if (identity.status !== 'ok') return identity;
      const freshStatus = await execute(['git', 'status', '--porcelain=v1', '--untracked-files=all'],
        undefined, undefined, path);
      if (!freshStatus.ok) return worktreeContinue('manager_worktree_status_unavailable', baseEvidence);
      if (freshStatus.stdout.trim()) return worktreeContinue('manager_worktree_dirty', baseEvidence,
        'keep newly created manager worktree bytes unchanged and refuse launch until setup leaves it clean');
      // Clean same-invocation placement: the seed is the verified PR head, or HEAD only when it equals the fetched selected-default tip.
      const placedHead = text((await execute(['git', 'rev-parse', '--verify', 'HEAD^{commit}'], undefined, undefined, path)).stdout);
      const defaultTip = text((await execute(['git', 'rev-parse', '--verify', '--quiet',
        `refs/remotes/origin/${selectedDefaultBranch}^{commit}`], undefined, undefined, path)).stdout);
      const placementSeedOid = /^[0-9a-f]{40}$/iu.test(placedHead)
        && (prBase?.status === 'ok' ? placedHead === prBase.value.head : placedHead === defaultTip) ? placedHead : '';
      return {
        status: 'ok',
        value: { id, selector: `id:${id}`, path, setupWitness: 'same_invocation_complete',
          ...(placementSeedOid ? { placementSeedOid } : {}) },
        evidence: { ...baseEvidence, ...setupEvidence, branch: identity.value.branch },
      };
    }
    const freshStatus = await execute(['git', 'status', '--porcelain=v1', '--untracked-files=all'],
      undefined, undefined, path);
    if (!freshStatus.ok) return worktreeContinue('worktree_fresh_status_unavailable', baseEvidence);
    if (freshStatus.stdout.trim()) return worktreeContinue('worktree_fresh_dirty', baseEvidence,
      'preserve newly created worktree bytes; clean fresh setup is required before launch');
    return {
      status: 'ok',
      value: { id, selector: `id:${id}`, path, setupWitness: 'same_invocation_complete' },
      evidence: { ...baseEvidence, ...setupEvidence },
    };
  };
  const setup = created && record(created.setupReceipt) ? created.setupReceipt : null;
  if (!setup) return freshReady({ setupState: 'not_configured' });
  if (text(setup.requested) !== 'run' && text(setup.requested) !== 'skip') {
    return worktreeContinue('worktree_setup_receipt_unavailable', baseEvidence);
  }

  const state = text(setup.state);
  if (state === 'not_configured' && setup.hookFound === false) {
    return freshReady({ setupState: state });
  }
  if (state !== 'running' || setup.hookFound !== true) {
    return worktreeContinue(`worktree_setup_${state || 'unknown'}`, { ...baseEvidence, setupState: state || 'unknown' });
  }

  const terminalHandle = text(setup.terminalHandle);
  if (!terminalHandle) return worktreeContinue('worktree_setup_terminal_missing', { ...baseEvidence, setupState: state });
  const waited = resultRecord(envelope(await execute([
    'orca', 'terminal', 'wait', '--terminal', terminalHandle, '--for', 'exit', '--timeout-ms', '120000', '--json',
  ], 130_000)));
  const wait = waited && record(waited.wait) ? waited.wait : null;
  const exitCode = typeof wait?.exitCode === 'number' && Number.isFinite(wait.exitCode) ? wait.exitCode : null;
  if (!wait || text(wait.handle) !== terminalHandle || wait.satisfied !== true || text(wait.status) !== 'exited' || exitCode !== 0) {
    return worktreeContinue('worktree_setup_wait_not_successful', {
      ...baseEvidence,
      setupState: state,
      setupTerminalHandle: terminalHandle,
      waitStatus: text(wait?.status) || 'unknown',
      exitCode,
    });
  }
  return freshReady({ setupState: 'completed', setupTerminalHandle: terminalHandle });
}

/** Complete bounded native census; unknown is never an empty inventory. */
async function readLaunchWorkerRows(read: (args: readonly string[]) => Promise<Record<string, unknown> | null>): Promise<readonly Record<string, unknown>[] | null> {
  const rows: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await read(['orchestration', 'worker-list', ...(cursor ? ['--cursor', cursor] : []), '--full', '--json']);
    if (!page || !record(page.page) || typeof page.page.hasMore !== 'boolean'
      || !Array.isArray(page.workers) || page.workers.some((row) => !record(row)
        || !text(row.taskId) || !text(row.dispatchId) || !text(row.dispatchStatus))) return null;
    rows.push(...page.workers);
    if (rows.length > 10000) return null;
    if (!page.page.hasMore) break;
    cursor = text(page.page.nextCursor);
    if (!cursor || seen.has(cursor) || seen.size >= 100) return null;
    seen.add(cursor);
  }
  if (new Set(rows.map((row) => text(row.dispatchId))).size !== rows.length) return null;
  return rows;
}

export async function observeLaunchWorkspaceUnowned(
  path: string, execute: ChildExecutor, retry?: { readonly terminalId: string; readonly taskId: string },
): Promise<EdgeResult<true>> {
  const read = async (args: readonly string[]) => {
    const result = await execute(['orca', ...args]);
    return result.ok ? resultRecord(envelope(result)) : null;
  };
  const denied = (cause: string) => worktreeContinue<true>(cause, { worktreePath: path },
    retry
      ? 'Read the exact Task/Dispatch and pane census; preserve the admitted placement and do not create, start or stop a worker.'
      : 'Reconcile the complete native worker census and actual workspace; finish merge cleanup or remove the abandoned worktree before retry.');
  const rows = await readLaunchWorkerRows(read);
  if (!rows) return denied('launch_worker_census_unavailable');
  for (const row of rows) {
    if (TERMINAL_DISPATCH_STATES.includes(text(row.dispatchStatus).toLowerCase())) continue;
    if (retry && (row.taskId === retry.taskId || row.agentTerminalHandle === retry.terminalId)) return denied('launch_retry_placement_bound');
    const shown = await read(['orchestration', 'worker-show', '--dispatch', text(row.dispatchId), '--full', '--json']);
    if (!record(shown?.dispatch) || shown.dispatch.id !== row.dispatchId || (shown.dispatch.taskId ?? shown.dispatch.task_id) !== row.taskId
      || !record(shown.terminal) || !isAbsolute(text(shown.terminal.worktreePath))) return denied('launch_worker_census_unavailable');
    if (retry && (!text(shown.terminal.handle) || shown.terminal.handle === retry.terminalId)) {
      return denied(text(shown.terminal.handle) ? 'launch_retry_placement_bound' : 'launch_worker_census_unavailable');
    }
    if (resolve(text(shown.terminal.worktreePath)) === resolve(path)) return denied('launch_worktree_owned');
  }
  return { status: 'ok', value: true };
}

/** The same paginated worker-list / exact worker-show join used by fleet
 * observation, but scoped to recovery of one owned launch (no effects). */
export async function observeRecoveredLaunchWithOrca(
  intent: WorkerLaunchIntent, dispatchId: string, runId: string | undefined, selector: string | undefined,
  adapter: RuntimeAdapter, execute: ChildExecutor,
): Promise<EdgeResult<{ readonly worker: RuntimeWorker; readonly worktree: RestoreWorktreeIdentity }>> {
  const refuse = (cause: string, evidence: Readonly<Record<string, unknown>> = {}): Extract<EdgeResult<never>, { status: 'continue' }> => ({
    status: 'continue', cause, actor: 'provider', evidence: { taskId: intent.taskId, dispatchId, ...evidence },
    nextAction: { kind: 'reconcile_dispatch', note: 'Reconcile this exact Task/Dispatch and observed workspace with the native worker census; preserve the claim and allocate nothing.' },
  });
  const read = async (args: readonly string[]) => {
    const result = await execute(['orca', ...args]);
    return result.ok ? resultRecord(envelope(result)) : null;
  };
  const rows = await readLaunchWorkerRows(read);
  if (!rows) return refuse('launch_worker_census_unavailable');
  const live = rows.filter((row) => !TERMINAL_DISPATCH_STATES.includes(text(row.dispatchStatus).toLowerCase()));
  const candidates = live.filter((row) => row.taskId === intent.taskId);
  if (candidates.length !== 1 || candidates[0]?.dispatchId !== dispatchId) {
    return refuse('launch_worker_identity_ambiguous', { candidateDispatchIds: candidates.map((row) => row.dispatchId) });
  }
  const current = await read(['orchestration', 'dispatch-show', '--task', intent.taskId!, '--full', '--json']);
  if (!record(current?.dispatch) || current.dispatch.id !== dispatchId
    || ((current.dispatch.taskId ?? current.dispatch.task_id) !== undefined && (current.dispatch.taskId ?? current.dispatch.task_id) !== intent.taskId)) return refuse('launch_identity_changed');
  const shown = await read(['orchestration', 'worker-show', '--dispatch', dispatchId, '--full', '--json']);
  const dispatch = shown && record(shown.dispatch) ? shown.dispatch : null;
  const terminal = shown && record(shown.terminal) ? shown.terminal : null;
  const observed = shown && record(shown.observation) ? shown.observation : null;
  const path = text(terminal?.worktreePath);
  const handle = text(terminal?.handle);
  const generation = text(terminal?.incarnationId);
  if (!dispatch || dispatch.id !== dispatchId || (dispatch.taskId ?? dispatch.task_id) !== intent.taskId
    || (runId && (dispatch.runId ?? dispatch.run_id) !== runId)
    || dispatch.status !== candidates[0]!.dispatchStatus
    || current.dispatch.status !== dispatch.status
    || observed?.exactWorker !== true || !['live', 'running'].includes(text(observed.status))
    || !handle || !generation || !isAbsolute(path)
    || candidates[0]!.agentTerminalHandle !== handle
    || (intent.worktreePath ? resolve(intent.worktreePath) !== resolve(path) : basename(path) !== intent.worktreeName)
    || (intent.startPlacement && (intent.startPlacement.terminalId !== handle || intent.startPlacement.terminalGeneration !== generation))) {
    return refuse('launch_worker_identity_unproven', { worktreePath: path });
  }
  const selected = await read(['worktree', 'show', '--worktree', selector ?? `path:${path}`, '--json']);
  const tree = selected && record(selected.worktree) ? selected.worktree : null;
  const id = text(tree?.id);
  if (!id || text(tree?.path) !== path || (intent.providerRetry && id !== intent.providerRetry.worktreeId)) return refuse('launch_worktree_identity_unproven', { worktreePath: path });
  const ownership = await observeManagerWorktreeIdentity({ repository: intent.repository, issueNumber: intent.issueNumber,
    taskId: intent.taskId!, worktreeSelector: `id:${id}` }, id, path, execute, false);
  if (ownership.status !== 'ok') return ownership;
  // Check all live native dispatches, not just assignment rows. Unknown
  // workspace evidence on another live unit is not proof of non-ownership.
  for (const row of live) {
    if (row.dispatchId === dispatchId) continue;
    const other = await read(['orchestration', 'worker-show', '--dispatch', text(row.dispatchId), '--full', '--json']);
    if (!record(other?.dispatch) || other.dispatch.id !== row.dispatchId
      || (other.dispatch.taskId ?? other.dispatch.task_id) !== row.taskId || !record(other.terminal)
      || !isAbsolute(text(other.terminal.worktreePath))) return refuse('launch_worker_census_unavailable');
    if (resolve(text(other.terminal.worktreePath)) === resolve(path)) {
      return refuse('launch_worktree_owned', { worktreePath: path, conflictingTaskId: row.taskId, conflictingDispatchId: row.dispatchId });
    }
  }
  const lifecycleAdapter = adapter as RuntimeAdapter & { observeAssignmentLifecycle?: (
    input: { readonly provider: string; readonly bindingKey: string }, options?: RuntimeCallOptions
  ) => RuntimeResult<RuntimeAssignmentLifecycleObservation> };
  const lifecycle = lifecycleAdapter.observeAssignmentLifecycle?.({ provider: adapter.id, bindingKey: dispatchId });
  if (lifecycle?.status !== 'ok' || lifecycle.value.kind !== 'active'
    || lifecycle.value.worker.identity.runtime !== adapter.id
    || lifecycle.value.worker.identity.id !== handle || lifecycle.value.worker.identity.generation !== generation
    || lifecycle.value.worker.workspacePath !== path) return refuse('launch_recovered_binding_unverified');
  return { status: 'ok', value: { worker: lifecycle.value.worker, worktree: { id, path } } };
}

/** Recover the producer-proven predecessor route, never infer it from the selected new profile. */
export async function prepareOwnedExactRetryWithOrca(
  assignment: WorkerAssignmentRecord, intent: WorkerLaunchIntent, runId: string | undefined,
  selector: string | undefined, stillCurrent: () => boolean,
  quiescence: (path: string, admittedPlacement?: AdmittedRetryPlacement) => Promise<EdgeResult<true>>, execute: ChildExecutor,
  protectPredecessor?: (path: string) => Promise<EdgeResult<true>>,
): Promise<EdgeResult<RestoreWorktreeIdentity & { readonly route: WorkerStartMode }>> {
  const refusal = (cause: string, evidence: Readonly<Record<string, unknown>> = {}): Extract<EdgeResult<never>, { status: 'continue' }> => ({
    status: 'continue', cause, actor: 'provider', evidence: { taskId: assignment.taskId, dispatchId: assignment.bindingKey, ...evidence },
    nextAction: { kind: 'reconcile_dispatch', note: 'Reconcile the exact same Task, predecessor and observed workspace; never allocate a replacement Task or worktree.' },
  });
  const read = async (args: readonly string[]) => {
    const result = await execute(['orca', ...args]);
    return result.ok ? resultRecord(envelope(result)) : null;
  };
  if (!stillCurrent() || assignment.taskId !== intent.taskId || assignment.projectId !== intent.projectId
    || assignment.repository !== intent.repository || assignment.issueNumber !== intent.issueNumber
    || assignment.role !== intent.role || assignment.kind !== 'local' || assignment.provider !== 'orca') return refusal('assignment_stale');
  const selected = await read(['orchestration', 'dispatch-show', '--task', assignment.taskId, '--full', '--json']);
  const dispatch = selected && record(selected.dispatch) ? selected.dispatch : null;
  const shown = await read(['orchestration', 'worker-show', '--dispatch', assignment.bindingKey, '--full', '--json']);
  const observedDispatch = shown && record(shown.dispatch) ? shown.dispatch : null;
  const resource = shown && record(shown.terminalResource) ? shown.terminalResource : null;
  const worker = shown && record(shown.worker) ? shown.worker : null;
  const observation = shown && record(shown.observation) ? shown.observation : null;
  const terminal = shown && record(shown.terminal) ? shown.terminal : null;
  const state = text(dispatch?.status).toLowerCase();
  const nativeRun = text(dispatch?.runId ?? dispatch?.run_id ?? observedDispatch?.runId ?? observedDispatch?.run_id);
  const selectedRun = runId ?? nativeRun;
  if (dispatch?.id !== assignment.bindingKey || ((dispatch.taskId ?? dispatch.task_id) !== undefined && (dispatch.taskId ?? dispatch.task_id) !== assignment.taskId)
    || !observedDispatch || (observedDispatch.id !== undefined && observedDispatch.id !== assignment.bindingKey)
    || ((observedDispatch.taskId ?? observedDispatch.task_id) !== undefined && (observedDispatch.taskId ?? observedDispatch.task_id) !== assignment.taskId)
    || text(observedDispatch.status).toLowerCase() !== state || !selectedRun || (nativeRun && nativeRun !== selectedRun)
    || (intent.runId && intent.runId !== selectedRun)
    || ['done', 'completed', 'succeeded'].includes(state)) return refusal('launch_retry_predecessor_unproven');
  const route = ownedPredecessorRoute(worker, resource, assignment.bindingKey);
  if (!route || !resource || !text(resource.worktreeId)
    || (worker?.worktree_id !== undefined && worker.worktree_id !== resource.worktreeId)
    || (worker?.agent_terminal_handle !== undefined && worker.agent_terminal_handle !== resource.terminalHandle)) {
    return refusal('launch_retry_route_unproven');
  }
  const treeResult = await read(['worktree', 'show', '--worktree', selector ?? `id:${resource.worktreeId}`, '--json']);
  const tree = treeResult && record(treeResult.worktree) ? treeResult.worktree : null;
  const path = text(tree?.path);
  const id = text(tree?.id);
  if (id !== resource.worktreeId || !isAbsolute(path)
    || (intent.worktreePath && resolve(intent.worktreePath) !== resolve(path))
    || (!selector && !intent.worktreePath && basename(path) !== intent.worktreeName)) return refusal('launch_retry_workspace_unproven');
  const identity = await observeManagerWorktreeIdentity({ repository: intent.repository, issueNumber: intent.issueNumber,
    taskId: assignment.taskId, worktreeSelector: `id:${id}` }, id, path, execute, false);
  if (identity.status !== 'ok') return identity;
  const taskState = async (): Promise<string> => {
    const listed = await read(['orchestration', 'task-list', '--run', selectedRun, '--full', '--json']);
    const exposedRun = listed && record(listed.run) ? text(listed.run.id) : text(listed?.runId);
    const rows = listed?.tasks;
    if (!listed || (exposedRun && exposedRun !== selectedRun) || listed.truncated === true
      || (listed.page !== undefined && (!record(listed.page) || listed.page.hasMore !== false))
      || !Array.isArray(rows) || (listed.totalCount !== undefined && listed.totalCount !== rows.length)
      || rows.some(row => !record(row) || !text(row.id) || !text(row.status))) return '';
    const matches = rows.filter(row => row.id === assignment.taskId);
    return matches.length === 1 ? text(matches[0].status).toLowerCase() : '';
  };
  const status = await taskState();
  const terminalDispatch = ['failed', 'abandoned', 'cancelled'].includes(state);
  const absent = observation?.exactWorker === false && ['missing', 'terminal_missing'].includes(text(observation.status).toLowerCase()) && shown?.terminal === null;
  if (status !== 'failed' && (!['ready', 'dispatched', 'blocked'].includes(status) || (!terminalDispatch && !absent))) {
    return refusal('launch_retry_task_state_unsupported', { taskStatus: status, dispatchStatus: state });
  }
  const live = observation?.exactWorker === true && ['live', 'running'].includes(text(observation.status).toLowerCase());
  if (route === 'exact_terminal_worktree' && intent.startPlacement
    && (!terminalDispatch || live || status !== 'failed')) return refusal('launch_retry_placement_unproven');
  // The supported Task/route/workspace is established. Persist the exact
  // predecessor under the store lock before any stop, abandon or cancellation.
  if (protectPredecessor) {
    const protectedPredecessor = await protectPredecessor(path);
    if (protectedPredecessor.status !== 'ok') return protectedPredecessor;
  }
  if (!stillCurrent()) return refusal('assignment_stale');
  if (live) {
    if (!text(resource.terminalHandle) || !terminal || terminal.handle !== resource.terminalHandle
      || !text(terminal.incarnationId) || text(terminal.worktreePath) !== path || !stillCurrent()) {
      return refusal('launch_retry_live_predecessor_unproven');
    }
    const stopped = await execute(['orca', 'orchestration', 'worker-stop', '--dispatch', assignment.bindingKey, '--json']);
    const stopEnvelope = envelope(stopped);
    if (!stopped.ok || stopEnvelope?.ok !== true) return refusal('launch_retry_stop_refused', { nativeError: stopEnvelope?.error });
  }
  // A missing worker on a nonterminal Dispatch is not a zero census. Prove
  // quiescence before abandoning the exact remaining Dispatch, then read back.
  if (!live && !absent && !(observation?.exactWorker === true && observation.status === 'exited' && terminal?.orphaned === true)) {
    return refusal('launch_retry_predecessor_not_gone');
  }
  const quiet = await quiescence(path, route === 'exact_terminal_worktree' && terminalDispatch && !live
    ? admittedRetryPlacement(intent, assignment, { id, path }, stillCurrent) : undefined);
  if (quiet.status !== 'ok') return quiet;
  if (!stillCurrent()) return refusal('assignment_stale');
  if (!terminalDispatch && !live) {
    const abandoned = await execute(['orca', 'orchestration', 'worker-abandon', '--dispatch', assignment.bindingKey, '--json']);
    const abandonEnvelope = envelope(abandoned);
    if (!abandoned.ok || abandonEnvelope?.ok !== true) return refusal('launch_retry_abandon_refused', { nativeError: abandonEnvelope?.error });
  }
  const gone = await readTerminalGoneDispatch(assignment, args => execute(['orca', ...args]));
  if (!gone?.workerAbsent || gone.worktreeId !== id || !['failed', 'abandoned', 'cancelled'].includes(gone.dispatchState)) return refusal('launch_retry_predecessor_not_gone');
  if (!stillCurrent()) return refusal('assignment_stale');
  if (status !== 'failed') {
    const cancelled = await execute(['orca', 'orchestration', 'task-update', '--id', assignment.taskId, '--status', 'failed', '--result', 'cancelled', '--json']);
    const cancelEnvelope = envelope(cancelled);
    if (!cancelled.ok || cancelEnvelope?.ok !== true) return refusal('launch_retry_cancel_refused', { nativeError: cancelEnvelope?.error });
  }
  if (await taskState() !== 'failed' || !stillCurrent()) return refusal('launch_retry_cancel_unverified');
  return { status: 'ok', value: { id, path, route } };
}

/** Native request replay is legal only with the exact original mutation inputs. */
export async function replayOwnedStartWithOrca(intent: WorkerLaunchIntent, execute: ChildExecutor): Promise<EdgeResult<string>> {
  const placement = intent.startPlacement;
  const request = intent.request;
  const refuse = (cause: string, evidence: Readonly<Record<string, unknown>> = {}): Extract<EdgeResult<never>, { status: 'continue' }> => ({
    status: 'continue', cause, actor: 'provider', evidence,
    nextAction: { kind: 'reconcile_dispatch', note: 'Reconcile the same native start request and Task; no replacement launch is authorized.' },
  });
  if (!intent.taskId || (!placement && !intent.providerRetry) || request?.mutation !== 'worker-start') return refuse('launch_start_replay_unavailable');
  const response = await execute(['orca', 'orchestration', 'worker-start', '--task', intent.taskId,
    ...(intent.providerRetry ? ['--retry-of', intent.providerRetry.dispatchId]
      : placement!.retryOf ? ['--retry-of', placement!.retryOf, '--terminal', placement!.terminalId]
      : ['--terminal', placement!.terminalId, '--worktree', placement!.worktreeSelector]), '--retry-request', request.id, '--full', '--json'], 120_000);
  const value = envelope(response);
  const receipt = resultRecord(value);
  if (!response.ok || receipt?.state !== 'ready' || receipt.taskId !== intent.taskId || !text(receipt.dispatchId)) {
    const error = value && record(value.error) ? value.error : null;
    return refuse('launch_start_replay_unverified', { errorCode: text(error?.code), errorMessage: text(error?.message), requestId: request.id });
  }
  return { status: 'ok', value: text(receipt.dispatchId) };
}

function dispatchEdge(value: Record<string, unknown> | null): EdgeResult<DispatchObservation> {
  const result = resultRecord(value);
  if (!result || !Object.hasOwn(result, 'dispatch')) return {
    status: 'continue', cause: 'dispatch_observation_malformed', actor: 'provider', evidence: {},
    nextAction: { kind: 'reconcile_dispatch', note: 'reconcile the exact Task Dispatch through installed Orca authority' },
  };
  if (result.dispatch === null) return { status: 'ok', value: { kind: 'absent' } };
  if (!record(result.dispatch)) return {
    status: 'continue', cause: 'dispatch_observation_malformed', actor: 'provider', evidence: {},
    nextAction: { kind: 'reconcile_dispatch', note: 'reconcile the exact Task Dispatch through installed Orca authority' },
  };
  const id = text(result.dispatch.id);
  const status = text(result.dispatch.status).toLowerCase();
  return {
    status: 'ok',
    value: { kind: 'present', ...(id ? { dispatchId: id } : {}), ...(status ? { status } : {}) },
  };
}

export async function createProductionLaunchDependencies(input: LaunchInput): Promise<LaunchDependencies> {
  const cwd = input.cwd ?? process.cwd();
  const inheritedEnv = overlayExecutorProfileEnv(input.env ?? process.env);
  if (input.projectId && inheritedEnv.OPK_PROJECT_ID?.trim()
    && inheritedEnv.OPK_PROJECT_ID.trim() !== input.projectId) throw new Error('project_selector_mismatch');
  const routedEnv = input.workClass === 'merge' ? withMergeExecutorProfileDefaults(inheritedEnv) : inheritedEnv;
  const executorEnv = executorOverrideEnv(input.workClass, input.executor);
  const env: NodeJS.ProcessEnv = { ...routedEnv, ...executorEnv, ...(input.projectId ? { OPK_PROJECT_ID: input.projectId } : {}) };
  const target = resolveTargetContext({ projectId: input.projectId, env });
  const adapter = await selectRuntimeAdapter({ env: { ...env } }, { cwd, transport: { env: { ...env } } });
  return {
    now: Date.now,
    adapter,
    captureLaunchShells: (worktree) => captureLaunchShells(worktree,
      (args, timeoutMs) => child(args, cwd, env, timeoutMs)),
    cleanupLaunchShells: (worktree, unitTerminalId) => cleanupLaunchShells(worktree, unitTerminalId,
      (args, timeoutMs) => child(args, cwd, env, timeoutMs)),
    readTerminalAttachment: (worktree, terminal) => readTerminalAttachment(worktree, terminal,
      (args, timeoutMs) => child(args, cwd, env, timeoutMs)),
    runSupervisedStart: (start) => runSupervisedWorkerStart({ ...start, env: { ...env, ...(start.env ?? {}), ...executorEnv, OPK_PROJECT_ID: target.projectId } }),
    commandPreflight: () => {
      if (Number(process.versions.node.split('.')[0]) !== SUPPORTED_NODE_MAJOR) return {
        status: 'continue', cause: 'unsupported_node_major', actor: 'operator', evidence: { requiredMajor: SUPPORTED_NODE_MAJOR },
        nextAction: { kind: 'repair_preflight', note: 'run the canonical helper under the Node major declared in scripts/toolchain/node-version.json' },
      };
      const preflight = evaluateCommandRuntimePreflight({ inheritedPath: env.PATH ?? '' });
      return preflight.ok ? { status: 'ok', value: true } : {
        status: 'continue', cause: preflight.reason, actor: 'operator', evidence: { missingTool: preflight.missingTool ?? 'unknown' },
        nextAction: { kind: 'repair_preflight', note: preflight.diagnostic ?? 'repair command-runtime preflight' },
      };
    },
    repositoryPreflight: async (repository) => {
      const remote = await child(['git', 'remote', 'get-url', 'origin'], target.primaryRoot, env);
      if (!remote.ok || !matchesGithubRepository(remote.stdout, repository)) return {
        status: 'continue', cause: 'repository_preflight_mismatch', actor: 'operator', evidence: { repository },
        nextAction: { kind: 'repair_preflight', note: 'repair the selected project card primaryRoot checkout origin before continuing' },
      };
      return { status: 'ok', value: true };
    },
    resolveProfile: (workClass, _inheritedEnv, startMode) => resolveLiveExecutorProfile(
      workClass,
      env,
      startMode,
      (args, timeoutMs, envOverride) => child(args, cwd, env, timeoutMs, envOverride),
      Boolean(input.issueNumber && input.workClass !== 'merge'),
    ),
    observeManagerRun: async (runId) => {
      const args = runId
        ? ['orca', 'orchestration', 'run-show', '--id', runId, '--full', '--json']
        : ['orca', 'orchestration', 'run-current', '--full', '--json'];
      const execution = await child(args, cwd, env);
      const result = execution.ok ? resultRecord(envelope(execution)) : null;
      const run = result && record(result.run) ? result.run : null;
      const observed = text(run?.id);
      const coordinator = text(env.ORCA_TERMINAL_HANDLE);
      return observed && (!runId || observed === runId) && coordinator && text(run?.coordinator_handle) === coordinator
        ? { status: 'ok', value: { runId: observed, coordinatorHandle: coordinator } } : {
        status: 'continue', cause: 'manager_run_observation_unavailable', actor: 'provider', evidence: {},
        nextAction: { kind: 'reconcile_manager_run', note: `reconcile the exact Run ${runId || 'selected by run-current'} and its coordinator with the selected caller terminal before continuing` },
      };
    },
    readMergePr: async (repository, prNumber) => {
      const response = await child(['gh', 'api', `repos/${repository}/pulls/${prNumber}`], cwd, env);
      let data: unknown;
      try { data = response.ok ? JSON.parse(response.stdout) : null; }
      catch { data = null; }
      const pr = record(data) ? data : null;
      const base = pr && record(pr.base) ? pr.base : null;
      const head = pr && record(pr.head) ? pr.head : null;
      const baseRepo = base && record(base.repo) ? base.repo : null;
      const baseRef = text(base?.ref);
      const baseRepository = text(baseRepo?.full_name).toLowerCase();
      const headSha = text(head?.sha).toLowerCase();
      if (!response.ok || pr?.number !== prNumber || text(pr?.state).toLowerCase() !== 'open'
        || baseRepository !== repository || baseRef !== target.defaultBranch
        || !/^[a-f0-9]{40}$/iu.test(headSha)) return {
        status: 'continue', cause: 'merge_pr_rest_binding_unavailable', actor: 'orchestrator',
        evidence: { repository, prNumber, expectedBase: target.defaultBranch },
        nextAction: { kind: 'reconcile_manager_task',
          note: 'Verify the exact OPEN PR, base repository/ref and current 40-hex head through tracked GitHub REST, then rerun the same command' },
      };
      return { status: 'ok', value: { number: prNumber, state: 'open', baseRef, baseRepository, headSha } };
    },
    proveManagerTaskMembership: async (runId, taskId) => {
      const result = resultRecord(envelope(await child([
        'orca', 'orchestration', 'task-list', '--run', runId, '--full', '--json',
      ], cwd, env)));
      if (!result) return {
        status: 'continue', cause: 'manager_task_membership_unavailable', actor: 'provider', evidence: {},
        nextAction: { kind: 'reconcile_manager_task', note: 'reconcile exact Task-to-Run membership through installed Orca authority' },
      };
      const exposedRun = record(result.run) ? text(result.run.id) : text(result.runId);
      if (exposedRun && exposedRun !== runId) return {
        status: 'continue', cause: 'manager_task_membership_wrong_run', actor: 'provider', evidence: {},
        nextAction: { kind: 'reconcile_manager_task', note: 'do not use a Task list scoped to another Run' },
      };
      const matches = (Array.isArray(result.tasks) ? result.tasks : []).filter((item) => record(item) && text(item.id) === taskId);
      return matches.length === 1 ? { status: 'ok', value: { taskId } } : {
        status: 'continue', cause: matches.length ? 'manager_task_membership_ambiguous' : 'manager_task_membership_absent',
        actor: 'manager', evidence: { matchCount: matches.length },
        nextAction: { kind: 'reconcile_manager_task', note: 'prove exactly one requested Task in the exact Run' },
      };
    },
    readManagerBriefTemplate: (name) => readManagerBriefTemplateFromDisk(name),
    readIssueTitle: async (repository, issueNumber) => {
      const issueRead = await child([
        'gh', 'issue', 'view', String(issueNumber), '--repo', repository,
        '--json', 'state,title,body,closedAt',
      ], cwd, env);
      if (!issueRead.ok) return {
        status: 'continue',
        cause: 'manager_issue_title_unavailable',
        actor: 'provider',
        evidence: { repository, issueNumber },
        nextAction: {
          kind: 'reconcile_manager_task',
          note: 'restore the tracked GitHub Issue read before creating a manager Task whose firefighter classification is unknown',
        },
      };
      try {
        const issue: unknown = JSON.parse(issueRead.stdout);
        const title = record(issue) ? text(issue.title) : '';
        if (title) return { status: 'ok', value: title };
      } catch {
        // Structured refusal below owns malformed output.
      }
      return {
        status: 'continue',
        cause: 'manager_issue_title_unavailable',
        actor: 'provider',
        evidence: { repository, issueNumber },
        nextAction: {
          kind: 'reconcile_manager_task',
          note: 'restore the tracked GitHub Issue read before creating a manager Task whose firefighter classification is unknown',
        },
      };
    },
    createManagerTask: (runId, brief, options) => createManagerTaskWithOrca(
      runId, brief, (args, timeoutMs) => child(args, cwd, env, timeoutMs), options,
    ),
    observeKeyedTasks: (runId, taskTitle) => observeKeyedLaunchTasksWithOrca(
      runId, taskTitle, (args, timeoutMs) => child(args, cwd, env, timeoutMs)),

    readCurrentAssignment: (issueNumber) =>
      observeSelectedIssueAssignment(resolveWorkerAssignmentStorePath(target.projectId, env), issueNumber, target.projectId, input.repository),
    assignmentStoreFile: resolveWorkerAssignmentStorePath(target.projectId, env),
    readUnnumberedAssignment: (taskId, dispatchId) =>
      currentWorkerAssignmentByDeliverable(resolveWorkerAssignmentStorePath(target.projectId, env), taskId, dispatchId),
    resolveRestoreWorktree: async (selector) => {
      const result = resultRecord(envelope(await child([
        'orca', 'worktree', 'show', '--worktree', selector, '--json',
      ], cwd, env)));
      const worktree = result && record(result.worktree) ? result.worktree : null;
      const id = text(worktree?.id);
      const path = text(worktree?.path);
      return id && isAbsolute(path) ? { status: 'ok', value: { id, path } } : {
        status: 'continue', cause: 'worktree_restore_selection_unproven', actor: 'provider',
        nextAction: { kind: 'reconcile_worktree_setup',
          note: 'inspect orca worktree show for the exact selected --worktree and retry after reconciliation' },
      };
    },
    observeRestoreQuiescence: (path, admittedPlacement) => observeQuiescentRestoreCensus(adapter, path, undefined, undefined, admittedPlacement),
    observeRetryPlacementUnbound: (path, terminalId, taskId) => observeLaunchWorkspaceUnowned(path,
      (args, timeoutMs, envOverride, childCwd) => child(args, childCwd ?? cwd, envOverride ?? env, timeoutMs), { terminalId, taskId }),
    proveTerminalGone: (assignment) => readTerminalGoneDispatch(assignment,
      (args) => child(['orca', ...args], cwd, env)),
    prepareOwnedExactRetry: (assignment, intent, runId, selector, stillCurrent, protectPredecessor) => prepareOwnedExactRetryWithOrca(
      assignment, intent, runId, selector, stillCurrent, (path, admittedPlacement) => observeQuiescentRestoreCensus(adapter, path, undefined, undefined, admittedPlacement),
      (args, timeoutMs, envOverride, childCwd) => child(args, childCwd ?? cwd, envOverride ?? env, timeoutMs), protectPredecessor),
    observeFreshManagerBase: () => observeFreshManagerBaseWithOrca({
      repository: input.repository, taskId: input.taskId ?? '', managerRefresh: true,
      ...(input.issueNumber ? { issueNumber: input.issueNumber } : {}),
      ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
      defaultBranch: input.defaultBranch ?? target.defaultBranch,
    }, target.primaryRoot,
    (args, timeoutMs, envOverride, childCwd) => child(args, childCwd ?? target.primaryRoot, envOverride ?? env, timeoutMs)),
    ...(input.launchPurpose === 'author' ? {
      observeAuthorPr: () => observeAuthorPrWithOrca({
        repository: input.repository, taskId: input.taskId ?? '',
        ...(input.issueNumber ? { issueNumber: input.issueNumber } : {}),
        defaultBranch: input.defaultBranch ?? target.defaultBranch,
      }, target.primaryRoot,
      (args, timeoutMs, envOverride, childCwd) => child(args, childCwd ?? target.primaryRoot, envOverride ?? env, timeoutMs)),
      observeWorktreeOwners: (selected) => observeWorktreeOwnersWithOrca(
        listCurrentWorkerAssignmentRecords(resolveWorkerAssignmentStorePath(target.projectId, env)),
        selected, (args) => child(['orca', ...args], cwd, env)),
    } : {}),
    replayOwnedStart: (intent) => replayOwnedStartWithOrca(intent, (args, timeoutMs) => child(args, cwd, env, timeoutMs)),
    observeRecoveredLaunch: (intent, dispatchId, runId, selector) => observeRecoveredLaunchWithOrca(
      intent, dispatchId, runId, selector, adapter,
      (args, timeoutMs, envOverride, childCwd) => child(args, childCwd ?? cwd, envOverride ?? env, timeoutMs)),
    observeDispatch: async (taskId) => dispatchEdge(envelope(await child([
      'orca', 'orchestration', 'dispatch-show', '--task', taskId, '--full', '--json',
    ], cwd, env))),
    installManagerPushGuard: (request) => {
      const installed = installManagerPushGuard({
        worktreePath: request.worktreePath,
        defaultBranch: request.defaultBranch,
        endpointMatchesRepository: (url) => matchesGithubRepository(url, request.repository),
        ...(request.placementSeedOid ? { placementSeedOid: request.placementSeedOid } : {}),
      });
      return installed.ok ? { status: 'ok', value: true, evidence: installed.evidence } : {
        status: 'continue', cause: installed.cause, actor: 'operator', evidence: installed.evidence,
        nextAction: { kind: 'reconcile_worktree_setup', note: installed.note },
      };
    },
    restoreClaudeManagerGuard: (worktreePath) => {
      const restored = restoreManagerPushGuardForClaude(worktreePath);
      return restored.ok ? { status: 'ok', value: true, evidence: restored.evidence } : {
        status: 'continue', cause: restored.cause, actor: 'operator', evidence: restored.evidence,
        nextAction: { kind: 'reconcile_worktree_setup', note: restored.note },
      };
    },
    inspectNamedWorktree: (request) => prepareWorktreeWithOrca(
      { ...request, inspectNamedOccupantOnly: true },
      (args, timeoutMs, envOverride, childCwd) => child(args, childCwd ?? cwd, envOverride ?? env, timeoutMs),
      {
        observeOwners: (selected) => observeWorktreeOwnersWithOrca(
          listCurrentWorkerAssignmentRecords(resolveWorkerAssignmentStorePath(target.projectId, env)),
          selected, (args) => child(['orca', ...args], cwd, env)),
        observeQuiescence: (path) => observeQuiescentRestoreCensus(adapter, path),
      },
    ),
    prepareWorktree: async (request) => prepareWorktreeWithOrca(
      input.workClass === 'merge' ? { ...request, primaryReuseRoot: target.primaryRoot } : request,
      (args, timeoutMs, envOverride, childCwd) => child(args, childCwd ?? cwd, envOverride ?? env, timeoutMs),
      {
        observeOwners: (selected) => observeWorktreeOwnersWithOrca(
          listCurrentWorkerAssignmentRecords(resolveWorkerAssignmentStorePath(target.projectId, env)),
          selected, (args) => child(['orca', ...args], cwd, env)),
        observeQuiescence: (path) => observeQuiescentRestoreCensus(adapter, path),
      },
    ),
    finalizeProfile: (profile, worktreePath, resumeSession, dataRoot, launchIds) => finalizeOpenCodeExecutorProfile(profile, worktreePath,
      (args, timeoutMs, envOverride, childCwd) => child(args, childCwd ?? cwd, envOverride ?? env, timeoutMs),
      proveOpenCodeNoWrite, resumeSession, dataRoot !== undefined ? dataRoot : env.XDG_DATA_HOME, launchIds,
      Boolean(input.issueNumber && input.workClass !== 'merge')),
  };
}


/**
 * An operator-visible read-only diagnostic for the already-adopted pack primary.
 * It never calls Orca, prepares a worktree, or starts a supervised Task.
 */
export interface OpenCodePrimaryProbeResult {
  readonly route: 'manager/opencode/exact_terminal_worktree';
  readonly outcome: 'pass' | 'incomplete';
  readonly reason: string;
  readonly elapsed_ms: number;
  readonly cleanup_verified: boolean;
}

export interface OpenCodePrimaryProbeDependencies {
  readonly resolveTarget?: typeof resolveTargetContext;
  readonly resolveProfile?: typeof resolveLiveExecutorProfile;
  readonly finalizeProfile?: typeof finalizeOpenCodeExecutorProfile;
  readonly execute?: ChildExecutor;
  readonly now?: () => number;
  readonly snapshot?: (root: string, env: Readonly<NodeJS.ProcessEnv>) => string;
}

export function parseOpenCodePrimaryProbeArgs(argv: readonly string[]): { projectId: string; timeoutMs: number } {
  const allowed = new Set(['--project', '--work-class', '--start-mode', '--timeout-ms']);
  if (argv.length !== 8) throw new Error('probe_arguments_unverified');
  const parsed = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i] ?? '';
    const value = argv[i + 1] ?? '';
    if (!allowed.has(name) || parsed.has(name) || !value.trim() || value.startsWith('--')) {
      throw new Error('probe_arguments_unverified');
    }
    parsed.set(name, value.trim());
  }
  if (parsed.get('--work-class') !== 'manager' || parsed.get('--start-mode') !== 'exact_terminal_worktree') {
    throw new Error('probe_route_unverified');
  }
  const projectId = parsed.get('--project') ?? '';
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(projectId)) throw new Error('probe_project_unverified');
  const rawBudget = parsed.get('--timeout-ms') ?? '';
  if (!/^[1-9][0-9]*$/u.test(rawBudget)) throw new Error('probe_budget_unverified');
  const timeoutMs = Number(rawBudget);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs > 50_000) throw new Error('probe_budget_unverified');
  return { projectId, timeoutMs };
}

export async function runOpenCodePrimaryProbe(
  argv: readonly string[],
  dependencies: OpenCodePrimaryProbeDependencies = {},
  inheritedEnv: Readonly<NodeJS.ProcessEnv> = process.env,
): Promise<OpenCodePrimaryProbeResult> {
  const now = dependencies.now ?? (() => performance.now());
  const began = now();
  let reason = 'probe_unverified';
  let passed = false;
  let cleanupVerified = true;
  let targetRoot: string | undefined;
  let env: Readonly<NodeJS.ProcessEnv> | undefined;
  let originalConfig: string | undefined;
  const ownedRoots = new Set<string>();
  let timeoutMs = 0;
  const remaining = (): number => Math.max(0, Math.floor(timeoutMs - (now() - began)));
  const snapshot = dependencies.snapshot ?? configState;
  try {
    const args = parseOpenCodePrimaryProbeArgs(argv);
    timeoutMs = args.timeoutMs;
    if (inheritedEnv.OPK_PROJECT_ID?.trim() && inheritedEnv.OPK_PROJECT_ID.trim() !== args.projectId) {
      throw new Error('project_selector_mismatch');
    }
    env = overlayExecutorProfileEnv({ ...inheritedEnv, OPK_PROJECT_ID: args.projectId });
    const target = (dependencies.resolveTarget ?? resolveTargetContext)({ projectId: args.projectId, env });
    if (target.projectId !== args.projectId || target.repository !== 'chetwerikoff/orchestrator-pack') {
      throw new Error('selected_pack_card_mismatch');
    }
    targetRoot = target.primaryRoot;
    const semantic = profileResolutionEdge('manager', env);
    if (semantic.status !== 'ok' || semantic.value.family !== 'opencode') {
      throw new Error('manager_opencode_profile_unverified');
    }
    originalConfig = snapshot(targetRoot, env);
    const scratch = mkdtempSync(join(tmpdir(), 'opk-launch-canary-'));
    ownedRoots.add(scratch);
    // Only state/cache roots are disposable; keep the selected real config/home/card.
    const diagnosticEnv = { ...env, XDG_STATE_HOME: join(scratch, 'state'), XDG_CACHE_HOME: join(scratch, 'cache') };
    const execute: ChildExecutor = async (argv, requestedMs, extraEnv, cwd) => {
      if (argv[0] !== 'opencode' && argv[0] !== semantic.value.opencodeExecutable && argv[0] !== process.execPath) {
        throw new Error('probe_command_out_of_scope');
      }
      if (cwd && resolve(cwd) !== resolve(targetRoot!)) {
        throw new Error('probe_checkout_mismatch');
      }
      const budget = Math.min(requestedMs ?? 15_000, remaining());
      if (budget <= 0) throw new Error('probe_timeout');
      if (extraEnv?.XDG_STATE_HOME) {
        const state = extraEnv.XDG_STATE_HOME;
        // The existing contextual verifier generates only these unique scratch roots.
        if (!/^opk-opencode-state-[0-9a-f-]{36}$/u.test(state.split(/[\\/]/u).at(-1) ?? '')
          || resolve(state, '..') !== resolve(tmpdir())) {
          throw new Error('probe_state_root_unverified');
        }
        ownedRoots.add(state);
      }
      const commandEnv = { ...diagnosticEnv, ...extraEnv };
      const before = snapshot(targetRoot!, env!);
      const result = dependencies.execute
        ? await dependencies.execute(argv, budget, commandEnv, targetRoot!)
        : await child(argv, targetRoot!, diagnosticEnv, budget, extraEnv, targetRoot!);
      if (before !== snapshot(targetRoot!, env!)) throw new Error('persistent_config_changed');
      if (remaining() <= 0) throw new Error('probe_timeout');
      return result;
    };
    const resolveProfile = dependencies.resolveProfile ?? resolveLiveExecutorProfile;
    const resolved = await resolveProfile('manager', diagnosticEnv, 'exact_terminal_worktree', execute);
    if (resolved.status !== 'ok' || resolved.value.family !== 'opencode'
      || resolved.value.route !== 'exact_terminal_worktree') throw new Error('executor_route_unverified');
    const finalized = await (dependencies.finalizeProfile ?? finalizeOpenCodeExecutorProfile)(
      resolved.value, targetRoot, execute, () => true,
    );
    if (finalized.status !== 'ok' || finalized.value.family !== 'opencode'
      || !finalized.evidence?.exactContext) throw new Error('opencode_overlay_unverified');
    if (remaining() <= 0) throw new Error('probe_timeout');
    passed = true;
    reason = 'installed_primary_context_verified';
  } catch (error) {
    const candidate = error instanceof Error ? error.message : '';
    const known = new Set([
      'probe_arguments_unverified', 'probe_route_unverified', 'probe_project_unverified',
      'probe_budget_unverified', 'project_selector_mismatch', 'selected_pack_card_mismatch',
      'manager_opencode_profile_unverified', 'probe_command_out_of_scope', 'probe_checkout_mismatch',
      'probe_timeout', 'probe_state_root_unverified', 'persistent_config_changed',
      'executor_route_unverified', 'opencode_overlay_unverified',
    ]);
    reason = known.has(candidate) ? candidate : 'probe_unverified';
  } finally {
    // No rollback of operator files. Remove only the unique roots created for this probe.
    for (const root of [...ownedRoots].reverse()) {
      try {
        rmSync(root, { recursive: true, force: true });
        if (existsSync(root)) cleanupVerified = false;
      } catch {
        cleanupVerified = false;
      }
    }
    if (targetRoot && env && originalConfig !== undefined) {
      try { if (snapshot(targetRoot, env) !== originalConfig) { reason = 'persistent_config_changed'; passed = false; } }
      catch { reason = 'persistent_config_unverified'; passed = false; }
    }
  }
  if (!cleanupVerified) { reason = 'scratch_cleanup_unverified'; passed = false; }
  if (timeoutMs && remaining() <= 0) { reason = 'probe_timeout'; passed = false; }
  return {
    route: 'manager/opencode/exact_terminal_worktree',
    outcome: passed ? 'pass' : 'incomplete',
    reason,
    elapsed_ms: Math.max(0, Math.ceil(now() - began)),
    cleanup_verified: cleanupVerified,
  };
}

const LAUNCH_CLI_OPTIONS = new Set([
  '--project',
  '--repository',
  '--work-class',
  '--issue-number',
  '--delegated-integration',
  '--run',
  '--task',
  '--pr',
  '--merge-instruction',
  '--merge-waiver-line',
  '--manager-brief',
  '--worktree',
  '--worktree-name',
  '--existing-terminal',
  '--base-branch',
  '--start-mode',
  '--executor',
  '--launch-purpose',
]);

function launchCliOptions(argv: readonly string[]): ReadonlyMap<string, string> {
  const parsed = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index] ?? '';
    if (!LAUNCH_CLI_OPTIONS.has(name)) throw new Error(`unknown launch option: ${name || '<empty>'}`);
    if (parsed.has(name)) throw new Error(`duplicate launch option: ${name}`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--') || !value.trim()) throw new Error(`${name} requires a non-empty value`);
    parsed.set(name, value);
  }
  return parsed;
}

export function parseLaunchAssistantCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  resolveTarget: typeof resolveTargetContext = resolveTargetContext,
): LaunchInput {
  const options = launchCliOptions(argv);
  const workClass = (options.get('--work-class') ?? '').trim();
  if (!LAUNCH_WORK_CLASSES.includes(workClass as LaunchWorkClass)) throw new Error('--work-class must be exactly manager|t1|t2|t3|merge');
  const executorRaw = options.get('--executor');
  const executor = executorRaw === undefined ? undefined : parseExecutorOverride(executorRaw);
  if (executor && !EXECUTOR_OVERRIDE_CLASSES.includes(workClass as LaunchWorkClass)) {
    throw new Error('--executor applies only to --work-class t1|t2|t3; manager and merge keep their pinned executor routes');
  }
  const target = resolveTarget({ projectId: (options.get('--project') ?? '').trim(), env });
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(target.projectId)) throw new Error('project_selection_invalid');
  if (env.OPK_PROJECT_ID?.trim() && env.OPK_PROJECT_ID.trim() !== target.projectId) {
    throw new Error('project_selector_mismatch');
  }
  const explicitRepository = (options.get('--repository') ?? '').trim().toLowerCase();
  if (explicitRepository && !/^[^/\s]+\/[^/\s]+$/u.test(explicitRepository)) throw new Error('--repository must be owner/repo');
  if (explicitRepository && explicitRepository !== target.repository) {
    throw new Error(`--repository ${explicitRepository} disagrees with selected project card repository ${target.repository}`);
  }
  const repository = target.repository;
  const issueText = (options.get('--issue-number') ?? '').trim();
  let issueNumber: number | undefined;
  if (issueText) {
    if (!/^[1-9]\d*$/u.test(issueText)) throw new Error('--issue-number must be a positive integer');
    issueNumber = Number(issueText);
    if (!Number.isSafeInteger(issueNumber)) throw new Error('--issue-number must be a safe positive integer');
  }
  const delegatedRaw = options.get('--delegated-integration');
  let delegatedIntegration: DelegatedIntegrationMarker | undefined;
  if (delegatedRaw !== undefined) {
    let decoded: unknown;
    try { decoded = JSON.parse(delegatedRaw); }
    catch { throw new Error('--delegated-integration must be valid JSON'); }
    delegatedIntegration = parseDelegatedIntegrationMarker(decoded) ?? undefined;
    if (!delegatedIntegration) throw new Error('--delegated-integration requires exactly the PR number, head SHA, predecessor assignment ID and generation');
  }
  const runId = (options.get('--run') ?? '').trim();
  const taskId = (options.get('--task') ?? '').trim();
  const prText = (options.get('--pr') ?? '').trim();
  let prNumber: number | undefined;
  if (prText) {
    if (!/^[1-9]\d*$/u.test(prText) || !Number.isSafeInteger(Number(prText))) {
      throw new Error('--pr must be a safe positive integer');
    }
    prNumber = Number(prText);
  }
  if (prNumber !== undefined && workClass !== 'merge') throw new Error('--pr is merge-only');
  const mergeInstruction = options.get('--merge-instruction');
  const mergeWaiverLine = options.get('--merge-waiver-line');
  validateMergeTaskOptions({ workClass: workClass as LaunchWorkClass, prNumber, mergeInstruction, mergeWaiverLine });
  const managerBrief = options.get('--manager-brief');
  const worktreeSelector = (options.get('--worktree') ?? '').trim();
  const worktreeName = (options.get('--worktree-name') ?? '').trim();
  const existingTerminal = (options.get('--existing-terminal') ?? '').trim();
  const explicitBaseBranch = (options.get('--base-branch') ?? '').trim();
  const selectedBaseBranch = `origin/${target.defaultBranch}`;
  const baseBranch = explicitBaseBranch || selectedBaseBranch;
  const remotePrBranch = baseBranch !== selectedBaseBranch
    && baseBranch.startsWith('origin/') ? baseBranch.slice('origin/'.length) : '';
  if (baseBranch !== selectedBaseBranch && (!remotePrBranch
    || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/u.test(remotePrBranch)
    || remotePrBranch.includes('..') || remotePrBranch.includes('//')
    || remotePrBranch.endsWith('/') || remotePrBranch.endsWith('.lock'))) {
    throw new Error('--base-branch must be the selected origin/default or a valid Issue-closing PR remote branch');
  }
  const hasTask = Boolean(taskId);
  const hasManagerBrief = managerBrief !== undefined;
  const hasWorktreeSelector = Boolean(worktreeSelector);
  const hasWorktreeName = Boolean(worktreeName) || Boolean(issueNumber && workClass !== 'merge' && !hasWorktreeSelector);
  if (remotePrBranch && (!issueNumber || !hasWorktreeName || hasWorktreeSelector || workClass === 'merge')) {
    throw new Error('a PR remote --base-branch requires --issue-number and fresh --worktree-name');
  }
  const requestedMode = options.get('--start-mode');
  if (requestedMode && requestedMode !== 'exact_terminal_worktree'
    && requestedMode !== 'provider_new_top_level') {
    throw new Error('--start-mode requires exact_terminal_worktree or provider_new_top_level');
  }
  if (hasWorktreeSelector && requestedMode === 'provider_new_top_level') {
    throw new Error('existing --worktree requires exact_terminal_worktree');
  }

  if (workClass === 'merge') {
    if (prNumber !== undefined) {
      if (!options.has('--project') || !explicitRepository || hasTask || hasWorktreeSelector
        || hasWorktreeName || runId || hasManagerBrief || delegatedRaw !== undefined
        || issueNumber || existingTerminal || explicitBaseBranch || requestedMode) {
        throw new Error('merge --pr requires exactly --project P --repository R --work-class merge --pr N; --task, --worktree and all other launch selectors are forbidden');
      }
    } else if (!hasTask || runId || hasManagerBrief || hasWorktreeName
      || (delegatedIntegration
        ? (!issueNumber || hasWorktreeSelector)
        : (!hasWorktreeSelector || worktreeSelector !== `path:${target.primaryRoot}`))) {
      throw new Error(delegatedIntegration
        ? 'delegated merge requires --task, --issue-number and --delegated-integration on the selected primary checkout; --worktree, --worktree-name, --run and --manager-brief are forbidden'
        : 'Task-mode merge requires --task and --worktree path:<selected primary root>; --issue-number is optional; --worktree-name, --run and --manager-brief are forbidden');
    }
  } else if (delegatedRaw !== undefined) {
    throw new Error('--delegated-integration is merge-only');
  } else if (hasWorktreeSelector === hasWorktreeName) {
    throw new Error('provide exactly one --worktree or --worktree-name');
  }
  if (existingTerminal && (workClass !== 'manager' || !issueNumber || !taskId
    || !worktreeSelector || Boolean(worktreeName) || hasManagerBrief)) {
    throw new Error('--existing-terminal requires manager, --run, --task, --issue-number and existing --worktree');
  }
  const launchPurpose = options.get('--launch-purpose');
  if (launchPurpose !== undefined && (launchPurpose !== 'author'
    || !EXECUTOR_OVERRIDE_CLASSES.includes(workClass as LaunchWorkClass) || !issueNumber || !taskId)) {
    throw new Error('--launch-purpose must be exactly author, with --work-class t1|t2|t3, --issue-number and --task');
  }
  if (workClass === 'manager') {
    if (!runId) throw new Error('manager requires --run');
    if (hasTask === hasManagerBrief) throw new Error('manager requires exactly one --task or --manager-brief');
    if (hasTask && !hasWorktreeSelector) throw new Error('existing manager Task requires --worktree');
    if (hasManagerBrief && !hasWorktreeName) throw new Error('fresh manager brief requires --worktree-name');
  } else {
    if (!taskId && prNumber === undefined) throw new Error(`${workClass} requires --task`);
    if (runId || hasManagerBrief) throw new Error('--run and --manager-brief are manager-only');
  }

  return {
    repository,
    projectId: target.projectId,
    env: { ...env, OPK_PROJECT_ID: target.projectId },
    ...(executor ? { executor } : {}),
    primaryRoot: target.primaryRoot,
    ...(prNumber !== undefined ? { prNumber, packRoot: target.packRoot } : {}),
    ...(mergeInstruction !== undefined ? { mergeInstruction } : {}),
    ...(mergeWaiverLine !== undefined ? { mergeWaiverLine } : {}),
    workClass: workClass as LaunchWorkClass,
    ...(issueNumber ? { issueNumber } : {}),
    ...(delegatedIntegration ? { delegatedIntegration } : {}),
    ...(runId ? { runId } : {}),
    ...(taskId ? { taskId } : {}),
    ...(managerBrief !== undefined ? { managerBrief } : {}),
    ...(workClass === 'merge' && (delegatedIntegration || prNumber !== undefined)
      ? { worktreeSelector: `path:${target.primaryRoot}` }
      : worktreeSelector ? { worktreeSelector } : {}),
    ...(worktreeName ? { worktreeName } : {}),
    ...(existingTerminal ? { existingTerminal } : {}),
    ...((hasWorktreeSelector || workClass === 'merge')
      ? { startMode: 'exact_terminal_worktree' as const }
      : requestedMode ? { startMode: requestedMode as WorkerStartMode } : {}),
    baseBranch,
    defaultBranch: target.defaultBranch,
    ...(launchPurpose === 'author' ? { launchPurpose: 'author' as const } : {}),
  };
}


/** Unassigned operator session restoration: never a Task/Dispatch/Issue owner. */
export interface OpenCodeResumeDependencies {
  readonly adapter: RuntimeAdapter;
  readonly commandPreflight: LaunchDependencies['commandPreflight'];
  readonly repositoryPreflight: LaunchDependencies['repositoryPreflight'];
  readonly resolveProfile: LaunchDependencies['resolveProfile'];
  readonly finalizeProfile: NonNullable<LaunchDependencies['finalizeProfile']>;
  readonly listAssignments: () => readonly WorkerAssignmentRecord[] | null;
  readonly assignmentWorkspace: (assignment: WorkerAssignmentRecord) => Promise<string | null>;
  /**
   * Exact manager Run/Task that owns this OpenCode session. No pack producer
   * exists today, so production omits it; catalog membership is never ownership.
   */
  readonly managerSessionOwner?: (session: string) => Promise<ManagerSessionOwner | null>;
}

export interface ManagerSessionOwner {
  readonly session: string;
  readonly runId: string;
  readonly taskId: string;
}

export interface OpenCodeResumeResult {
  readonly schema: 'opk-orch-start-resume/v1';
  readonly outcome: 'continue' | 'catalog_observed_unverified';
  readonly cause: string;
  readonly session: string;
  readonly attempts: number;
  readonly unassigned: true;
  readonly activeSelectionVerified: false;
  readonly listenerOwnershipVerified: false;
  readonly terminal?: RuntimeWorkerIdentity;
  /** Present on a no-effect ownership refusal: the lawful next step. */
  readonly nextAction?: NextAction;
}

/**
 * Each admission observes both the complete native roster and every numbered
 * project assignment. An unresolved Dispatch may be #2655-replaceable even
 * after its pane is positively gone: it must be reconciled by its own owner.
 */
async function resumeAdmitted(
  input: { readonly projectId: string; readonly repository: string; readonly workspace: string },
  deps: OpenCodeResumeDependencies,
): Promise<boolean> {
  const assignments = deps.listAssignments();
  if (!assignments) return false;
  for (const assignment of assignments) {
    if (assignment.projectId !== input.projectId || assignment.repository !== input.repository) return false;
    if (!assignment.bindingKey || !assignment.taskId || !assignment.assignmentId
      || !Number.isSafeInteger(assignment.generation)) return false;
    const workspace = await deps.assignmentWorkspace(assignment);
    if (!workspace) return false;
    // A possibly replaceable Dispatch is stronger than a gone terminal.
    if (resolve(workspace) === resolve(input.workspace)) return false;
  }
  // A workspace-filtered/synchronous list cannot establish that an omitted
  // foreign-workspace entry was not a live incumbent. The registered Orca async
  // census validates native truncated=false and exact totalCount.
  if (!deps.adapter.listWorkersAsync) return false;
  const workers = await deps.adapter.listWorkersAsync({}, { cwd: input.workspace });
  if (workers.status !== 'ok') return false;
  const seen = new Set<string>();
  for (const worker of workers.value) {
    if (!worker.identity.id || !worker.identity.generation
      || seen.has(worker.identity.id + ':' + worker.identity.generation)) return false;
    seen.add(worker.identity.id + ':' + worker.identity.generation);
    if (resolve(worker.workspacePath) !== resolve(input.workspace)) continue;
    const current = deps.adapter.findWorker(worker.identity, { cwd: input.workspace });
    if (current.status !== 'ok') return false;
    if (current.value && (current.value.workspacePath !== worker.workspacePath
      || !sameIdentity(current.value.identity, worker.identity))) return false;
    if (!current.value) continue; // Positively gone old terminal, not an ownership release.
    const live = deps.adapter.liveness({ worker: worker.identity, observationWindowMs: 1_000 }, { cwd: input.workspace });
    if (!sameIdentity(live.worker, worker.identity) || live.status !== 'gone') return false;
  }
  return true;
}

/** Positive outcome proves only command intent + catalog membership, not active TUI/port ownership. */
export async function runExistingOpenCodeResume(
  input: { readonly session: string; readonly projectId: string; readonly repository: string; readonly workspace: string; readonly env: Readonly<NodeJS.ProcessEnv> },
  deps: OpenCodeResumeDependencies,
): Promise<OpenCodeResumeResult> {
  const result = (cause: string, attempts: number, terminal?: RuntimeWorkerIdentity): OpenCodeResumeResult => ({
    schema: 'opk-orch-start-resume/v1', outcome: 'continue', cause, session: input.session,
    attempts, unassigned: true, activeSelectionVerified: false, listenerOwnershipVerified: false,
    ...(terminal ? { terminal } : {}),
  });
  if (!validOpenCodeResumeSession(input.session) || !input.projectId || !input.repository
    || !isAbsolute(input.workspace)) return result('resume_input_invalid', 0);
  // A session in the OpenCode directory catalog is not Run/Task authority. Refuse
  // before any terminal, profile or input effect unless a manager owner is proven.
  const owner = await deps.managerSessionOwner?.(input.session) ?? null;
  if (!owner || owner.session !== input.session || !owner.runId.trim() || !owner.taskId.trim()) {
    return {
      ...result('resume_manager_run_task_ownership_unproven', 0),
      nextAction: {
        kind: 'start_new_task',
        note: `session ${input.session} has no proven manager Run/Task owner, so no --session terminal starts; the coordinator must separately authorize a selected-project new Task/manager brief, original Run and unique fresh worktree name before an executable first-start command exists`,
      },
    };
  }
  const command = await deps.commandPreflight();
  if (command.status !== 'ok') return result('resume_command_preflight_unavailable', 0);
  const repository = await deps.repositoryPreflight(input.repository);
  if (repository.status !== 'ok') return result('resume_repository_preflight_unavailable', 0);
  if (!(await resumeAdmitted(input, deps))) return result('resume_incumbent_or_assignment_unverified', 0);
  const profileResult = await deps.resolveProfile('manager', input.env, 'exact_terminal_worktree');
  if (profileResult.status !== 'ok') return result(profileResult.cause, 0);
  const profile = profileResult.value;
  if (profile.family !== 'opencode' || profile.route !== 'exact_terminal_worktree') return result('resume_opencode_profile_required', 0);
  const finalized = await deps.finalizeProfile(profile, input.workspace, input.session, input.env.XDG_DATA_HOME);
  if (finalized.status !== 'ok') return result(finalized.cause, 0);
  const selected = finalized.value;
  if (selected.family !== 'opencode' || selected.route !== 'exact_terminal_worktree'
    || !selected.agentName || !selected.inlineConfigJson
    || !selected.launchCommand.endsWith(` --session '${input.session}'`)
    || !openCodeLaunchHasFleetBrowserDenies({
      command: selected.launchCommand, agentName: selected.agentName, inlineConfigJson: selected.inlineConfigJson,
      ...(selected.executable ? { executable: selected.executable } : {}),
    })) return result('resume_profile_overlay_unverified', 0);

  for (let attempt = 1; attempt <= 2; attempt++) {
    if (!(await resumeAdmitted(input, deps))) return result('resume_incumbent_or_assignment_unverified', attempt - 1);
    const spawn = deps.adapter.spawnWorker({
      title: `opk-resume-${input.session}`, workspace: input.workspace, command: selected.launchCommand,
    }, { cwd: input.workspace });
    if (spawn.status !== 'ok') return result('resume_spawn_unverified', attempt);
    const worker = spawn.value;
    if (worker.provenance !== 'internal' || worker.title !== `opk-resume-${input.session}`
      || resolve(worker.workspacePath) !== resolve(input.workspace) || worker.identity.runtime !== deps.adapter.id
      || !worker.identity.id || !worker.identity.generation) return result('resume_spawn_identity_unverified', attempt, worker.identity);
    const firstLive = deps.adapter.liveness({ worker: worker.identity, observationWindowMs: LAUNCH_STARTUP_OBSERVATION_WINDOW_MS }, { cwd: input.workspace });
    if (!sameIdentity(firstLive.worker, worker.identity) || firstLive.status === 'gone' || firstLive.status === 'unknown') {
      return result('resume_worker_liveness_unverified', attempt, worker.identity);
    }
    // This adapter is the spawn instance. The exact requested session is
    // checked against GET /session?directory, NOT the active TUI session.
    const health = deps.adapter.openCodeHealth?.(worker.identity, { cwd: input.workspace, timeoutMs: 10_000 });
    const after = deps.adapter.findWorker(worker.identity, { cwd: input.workspace });
    const secondLive = deps.adapter.liveness({ worker: worker.identity, observationWindowMs: 1_000 }, { cwd: input.workspace });
    if (after.status !== 'ok' || !after.value || !sameIdentity(after.value.identity, worker.identity)
      || !sameIdentity(secondLive.worker, worker.identity)
      || secondLive.status === 'unknown' || secondLive.status === 'gone') {
      return result('resume_worker_identity_unverified', attempt, worker.identity);
    }
    if (health?.status === 'ok') {
      return {
        ...result('requested_session_directory_catalog_membership_only', attempt, worker.identity),
        outcome: 'catalog_observed_unverified',
      };
    }
    // A missing/wrong session, a healthy foreign responder, or an uncertain
    // endpoint is NEVER a reason to stop and duplicate an existing session.
    const reason = health?.reason ?? '';
    // Only the health endpoint's transport failure authorizes the bounded
    // exact-worker stop/gone retry. A successful health with a failed session
    // catalog request has its own non-restartable adapter reason.
    const endpointUnavailable = health?.status === 'failed'
      && /^opencode_http_request_failed:/u.test(reason);
    if (attempt === 2 || !endpointUnavailable) return result('resume_control_unavailable', attempt, worker.identity);
    const stopped = deps.adapter.stopWorker(worker.identity, { cwd: input.workspace });
    if (stopped.status !== 'ok' || stopped.value.stopped !== true) return result('resume_stop_unverified', attempt, worker.identity);
    // Separately witness native gone after the registered adapter's exact close.
    const gone = deps.adapter.liveness({ worker: worker.identity, observationWindowMs: 1_000 }, { cwd: input.workspace });
    const absent = deps.adapter.findWorker(worker.identity, { cwd: input.workspace });
    if (!sameIdentity(gone.worker, worker.identity) || gone.status !== 'gone'
      || absent.status !== 'ok' || absent.value !== null) return result('resume_gone_unverified', attempt, worker.identity);
  }
  return result('resume_retry_limit', 2);
}

export async function runProductionExistingOpenCodeResume(
  session: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<OpenCodeResumeResult> {
  // The selected project card and inherited profile store, never ambient cwd,
  // choose the workspace and executor route.
  const selectedEnv = overlayExecutorProfileEnv(env);
  const target = resolveTargetContext({ env: selectedEnv });
  const input: LaunchInput = {
    repository: target.repository, projectId: target.projectId,
    primaryRoot: target.primaryRoot, workClass: 'manager', cwd: target.primaryRoot, env: selectedEnv,
    startMode: 'exact_terminal_worktree',
  };
  const base = await createProductionLaunchDependencies(input);
  const deps: OpenCodeResumeDependencies = {
    adapter: base.adapter,
    commandPreflight: base.commandPreflight,
    repositoryPreflight: base.repositoryPreflight,
    resolveProfile: base.resolveProfile,
    finalizeProfile: base.finalizeProfile!,
    listAssignments: () => listCurrentWorkerAssignmentRecords(resolveWorkerAssignmentStorePath(target.projectId, selectedEnv)),
    assignmentWorkspace: async (assignment) => {
      const read = await child(['orca', 'orchestration', 'worker-show', '--dispatch', assignment.bindingKey, '--full', '--json'], target.primaryRoot, selectedEnv);
      const observation = resultRecord(envelope(read));
      const dispatch = observation && record(observation.dispatch) ? observation.dispatch : null;
      const terminal = observation && record(observation.terminal) ? observation.terminal : null;
      return dispatch?.id === assignment.bindingKey && dispatch.taskId === assignment.taskId
        && typeof terminal?.worktreePath === 'string' && isAbsolute(terminal.worktreePath)
        ? terminal.worktreePath : null;
    },
  };
  return runExistingOpenCodeResume({
    session, projectId: target.projectId, repository: target.repository,
    workspace: target.primaryRoot, env: selectedEnv,
  }, deps);
}

async function main(argv = process.argv.slice(2)): Promise<void> {
  if (argv[0] === 'resume') {
    if (argv.length !== 2) throw new Error('resume requires exactly one existing OpenCode session ID');
    const resumed = await runProductionExistingOpenCodeResume(argv[1]!);
    process.stdout.write(`${JSON.stringify(resumed)}\n`);
    process.exitCode = resumed.outcome === 'catalog_observed_unverified' ? 0 : 1;
    return;
  }
  if (argv[0] === 'probe') {
    const result = await runOpenCodePrimaryProbe(argv.slice(1));
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exitCode = result.outcome === 'pass' ? 0 : 1;
    return;
  }
  const input = parseLaunchAssistantCli(argv, process.env);
  const result = await runSupervisedTaskLaunchAssistant(input, await createProductionLaunchDependencies(input));
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1]?.endsWith('supervised-task-launch-assistant.ts')) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
