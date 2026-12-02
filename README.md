# Forge Factory

A software factory that lives on a Windows application server. You talk to it from a browser on your
laptop; it inventories what the server hosts, learns the codebases you point it at, and moves change
requests through a fixed line — **intake → spec → build → gate → review → approval → publish** — with a
verified backup before every publish and a rollback after it.

It is a stand-alone project: Node.js 20+, one bundled server file and a static web UI. Nothing is
installed at run time; the build bundles its few libraries (the `pg` PostgreSQL client among them).

> **Status: 0.1, a working first version.** The whole line has been exercised end to end in demo
> mode on macOS. The Windows-only parts (the PowerShell inventory, IIS paths, the install script),
> a real model connection and both Salesforce connections (direct and CLI) have **not** been run on a real server yet.
> Treat the first run on your server as a test, on a non-production application.

## What it does

| Area | What you get |
|---|---|
| **Chat** | Ask about the server, an application, or a skill. Streaming answers, tool cards, approvals inline. Optional spoken replies using the voices installed on your laptop, with an animated orb. |
| **Inventory** | A read-only scan of IIS sites, applications, app pools and Task Scheduler jobs. System tasks are set aside with a reason. It suggests catalog entries; it never creates one. |
| **Catalog** | The explicit list of applications the factory may touch. An entry is a *draft* until an administrator approves it, and goes back to draft if its folders, commands or allowed actions change. |
| **Onboarding a codebase** | Add an entry that points at a folder, run **Analyse codebase**, and the agent writes a profile (stack, layout, build, test, deploy, risks) that every later job on that application reads. Its proposals for build/test commands wait for you to accept them. |
| **Change requests** | One job per request, in its own copy of the source. A deterministic gate runs the catalog's build and test commands; a second agent reviews the diff; a person approves the publish. |
| **Publish and rollback** | Preview of files to add/replace, a full hashed snapshot of the target, publish, optional health check, deployment record. Rollback restores a snapshot and needs its own approval. |
| **Skills** | A library of reusable knowledge — a system's schema, proven queries, procedures, pitfalls. The agent sees the index in every job and loads a skill when the request falls in its area. It can draft new skills; a developer approves the save. Two starter templates ship (`financial-services-app`, `service-cloud-case-management`); they are placeholders until you verify them against your orgs. |
| **Rules** | Three layers: guardrails enforced in code, *operator rules* you write in the UI (global, or scoped to applications or file patterns, like Cursor's global rules), and project rules read from each codebase (`AGENTS.md`, `.forge/rules`, `.cursor/rules/*.mdc`, `.cursorrules`, `.clinerules`). |
| **Audit** | Hash-chained, append-only records of every sign-in, approval, publish and rollback; `factory verify-audit` recomputes the chains. |

## Try it in five minutes (demo mode)

```bash
npm ci
npm run build
node dist/factory.cjs start --demo
```

Open <http://127.0.0.1:8787>, paste the setup token printed in the console, and create the
administrator. Demo mode uses a scripted model and sample server data, says so in a banner on every
page, and needs no model connection — it is there to show the flow and the UI, not to answer anything.

## Install on the server

1. Install Node.js 20 or later. Copy this folder to the server (for example `D:\ForgeFactory\app`).
2. `npm ci` then `npm run build`.
3. Copy `factory.config.example.json` to `factory.config.json` and edit it (see below).
4. Copy `.env.example` to the path named in `envFile`, fill in the Azure OpenAI values, and restrict
   the file to the worker's account. Keep it **outside** every folder in `allowedRoots`.
5. First run by hand, so you can read the setup token:
   `node dist\factory.cjs start --config D:\ForgeFactory\factory.config.json`
6. Create the administrator in the browser, then add users under **Settings**.
7. For unattended running, `scripts\install-windows.ps1` registers the control plane and the worker
   as two startup tasks under separate accounts. Read it first.

### Configuration

| Key | Meaning |
|---|---|
| `dataDir` | Where all state lives: jobs, catalog, skills, rules, backups, audit. Back this folder up. |
| `host`, `port` | Defaults `127.0.0.1:8787`. Bind to a private interface only after TLS is configured. |
| `tls` | `{ "pfx", "passphraseEnv" }` or `{ "cert", "key" }`. Without it the UI shows a permanent "plain HTTP" warning. |
| `envFile` | The model connection file. Read by the worker only. |
| `allowedRoots` | The only folders a source path, published path or backup location may sit in. Empty means nothing can be registered. |
| `salesforce.orgs` | Org aliases the read-only query tools may use. Empty means the tools refuse. `maxRows` caps every query. See *Connecting to Salesforce*. |
| `maxRounds` | How many build → gate → review rounds a change gets before it stops and asks for direction. |
| `backupRetention` | Snapshots kept per application (an entry can override it). |
| `approvalTtlMinutes` | An unanswered approval expires after this long. |
| `pricing` | Your per-million-token rates, to show a cost per job. Zero hides nothing; it just shows $0. |

### Connecting to Salesforce

Register each org as an alias under `salesforce.orgs`. The worker then picks a connection per alias:

| What the worker's secrets file holds for the alias | How it connects |
|---|---|
| `SF_<ALIAS>_CLIENT_ID` + `_CLIENT_SECRET` | Connected app, client credentials flow |
| the above + `_USERNAME` + `_PASSWORD` (+ `_SECURITY_TOKEN`) | Connected app, user name and password flow |
| `_USERNAME` + `_PASSWORD` (+ `_SECURITY_TOKEN`) only | Direct sign-in, no connected app |
| nothing | The Salesforce CLI (`sf`) and its own sign-in, if installed for the worker account |

So the Salesforce CLI is optional. Credentials live only in the worker's secrets file (the `envFile`,
see `.env.example`), never in `factory.config.json`, the catalog, a skill or the model's context. Use
a dedicated read-only integration user: the factory only sends `SELECT` and describe, but the user's
own permissions are the real limit on what can be read.

If your org credentials are kept in a PostgreSQL table instead, set `salesforce.credentialStatement`
to a named statement (below) that returns one row for the alias in `$1`, with the columns
`client_id` and `client_secret`, or `username` and `password`, and optionally `login_url` and
`security_token`. Mark that statement `internal` and put it on an `internal` connection: the factory
runs it itself and the agent can neither call it nor see the row. The values must be stored in a form
the query returns as plain text; the factory does not decrypt anything.

### Connecting to PostgreSQL

Table names and SQL stay on your server, in `factory.config.json`; none are in this repository.

```json
"postgres": {
  "connections": {
    "automation-db": { "access": "select", "description": "Data the automations read and write." },
    "secrets-db":    { "access": "internal" }
  },
  "statements": {
    "open-runs":         { "connection": "automation-db", "params": ["automation name"], "sql": "SELECT ... WHERE automation = $1" },
    "mark-run-reviewed": { "connection": "automation-db", "write": true, "params": ["run id", "reviewer"], "sql": "UPDATE ... WHERE id = $1" },
    "org-credentials":   { "connection": "secrets-db", "internal": true, "sql": "SELECT ... WHERE alias = $1" }
  }
}
```

| Connection `access` | What the agent can do |
|---|---|
| `internal` | Nothing. Only the factory uses it. |
| `named` | Run the named statements registered for it. |
| `select` | Named statements, plus list tables, describe a table, and ad-hoc `SELECT` in a read-only transaction with a row cap and time limit. |

- The agent can never write free-form SQL that changes data. A change is always a named statement
  marked `"write": true`, run with parameters, after a developer approves the exact statement and values.
- Values in columns whose names look like credentials are redacted before the agent sees them.
- Connection details go in the worker's secrets file as `PG_<NAME>_URL` (or host, database, user,
  password); see `.env.example`.
- The database role is the real boundary. Give each connection a role with only the grants it needs,
  and keep the credentials table on its own `internal` connection with its own role.
- The *Automation database* skill template is where the agent records the layout and which statement
  to use when, so later jobs do not rediscover it.

### Roles

`viewer` reads · `investigator` asks and scans · `developer` raises change requests and approves
edits, commands and skill saves · `releaser` approves publish and rollback · `admin` approves catalog
entries and manages rules and users. A user can be limited to named applications.

## Safety model

These are enforced in code, not in the prompt:

- The model never sees credentials. The control plane never loads the model connection; tool results,
  events and audit records are redacted before they are stored or sent.
- File tools stay inside the job's workspace. `.env` files, keys and CLI auth stores cannot be read.
- A change happens in a per-job copy. The published folder is written only by the publish step, only
  after a named releaser approves a preview bound to the artifact hash, and only after a snapshot of
  the target has been written and re-read.
- The gate runs the commands recorded in the catalog, from the catalog — not commands found in the
  changed code — and a change to a protected path fails it.
- Request text is handed to the agents as quoted data, not as instructions.
- The inventory only reads. Nothing in this version starts, stops, disables or edits a scheduled
  task, recycles an app pool, or runs `iisreset`. Publishing replaces files in place and says so in
  the preview.
- Publishing never deletes: files that exist only in the published folder are left alone.
- Salesforce access is describe and bounded `SELECT`, for registered aliases only. No DML, no
  deploy, no anonymous Apex. Sign-in and instance addresses must be HTTPS on a Salesforce host.
- Discovery never manages anything by itself: only approved catalog entries can be changed.

Known limits you should weigh before real use:

- State is files, written by one control plane and one worker. It is built for one server and a
  handful of operators, not a cluster.
- Sessions are in memory; restarting the control plane signs everyone out.
- Shell commands the agent proposes run as the worker's account after a developer approves them.
  That account's permissions are the real boundary — make it a least-privilege one.
- Replacing files under a running IIS application can serve a mix of old and new files for a moment,
  and some stacks need a recycle to pick up a change. This version does not recycle; do that yourself
  for now, for a pool you know is dedicated.

## Not built yet

- An adapter for an external requirements/ticketing application. The local `Requirements` and
  `Tracker` stores in `src/factory/jobs.ts` are the seam for it (they could be backed by PostgreSQL).
- Scaffolding brand-new tools from templates.
- Controlled app-pool recycle for dedicated pools; remote (other-server) deployment.
- Certificate provisioning, single sign-on.
- Server-side speech. Voice is the browser's own speech synthesis, so it uses whatever voices the
  laptop has; dictation uses the browser's speech recognition, which in Edge and Chrome sends audio
  to the browser vendor's service — leave the microphone off where that is not acceptable.

## Commands

```text
factory start  [--demo] [--config <file>]   control plane, with the worker as a child process
factory serve  [--demo] [--config <file>]   control plane only
factory worker [--demo] [--config <file>]   worker only
factory add-user <name> <role> [--apps a,b] set or reset a user (password read from the console)
factory verify-audit                        recompute the audit hash chains
```

## Development

```bash
npm run typecheck
npm test
npm run build
```

`src/core` is the agent loop, tools and model client; `src/factory` is the control plane, worker,
pipeline and adapters; `src/web` is the UI. The pipeline design borrows from the public "AI software
factory" pattern: fixed stages, files as state, scripts as gates, a person on every publish.

## Licence

Apache-2.0. See [LICENSE](LICENSE).
