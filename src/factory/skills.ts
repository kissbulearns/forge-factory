import * as fs from 'node:fs';
import { isSafeId, now, slugify, Store, writeAtomic } from './store';
import { APP_CSS, BASE_HTML, STYLE_SKILL_BODY } from './webAppStyle';

export interface SkillMeta {
  slug: string;
  name: string;
  description: string;
  tags: string[];
  status: 'template' | 'verified';
  updatedAt: string;
  updatedBy: string;
  files: string[];
}

export interface Skill extends SkillMeta {
  body: string;
}

const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,60}\.(md|soql|sql|json|txt|csv|yaml|yml|css|html)$/;

function parse(slug: string, text: string, files: string[]): Skill {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  const meta: Record<string, string> = {};
  for (const line of (m?.[1] ?? '').split(/\r?\n/)) {
    const kv = /^([A-Za-z]+)\s*:\s*(.*)$/.exec(line.trim());
    if (kv) meta[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, '');
  }
  return {
    slug,
    name: meta.name || slug,
    description: meta.description || '',
    tags: (meta.tags || '').replace(/^\[|\]$/g, '').split(',').map((t) => t.trim()).filter(Boolean),
    status: meta.status === 'verified' ? 'verified' : 'template',
    updatedAt: meta.updatedAt || '',
    updatedBy: meta.updatedBy || '',
    files,
    body: m ? text.slice(m[0].length).trim() : text.trim(),
  };
}

const oneLine = (s: string): string => s.replace(/[\r\n]+/g, ' ').trim();

/** The skills library: reusable, documented knowledge the agent loads on demand. */
export class Skills {
  constructor(private readonly store: Store) {
    // Each built-in skill is added once; one an operator deletes stays deleted.
    const fresh = !store.exists('skills');
    store.dir('skills');
    const marker = store.p('skills', '.seeded.json');
    let seeded: string[] = fresh ? [] : ['financial-services-app', 'service-cloud-case-management', 'automation-database'];
    try {
      seeded = JSON.parse(fs.readFileSync(marker, 'utf8'));
    } catch {
      // first run of this version
    }
    const todo = SEED.filter((s) => !seeded.includes(s.slug));
    for (const s of todo) if (!this.get(s.slug)) this.save(s.slug, { ...s, files: s.files }, 'factory');
    if (todo.length || fresh) writeAtomic(marker, JSON.stringify([...seeded, ...todo.map((s) => s.slug)]));
  }

  list(): SkillMeta[] {
    let slugs: string[] = [];
    try {
      slugs = fs.readdirSync(this.store.p('skills'), { withFileTypes: true }).filter((e) => e.isDirectory() && isSafeId(e.name)).map((e) => e.name);
    } catch {
      return [];
    }
    return slugs
      .map((slug) => this.get(slug))
      .filter((s): s is Skill => !!s)
      .map(({ body: _body, ...meta }) => meta)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  get(slug: string): Skill | undefined {
    if (!isSafeId(slug)) return undefined;
    try {
      const dir = this.store.p('skills', slug);
      const files = fs.readdirSync(dir).filter((f) => f !== 'SKILL.md' && FILE_NAME.test(f)).sort();
      return parse(slug, fs.readFileSync(this.store.p('skills', slug, 'SKILL.md'), 'utf8'), files);
    } catch {
      return undefined;
    }
  }

  readFile(slug: string, file: string): string | undefined {
    if (!isSafeId(slug) || !FILE_NAME.test(file)) return undefined;
    try {
      return fs.readFileSync(this.store.p('skills', slug, file), 'utf8');
    } catch {
      return undefined;
    }
  }

  save(
    slugOrName: string,
    input: { name: string; description: string; body: string; tags?: string[]; status?: string; files?: Record<string, string> },
    by: string,
  ): Skill {
    const slug = isSafeId(slugOrName) ? slugOrName.toLowerCase() : slugify(slugOrName);
    if (!input.name?.trim() || !input.description?.trim() || !input.body?.trim()) throw new Error('A skill needs a name, a description and a body.');
    if (input.body.length > 200_000) throw new Error('The skill body is too large. Move detail into attached files.');
    const front = [
      '---',
      `name: ${oneLine(input.name).slice(0, 100)}`,
      `description: ${oneLine(input.description).slice(0, 400)}`,
      `tags: ${(input.tags ?? []).map((t) => oneLine(t).replace(/,/g, '')).filter(Boolean).slice(0, 12).join(', ')}`,
      `status: ${input.status === 'verified' ? 'verified' : 'template'}`,
      `updatedAt: ${now()}`,
      `updatedBy: ${oneLine(by)}`,
      '---',
      '',
    ].join('\n');
    writeAtomic(this.store.p('skills', slug, 'SKILL.md'), front + input.body.trim() + '\n');
    for (const [name, content] of Object.entries(input.files ?? {})) {
      if (!FILE_NAME.test(name)) throw new Error(`"${name}" is not an allowed file name. Use letters, digits, dashes and one of: .md .soql .sql .json .txt .csv .yaml`);
      if (typeof content !== 'string' || content.length > 500_000) throw new Error(`"${name}" is too large.`);
      writeAtomic(this.store.p('skills', slug, name), content);
    }
    return this.get(slug)!;
  }

  remove(slug: string): void {
    if (isSafeId(slug)) fs.rmSync(this.store.p('skills', slug), { recursive: true, force: true });
  }

  /** The index the model always sees: one line per skill. The body is loaded with use_skill. */
  indexPrompt(): string {
    const all = this.list();
    if (!all.length) return '';
    return (
      '# Skills library\nCall use_skill with the ID before working in a skill\'s area. A skill marked "template" is an unverified outline: use its structure, verify every name against the live system, then save what you verified.\n' +
      all.map((s) => `- ${s.slug} [${s.status}] — ${s.name}: ${s.description}${s.files.length ? ` (files: ${s.files.join(', ')})` : ''}`).join('\n')
    );
  }
}

const TEMPLATE_NOTE =
  '> **Template.** Nothing below has been checked against a live system. Object and field names are placeholders to be replaced. Ask Forge to "verify and complete this skill against <org alias>"; it will describe the objects, test the queries and save the verified version.';

const SEED: Array<{ slug: string; name: string; description: string; tags: string[]; status?: string; body: string; files: Record<string, string> }> = [
  {
    slug: 'web-app-style',
    name: 'Web app house style',
    description: 'The mandatory look and structure for every web page the factory builds: a self-contained modern stylesheet (light and dark), a base page template, and rules for tables, buttons, status and long-running fetches. Load it before building or changing any web UI.',
    tags: ['web', 'ui', 'css', 'flask', 'style'],
    status: 'verified',
    body: STYLE_SKILL_BODY,
    files: { 'app.css': APP_CSS, 'base.html': BASE_HTML },
  },
  {
    slug: 'financial-services-app',
    name: 'Financial Services App',
    description: 'Schema, relationships and proven SOQL for the data model of the financial services application (project, assignment, timecard, billing, revenue). Use for questions about project financials, utilisation, time entry and billing.',
    tags: ['salesforce', 'finance', 'projects', 'soql'],
    body: `${TEMPLATE_NOTE}

## When to use
Questions about projects, resource assignments, timecards, expenses, billing events, revenue or utilisation in the financial services application.

## Org
- Alias: _to be confirmed (must be one of the registered read-only aliases)_
- Package namespace: _to be confirmed with sf_describe_

## Objects
Fill one row per object once described. Record the API name exactly, the key fields, and the parent relationships.

| Purpose | Object API name | Key fields | Parent relationships | Verified on |
|---|---|---|---|---|
| Project | _unverified_ | | | |
| Assignment | _unverified_ | | | |
| Timecard | _unverified_ | | | |
| Billing event | _unverified_ | | | |

## Proven queries
Keep each query in \`queries.soql\` with a comment saying what it answers and the date it last ran.

## Pitfalls
- _Record status values, currency handling, and which date field drives period reporting once confirmed._
`,
    files: { 'queries.soql': '-- Verified queries go here. One comment line above each: what it answers, org alias, date verified.\n' },
  },
  {
    slug: 'service-cloud-case-management',
    name: 'Service Cloud Case Management',
    description: 'Schema, lifecycle and proven SOQL for the Service Cloud case-management data model (case, status history, queue, SLA, comments). Use for questions about tickets, backlog, ageing, SLA breaches and assignment.',
    tags: ['salesforce', 'cases', 'ticketing', 'soql'],
    body: `${TEMPLATE_NOTE}

## When to use
Questions about tickets or cases: volume, backlog, ageing, SLA, queues, ownership, reopen rates, and the history of a single ticket.

## Org
- Alias: _to be confirmed_

## Objects
| Purpose | Object API name | Key fields | Parent relationships | Verified on |
|---|---|---|---|---|
| Ticket | _unverified_ | | | |
| Status history | _unverified_ | | | |
| Comment / activity | _unverified_ | | | |
| Queue / owner | _unverified_ | | | |

## Lifecycle
_List the status values in order and what moves a ticket between them, once confirmed._

## Proven queries
See \`queries.soql\`.

## Pitfalls
- _Record which fields hold personal data and must not be selected without need._
`,
    files: { 'queries.soql': '-- Verified queries go here. One comment line above each: what it answers, org alias, date verified.\n' },
  },
  {
    slug: 'automation-database',
    name: 'Automation database (PostgreSQL)',
    description: 'Layout of the PostgreSQL database the automations read and write, the named statements that are registered for it, and when to use each. Use for any request that needs data from, or a change to, that database.',
    tags: ['postgresql', 'database', 'automation', 'sql'],
    body: `${TEMPLATE_NOTE.replace('<org alias>', '<connection name>')}

## When to use
A request needs data that lives in the automation database, or needs a record there added or updated.

## Connection
- Name: _to be confirmed (one of the registered PostgreSQL connections listed in your context)_
- Access: _named statements only, or ad-hoc SELECT as well_

## Tables
Fill one row per table once described with pg_describe. Record names exactly.

| Purpose | Schema.table | Key columns | References | Verified on |
|---|---|---|---|---|
| _unverified_ | | | | |

## Named statements
| Statement | Reads or writes | Parameters, in order | Use it when |
|---|---|---|---|
| _unverified_ | | | |

## Rules
- Reads: pg_run with a named statement where one fits; pg_query only where the connection allows it.
- Changes: only pg_write with a named statement. If none fits, say which statement an administrator would need to add.
- Never select or print columns that hold credentials.

## Pitfalls
- _Record time zones, soft-delete flags, and which columns other automations depend on, once confirmed._
`,
    files: { 'queries.sql': '-- Verified SELECTs go here. One comment line above each: what it answers, connection, date verified.\n' },
  },
];
