/**
 * F302 Phase B — dataset loader.
 *
 * Datasets live in the repo (`docs/harness-feedback/eval-datasets/<setId>/`)
 * for the same reason the eval domains do: a case is a document people review
 * and argue about, not a row someone inserted. Git gives it history, blame and
 * review; the ledger cannot.
 *
 * Loading is **all-or-nothing**. A watcher that quietly drops malformed cases
 * makes a shrinking suite look like a stable one, and the denominator silently
 * changes between runs.
 */

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { caseSetHash, type EvalCase, EvalCaseError, parseCase } from '../domains/memory/eval-case.js';

export interface CaseLoadIssue {
  file: string;
  issues: string[];
}

export interface LoadedCaseSet {
  setId: string;
  dir: string;
  cases: EvalCase[];
  /** sha256 over `caseId@version` of every loaded case. */
  hash: string;
  issues: CaseLoadIssue[];
}

const CASE_FILE = /\.ya?ml$/;
/** Reserved for set-level metadata; not a case. */
const SET_MANIFEST = /^dataset\.ya?ml$/;

export async function loadCaseSet(
  setDir: string,
  setId: string,
  options: { allowEmpty?: boolean } = {},
): Promise<LoadedCaseSet> {
  const issues: CaseLoadIssue[] = [];
  const cases: EvalCase[] = [];

  let entries: string[];
  try {
    entries = (await readdir(setDir, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && CASE_FILE.test(entry.name) && !SET_MANIFEST.test(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch (err) {
    throw new EvalCaseError(`dataset "${setId}" is not readable at ${setDir}`, [String(err)]);
  }

  if (entries.length === 0 && options.allowEmpty !== true) {
    throw new EvalCaseError(
      `dataset "${setId}" contains no case files in ${setDir}\n` +
        `  freeze one first: node packages/api/dist/scripts/eval-case-freeze.js <invocationId> --set ${setId}`,
    );
  }

  const seen = new Map<string, string>();

  for (const name of entries) {
    const path = join(setDir, name);
    let raw: unknown;
    try {
      raw = parseYaml(await readFile(path, 'utf-8'));
    } catch (err) {
      issues.push({ file: name, issues: [`cannot parse YAML: ${(err as Error).message}`] });
      continue;
    }

    const parsed = parseCase(raw);
    if (!parsed.ok || !parsed.case) {
      issues.push({ file: name, issues: parsed.issues });
      continue;
    }

    const previous = seen.get(parsed.case.caseId);
    if (previous !== undefined) {
      // Two cases with the same id make the set hash ambiguous and the report
      // show one verdict twice.
      issues.push({ file: name, issues: [`duplicate caseId "${parsed.case.caseId}" (already in ${previous})`] });
      continue;
    }
    seen.set(parsed.case.caseId, name);
    cases.push(parsed.case);
  }

  // Deterministic order: reports are diffed between runs, so file order must
  // not depend on the filesystem.
  cases.sort((a, b) => a.caseId.localeCompare(b.caseId));

  return { setId, dir: setDir, cases, hash: caseSetHash(cases), issues };
}
