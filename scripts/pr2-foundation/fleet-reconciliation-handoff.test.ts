import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  publishFleetReconciliationHandoff,
  readFleetReconciliationHandoff,
  MAX_FLEET_RECONCILIATION_HANDOFF_BYTES,
  observeFleetEpisodes,
  type FleetEpisodeCondition,
} from './fleet-reconciliation-handoff.ts';

const roots: string[] = [];
afterEach(() => {
  for (const value of roots.splice(0)) rmSync(value, { recursive: true, force: true });
});

function file(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'opk-1420-handoff-'));
  roots.push(root);
  return path.join(root, 'latest.json');
}

describe('fleet reconciliation handoff', () => {
  it('preserves all compact reconciliation rows and truncates overflow without losing the primary or total', () => {
    const target = file();
    const rows = Array.from({ length: 300 }, (_, index) => ({
      assignmentId: `wa-${index}`, assignmentGeneration: 1, issueNumber: index + 1,
      taskId: `task-${index}`, reason: 'target_unresolved' as const,
    }));
    const result = publishFleetReconciliationHandoff({
      file: target, repository: 'chetwerikoff/orchestrator-pack', activationLineage: 'al-test',
      schedulerGeneration: 'sg-test', tickSequence: 1,
      ...rows[0]!, reconciliations: rows,
    });
    expect(result.ok).toBe(true);
    const stored = readFleetReconciliationHandoff(target)!;
    expect(stored).toMatchObject({ assignmentId: 'wa-0', issueNumber: 1, reconciliationCount: 300 });
    expect(stored.reconciliations!.length).toBeGreaterThan(0);
    expect(stored.reconciliations!.length).toBeLessThan(300);
    expect(stored.reconciliations).toEqual(rows.slice(0, stored.reconciliations!.length));
    expect(Buffer.byteLength(readFileSync(target))).toBeLessThanOrEqual(MAX_FLEET_RECONCILIATION_HANDOFF_BYTES);
  });

  it('survives producer lifetime and contains persistence-safe facts only', () => {
    const target = file();
    const published = publishFleetReconciliationHandoff({
      file: target,
      repository: 'chetwerikoff/orchestrator-pack',
      activationLineage: 'al-deadbeef',
      schedulerGeneration: 'sg-generation',
      tickSequence: 3,
      reason: 'target_unresolved',
      role: 'worker',
      issueNumber: 1420,
      taskId: 'task_1',
      assignmentId: 'wa-safe',
      assignmentGeneration: 2,
    });
    expect(published.ok).toBe(true);
    expect(readFleetReconciliationHandoff(target)).toMatchObject({
      decision: 'orchestrator_required',
      reason: 'target_unresolved',
      issueNumber: 1420,
      assignmentGeneration: 2,
    });
    const bytes = readFileSync(target, 'utf8');
    expect(bytes).not.toMatch(/runtimeWorkerIdentity|observationToken|terminalOutput|prompt|reply|workspacePath|pid/i);
  });

  it('rejects an unresolved repository instead of persisting a fabricated identity', () => {
    const target = file();
    const published = publishFleetReconciliationHandoff({
      file: target,
      repository: 'unknown/repository',
      activationLineage: 'al-deadbeef',
      schedulerGeneration: 'sg-generation',
      tickSequence: 1,
      reason: 'target_unresolved',
    });
    expect(published).toEqual({ ok: false, reason: 'handoff_repository_unresolved' });
    expect(readFleetReconciliationHandoff(target)).toBeNull();
  });

  it('fails closed when the destination cannot be committed', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'opk-1420-handoff-dir-'));
    roots.push(root);
    const published = publishFleetReconciliationHandoff({
      file: root,
      repository: 'chetwerikoff/orchestrator-pack',
      activationLineage: 'al-deadbeef',
      schedulerGeneration: 'sg-generation',
      tickSequence: 1,
      reason: 'effect_untrusted',
    });
    expect(published.ok).toBe(false);
  });
});


describe('Issue #2928 durable episode memory', () => {
  const repository = 'fixture/leopoker';
  const projectId = 'leopoker';
  const actionable: FleetEpisodeCondition = {
    reason: 'target_unresolved', cause: 'assignment_protected', action: 'protected_retirement',
    subject: { assignmentId: 'wa-fixture-860', assignmentGeneration: 1,
      taskId: 'fixture-task-860', bindingKey: 'fixture-dispatch-860', issueNumber: 860 },
  };
  it('does not re-arm an attempted episode omitted from a truncated handoff, but re-arms on positive clearance', () => {
    const handoffFile = file();
    const diagnostic = (message: string) => { throw new Error(message); };
    const observe = (conditions: readonly FleetEpisodeCondition[], cleared = false) =>
      observeFleetEpisodes({ handoffFile, projectId, repository, conditions, cleared: () => cleared, diagnostic });
    const first = observe([actionable])!;
    expect(first.eligible).toHaveLength(1);
    const number = first.eligible[0]!.number;
    expect(first.reserve(number)).toBe(true);

    const rows = Array.from({ length: 300 }, (_, index) => ({
      assignmentId: 'wa-other-' + index, assignmentGeneration: 1, taskId: 'fixture-other-' + index,
      issueNumber: index + 1, reason: 'target_unresolved' as const,
    }));
    rows.push({ assignmentId: actionable.subject!.assignmentId, assignmentGeneration: 1,
      taskId: actionable.subject!.taskId, issueNumber: 860, reason: 'target_unresolved' });
    expect(publishFleetReconciliationHandoff({
      file: handoffFile, projectId, repository, activationLineage: 'al-fixture',
      schedulerGeneration: 'sg-new', tickSequence: 1,
      ...rows[0]!, reconciliations: rows, episodePolicy: 1,
    }).ok).toBe(true);
    const truncated = readFleetReconciliationHandoff(handoffFile)!;
    expect(truncated.reconciliationCount).toBe(rows.length);
    expect(truncated.reconciliations!.some((row) => row.assignmentId === actionable.subject!.assignmentId)).toBe(false);
    expect(observe([])?.eligible).toEqual([]);
    expect(observe([actionable])?.eligible).toEqual([]);

    // Model the existing exact-subject positive clearance witness at the memory
    // seam. The lifecycle suite obtains that witness from the real active sweep.
    expect(observe([], true)?.eligible).toEqual([]);
    const recurring = observe([actionable])!;
    expect(recurring.eligible).toHaveLength(1);
    expect(recurring.eligible[0]!.number).not.toBe(number);
    expect(recurring.reserve(recurring.eligible[0]!.number)).toBe(true);
    expect(observe([actionable])?.eligible).toEqual([]);
  });

  it.each(['missing', 'corrupt'] as const)('withholds new-policy publication when episode memory is %s', (failure) => {
    const handoffFile = file();
    const episodeFile = path.join(path.dirname(handoffFile), 'fleet-escalation-episodes.json');
    const diagnostics: string[] = [];
    const observe = () => observeFleetEpisodes({ handoffFile, projectId, repository, conditions: [actionable],
      cleared: () => false, diagnostic: (message) => diagnostics.push(message) });
    const first = observe()!;
    expect(first.reserve(first.eligible[0]!.number)).toBe(true);
    expect(publishFleetReconciliationHandoff({
      file: handoffFile, projectId, repository, activationLineage: 'al-fixture',
      schedulerGeneration: 'sg-fixture', tickSequence: 1, reason: 'target_unresolved',
      episodePolicy: 1,
    }).ok).toBe(true);
    if (failure === 'missing') rmSync(episodeFile);
    else writeFileSync(episodeFile, '{invalid');
    expect(observe()).toBeNull();
    expect(diagnostics).toEqual([expect.stringContaining('episode memory missing or untrusted')]);
    if (failure === 'missing') expect(existsSync(episodeFile)).toBe(false);
    else expect(readFileSync(episodeFile, 'utf8')).toBe('{invalid');
  });

  it('diagnoses a missing designated defect log without creating a substitute', () => {
    const handoffFile = file();
    const defectLog = path.join(path.dirname(handoffFile), 'missing.log');
    const diagnostics: string[] = [];
    for (let n = 1; n <= 3; n += 1) {
      const observed = observeFleetEpisodes({ handoffFile, projectId, repository, defectLog,
        conditions: [{ reason: 'observer_untrusted', cause: 'observer_untrusted' }],
        cleared: () => false, diagnostic: (message) => diagnostics.push(message) });
      expect(observed?.eligible).toEqual([]);
      expect(existsSync(defectLog)).toBe(false);
      expect(diagnostics).toHaveLength(n < 3 ? 0 : 1);
    }
    expect(diagnostics[0]).toContain('shared defect log unavailable');
  });
});
