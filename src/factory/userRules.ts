import * as fs from 'node:fs';
import { parseRule, Rule } from '../core/rules';
import { Store, writeAtomic } from './store';

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,60}$/;

export interface OperatorRule {
  name: string;
  text: string;
  description: string;
  always: boolean;
  globs: string[];
  apps: string[];
}

/**
 * Operator rules: guidance the operators write in the UI, added to the agent's context for every
 * job (or only for the applications and files a rule names). They sit beside the guardrails that
 * are enforced in code and beside the rule files found inside a codebase.
 */
export class OperatorRules {
  constructor(private readonly store: Store) {
    if (!store.exists('rules')) {
      store.dir('rules');
      this.save('shared-server', SEED);
    }
  }

  list(): OperatorRule[] {
    let files: string[] = [];
    try {
      files = fs.readdirSync(this.store.p('rules')).filter((f) => f.endsWith('.md')).sort();
    } catch {
      return [];
    }
    return files.map((f) => this.get(f.replace(/\.md$/, ''))).filter((r): r is OperatorRule => !!r);
  }

  get(name: string): OperatorRule | undefined {
    if (!NAME.test(name)) return undefined;
    try {
      const text = fs.readFileSync(this.store.p('rules', `${name}.md`), 'utf8');
      const r = parseRule(name, text);
      return { name, text, description: r.description, always: r.always, globs: r.globs, apps: r.apps ?? [] };
    } catch {
      return undefined;
    }
  }

  save(name: string, text: string): OperatorRule {
    if (!NAME.test(name)) throw new Error('Rule names use letters, digits, dashes and underscores.');
    if (typeof text !== 'string' || !text.trim()) throw new Error('The rule is empty.');
    if (text.length > 60_000) throw new Error('The rule is too long.');
    writeAtomic(this.store.p('rules', `${name}.md`), text);
    return this.get(name)!;
  }

  remove(name: string): void {
    if (NAME.test(name)) fs.rmSync(this.store.p('rules', `${name}.md`), { force: true });
  }

  /** Rules in effect for a job on the given application. */
  forApp(appId: string | undefined): Rule[] {
    return this.list()
      .filter((r) => !r.apps.length || (!!appId && r.apps.includes(appId)))
      .map((r) => ({ ...parseRule(`operator/${r.name}`, r.text), source: 'operator' as const }))
      .filter((r) => r.body);
  }
}

const SEED = `---
description: House rules for working on the shared server
alwaysApply: true
---
- Say which application and which environment you are talking about in every answer that concerns a deployment.
- When you report a path, a site, an app pool or a task, say whether it came from the approved catalog or from a raw inventory scan.
- Prefer the smallest change that meets the request. Do not upgrade dependencies or reformat files unless that is the request.
`;

/** The guardrails enforced in code. Shown in the UI so operators can see what no rule file can relax. */
export const BUILT_IN_GUARDRAILS: { title: string; detail: string }[] = [
  { title: 'Workspace containment', detail: 'File tools resolve every path, follow symlinks, and refuse anything outside the job workspace.' },
  { title: 'Secrets are unreadable', detail: 'Env files, private keys, CLI auth stores and the factory configuration cannot be opened, searched or named in a command.' },
  { title: 'Redaction before storage', detail: 'Tokens, passwords, connection strings and session IDs are removed from tool results, events, evidence and audit records before they are written or sent to the model.' },
  { title: 'Changes happen in a per-job copy', detail: 'A change request edits an isolated copy of the source. The published folder is touched only by the publish step.' },
  { title: 'Publish needs a named approval', detail: 'Every publish and rollback waits for a releaser or administrator. The approval shows the target, the artifact hash, the files, the backup and the rollback plan, and expires if unanswered.' },
  { title: 'Backup is verified first', detail: 'A full snapshot of the published folder is written and its file hashes re-read before any file is replaced. A failed verification stops the publish.' },
  { title: 'Deterministic gate', detail: 'The catalog\'s build and test commands decide whether a change works. They run from the catalog, not from the changed copy, and a change to a protected path fails the gate.' },
  { title: 'Only approved applications', detail: 'Discovery only suggests. An application can be modified or published once an administrator has approved its catalog entry, and only for the actions that entry allows.' },
  { title: 'Allowed folders only', detail: 'Source, published and backup folders must sit inside the folders listed in the factory configuration.' },
  { title: 'Inventory never changes anything', detail: 'The inventory adapter runs fixed read-only queries. It cannot start, stop or change a site, an app pool or a scheduled task.' },
  { title: 'No IIS restart', detail: 'The factory has no code path that runs iisreset or recycles an application pool.' },
  { title: 'Salesforce is read-only', detail: 'Only describe and bounded SELECT queries against registered org aliases. Commands that change an org are blocked, including through the shell.' },
  { title: 'Commands are classified', detail: 'Read-only commands may run; anything else waits for approval; destructive commands always ask; commands that would reveal secrets are refused.' },
  { title: 'Roles', detail: 'viewer < investigator < developer < releaser < administrator. Each approval kind names the least role that may answer it.' },
];
