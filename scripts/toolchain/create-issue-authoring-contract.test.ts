// @vitest-ci-lane light
// @vitest-pre-topology-seconds 120
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const skill = readFileSync(
  new URL('../../.cursor/skills/create-issue-draft/SKILL.md', import.meta.url),
  'utf8',
);
const agents = readFileSync(new URL('../../AGENTS.md', import.meta.url), 'utf8');
const standaloneSkill = readFileSync(
  new URL('../../.cursor/skills/discuss-with-gpt/SKILL.md', import.meta.url),
  'utf8',
);
const normalizedSkill = skill.replace(/\s+/g, ' ').trim();
const normalizedAgents = agents.replace(/\s+/g, ' ').trim();
const normalizedStandaloneSkill = standaloneSkill.replace(/\s+/g, ' ');
const startMarker = '## Downstream test-task authoring floor — Issue #1195';
const endMarker = '## Mechanical commands';
const start = skill.indexOf(startMarker);
const end = skill.indexOf(endMarker, start);
const authoringFloor = start >= 0 && end > start ? skill.slice(start, end) : '';
const normalizedFloor = authoringFloor.replace(/\s+/g, ' ').trim();

describe('Issue #1938 existing-Issue manager routing contract', () => {
  it('routes manager shorthand to create-issue-draft without widening ordinary manager prose', () => {
    expect(normalizedAgents).toContain(
      'for an existing Issue, standalone `manager` / `менеджер` or explicit task-authoring/review-continuation wording resumes this lifecycle',
    );
    expect(normalizedAgents).toContain(
      '`<Issue> manager`, `<Issue> менеджер`, `<Issue> continue review`, and `<Issue> продолжи ревью` load `create-issue-draft`',
    );
    expect(normalizedAgents).toContain(
      'without an existing Issue target does not activate the shorthand',
    );
  });

  it('keeps explicit implementation wording authoritative over the manager noun', () => {
    expect(normalizedAgents).toContain(
      'explicit implementation wording wins over a `manager` / `менеджер` noun in the same request',
    );
    expect(normalizedAgents).toContain(
      '`<Issue> выполни задачу`, `<Issue> выполни Issue`, or `<Issue> доделай Issue` loads `execute-issue-with-gpt`, even when `manager` / `менеджер` also appears',
    );
    expect(normalizedSkill).toContain(
      'Explicit implementation wording has precedence over the manager noun',
    );
  });

  it('reuses the existing manager task and live Issue state', () => {
    for (const contract of [
      'existing supervised `work-class=manager` path',
      'existing `--manager-brief` / Task continuation mechanics',
      'The manager reads the live Issue title, body, label, and comments',
      'continues unfinished authoring, review, and acceptance work',
      'report its state without starting implementation',
    ]) {
      expect(normalizedSkill).toContain(contract);
    }
  });

  it('binds the required positive, precedence, and negative examples', () => {
    for (const example of [
      'https://github.com/<owner>/<repo>/issues/1453 менеджер -> create-issue-draft',
      'https://github.com/<owner>/<repo>/issues/1453 manager -> create-issue-draft',
      'https://github.com/<owner>/<repo>/issues/1453 выполни -> execute-issue-with-gpt',
      'https://github.com/<owner>/<repo>/issues/1453 manager выполни задачу -> execute-issue-with-gpt',
      'ordinary prose mentioning manager without an Issue target -> no shorthand activation',
    ]) {
      expect(skill).toContain(example);
    }
  });
});

describe('Issue #1195 downstream test-task authoring floor', () => {
  it('identifies the static producer and fixed output vocabulary', () => {
    expect(authoringFloor).toContain('The checked-in skill is the authoring producer');
    expect(authoringFloor).toContain('not a deterministic Browser-GPT body generator');
    expect(authoringFloor).toContain('`scripts/vitest-ci-lanes.config.json`');
    expect(authoringFloor).toContain('`scripts/lib/vitest-pre-topology-measurement.mjs`');
    expect(authoringFloor).toContain('These values are Issue-body content');
    expect(authoringFloor).toContain('no worker, validator, runtime component');
  });

  it('defines the closed pre-handoff adds-tests predicate', () => {
    expect(authoringFloor).toContain(
      '`adds-tests` is true exactly when the requested scope or final plan, before',
    );
    for (const artifact of [
      'test source/spec/case',
      'test fixture',
      'golden file',
      'snapshot',
      'generated test source',
      'generated test artifact',
    ]) {
      expect(authoringFloor).toContain(artifact);
    }
    for (const exclusion of [
      'delete-only work',
      'ordinary source',
      'documentation',
      'test status',
      'pull-request filenames',
      'runtime discovery',
      'unchanged',
    ]) {
      expect(authoringFloor).toContain(exclusion);
    }
  });

  it('binds classification to the complete discovery boundary', () => {
    expect(authoringFloor).toContain('recursive `.test.ts`');
    expect(authoringFloor).toContain('under `plugins/` and `scripts/`');
    expect(authoringFloor).toContain('`tests/agents-md-*.test.ts`');
    expect(normalizedFloor).toContain('Unlisted discovered tests default to heavy');
    expect(normalizedFloor).toContain('entries for absent files do not affect planning');
    for (const condition of [
      'only when the final plan intentionally changes a lane override',
      'Adding, renaming or deleting a test alone does not select the classification output',
    ]) {
      expect(normalizedFloor).toContain(condition);
    }
  });

  it('keeps measurement selection independent from test classification', () => {
    expect(authoringFloor).toContain('Classification and measurement are independent decisions');
    for (const condition of [
      'pre-topology measurement mechanism',
      'unresolved-file handling',
      'measurement-specific behavior',
      'estimates',
      'thresholds',
      'mappings',
      'stale measurement data/logic',
      'existing mechanism use, not a measurement change',
    ]) {
      expect(normalizedFloor).toContain(condition);
    }
  });

  it('covers the decision matrix and unresolved return-to-author branch', () => {
    expect(authoringFloor).toContain('| Final-plan fact observed before handoff |');
    for (const row of [
      'New, renamed or deleted discovered test without an intentional lane override',
      'Intentional lane override changes',
      'Existing mechanism measures a changed test without measurement changes',
      'Author cannot observe whether classification or measurement changes',
      'No new, renamed, or modified artifact and no mechanism change',
    ]) {
      expect(authoringFloor).toContain(row);
    }
    expect(authoringFloor).toContain('emit no guessed output');
    expect(authoringFloor).toContain('do not hand off');
    expect(normalizedFloor).toContain('return the task to authoring');
  });

  it('requires concrete reconciliation without worker or runtime widening', () => {
    expect(authoringFloor).toContain('reconcile the final plan, `adds-tests`');
    expect(authoringFloor).toContain('names each concrete');
    expect(authoringFloor).toContain('classification output missing: scripts/vitest-ci-lanes.config.json');
    expect(authoringFloor).toContain('Report classification and measurement omissions');
    expect(authoringFloor).toContain('worker amendment');
    expect(authoringFloor).toContain('runtime authorization');
    expect(authoringFloor).toContain('producer wording comes before any validator');
    expect(normalizedFloor).toContain('validate this static floor');
    expect(authoringFloor).not.toContain('introduce a required diagnostic grammar');
  });
});

describe('standalone discuss-with-gpt terminal read-back contract', () => {
  it('requires authoritative artifact read-back before reporting terminal state', () => {
    expect(normalizedStandaloneSkill).toContain(
      'Before reporting any standalone terminal state, re-read the newest artifact',
    );
    expect(normalizedStandaloneSkill).toContain(
      '`~/.local/state/discuss-with-gpt/<projectId>/<draft-slug>/`',
    );
    expect(normalizedStandaloneSkill).toContain(
      'The on-disk record outranks agent recollection and any earlier tool refusal',
    );
    expect(normalizedStandaloneSkill).toContain(
      'A preflight refusal on one invocation path is not a terminal state while a `completed_valid` artifact exists for that PASS_ID',
    );
  });

  it('binds the standalone flow terminal step to the read-back', () => {
    expect(normalizedStandaloneSkill).toContain(
      '4. Validate PASS_ID/SHA and packet shape; record the durable state/artifact, then re-read the newest artifact before reporting any standalone terminal state.',
    );
  });
});

describe('Issue #2315 comment-based review and acceptance contract', () => {
  it('uses revision-named published comments from trusted reviewers', () => {
    for (const contract of [
      'All reviewer output is published directly as top-level comments on the same Issue',
      'Every required reviewer comment starts on its first line with `Read revision: #<issue> rNN`',
      'user.login` or `author_association` metadata identifies the trusted principal',
    ]) {
      expect(normalizedSkill).toContain(contract);
    }
  });

  it('requires an author disposition for every finding in every review round', () => {
    expect(normalizedSkill).toContain(
      'After each required review round, the GPT author publishes one Issue disposition comment resolving every finding from that round',
    );
    expect(normalizedSkill).toContain('A finding is accepted with a correction in the next Issue-body revision');
    expect(normalizedSkill).toContain('rejected with a substantive reason');
  });

  it('runs the substantive floor on the live body at the tier-specific boundary', () => {
    expect(normalizedSkill).toContain('**T1/T2:** Immediately before sending the terminal GPT review');
    expect(normalizedSkill).toContain('**T3:** After the Claude lens and author dispositions, run the floor on the current live body before acceptance');
    expect(normalizedSkill).toContain('No additional required review or substitute approval follows the lens');
    expect(normalizedSkill).toContain('`LIVE_ISSUE_BODY`');
    expect(normalizedSkill).toContain(
      '`node --experimental-strip-types scripts/tier-gate-guard.ts --text "$LIVE_ISSUE_BODY"`',
    );
    expect(normalizedSkill).toContain('omit `--text-file` and `--draft-path`');
  });

  it('applies acceptance only after review, dispositions, floor, and revision match', () => {
    for (const condition of [
      'all tier-required **published reviewer comments** exist',
      'all findings from every required round',
      'the terminal review read a revision on which the existing substantive floor passed',
      'the accepted body is the terminal review\'s named revision or that one permitted correction',
      'for T3, the current live body passes the existing substantive floor',
      'the accepted body is the Claude-reviewed live revision if unchanged, or the live revision incorporating only the author\'s documented corrections for lens findings and substantive-floor failures',
      'An additional ordinary unreviewed revision is not accepted',
      'The sole acceptance projection is the existing `spec-review:accepted` Issue',
    ]) {
      expect(normalizedSkill).toContain(condition);
    }
  });
});
